import { describe, expect, it } from 'vitest';
import { calendarReadout, freeSlotsReadout, nextEventReadout, type CalendarReadScope } from './calendar-readout.js';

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

  it('shows six events and marks the rest as not listed', () => {
    const events = Array.from({ length: 8 }, (_, index) => timed(`Item ${index}`, '2026-12-20T09:00:00Z', '2026-12-20T09:30:00Z'));
    const text = calendarReadout(read(events), sunday)!;
    expect(text).toContain('You have 8 events');
    expect(text).toContain('Item 5.');
    expect(text).not.toContain('Item 6');
    expect(text).not.toContain('Item 7');
    expect(text).toContain('That is only the first 6; 2 more are not listed.');
    expect(calendarReadout(read(events.slice(0, 7)), sunday)).toContain('That is only the first 6; 1 more is not listed.');
    expect(calendarReadout(read(events.slice(0, 6)), sunday)).not.toContain('not listed');
  });

  it('keeps the not-listed notice and the cut-off notice apart, and invents nothing about the unlisted events', () => {
    const events = Array.from({ length: 7 }, (_, index) => ({
      ...timed(`Item ${index}`, '2026-12-20T09:00:00Z', '2026-12-20T09:30:00Z'), location: `Room ${index}`, attendees: ['someone@example.test'],
    }));
    const text = calendarReadout(read(events, { truncated: true }), sunday)!;
    expect(text).toContain('You have 7 events today');
    expect(text).toContain('That is only the first 6; 1 more is not listed.');
    expect(text).toContain('The list was cut off at 7 events, so there may be more.');
    expect(text).not.toMatch(/Room|example\.test|Item 6/u);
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

  it('keeps the start date of an event that began on an earlier day when the read covers one day', () => {
    const text = calendarReadout(read([
      { subject: 'Conference', start: '2026-12-19', end: '2026-12-22', allDay: true },
      timed('Night shift', '2026-12-19T21:00:00Z', '2026-12-20T05:00:00Z'),
      timed('Standup', '2026-12-20T08:30:00Z', '2026-12-20T09:00:00Z'),
    ]), sunday);
    expect(text).toBe([
      'You have 3 events today, Sunday 20 December.',
      'Saturday 19 December, all day to Monday 21 December, Conference.',
      'Saturday 19 December, 22:00 to Sunday 20 December 06:00, Night shift.',
      '09:30 to 10:00, Standup.',
    ].join(' '));
    expect(calendarReadout(read([{ subject: 'Konference', start: '2026-12-19', end: '2026-12-22', allDay: true }]), sunday, 'da'))
      .toContain('Lørdag den 19. december, hele dagen til mandag den 21. december, Konference.');
  });

  it('does not double the full stop after a title that already ends a sentence, and keeps the title as written', () => {
    const text = calendarReadout(read([
      timed('Retro?', '2026-12-20T09:00:00Z', '2026-12-20T09:30:00Z'),
      timed('Q4 plan.', '2026-12-20T10:00:00Z', '2026-12-20T10:30:00Z'),
      timed(`${'x'.repeat(70)}`, '2026-12-20T11:00:00Z', '2026-12-20T11:30:00Z'),
      timed('Lunch', '2026-12-20T12:00:00Z', '2026-12-20T12:30:00Z'),
    ]), sunday)!;
    expect(text).toContain('10:00 to 10:30, Retro?');
    expect(text).toContain(' 10:00 to 10:30, Retro? 11:00 to 11:30, Q4 plan. ');
    expect(text).toContain(`12:00 to 12:30, ${'x'.repeat(59)}… 13:00 to 13:30, Lunch.`);
    expect(text).not.toMatch(/\?\.|\.\.|…\./u);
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

  describe('in Danish', () => {
    const danish = (result: unknown, scope: CalendarReadScope = sunday) => calendarReadout(result, scope, 'da');

    it('says empty, filtered and unreadable days in Danish and never calls an unreadable calendar clear', () => {
      expect(danish(read([]))).toBe('Der er ikke noget i din kalender i dag, søndag den 20. december.');
      expect(danish(read([]), { ...sunday, today: false })).toBe('Der er ikke noget i din kalender på søndag den 20. december.');
      expect(danish(read([]), { ...sunday, today: false, filtered: true }))
        .toBe('Der er ikke noget i din kalender på søndag den 20. december, som matcher den søgning.');
      const unreadable = danish(read([], { partial: true }))!;
      expect(unreadable).toContain('Jeg kunne ikke læse alle dine kalendere');
      expect(unreadable).not.toMatch(/Der er ikke noget i din kalender|fri/u);
    });

    it('reads events, all-day entries and untitled ones in Danish and flags what may be missing', () => {
      expect(danish(read([
        timed('Standup', '2026-12-20T08:30:00Z', '2026-12-20T09:00:00Z'),
        { subject: 'Ferie', start: '2026-12-20', end: '2026-12-21', allDay: true },
        timed(undefined, '2026-12-20T11:00:00Z', '2026-12-20T12:00:00Z'),
      ], { truncated: true, partial: true }))).toBe([
        'Du har 3 aftaler i dag, søndag den 20. december.',
        '09:30 til 10:00, Standup.',
        'Hele dagen, Ferie.',
        '12:00 til 13:00, uden titel.',
        'Listen blev afkortet ved 3 aftaler, så der kan være flere.',
        'Nogle kalendere kunne ikke læses, så det kan være ufuldstændigt.',
      ].join(' '));
      expect(danish(read([timed('Tandlæge', '2026-12-20T13:00:00Z', '2026-12-20T14:00:00Z')]), { ...sunday, today: false, filtered: true }))
        .toBe('Din kalender på søndag den 20. december har én aftale, som matcher den søgning. 14:00 til 15:00, Tandlæge.');
    });

    it('labels a range in Danish', () => {
      expect(danish(read([{ subject: 'Rejse', start: '2026-12-21', end: '2026-12-24', allDay: true }]),
        { start: new Date('2026-12-20T23:00:00Z'), end: new Date('2026-12-23T23:00:00Z'), timeZone }))
        .toBe('Du har én aftale fra mandag den 21. december til onsdag den 23. december. Mandag den 21. december, hele dagen til onsdag den 23. december, Rejse.');
    });

    it('marks more than six appointments as incomplete in Danish without naming the rest', () => {
      const events = Array.from({ length: 9 }, (_, index) => timed(`Punkt ${index}`, '2026-12-20T09:00:00Z', '2026-12-20T09:30:00Z'));
      const text = danish(read(events))!;
      expect(text).toContain('Du har 9 aftaler');
      expect(text).toContain('Det er kun de første 6; der er 3 flere, som ikke er nævnt.');
      expect(text).toContain('Punkt 5.');
      expect(text).not.toContain('Punkt 6');
      expect(danish(read(events.slice(0, 7)))).toContain('der er én mere, som ikke er nævnt');
    });

    it('falls back to English for a language it has no words for', () => {
      expect(calendarReadout(read([]), sunday, 'fr' as never)).toBe(calendarReadout(read([]), sunday, 'en'));
      expect(calendarReadout(read([]), sunday)).toBe('There is nothing in your calendar today, Sunday 20 December.');
    });
  });
});

describe('next event and free time readouts', () => {
  const next = (event: unknown, extra: Record<string, unknown> = {}) => ({ timeZone, event, truncated: false, ...extra });
  const standup = timed('Standup', '2026-12-21T08:30:00Z', '2026-12-21T09:00:00Z');
  const window: CalendarReadScope = { start: new Date('2026-12-21T08:00:00Z'), end: new Date('2026-12-21T16:00:00Z'), timeZone };
  const slots = (...pairs: [string, string][]) => ({
    timeZone, durationMinutes: 30, truncated: false, slots: pairs.map(([start, end]) => ({ start, end })),
  });

  it('names the next event with its day, in both languages', () => {
    expect(nextEventReadout(next(standup), timeZone)).toBe('Your next event is Monday 21 December, 09:30 to 10:00, Standup.');
    expect(nextEventReadout(next(standup), timeZone, 'da')).toBe('Din næste aftale er mandag den 21. december, 09:30 til 10:00, Standup.');
    expect(nextEventReadout(next({ subject: 'Ferie', start: '2026-12-24', end: '2026-12-25', allDay: true }), timeZone))
      .toBe('Your next event is Thursday 24 December, all day, Ferie.');
  });

  it('says nothing is coming only when the whole search was read, and says it could not tell when it stopped early', () => {
    expect(nextEventReadout(next(null), timeZone)).toBe('There is nothing in your calendar in the next 60 days.');
    expect(nextEventReadout(next(null), timeZone, 'da')).toBe('Der er ikke noget i din kalender de næste 60 dage.');
    for (const language of ['en', 'da'] as const) {
      const cut = nextEventReadout(next(null, { truncated: true }), timeZone, language)!;
      expect(cut).not.toBe(nextEventReadout(next(null), timeZone, language));
      expect(cut).toMatch(language === 'en' ? /can't say whether/u : /kan ikke sige/u);
    }
  });

  it.each([
    ['not a record', 'text'],
    ['no event field', { timeZone }],
    ['another time zone', { timeZone: 'UTC', event: null }],
    ['an event without times', { timeZone, event: { subject: 'x', allDay: false } }],
  ])('gives no next-event words for %s', (_name, result) => {
    expect(nextEventReadout(result, timeZone)).toBeUndefined();
  });

  it('never calls the next event certain, or none coming, when a calendar could not be read', () => {
    expect(nextEventReadout(next(standup, { partial: true }), timeZone)).toBe(
      'The next event I found is Monday 21 December, 09:30 to 10:00, Standup. Some calendars could not be read, so there may be an earlier one.',
    );
    expect(nextEventReadout(next(standup, { partial: true }), timeZone, 'da')).toBe(
      'Den næste aftale, jeg fandt, er mandag den 21. december, 09:30 til 10:00, Standup. Nogle kalendere kunne ikke læses, så der kan være en tidligere.',
    );
    for (const language of ['en', 'da'] as const) {
      const none = nextEventReadout(next(null, { partial: true }), timeZone, language)!;
      expect(none).toBe(nextEventReadout(next(null, { truncated: true }), timeZone, language));
      expect(none).not.toBe(nextEventReadout(next(null), timeZone, language));
    }
    expect(nextEventReadout(next({ ...standup, subject: 'Lunch?' }, { partial: true }), timeZone))
      .toContain('Lunch? Some calendars could not be read');
    expect(nextEventReadout(next({ ...standup, subject: 'Lunch?' }), timeZone)).toBe('Your next event is Monday 21 December, 09:30 to 10:00, Lunch?');
  });

  it('lists the open stretches in the owner time zone, in both languages', () => {
    const open = slots(['2026-12-21T08:00:00Z', '2026-12-21T08:30:00Z'], ['2026-12-21T09:00:00Z', '2026-12-21T16:00:00Z']);
    expect(freeSlotsReadout(open, window)).toBe(
      'You have 2 open stretches of at least 30 minutes on Monday 21 December between 09:00 and 17:00. 09:00 to 09:30. 10:00 to 17:00.',
    );
    expect(freeSlotsReadout(open, window, 'da')).toBe(
      'Du har 2 ledige tidsrum på mindst 30 minutter på mandag den 21. december mellem 09:00 og 17:00. 09:00 til 09:30. 10:00 til 17:00.',
    );
  });

  it('says plainly when nothing is open, and lists no more than it can name', () => {
    expect(freeSlotsReadout(slots(), window)).toBe('You have no open stretch of 30 minutes on Monday 21 December between 09:00 and 17:00.');
    expect(freeSlotsReadout(slots(), window, 'da')).toBe('Du har ikke et ledigt tidsrum på 30 minutter på mandag den 21. december mellem 09:00 og 17:00.');
    const many = slots(...Array.from({ length: 8 }, (_, index): [string, string] => [`2026-12-21T${String(8 + index).padStart(2, '0')}:00:00Z`, `2026-12-21T${String(8 + index).padStart(2, '0')}:30:00Z`]));
    const text = freeSlotsReadout(many, window)!;
    expect(text).toContain('You have 8 open stretches');
    expect(text).toContain('That is only the first 6; 2 more are not listed.');
    expect(text).not.toContain('15:00');
  });

  it.each([
    ['not a record', 'text'],
    ['a result cut short', { ...slots(['2026-12-21T08:00:00Z', '2026-12-21T09:00:00Z']), truncated: true }],
    ['no length', { timeZone, slots: [], truncated: false }],
    ['a slot that ends before it starts', slots(['2026-12-21T09:00:00Z', '2026-12-21T08:00:00Z'])],
    ['another time zone', { ...slots(), timeZone: 'UTC' }],
  ])('gives no free-time words for %s', (_name, result) => {
    expect(freeSlotsReadout(result, window)).toBeUndefined();
  });
});
