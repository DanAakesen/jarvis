import { describe, expect, it } from 'vitest';
import { calendarReadout, type CalendarReadScope } from './calendar-readout.js';

const timeZone = 'Europe/Copenhagen';
const sunday: CalendarReadScope = {
  start: new Date('2026-12-19T23:00:00Z'), end: new Date('2026-12-20T23:00:00Z'), timeZone, today: true,
};
const timed = (subject: unknown, start: string, end: string) => ({ subject, start, end, allDay: false });
const read = (events: unknown[], extra: Record<string, unknown> = {}) => ({ timeZone, events, truncated: false, ...extra });

describe('calendar readout', () => {
  it('says a complete empty day is empty', () => {
    expect(calendarReadout(read([]), sunday)).toBe('There is nothing in your calendar today, Sunday 20 December.');
    expect(calendarReadout(read([]), { ...sunday, today: false })).toBe('There is nothing in your calendar on Sunday 20 December.');
  });

  it('never calls an unreadable calendar clear', () => {
    const empty = calendarReadout(read([], { partial: true }), sunday)!;
    expect(empty).toContain("I couldn't read all of your calendars");
    expect(empty).not.toMatch(/nothing in your calendar|clear|free/u);
    const filtered = calendarReadout(read([]), { ...sunday, today: false, filtered: true });
    expect(filtered).toBe('Nothing in your calendar on Sunday 20 December matches that search.');
  });

  it('reads the day in the owner time zone and flags what may be missing', () => {
    const text = calendarReadout(read([
      timed('Standup', '2026-12-20T08:30:00Z', '2026-12-20T09:00:00Z'),
      { subject: 'Holiday', start: '2026-12-20', end: '2026-12-21', allDay: true },
    ], { truncated: true, partial: true }), sunday);
    expect(text).toBe([
      'You have 2 events today, Sunday 20 December.',
      '09:30 to 10:00, Standup.',
      'All day, Holiday.',
      'The list was cut off at 2 events, so there may be more.',
      'Some calendars could not be read, so this may be incomplete.',
    ].join(' '));
  });

  it('shows six events and counts the rest', () => {
    const events = Array.from({ length: 8 }, (_, index) => timed(`Item ${index}`, '2026-12-20T09:00:00Z', '2026-12-20T09:30:00Z'));
    const text = calendarReadout(read(events), sunday)!;
    expect(text).toContain('You have 8 events');
    expect(text).toContain('Item 5.');
    expect(text).not.toContain('Item 6');
    expect(text).toContain('And 2 more.');
  });

  it('labels a range and each event with its day', () => {
    const text = calendarReadout(read([
      { subject: 'Trip', start: '2026-12-21', end: '2026-12-24', allDay: true },
      timed('Late call', '2026-12-21T22:30:00Z', '2026-12-21T23:30:00Z'),
    ]), { start: new Date('2026-12-20T23:00:00Z'), end: new Date('2026-12-23T23:00:00Z'), timeZone });
    expect(text).toBe([
      'You have 2 events from Monday 21 December to Wednesday 23 December.',
      'Monday 21 December, all day to Wednesday 23 December, Trip.',
      'Monday 21 December, 23:30 to Tuesday 22 December 00:30, Late call.',
    ].join(' '));
  });

  it('says how a search narrowed the answer', () => {
    const text = calendarReadout(read([timed('Dentist', '2026-12-20T13:00:00Z', '2026-12-20T14:00:00Z')]), { ...sunday, today: false, filtered: true });
    expect(text).toBe('Your calendar on Sunday 20 December has one event that matches that search. 14:00 to 15:00, Dentist.');
  });

  it('keeps event titles to plain short text', () => {
    const noisy = `  <b>Board\u0000 meeting</b>\n\u202e${'x'.repeat(100)}`;
    const text = calendarReadout(read([timed(noisy, '2026-12-20T09:00:00Z', '2026-12-20T10:00:00Z'), timed(undefined, '2026-12-20T11:00:00Z', '2026-12-20T12:00:00Z')]), sunday)!;
    expect(text).not.toMatch(/[<>\n]/u);
    expect(text).not.toContain('\u0000');
    expect(text).not.toContain('\u202e');
    expect(text).toContain('b Board meeting /b xxx');
    expect(text).toContain('…');
    expect(text).toContain('12:00 to 13:00, no title.');
  });

  it.each([
    ['not a record', 'text'],
    ['no events', { timeZone }],
    ['events not a list', { timeZone, events: {} }],
    ['an event without times', { timeZone, events: [{ subject: 'x', allDay: false }] }],
    ['a bad all-day date', { timeZone, events: [{ subject: 'x', start: 'soon', end: 'later', allDay: true }] }],
    ['another time zone', { timeZone: 'UTC', events: [] }],
    ['too many events', { timeZone, events: Array.from({ length: 101 }, () => timed('x', '2026-12-20T09:00:00Z', '2026-12-20T10:00:00Z')) }],
  ])('gives nothing for %s', (_name, result) => {
    expect(calendarReadout(result, sunday)).toBeUndefined();
  });

  it('gives nothing for an invalid scope', () => {
    expect(calendarReadout(read([]), { ...sunday, end: sunday.start })).toBeUndefined();
    expect(calendarReadout(read([]), { ...sunday, start: new Date(Number.NaN) })).toBeUndefined();
  });
});
