import test from "node:test";
import assert from "node:assert/strict";
import { displayEvent, layoutCalendar, resolveZone, scheduleOf } from "../src/chat/calendar-result.mjs";
import { calendarSequence, changedSince, recordCalendarChange } from "../src/chat/calendar-changes.mjs";

const identity = { eventId: "e1", calendarId: "primary", readOnly: false };
const read = (event, timeZone = "Europe/Copenhagen") => ({ event: { id: "e1", subject: "Review", start: "2026-11-03T09:00:00Z", end: "2026-11-03T10:00:00Z", ...event }, timeZone });
const shown = (id, fields) => ({ ...displayEvent(read({ id, ...fields }), { ...identity, eventId: id }), });
const zone = "Europe/Copenhagen";

test("an event is shown from its own read, and only when it is that event with a readable schedule", () => {
  const event = displayEvent(read({ location: " Room 4 " }), identity);
  assert.equal(event.subject, "Review");
  assert.equal(event.location, "Room 4");
  assert.equal(event.readOnly, false);
  assert.equal(displayEvent(read({ etag: undefined, readOnly: true }), identity).readOnly, true);
  assert.equal(displayEvent(read({}), { ...identity, readOnly: true }).readOnly, true);
  for (const bad of [{ id: "other" }, { calendarId: "work" }, { end: "2026-11-03T09:00:00Z" }, { start: "later" }, { allDay: true, start: "2026-11-03", end: "2026-11-03" }, { allDay: true, start: "soon", end: "2026-11-04" }]) {
    assert.equal(displayEvent(read(bad), identity), null);
  }
  assert.equal(displayEvent({}, identity), null);
});

test("one agreed valid time zone is used, otherwise the device's", () => {
  assert.deepEqual(resolveZone([zone, zone]), { zone, device: false });
  for (const zones of [[zone, "Europe/London"], ["+02:00"], [undefined], []]) assert.equal(resolveZone(zones).device, true);
});

test("all-day events span their days with an exclusive end and pack into lanes", () => {
  const trip = shown("trip", { allDay: true, start: "2026-11-03", end: "2026-11-06" });
  const day = shown("day", { allDay: true, start: "2026-11-04", end: "2026-11-05" });
  const [week] = layoutCalendar([day, trip], zone).weeks;
  assert.equal(week.days.length, 3);
  assert.deepEqual(week.bars.map(b => [b.event.subject, b.col, b.span, b.lane]), [["Review", 0, 3, 0], ["Review", 1, 1, 1]]);
  assert.equal(week.lanes, 2);
  assert.ok(week.bars.every(b => !b.before && !b.after));
});

test("days follow the event's zone, and a timed event ending at midnight leaves the next day empty", () => {
  const late = shown("late", { start: "2026-11-01T23:30:00Z", end: "2026-11-02T00:30:00Z" });
  const ends = shown("ends", { start: "2026-11-03T21:00:00Z", end: "2026-11-03T23:00:00Z" });
  const plan = layoutCalendar([late, ends], zone);
  const days = new Map(plan.weeks.flatMap(w => w.days).map(d => [d.day, d.items.map(i => i.event.start)]));
  assert.deepEqual(days.get("2026-11-02"), [late.start]);
  assert.deepEqual(days.get("2026-11-03"), [ends.start]);
  assert.equal(days.get("2026-11-04"), undefined);
});

test("an overnight event is on both days as from and until", () => {
  const night = shown("night", { start: "2026-11-03T21:00:00Z", end: "2026-11-04T06:00:00Z" });
  const [week] = layoutCalendar([night], zone).weeks;
  assert.deepEqual(week.days.map(d => d.items.map(i => i.part)), [["from"], ["until"]]);
});

test("a short range is one row, a single day is a day layout, a longer range keeps only weeks that hold events", () => {
  const one = shown("one", { start: "2026-11-03T09:00:00Z", end: "2026-11-03T10:00:00Z" });
  assert.equal(layoutCalendar([one], zone).layout, "day");
  const wed = shown("wed", { start: "2026-11-04T09:00:00Z", end: "2026-11-04T10:00:00Z" });
  const row = layoutCalendar([one, wed], zone);
  assert.deepEqual([row.layout, row.weeks.length, row.weeks[0].days.length], ["week", 1, 2]);
  const far = shown("far", { start: "2026-12-01T09:00:00Z", end: "2026-12-01T10:00:00Z" });
  const spread = layoutCalendar([one, far], zone);
  assert.deepEqual(spread.weeks.map(w => [w.start, w.days.length]), [["2026-11-02", 7], ["2026-11-30", 7]]);
  assert.equal(layoutCalendar([], zone).weeks.length, 0);
});

test("an all-day span that crosses a week boundary continues in both weeks", () => {
  const long = shown("long", { allDay: true, start: "2026-11-05", end: "2026-11-12" });
  const far = shown("far", { start: "2026-11-24T09:00:00Z", end: "2026-11-24T10:00:00Z" });
  const [first, second] = layoutCalendar([long, far], zone).weeks;
  assert.deepEqual([first.bars[0].col, first.bars[0].span, first.bars[0].after, first.bars[0].before], [3, 4, true, false]);
  assert.deepEqual([second.bars[0].col, second.bars[0].span, second.bars[0].after, second.bars[0].before], [0, 3, false, true]);
});

const schedule = (events, extra = {}) => ({
  timeZone: zone, complete: true, range: { start: "2026-12-20T23:00:00.000Z", end: "2026-12-27T23:00:00.000Z" }, events, ...extra,
});
const timed = (id, start, end, extra = {}) => ({ eventId: id, calendarId: "primary", readOnly: false, title: id, allDay: false, start, end, ...extra });

test("a schedule is accepted only with exactly the shared fields and shared event rules", () => {
  const ok = schedule([timed("a", "2026-12-21T08:00:00.000Z", "2026-12-21T08:30:00.000Z", { location: "Room 4" })]);
  assert.equal(scheduleOf(ok).events[0].identity.readOnly, false);
  assert.equal(scheduleOf(ok).viewId, undefined);
  assert.equal(scheduleOf({ ...ok, viewId: "google-1" }).viewId, "google-1");
  assert.deepEqual(scheduleOf(ok).range, { first: "2026-12-21", last: "2026-12-27" });
  for (const bad of [
    { ...ok, viewId: "1google" }, { ...ok, viewId: 7 }, { ...ok, version: 1 }, { ...ok, timeZone: "Nowhere/Land" }, { ...ok, complete: "yes" },
    { ...ok, events: [] }, { ...ok, range: { start: ok.range.end, end: ok.range.start } },
    { ...ok, events: [ok.events[0], ok.events[0]] },
    { ...ok, events: [timed("a", "2026-12-21T08:00:00.000Z", "2026-12-21T08:30:00.000Z", { allDay: true })] },
    { ...ok, events: [{ ...ok.events[0], description: "no" }] },
  ]) assert.equal(scheduleOf(bad), null);
  assert.equal(scheduleOf(null), null);
});

test("a schedule's all-day end is exclusive, timed events keep their zone and overlaps keep both", () => {
  const data = scheduleOf(schedule([
    timed("christmas", "2026-12-24", "2026-12-26", { allDay: true, readOnly: true, calendarId: "family" }),
    timed("a", "2026-12-21T08:00:00.000Z", "2026-12-21T09:00:00.000Z"),
    timed("b", "2026-12-21T08:30:00.000Z", "2026-12-21T09:30:00.000Z"),
  ]));
  const [week] = layoutCalendar(data.events, data.zone, data.range).weeks;
  assert.deepEqual(week.days.map(d => d.day), ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27"]);
  assert.deepEqual(week.bars.map(b => [b.event.subject, b.col, b.span]), [["christmas", 3, 2]]);
  assert.deepEqual(week.days[0].items.map(i => i.event.subject), ["a", "b"]);
  assert.equal(week.bars[0].event.identity.calendarId, "family");
});

test("a requested week keeps its empty days across a DST change and is widened only for an event outside it", () => {
  const dst = scheduleOf(schedule([timed("a", "2026-03-25T09:00:00.000Z", "2026-03-25T10:00:00.000Z")], {
    range: { start: "2026-03-22T23:00:00.000Z", end: "2026-03-29T22:00:00.000Z" },
  }));
  const [week] = layoutCalendar(dst.events, dst.zone, dst.range).weeks;
  assert.deepEqual([week.days[0].day, week.days.length, week.days.at(-1).day], ["2026-03-23", 7, "2026-03-29"]);
  const outside = scheduleOf(schedule([timed("a", "2026-12-21T08:00:00.000Z", "2026-12-21T09:00:00.000Z"), timed("z", "2026-12-29T08:00:00.000Z", "2026-12-29T09:00:00.000Z")]));
  const wider = layoutCalendar(outside.events, outside.zone, outside.range).weeks;
  assert.ok(wider.flatMap(w => w.days).some(d => d.day === "2026-12-29" && d.items.length === 1));
});

test("a full Monday to Sunday week shows all seven days, with the empty ones, from the schedule's own range alone", () => {
  const data = scheduleOf(schedule([timed("tue", "2026-12-22T09:00:00.000Z", "2026-12-22T10:00:00.000Z"), timed("sun", "2026-12-27T10:00:00.000Z", "2026-12-27T11:00:00.000Z")]));
  const weeks = layoutCalendar(data.events, data.zone, data.range).weeks;
  assert.equal(weeks.length, 1);
  assert.deepEqual(weeks[0].days.map(d => [d.day, d.items.length]), [["2026-12-21", 0], ["2026-12-22", 1], ["2026-12-23", 0], ["2026-12-24", 0], ["2026-12-25", 0], ["2026-12-26", 0], ["2026-12-27", 1]]);
});

test("a confirmed calendar change marks only the schedules it can touch as possibly out of date", () => {
  const week = { first: "2026-12-21", last: "2026-12-27" };
  const start = calendarSequence();
  assert.equal(changedSince(start, week), false);
  recordCalendarChange({ start: "2027-02-03T09:00", end: "2027-02-03T10:00" });
  assert.equal(changedSince(start, week), false);
  // A move out of the week counts through its old day; a new event inside it counts through its new one.
  recordCalendarChange({ start: "2027-02-03T09:00", end: "2027-02-03T10:00", original: { start: "2026-12-23T09:00", end: "2026-12-23T10:00" } });
  assert.equal(changedSince(start, week), true);
  const after = calendarSequence();
  assert.equal(changedSince(after, week), false);
  recordCalendarChange({ start: "2026-12-26", end: "2026-12-27" });
  assert.equal(changedSince(after, week), true);
  // A series edit has no known days, so every schedule shown before it may be out of date.
  const before = calendarSequence();
  recordCalendarChange({ start: "2027-06-01T09:00", end: "2027-06-01T10:00", editScope: "series" });
  assert.equal(changedSince(before, week), true);
});
