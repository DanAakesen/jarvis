import ICAL from 'ical.js';
import type { Appointment } from '../google/calendar-edit-routes.js';
import { CalendarError } from './credentials.js';
import {
  eventBlocks, instant, patchBlock, propertyLine, writeTime, zoneOf, type Changes, type Component, type Time,
} from './ics.js';

type Change = Appointment & { scope?: 'following' };

const limit = 20_000;
const frequencies = new Set(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']);
const unsupported = ['attendee', 'organizer', 'attach', 'exrule', 'duration', 'rdate'];
const unsafe = () => new CalendarError(400, 'Jarvis can’t save that change to this series safely. Edit it in Apple Calendar.');
const exceptional = () => new CalendarError(400, 'This series has changed or removed dates. Only its time, details and end can change here.');

const key = (value: Time) => value.toICALString();
const day = (value: Time) => key(value).slice(0, 8);
const clock = (value: Time) => key(value).slice(9, 15);
const timeOf = (part: Component, name: string) => part.getFirstPropertyValue(name) as Time;
const kindOf = (part: Component, name: string, value: Time) => value.isDate ? 'date' : zoneOf(part, name, value, 'floating');
const tzidOf = (kind: string) => ['date', 'UTC', 'floating'].includes(kind) ? undefined : kind;
const lasting = (start: Time, end: Time) => end.subtractDate(start).toSeconds();

function atClock(value: Time, source: Time) {
  const result = value.clone();
  if (!result.isDate) Object.assign(result, { hour: source.hour, minute: source.minute, second: source.second });
  return result;
}

function after(start: Time, from: Time, to: Time) {
  const result = start.clone();
  result.addDuration(to.subtractDate(from));
  return result;
}

function* instances(rule: string, start: Time) {
  const iterator = ICAL.Recur.fromString(rule).iterator(start.clone());
  for (let count = 0; count < limit; count++) {
    const next = iterator.next();
    if (!next) return;
    yield next.clone();
  }
  throw new CalendarError(400, 'This series is too long to change safely here.');
}

function take(rule: string, start: Time, from: number, length: number) {
  const result: Time[] = [];
  let index = 0;
  for (const value of instances(rule, start)) {
    if (index++ >= from) result.push(value);
    if (result.length === length) break;
  }
  return result;
}

export function repeats(text: string) {
  return new ICAL.Component(ICAL.parse(text)).getAllSubcomponents('vevent')
    .some((part) => ['rrule', 'rdate', 'recurrence-id'].some((name) => part.hasProperty(name)));
}

function analyse(text: string) {
  const root = new ICAL.Component(ICAL.parse(text));
  const parts = root.getAllSubcomponents('vevent');
  const masters = parts.filter((part) => !part.hasProperty('recurrence-id'));
  const master = masters[0];
  const uid = master?.getFirstPropertyValue('uid');
  if (root.name !== 'vcalendar' || root.hasProperty('method') || masters.length !== 1 || !master || !uid ||
      /RSCALE=/iu.test(text) || parts.some((part) => part.getAllSubcomponents().length > 0 ||
        part.getFirstPropertyValue('uid') !== uid || unsupported.some((name) => part.hasProperty(name)) ||
        ['dtstart', 'dtend'].some((name) => part.getAllProperties(name).length !== 1))) return;
  const rules = master.getAllProperties('rrule');
  const start = timeOf(master, 'dtstart');
  const end = timeOf(master, 'dtend');
  const kind = kindOf(master, 'dtstart', start);
  if (rules.length !== 1 || !frequencies.has((rules[0]!.getFirstValue() as InstanceType<typeof ICAL.Recur>).freq) ||
      kindOf(master, 'dtend', end) !== kind || key(end) <= key(start)) return;

  const exdates = new Set<string>();
  for (const property of master.getAllProperties('exdate')) {
    for (const value of property.getValues() as Time[]) {
      const zone = property.getParameter('tzid');
      const own = value.isDate ? 'date' : value.zone === ICAL.Timezone.utcTimezone ? 'UTC' : String(zone ?? 'floating');
      if (own !== kind) return;
      exdates.add(key(value));
    }
  }

  const blocks = new Map(eventBlocks(text).map((block) => {
    const id = new ICAL.Component(ICAL.parse(block.text)).getFirstPropertyValue('recurrence-id') as Time | null;
    return [id ? key(id) : '', block];
  }));
  if (blocks.size !== parts.length || eventBlocks(text).length !== parts.length) return;

  const overrides = new Map<string, Component>();
  for (const part of parts) {
    if (part === master) continue;
    const id = timeOf(part, 'recurrence-id');
    const from = timeOf(part, 'dtstart');
    const to = timeOf(part, 'dtend');
    if (part.getFirstProperty('recurrence-id')!.getParameter('range') || kindOf(part, 'recurrence-id', id) !== kind ||
        kindOf(part, 'dtstart', from) !== kindOf(part, 'dtend', to) || key(to) <= key(from) ||
        ['rrule', 'exdate'].some((name) => part.hasProperty(name)) || overrides.has(key(id)) || exdates.has(key(id))) return;
    overrides.set(key(id), part);
  }

  const source = blocks.get('')!.text.replace(/\r?\n[ \t]/gu, '');
  const rule = /^RRULE(?:;[^:\r\n]*)?:([^\r\n]*)/imu.exec(source)?.[1];
  if (!rule) return;
  // Every override must name a date the rule really produces, and the series must begin on its own rule.
  const wanted = new Set(overrides.keys());
  const latest = [...wanted].sort().at(-1) ?? '';
  let seen = 0;
  for (const next of instances(rule, start)) {
    if (!seen++ && key(next) !== key(start)) return;
    wanted.delete(key(next));
    if (!wanted.size || key(next) > latest) break;
  }
  if (!seen || wanted.size) return;
  return {
    text, blocks, master, overrides, exdates, rule, start, end, kind,
    event: new ICAL.Event(master, { strictExceptions: true }),
  };
}

export type Series = NonNullable<ReturnType<typeof analyse>>;

/** The recurring shapes Jarvis can change without losing anything. Everything else stays read-only. */
export function recurringSeries(text: string): Series | undefined {
  try { return analyse(text); } catch { return undefined; }
}

function occurrenceAt(series: Series, selected: string) {
  let index = 0;
  for (const rid of instances(series.rule, series.start)) {
    const value = key(rid);
    if (value === selected) {
      const override = series.overrides.get(selected);
      if (series.exdates.has(selected) || override?.getFirstPropertyValue('status') === 'CANCELLED') break;
      return {
        rid, index, override,
        start: override ? timeOf(override, 'dtstart') : rid,
        end: override ? timeOf(override, 'dtend') : series.event.getOccurrenceDetails(rid).endDate,
      };
    }
    if (value > selected) break;
    index++;
  }
  throw new CalendarError(404, 'iCloud event not found.');
}

const clean = (value: string) => value.replace(/\r\n?/gu, '\n');
const current = (part: Component, name: string) =>
  String(part.getFirstPropertyValue(name) ?? (name === 'transp' ? 'OPAQUE' : ''));

// Only what differs from the event the owner was looking at is an edit.
function fieldEdits(input: Change, shown: Component) {
  const edits = new Map<string, string>();
  if (input.subject !== (current(shown, 'summary') || '(No title)')) edits.set('summary', clean(input.subject.trim()));
  for (const name of ['description', 'location'] as const) {
    const value = input[name];
    if (value !== undefined && clean(value) !== current(shown, name)) edits.set(name, clean(value));
  }
  const transparency = input.transparency === 'free' ? 'TRANSPARENT' : 'OPAQUE';
  if (input.transparency !== undefined && transparency !== current(shown, 'transp')) edits.set('transp', transparency);
  return edits;
}

// A changed date keeps its own wording unless it still carried the series value.
const inherited = (edits: Map<string, string>, part: Component, master: Component) =>
  new Map([...edits].filter(([name]) => current(part, name) === current(master, name)));

function editLines(edits: Map<string, string>): Changes {
  const changes: Changes = new Map();
  for (const [name, value] of edits) {
    changes.set(name, propertyLine(name, value));
    if (name === 'location') changes.set('x-apple-structured-location', '');
  }
  return changes;
}

const stamps = (now: Date) => ['dtstamp', 'last-modified']
  .map((name) => [name, propertyLine(name, ICAL.Time.fromJSDate(now, true))] as const);
const timeLines = (start: Time, end: Time, tzid?: string) =>
  [['dtstart', propertyLine('dtstart', start, tzid)], ['dtend', propertyLine('dtend', end, tzid)]] as const;
const ruleLine = (rule: string) => rule ? ICAL.helpers.foldline(`RRULE:${rule}`) : '';

function moved(input: Change, part: Component, start: Time, end: Time, timeZone: string) {
  if (input.allDay !== start.isDate) return true;
  if (input.allDay) return input.start !== start.toString() || input.end !== end.toString();
  const at = (name: string, value: Time) => +instant(value, zoneOf(part, name, value, timeZone), 'earlier');
  return at('dtstart', start) !== Date.parse(input.start) || at('dtend', end) !== Date.parse(input.end);
}

function newTimes(input: Change, part: Component, previous: Time, timeZone: string) {
  const zone = previous.isDate ? 'UTC' : zoneOf(part, 'dtstart', previous, timeZone);
  return {
    start: writeTime(input.start, input.allDay, zone, previous),
    end: writeTime(input.end, input.allDay, zone, previous),
  };
}

function exdateLines(series: Series, transform: (value: Time) => Time, keep: (value: string) => boolean = () => true) {
  return series.master.getAllProperties('exdate').flatMap((property) => {
    const values = (property.getValues() as Time[]).filter((value) => keep(key(value))).map(transform);
    if (!values.length) return [];
    const next = new ICAL.Property('exdate');
    next.setValues(values);
    const tzid = property.getParameter('tzid');
    if (tzid && !values[0]!.isDate) next.setParameter('tzid', tzid);
    return [ICAL.helpers.foldline(next.toICALString())];
  });
}

const canonical = (rule: string) => rule.toUpperCase().split(';')
  .filter((part) => part && part !== 'INTERVAL=1' && part !== 'WKST=MO').sort().join(';');
const skeleton = (rule: string) => canonical(rule).split(';').filter((part) => !/^(?:COUNT|UNTIL)=/u.test(part)).join(';');
const withEnd = (rule: string, end: string) =>
  [...rule.split(';').filter((part) => !/^(?:COUNT|UNTIL)=/iu.test(part)), end].join(';');

function untilValue(value: Time, kind: string) {
  if (kind === 'date' || kind === 'floating') return key(value);
  return instant(value, kind, 'earlier').toISOString().replace(/[-:]|\.\d{3}/gu, '');
}

// Keep the same number of dates when a time-bounded series moves to another time of day.
function retimedRule(series: Series, source: Time) {
  if (!/(?:^|;)UNTIL=/iu.test(series.rule)) return series.rule;
  let last = series.start;
  for (const value of instances(series.rule, series.start)) last = value;
  return withEnd(series.rule, `UNTIL=${untilValue(atClock(last, source), series.kind)}`);
}

/** `undefined` keeps the current rule; an empty string stops the repeat. */
function clientRule(lines: string[] | undefined, series: Series) {
  if (lines === undefined) return undefined;
  if (!lines.length) return '';
  const refused = () => new CalendarError(400, 'Jarvis can’t use that repeat rule in iCloud.');
  const rules = lines.filter((line) => line.startsWith('RRULE:'));
  const dates = lines.filter((line) => !line.startsWith('RRULE:'));
  if (rules.length !== 1 || dates.some((line) => !line.startsWith('EXDATE') ||
      !line.slice(line.indexOf(':') + 1).split(',').every((value) => series.exdates.has(value)))) throw refused();
  const rule = rules[0]!.slice(6);
  const until = /(?:^|;)UNTIL=([^;]*)/u.exec(rule)?.[1];
  const shape = series.kind === 'date' ? /^\d{8}$/u : series.kind === 'floating' ? /^\d{8}T\d{6}$/u : /^\d{8}T\d{6}Z$/u;
  if (!/^[A-Z0-9=;,+-]+$/u.test(rule) || (until !== undefined && !shape.test(until))) throw refused();
  let frequency: string;
  try { frequency = ICAL.Recur.fromString(rule).freq; } catch { throw refused(); }
  if (!frequencies.has(frequency)) throw refused();
  return canonical(rule) === canonical(series.rule) ? undefined : rule;
}

// An unmoved, unresized changed date keeps following the series time.
function follows(series: Series, part: Component) {
  const from = timeOf(part, 'dtstart');
  return kindOf(part, 'dtstart', from) === series.kind && key(from) === key(timeOf(part, 'recurrence-id')) &&
    lasting(from, timeOf(part, 'dtend')) === lasting(series.start, series.end);
}

function assemble(series: Series, replaced: Map<string, string>, added: string[] = []) {
  let output = '';
  let at = 0;
  for (const [id, block] of series.blocks) {
    output += series.text.slice(at, block.start) + (replaced.get(id) ?? block.text) + (id ? '' : added.join(''));
    at = block.end;
  }
  return output + series.text.slice(at);
}

function verified(text: string, repeating = true) {
  if (repeating ? !recurringSeries(text) : repeats(text)) throw unsafe();
  return text;
}

// Read the result back with its own time zones: a new time of day must not gain or lose dates.
function keepsDates(text: string, expected: Time[]) {
  const made = recurringSeries(text)!;
  if (take(made.rule, made.start, 0, 50).map(key).join() !== expected.map(key).join()) throw unsafe();
}

// Equal recurrence IDs do not prove equal elapsed time. Resolve the wall clock with the
// offsets on either side of a transition. A gap has no match and a fold has two.
function checkIntervals(text: string, timeZone: string) {
  const series = recurringSeries(text)!;
  if (series.kind === 'date' || series.kind === 'UTC') return;
  const zone = series.kind === 'floating' ? timeZone : series.kind;
  const format = new Intl.DateTimeFormat('sv-SE', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const wall = (utc: number) => Date.parse(format.format(utc).replace(' ', 'T') + 'Z');
  const resolve = (value: Time) => {
    const local = Date.parse(value.toString() + 'Z');
    const before = local - 86_400_000;
    const after = local + 86_400_000;
    const first = local - (wall(before) - before);
    const last = local - (wall(after) - after);
    const early = wall(first) === local;
    const late = first !== last && wall(last) === local;
    if (early === late) throw unsafe();
    return early ? first : last;
  };
  const expected = resolve(series.end) - resolve(series.start);
  if (expected <= 0) throw unsafe();
  const bounded = /(?:^|;)(?:COUNT|UNTIL)=/iu.test(series.rule);
  for (const rid of instances(series.rule, series.start)) {
    // Open repeats have no final date. Check five full years of seasonal transitions.
    if (!bounded && rid.year > series.start.year + 5) break;
    if (series.exdates.has(key(rid))) continue;
    const override = series.overrides.get(key(rid));
    if (override && (override.getFirstPropertyValue('status') === 'CANCELLED' || !follows(series, override))) continue;
    const end = after(rid, series.start, series.end);
    if (resolve(end) - resolve(rid) !== expected) throw unsafe();
  }
}

function startsOn(rule: string, start: Time) {
  if (rule && key(take(rule, start, 0, 1)[0] ?? start) !== key(start)) {
    throw new CalendarError(400, 'That date doesn’t match the repeat rule. Change the repeat days too.');
  }
}

export function editOccurrence(series: Series, selected: string, input: Change, now: Date, timeZone: string) {
  if (input.recurrence !== undefined) {
    throw new CalendarError(400, 'Change repeat rules for this and following, or the entire series.');
  }
  const at = occurrenceAt(series, selected);
  const shown = at.override ?? series.master;
  const edits = fieldEdits(input, shown);
  const retimed = moved(input, shown, at.start, at.end, timeZone);
  if (!edits.size && !retimed) return series.text;
  const changes: Changes = new Map([...editLines(edits), ...stamps(now)]);
  if (retimed) {
    const next = newTimes(input, shown, at.start, timeZone);
    for (const [name, line] of timeLines(next.start, next.end, tzidOf(kindOf(shown, 'dtstart', at.start)))) {
      changes.set(name, line);
    }
  }
  if (at.override) {
    return verified(assemble(series, new Map([[selected, patchBlock(series.blocks.get(selected)!.text, changes)]])));
  }
  const tzid = tzidOf(series.kind);
  const occurrence = patchBlock(series.blocks.get('')!.text, new Map([
    ['rrule', ''], ['exdate', ''], ['x-jarvis-split', ''], ['recurrence-id', propertyLine('recurrence-id', at.rid, tzid)],
    ...timeLines(at.start, at.end, tzid),
  ]));
  return verified(assemble(series, new Map(), [patchBlock(occurrence, changes)]));
}

/** Changes every date. `selected` is the date the owner was looking at when it is not the series master. */
export function editSeries(series: Series, input: Change, now: Date, timeZone: string, selected?: string) {
  const at = selected === undefined ? undefined : occurrenceAt(series, selected);
  const shown = at?.override ?? series.master;
  const edits = fieldEdits(input, shown);
  const requested = clientRule(input.recurrence, series);
  const retimed = moved(input, shown, at?.start ?? series.start, at?.end ?? series.end, timeZone);
  if (!edits.size && !retimed && requested === undefined) return series.text;
  if (retimed && input.allDay !== series.start.isDate) {
    throw new CalendarError(400, 'Switch all-day for a single date, not the whole series.');
  }
  const next = retimed ? newTimes(input, series.master, series.start, timeZone) : series;
  const exceptions = series.overrides.size + series.exdates.size > 0;
  const sameDay = day(next.start) === day(series.start);
  if (exceptions && (!sameDay || (requested !== undefined && (!requested || skeleton(requested) !== skeleton(series.rule))))) {
    throw exceptional();
  }
  const newClock = sameDay && clock(next.start) !== clock(series.start);
  const rule = requested ?? (newClock ? retimedRule(series, next.start) : series.rule);
  if (!sameDay || requested) startsOn(rule, next.start);
  const tzid = tzidOf(series.kind);

  const changes: Changes = new Map([...editLines(edits), ...stamps(now)]);
  if (retimed) for (const [name, line] of timeLines(next.start, next.end, tzid)) changes.set(name, line);
  if (rule !== series.rule) changes.set('rrule', ruleLine(rule));
  if (newClock && series.exdates.size) changes.set('exdate', exdateLines(series, (value) => atClock(value, next.start)));

  const replaced = new Map([['', patchBlock(series.blocks.get('')!.text, changes)]]);
  for (const [id, part] of series.overrides) {
    const own = id === selected;
    const override = editLines(own ? edits : inherited(edits, part, series.master));
    if (newClock) {
      override.set('recurrence-id', propertyLine('recurrence-id', atClock(timeOf(part, 'recurrence-id'), next.start), tzid));
    }
    if (retimed && (own || follows(series, part))) {
      const start = own ? next.start : atClock(timeOf(part, 'dtstart'), next.start);
      for (const [name, line] of timeLines(start, own ? next.end : after(start, next.start, next.end), tzid)) {
        override.set(name, line);
      }
    }
    if (!override.size) continue;
    for (const [name, line] of stamps(now)) override.set(name, line);
    replaced.set(id, patchBlock(series.blocks.get(id)!.text, override));
  }
  const result = verified(assemble(series, replaced), rule !== '');
  if (rule && (retimed || requested !== undefined)) checkIntervals(result, timeZone);
  if (newClock && requested === undefined) {
    keepsDates(result, take(series.rule, series.start, 0, 50).map((value) => atClock(value, next.start)));
  }
  return result;
}

/**
 * "This and following": end the old series before the selected date and continue as a new one.
 * Returns only `text` when nothing needs splitting.
 */
export function splitSeries(series: Series, selected: string, input: Change, now: Date, timeZone: string, uid: string):
{ text: string; next?: undefined } | { text: string; next: string } {
  const at = occurrenceAt(series, selected);
  if (!at.index) return { text: editSeries(series, input, now, timeZone, selected) };
  const shown = at.override ?? series.master;
  const edits = fieldEdits(input, shown);
  const requested = clientRule(input.recurrence, series);
  const retimed = moved(input, shown, at.start, at.end, timeZone);
  if (!edits.size && !retimed && requested === undefined) return { text: series.text };
  if (retimed && input.allDay !== series.start.isDate) {
    throw new CalendarError(400, 'Switch all-day for a single date, not this and following.');
  }
  const next = retimed ? newTimes(input, series.master, at.rid, timeZone)
    : { start: at.rid, end: after(at.rid, series.start, series.end) };
  const laterDates = [...series.exdates].filter((value) => value > selected);
  const laterOverrides = [...series.overrides.keys()].filter((value) => value > selected);
  const sameDay = day(next.start) === day(at.rid);
  if ((laterDates.length || laterOverrides.length) &&
      (!sameDay || (requested !== undefined && (!requested || skeleton(requested) !== skeleton(series.rule))))) {
    throw exceptional();
  }
  const newClock = sameDay && clock(next.start) !== clock(at.rid);
  const shift = (value: Time) => newClock ? atClock(value, next.start) : value;
  const count = /(?:^|;)COUNT=(\d+)/iu.exec(series.rule)?.[1];
  // An interval-only change echoes the master's total. The new resource contains
  // just the suffix, so dates retained on the original already consume that count.
  const sameCount = count && (requested === undefined || /(?:^|;)COUNT=(\d+)/iu.exec(requested)?.[1] === count);
  const rule = sameCount ? withEnd(requested ?? series.rule, `COUNT=${Number(count) - at.index}`)
    : requested ?? (newClock ? retimedRule(series, next.start) : series.rule);
  if (!sameDay || requested) startsOn(rule, next.start);
  const tzid = tzidOf(series.kind);

  const until = at.rid.clone();
  if (series.kind === 'date') until.adjust(-1, 0, 0, 0);
  else until.adjust(0, 0, 0, -1);
  const earlier = new Map<string, string>([['', patchBlock(series.blocks.get('')!.text, new Map<string, string | string[]>([
    ['rrule', ruleLine(withEnd(series.rule, `UNTIL=${untilValue(until, series.kind)}`))],
    ['exdate', exdateLines(series, (value) => value, (value) => value < selected)],
    ...stamps(now),
  ]))]]);
  for (const id of [selected, ...laterOverrides]) if (series.overrides.has(id)) earlier.set(id, '');
  const previous = verified(assemble(series, earlier));
  // A zone without its VTIMEZONE compares UNTIL loosely, so prove the cut before anything is written.
  const kept = recurringSeries(previous)!;
  const remaining = [...instances(kept.rule, kept.start)];
  if (remaining.length !== at.index || key(remaining.at(-1)!) >= selected) throw unsafe();

  const identity = [['uid', propertyLine('uid', uid)], ...stamps(now)] as const;
  const removed = new Map([...series.blocks.keys()].map((id) => [id, '']));
  if (!rule) {
    const times = retimed ? next : at.override ? undefined : at;
    const single = patchBlock(series.blocks.get(at.override ? selected : '')!.text, new Map<string, string | string[]>([
      ...editLines(edits), ...identity, ['recurrence-id', ''], ['rrule', ''], ['exdate', ''],
      ...(times ? timeLines(times.start, times.end, tzid) : []),
    ]));
    return { text: previous, next: verified(assemble(series, removed.set('', single)), false) };
  }

  removed.set('', patchBlock(series.blocks.get('')!.text, new Map<string, string | string[]>([
    ...editLines(edits), ...identity, ...timeLines(next.start, next.end, tzid), ['rrule', ruleLine(rule)],
    ['exdate', exdateLines(series, shift, (value) => value > selected)],
  ])));
  const overrides = (at.override ? [selected, ...laterOverrides] : laterOverrides).map((id) => {
    const part = series.overrides.get(id)!;
    const own = id === selected;
    const changes: Changes = new Map([...editLines(own ? edits : inherited(edits, part, series.master)), ...identity]);
    if (own || newClock) {
      const moment = own ? next.start : atClock(timeOf(part, 'recurrence-id'), next.start);
      changes.set('recurrence-id', propertyLine('recurrence-id', moment, tzid));
    }
    if (retimed && (own || follows(series, part))) {
      const start = own ? next.start : shift(timeOf(part, 'dtstart'));
      for (const [name, line] of timeLines(start, own ? next.end : after(start, next.start, next.end), tzid)) {
        changes.set(name, line);
      }
    }
    return patchBlock(series.blocks.get(id)!.text, changes);
  });
  const following = verified(assemble(series, removed, overrides));
  checkIntervals(following, timeZone);
  if (requested === undefined && sameDay) {
    keepsDates(following, take(series.rule, series.start, at.index, 50).map(shift));
  }
  return { text: previous, next: following };
}
