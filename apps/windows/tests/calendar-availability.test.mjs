import test from "node:test";
import assert from "node:assert/strict";
import {
  ERR_AVAILABILITY_DAY,
  ERR_AVAILABILITY_INVALID,
  ERR_AVAILABILITY_REQUIRED,
  ERR_FREE_PERIOD_UNSUPPORTED,
  MAX_AVAILABILITY_SLOTS,
  formatAvailabilityClock,
  formatAvailabilityDuration,
  formatAvailabilityRange,
  isValidIanaTimeZone,
  localDayStartMs,
  parseCalendarAvailability,
  parseCanonicalUtcIso,
  placeAvailabilitySlot,
} from "../src/calendar/calendar-availability.mjs";
import { resolveCalendarGuide } from "../src/control/guided-data-views.mjs";

function fixedErr(message) {
  return error => error instanceof Error && error.message === message;
}

test("IANA time zone validation accepts real zones and rejects numeric offsets and malformed names", () => {
  for (const valid of ["Europe/Copenhagen", "America/New_York", "America/Havana", "UTC", "Etc/UTC", "Asia/Kolkata", "Australia/Lord_Howe"]) {
    assert.equal(isValidIanaTimeZone(valid), true, valid);
  }
  for (const invalid of ["", "+02:00", "-05:00", "UTC+2", "GMT+02:00", "Europe/Copenhagen ", "Mars/Phobos", "Europe//Copenhagen", 42, null]) {
    assert.equal(isValidIanaTimeZone(invalid), false, String(invalid));
  }
});

test("canonical UTC ISO timestamp check requires exact millisecond Z format and rejects non-canonical inputs", () => {
  assert.equal(parseCanonicalUtcIso("2026-04-15T22:00:00.000Z"), Date.UTC(2026, 3, 15, 22, 0, 0, 0));
  for (const bad of [
    "2026-04-15T22:00:00Z",          // missing milliseconds
    "2026-04-15T22:00:00.0Z",        // 1-digit fractional seconds
    "2026-04-15T22:00:00.000+00:00", // offset instead of Z
    "2026-04-15T22:00:00.000z",      // lowercase z
    "2026-02-30T10:00:00.000Z",      // rolls over to March 2
    "2026-04-15 22:00:00.000Z",      // space separator
    "",
    null,
  ]) {
    assert.equal(parseCanonicalUtcIso(bad), null, String(bad));
  }
});

test("availability validation handles DST spring-forward (23h), fall-back (25h), and midnight DST transitions", () => {
  // Europe/Copenhagen spring forward: 2026-03-29 is 23 hours (00:00 CET -> 00:00 CEST).
  const spring = parseCalendarAvailability({
    timeZone: "Europe/Copenhagen",
    start: "2026-03-28T23:00:00.000Z",
    end: "2026-03-29T22:00:00.000Z",
    minimumMinutes: 120,
    slots: [
      // 00:30 CET to 03:30 CEST = 2 real elapsed hours (120 min), not 3 hours.
      { start: "2026-03-28T23:30:00.000Z", end: "2026-03-29T01:30:00.000Z" },
    ],
  }, "today", { now: "2026-03-29T08:00:00.000Z" });
  assert.equal(spring.day, "2026-03-29");
  assert.equal(spring.slots[0].durationMinutes, 120);
  // Same slot rejected if minimumMinutes is 150 (elapsed time is 120 min despite 3h wall-clock difference).
  assert.throws(() => parseCalendarAvailability({
    timeZone: "Europe/Copenhagen",
    start: "2026-03-28T23:00:00.000Z",
    end: "2026-03-29T22:00:00.000Z",
    minimumMinutes: 150,
    slots: [{ start: "2026-03-28T23:30:00.000Z", end: "2026-03-29T01:30:00.000Z" }],
  }, "today", { now: "2026-03-29T08:00:00.000Z" }), fixedErr(ERR_AVAILABILITY_INVALID));
  // Naive 24-hour range on spring-forward day is rejected.
  assert.throws(() => parseCalendarAvailability({
    timeZone: "Europe/Copenhagen",
    start: "2026-03-28T23:00:00.000Z",
    end: "2026-03-29T23:00:00.000Z",
    minimumMinutes: 30,
    slots: [],
  }, "today", { now: "2026-03-29T08:00:00.000Z" }), fixedErr(ERR_AVAILABILITY_INVALID));

  // Europe/Copenhagen fall back: 2026-10-25 is 25 hours (00:00 CEST -> 00:00 CET).
  const fall = parseCalendarAvailability({
    timeZone: "Europe/Copenhagen",
    start: "2026-10-24T22:00:00.000Z",
    end: "2026-10-25T23:00:00.000Z",
    minimumMinutes: 60,
    slots: [
      // Spans repeated 02:00 hour: 02:00 CEST -> 02:30 CET = 90 real minutes.
      { start: "2026-10-25T00:00:00.000Z", end: "2026-10-25T01:30:00.000Z" },
    ],
  }, "today", { now: "2026-10-25T10:00:00.000Z" });
  assert.equal(fall.day, "2026-10-25");
  assert.equal(fall.slots[0].durationMinutes, 90);
  const placedFold = placeAvailabilitySlot(fall.slots[0], fall);
  assert.ok(placedFold.from >= 0 && placedFold.length > 0 && placedFold.from + placedFold.length <= 24);

  // America/Havana spring forward AT MIDNIGHT (2026-03-08 begins at 01:00 CDT = 05:00Z).
  assert.equal(new Date(localDayStartMs("2026-03-08", "America/Havana")).toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(new Date(localDayStartMs("2026-03-09", "America/Havana")).toISOString(), "2026-03-09T04:00:00.000Z");
  const havana = parseCalendarAvailability({
    timeZone: "America/Havana",
    start: "2026-03-08T05:00:00.000Z",
    end: "2026-03-09T04:00:00.000Z",
    minimumMinutes: 30,
    slots: [],
  }, "today", { now: "2026-03-08T12:00:00.000Z" });
  assert.equal(havana.day, "2026-03-08");
});

test("availability validates day against owner time zone across UTC midnight boundaries", () => {
  // At 2026-04-15T23:30:00.000Z:
  // - in Europe/Copenhagen (UTC+2), today is already 2026-04-16 and tomorrow is 2026-04-17
  // - in America/New_York (UTC-4), today is still 2026-04-15 and tomorrow is 2026-04-16
  const now = "2026-04-15T23:30:00.000Z";

  const cphToday = parseCalendarAvailability({
    timeZone: "Europe/Copenhagen",
    start: "2026-04-15T22:00:00.000Z",
    end: "2026-04-16T22:00:00.000Z",
    minimumMinutes: 30,
    slots: [],
  }, "today", { now });
  assert.equal(cphToday.day, "2026-04-16");

  // Passing 2026-04-15 range for Copenhagen "today" at 23:30Z is rejected as a day mismatch.
  assert.throws(() => parseCalendarAvailability({
    timeZone: "Europe/Copenhagen",
    start: "2026-04-14T22:00:00.000Z",
    end: "2026-04-15T22:00:00.000Z",
    minimumMinutes: 30,
    slots: [],
  }, "today", { now }), fixedErr(ERR_AVAILABILITY_DAY));

  // Passing 2026-04-16 range for New York "tomorrow" at 23:30Z succeeds.
  const nyTomorrow = parseCalendarAvailability({
    timeZone: "America/New_York",
    start: "2026-04-16T04:00:00.000Z",
    end: "2026-04-17T04:00:00.000Z",
    minimumMinutes: 45,
    slots: [],
  }, "tomorrow", { now });
  assert.equal(nyTomorrow.day, "2026-04-16");

  // Resolver navigates selected day to the validated timezone day (2026-04-16), even if host today is 2026-04-15.
  const selected = [];
  let saved = null;
  const result = resolveCalendarGuide(
    {
      topic: "calendar",
      period: "today",
      filter: "free",
      availability: {
        timeZone: "Europe/Copenhagen",
        start: "2026-04-15T22:00:00.000Z",
        end: "2026-04-16T22:00:00.000Z",
        minimumMinutes: 30,
        slots: [],
      },
    },
    {
      locked: false, hasDraft: false, period: "Week", selected: "2026-04-15", filter: "", picked: "",
      today: "2026-04-15", now, loading: false, error: false, truncated: false,
      availabilityKey: null, mainElement: { tag: "Main" }, agendaElement: { tag: "Agenda" }, availabilityElement: null,
    },
    {
      setPeriod: () => {},
      setSelected: day => selected.push(day),
      clearFilter: () => {},
      clearPicked: () => {},
      setAvailability: next => { saved = next; },
      clearAvailability: () => {},
    },
  );
  assert.equal(result, null);
  assert.deepEqual(selected, ["2026-04-16"]);
  assert.equal(saved?.day, "2026-04-16");
});

test("availability enforces minimumMinutes 15..480, max 100 slots, bounds, sorting, disjointness, and duration", () => {
  const dayRange = {
    timeZone: "UTC",
    start: "2026-04-15T00:00:00.000Z",
    end: "2026-04-16T00:00:00.000Z",
  };
  const opts = { now: "2026-04-15T06:00:00.000Z" };

  // Missing / unsupported period / malformed top-level
  assert.throws(() => parseCalendarAvailability(undefined, "today", opts), fixedErr(ERR_AVAILABILITY_REQUIRED));
  assert.throws(() => parseCalendarAvailability(null, "today", opts), fixedErr(ERR_AVAILABILITY_REQUIRED));
  assert.throws(() => parseCalendarAvailability([], "today", opts), fixedErr(ERR_AVAILABILITY_INVALID));
  assert.throws(() => parseCalendarAvailability({ ...dayRange, minimumMinutes: 15, slots: [] }, "week", opts), fixedErr(ERR_FREE_PERIOD_UNSUPPORTED));

  // minimumMinutes boundaries
  for (const badMin of [14, 481, 30.5, NaN, Infinity, "30", null]) {
    assert.throws(() => parseCalendarAvailability({ ...dayRange, minimumMinutes: badMin, slots: [] }, "today", opts), fixedErr(ERR_AVAILABILITY_INVALID));
  }
  assert.equal(parseCalendarAvailability({ ...dayRange, minimumMinutes: 15, slots: [] }, "today", opts).minimumMinutes, 15);
  assert.equal(parseCalendarAvailability({ ...dayRange, minimumMinutes: 480, slots: [] }, "today", opts).minimumMinutes, 480);

  // Touching half-open intervals [08:00, 09:00) and [09:00, 10:00) are sorted & disjoint.
  const touching = parseCalendarAvailability({
    ...dayRange,
    minimumMinutes: 60,
    slots: [
      { start: "2026-04-15T08:00:00.000Z", end: "2026-04-15T09:00:00.000Z" },
      { start: "2026-04-15T09:00:00.000Z", end: "2026-04-15T10:00:00.000Z" },
    ],
  }, "today", opts);
  assert.equal(touching.slots.length, 2);

  // Overlapping slots rejected
  assert.throws(() => parseCalendarAvailability({
    ...dayRange,
    minimumMinutes: 30,
    slots: [
      { start: "2026-04-15T08:00:00.000Z", end: "2026-04-15T09:30:00.000Z" },
      { start: "2026-04-15T09:00:00.000Z", end: "2026-04-15T10:00:00.000Z" },
    ],
  }, "today", opts), fixedErr(ERR_AVAILABILITY_INVALID));

  // Unsorted slots rejected
  assert.throws(() => parseCalendarAvailability({
    ...dayRange,
    minimumMinutes: 30,
    slots: [
      { start: "2026-04-15T11:00:00.000Z", end: "2026-04-15T12:00:00.000Z" },
      { start: "2026-04-15T08:00:00.000Z", end: "2026-04-15T09:00:00.000Z" },
    ],
  }, "today", opts), fixedErr(ERR_AVAILABILITY_INVALID));

  // Slot shorter than minimumMinutes rejected
  assert.throws(() => parseCalendarAvailability({
    ...dayRange,
    minimumMinutes: 45,
    slots: [{ start: "2026-04-15T08:00:00.000Z", end: "2026-04-15T08:44:59.999Z" }],
  }, "today", opts), fixedErr(ERR_AVAILABILITY_INVALID));

  // Slot outside [start, end] rejected
  assert.throws(() => parseCalendarAvailability({
    ...dayRange,
    minimumMinutes: 30,
    slots: [{ start: "2026-04-14T23:30:00.000Z", end: "2026-04-15T00:30:00.000Z" }],
  }, "today", opts), fixedErr(ERR_AVAILABILITY_INVALID));
  assert.throws(() => parseCalendarAvailability({
    ...dayRange,
    minimumMinutes: 30,
    slots: [{ start: "2026-04-15T23:30:00.000Z", end: "2026-04-16T00:15:00.000Z" }],
  }, "today", opts), fixedErr(ERR_AVAILABILITY_INVALID));

  // Non-canonical slot timestamp rejected
  assert.throws(() => parseCalendarAvailability({
    ...dayRange,
    minimumMinutes: 30,
    slots: [{ start: "2026-04-15T08:00:00Z", end: "2026-04-15T09:00:00.000Z" }],
  }, "today", opts), fixedErr(ERR_AVAILABILITY_INVALID));

  // Max 100 slots allowed (use 96x15min + check 101 fails — 100 slots of 15 min cannot fit in 24h = 96 slots,
  // so verify 96 valid 15-min slots pass and 101 entries fail the count cap cleanly).
  const slots96 = Array.from({ length: 96 }, (_, index) => {
    const startMs = Date.UTC(2026, 3, 15, 0, index * 15, 0, 0);
    const endMs = startMs + 15 * 60_000;
    return { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() };
  });
  assert.equal(parseCalendarAvailability({ ...dayRange, minimumMinutes: 15, slots: slots96 }, "today", opts).slots.length, 96);

  // On a 25-hour fall-back day (1500 minutes), exactly 100 disjoint 15-minute slots fit and pass; 101 fails.
  const fallStart = Date.UTC(2026, 9, 24, 22, 0, 0, 0);
  const slots100 = Array.from({ length: MAX_AVAILABILITY_SLOTS }, (_, index) => {
    const startMs = fallStart + index * 15 * 60_000;
    return { start: new Date(startMs).toISOString(), end: new Date(startMs + 15 * 60_000).toISOString() };
  });
  const fallRange = {
    timeZone: "Europe/Copenhagen",
    start: "2026-10-24T22:00:00.000Z",
    end: "2026-10-25T23:00:00.000Z",
    minimumMinutes: 15,
  };
  assert.equal(parseCalendarAvailability({ ...fallRange, slots: slots100 }, "today", { now: "2026-10-25T10:00:00.000Z" }).slots.length, 100);
  assert.throws(() => parseCalendarAvailability({
    ...fallRange,
    slots: [...slots100, { start: "2026-10-25T22:45:00.000Z", end: "2026-10-25T23:00:00.000Z" }],
  }, "today", { now: "2026-10-25T10:00:00.000Z" }), fixedErr(ERR_AVAILABILITY_INVALID));
});

test("formatting and grid placement render exact timezone intervals and 24:00 end-of-day boundary", () => {
  const parsed = parseCalendarAvailability({
    timeZone: "Europe/Copenhagen",
    start: "2026-04-15T22:00:00.000Z",
    end: "2026-04-16T22:00:00.000Z",
    minimumMinutes: 30,
    slots: [
      { start: "2026-04-15T22:00:00.000Z", end: "2026-04-16T06:30:00.000Z" },
      { start: "2026-04-16T19:00:00.000Z", end: "2026-04-16T22:00:00.000Z" },
    ],
  }, "tomorrow", { now: "2026-04-15T10:00:00.000Z" });

  assert.equal(formatAvailabilityRange(parsed.slots[0], parsed), "00:00 – 08:30");
  assert.equal(formatAvailabilityRange(parsed.slots[1], parsed), "21:00 – 24:00");
  assert.equal(formatAvailabilityClock(parsed.endMs, parsed.timeZone, true), "24:00");
  assert.equal(formatAvailabilityDuration(15), "15 min");
  assert.equal(formatAvailabilityDuration(60), "1 h");
  assert.equal(formatAvailabilityDuration(90), "1 h 30");

  assert.deepEqual(placeAvailabilitySlot(parsed.slots[0], parsed), { from: 0, length: 8.5 });
  assert.deepEqual(placeAvailabilitySlot(parsed.slots[1], parsed), { from: 21, length: 3 });
});
