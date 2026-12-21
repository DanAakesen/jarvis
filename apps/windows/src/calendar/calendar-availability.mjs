// Pure validation, timezone/DST day verification, and placement helpers for server-confirmed Calendar free periods.
// Never computes free slots from local events, never falls back to an ordinary day, and never logs payload data.

const CANONICAL_UTC_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const IANA_TIME_ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

export const MIN_AVAILABILITY_MINUTES = 15;
export const MAX_AVAILABILITY_MINUTES = 480;
export const MAX_AVAILABILITY_SLOTS = 100;

export const ERR_AVAILABILITY_REQUIRED = "Verified calendar availability is required.";
export const ERR_AVAILABILITY_INVALID = "Verified calendar availability is invalid.";
export const ERR_AVAILABILITY_DAY = "Verified calendar availability does not match the requested day.";
export const ERR_AVAILABILITY_UNEXPECTED = "Unexpected availability data.";
export const ERR_FREE_PERIOD_UNSUPPORTED = "Free periods are only available for today or tomorrow.";

/**
 * @typedef {{ start: string, end: string }} RawAvailabilitySlot
 * @typedef {{ timeZone: string, start: string, end: string, minimumMinutes: number, slots: RawAvailabilitySlot[] }} RawCalendarAvailability
 * @typedef {{ start: string, end: string, startMs: number, endMs: number, durationMinutes: number }} VerifiedAvailabilitySlot
 * @typedef {{
 *   key: string,
 *   day: string,
 *   timeZone: string,
 *   start: string,
 *   end: string,
 *   startMs: number,
 *   endMs: number,
 *   minimumMinutes: number,
 *   slots: VerifiedAvailabilitySlot[],
 * }} VerifiedCalendarAvailability
 */

/** @type {Map<string, Intl.DateTimeFormat>} */
const partsFormatters = new Map();
/** @type {Map<string, Intl.DateTimeFormat>} */
const clockFormatters = new Map();

/** @param {Map<string, Intl.DateTimeFormat>} cache @param {string} key @param {() => Intl.DateTimeFormat} build */
function cachedFormatter(cache, key, build) {
  let formatter = cache.get(key);
  if (!formatter) {
    if (cache.size >= 32) cache.clear();
    formatter = build();
    cache.set(key, formatter);
  }
  return formatter;
}

/** @param {unknown} value */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value` is a valid IANA time zone name (never a raw numeric offset such as "+02:00").
 * @param {unknown} value
 * @returns {value is string} */
export function isValidIanaTimeZone(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 100 || !IANA_TIME_ZONE.test(value)) {
    return false;
  }
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
    return typeof resolved === "string" && resolved.length > 0 && !resolved.startsWith("+") && !resolved.startsWith("-");
  } catch {
    return false;
  }
}

/** Parses a canonical UTC ISO-8601 timestamp with milliseconds and trailing Z, or returns null.
 * @param {unknown} value
 * @returns {number | null} */
export function parseCanonicalUtcIso(value) {
  if (typeof value !== "string" || !CANONICAL_UTC_ISO.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString() === value ? ms : null;
}

/** Adds whole calendar days to a YYYY-MM-DD key independent of the host machine's local time zone.
 * @param {string} day
 * @param {number} delta
 * @returns {string} */
export function addCalendarDays(day, delta) {
  const [year, month, date] = day.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, date + delta));
  return String(shifted.getUTCFullYear()).padStart(4, "0") + "-" +
    String(shifted.getUTCMonth() + 1).padStart(2, "0") + "-" +
    String(shifted.getUTCDate()).padStart(2, "0");
}

/** Extracts local date/time numeric parts in `timeZone` for a UTC epoch ms value.
 * @param {number} ms
 * @param {string} timeZone */
function zonedParts(ms, timeZone) {
  const formatter = cachedFormatter(partsFormatters, timeZone, () =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
  );
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0;
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "second") second = Number(part.value);
  }
  return { year, month, day, hour, minute, second };
}

/** Calendar day key (YYYY-MM-DD) for an instant in a specific IANA time zone.
 * @param {number | Date} instant
 * @param {string} timeZone
 * @returns {string} */
export function dayKeyInTimeZone(instant, timeZone) {
  const ms = instant instanceof Date ? instant.getTime() : instant;
  const p = zonedParts(ms, timeZone);
  return String(p.year).padStart(4, "0") + "-" +
    String(p.month).padStart(2, "0") + "-" +
    String(p.day).padStart(2, "0");
}

/** Exact UTC epoch ms at which `day` begins in `timeZone` (DST-aware, including midnight DST transitions).
 * @param {string} day
 * @param {string} timeZone
 * @returns {number} */
export function localDayStartMs(day, timeZone) {
  const [year, month, date] = day.split("-").map(Number);
  const targetUtc = Date.UTC(year, month - 1, date, 0, 0, 0, 0);
  const offsetAt = (/** @type {number} */ ms) => {
    const wholeSecond = Math.floor(ms / 1000) * 1000;
    const p = zonedParts(wholeSecond, timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - wholeSecond;
  };
  let guess = targetUtc - offsetAt(targetUtc);
  guess = targetUtc - offsetAt(guess);
  guess = Math.floor(guess / 1000) * 1000;

  if (dayKeyInTimeZone(guess, timeZone) === day && dayKeyInTimeZone(guess - 1, timeZone) < day) {
    return guess;
  }

  const step = 3_600_000;
  let lo = guess;
  let hi = guess;
  if (dayKeyInTimeZone(guess, timeZone) < day) {
    while (dayKeyInTimeZone(hi, timeZone) < day && hi - guess < 26 * step) hi += step;
    lo = hi - step;
  } else {
    while (dayKeyInTimeZone(lo, timeZone) >= day && guess - lo < 26 * step) lo -= step;
    hi = lo + step;
  }

  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (dayKeyInTimeZone(mid, timeZone) < day) lo = mid;
    else hi = mid;
  }
  return hi;
}

/** Validates and normalizes server-supplied availability for Calendar `filter: "free"`.
 * Throws a fixed Error when missing, malformed, out-of-bounds, non-disjoint, or mismatched for the requested day/timezone.
 * @param {unknown} raw
 * @param {unknown} period
 * @param {{ now?: number | Date | string, today?: string }} [options]
 * @returns {VerifiedCalendarAvailability} */
export function parseCalendarAvailability(raw, period, options = {}) {
  if (period !== "today" && period !== "tomorrow") {
    throw Error(ERR_FREE_PERIOD_UNSUPPORTED);
  }
  if (raw === undefined || raw === null) {
    throw Error(ERR_AVAILABILITY_REQUIRED);
  }
  if (!isPlainObject(raw)) {
    throw Error(ERR_AVAILABILITY_INVALID);
  }

  const candidate = /** @type {Record<string, unknown>} */ (raw);
  if (!isValidIanaTimeZone(candidate.timeZone)) {
    throw Error(ERR_AVAILABILITY_INVALID);
  }
  const timeZone = candidate.timeZone;

  const startMs = parseCanonicalUtcIso(candidate.start);
  const endMs = parseCanonicalUtcIso(candidate.end);
  if (startMs === null || endMs === null || startMs >= endMs) {
    throw Error(ERR_AVAILABILITY_INVALID);
  }

  let baseToday;
  if (options.now !== undefined) {
    const nowDate = options.now instanceof Date ? options.now : new Date(options.now);
    if (!Number.isFinite(nowDate.getTime())) throw Error(ERR_AVAILABILITY_INVALID);
    baseToday = dayKeyInTimeZone(nowDate, timeZone);
  } else if (typeof options.today === "string" && DAY_KEY.test(options.today)) {
    baseToday = options.today;
  } else {
    baseToday = dayKeyInTimeZone(new Date(), timeZone);
  }
  const expectedDay = period === "tomorrow" ? addCalendarDays(baseToday, 1) : baseToday;

  const expectedStartMs = localDayStartMs(expectedDay, timeZone);
  const expectedEndMs = localDayStartMs(addCalendarDays(expectedDay, 1), timeZone);
  if (startMs !== expectedStartMs || endMs !== expectedEndMs) {
    const actualDay = dayKeyInTimeZone(startMs, timeZone);
    const actualStartMs = localDayStartMs(actualDay, timeZone);
    const actualEndMs = localDayStartMs(addCalendarDays(actualDay, 1), timeZone);
    if (startMs === actualStartMs && endMs === actualEndMs && actualDay !== expectedDay) {
      throw Error(ERR_AVAILABILITY_DAY);
    }
    throw Error(ERR_AVAILABILITY_INVALID);
  }

  const minimumMinutes = candidate.minimumMinutes;
  if (
    typeof minimumMinutes !== "number" ||
    !Number.isInteger(minimumMinutes) ||
    minimumMinutes < MIN_AVAILABILITY_MINUTES ||
    minimumMinutes > MAX_AVAILABILITY_MINUTES
  ) {
    throw Error(ERR_AVAILABILITY_INVALID);
  }

  if (!Array.isArray(candidate.slots) || candidate.slots.length > MAX_AVAILABILITY_SLOTS) {
    throw Error(ERR_AVAILABILITY_INVALID);
  }

  const minMs = minimumMinutes * 60_000;
  let prevEndMs = -Infinity;
  /** @type {VerifiedAvailabilitySlot[]} */
  const slots = [];
  for (const item of candidate.slots) {
    if (!isPlainObject(item)) throw Error(ERR_AVAILABILITY_INVALID);
    const slotObj = /** @type {Record<string, unknown>} */ (item);
    const slotStartMs = parseCanonicalUtcIso(slotObj.start);
    const slotEndMs = parseCanonicalUtcIso(slotObj.end);
    if (slotStartMs === null || slotEndMs === null || slotStartMs >= slotEndMs) {
      throw Error(ERR_AVAILABILITY_INVALID);
    }
    if (slotStartMs < startMs || slotEndMs > endMs) {
      throw Error(ERR_AVAILABILITY_INVALID);
    }
    if (slotStartMs < prevEndMs) {
      throw Error(ERR_AVAILABILITY_INVALID);
    }
    if (slotEndMs - slotStartMs < minMs) {
      throw Error(ERR_AVAILABILITY_INVALID);
    }
    prevEndMs = slotEndMs;
    slots.push({
      start: /** @type {string} */ (slotObj.start),
      end: /** @type {string} */ (slotObj.end),
      startMs: slotStartMs,
      endMs: slotEndMs,
      durationMinutes: (slotEndMs - slotStartMs) / 60_000,
    });
  }

  const key = JSON.stringify([
    expectedDay,
    timeZone,
    candidate.start,
    candidate.end,
    minimumMinutes,
    slots.map(slot => [slot.start, slot.end]),
  ]);

  return {
    key,
    day: expectedDay,
    timeZone,
    start: /** @type {string} */ (candidate.start),
    end: /** @type {string} */ (candidate.end),
    startMs,
    endMs,
    minimumMinutes,
    slots,
  };
}

/** Places a verified free slot onto the 24-hour Day timeline grid in `availability.timeZone` (DST-safe).
 * @param {VerifiedAvailabilitySlot} slot
 * @param {Pick<VerifiedCalendarAvailability, "timeZone" | "startMs" | "endMs">} availability
 * @returns {{ from: number, length: number }} */
export function placeAvailabilitySlot(slot, availability) {
  const wallHour = (/** @type {number} */ ms) => {
    const p = zonedParts(ms, availability.timeZone);
    return p.hour + p.minute / 60 + p.second / 3600 + (((ms % 1000) + 1000) % 1000) / 3_600_000;
  };
  const from = slot.startMs === availability.startMs ? 0 : wallHour(slot.startMs);
  const rawEnd = slot.endMs === availability.endMs ? 24 : wallHour(slot.endMs);
  const elapsedHours = (slot.endMs - slot.startMs) / 3_600_000;
  const length = rawEnd > from
    ? Math.min(24 - from, rawEnd - from)
    : Math.min(24 - from, Math.max(0.25, elapsedHours));
  return { from, length };
}

/** Formats one timestamp as HH:MM in `timeZone`, rendering the end-of-day midnight boundary as "24:00".
 * @param {number} ms
 * @param {string} timeZone
 * @param {boolean} [isRangeEnd]
 * @returns {string} */
export function formatAvailabilityClock(ms, timeZone, isRangeEnd = false) {
  if (isRangeEnd) {
    const p = zonedParts(ms, timeZone);
    if (p.hour === 0 && p.minute === 0 && p.second === 0) return "24:00";
  }
  const formatter = cachedFormatter(clockFormatters, timeZone, () =>
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
  );
  return formatter.format(new Date(ms));
}

/** Formats a verified free interval as "HH:MM – HH:MM" in the availability time zone.
 * @param {VerifiedAvailabilitySlot} slot
 * @param {Pick<VerifiedCalendarAvailability, "timeZone" | "endMs">} availability
 * @returns {string} */
export function formatAvailabilityRange(slot, availability) {
  return formatAvailabilityClock(slot.startMs, availability.timeZone, false) +
    " – " +
    formatAvailabilityClock(slot.endMs, availability.timeZone, slot.endMs === availability.endMs);
}

/** Formats a duration in minutes using Jarvis calendar notation ("15 min", "1 h", "1 h 30").
 * @param {number} minutes
 * @returns {string} */
export function formatAvailabilityDuration(minutes) {
  const total = Math.max(0, Math.round(minutes));
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  return hours ? hours + " h" + (rest ? " " + String(rest).padStart(2, "0") : "") : rest + " min";
}
