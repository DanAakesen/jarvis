import { createHash } from 'node:crypto';
import { GoogleApiError, type GoogleApiClient } from '../google/api-client.js';
import { calendarIdPattern } from '../google/calendar-series.js';
import { markdownToPlainText, shortenAtWord } from '../push/notification-text.js';
import { shouldRedact } from '../vault/index.js';
import type {
  CalendarEventAlertDetails,
  CalendarEventAlertStore,
  NewCalendarEventAlert,
  OwnerReminderSchedule,
} from './owner-reminder-store.js';
import { calendarEventAlertLimit } from './owner-reminder-store.js';
import type { FindingInput } from './store.js';
import { copenhagenDateStart, dayKey, localTimeLabel } from './time.js';

/**
 * Event alerts (#2413): Jarvis sends the alert before a calendar event itself, at the event's own reminder times, through
 * the owner reminder schedule and its APNs outbox. The planner turns the switched-on calendars into one schedule row per
 * occurrence and fire time; the reminder ticker reads the event again just before it sends.
 */

/** How far ahead an alert is planned. The planner runs every 15 minutes, so a day keeps every alert planned in time. */
export const EVENT_ALERT_PLAN_AHEAD_MS = 26 * 60 * 60_000;
/** How far ahead events are read, so a reminder up to a week before its event is seen. */
export const EVENT_ALERT_READ_AHEAD_MS = 8 * 24 * 60 * 60_000;
export const EVENT_ALERT_PLAN_INTERVAL_MS = 15 * 60_000;
const MAX_CALENDARS = 10;
const MAX_PAGES = 2;
const PAGE_SIZE = 250;
const MAX_PLANNED = 150;
const PAST_TOLERANCE_MS = 60_000;
const MAX_REMINDER_MINUTES = 40_320;
const TITLE_LIMIT = 60;
const BODY_LIMIT = 80;
const GENERIC_TITLE = 'Calendar event';
const EVENT_FIELDS = 'timeZone,nextPageToken,items(id,iCalUID,status,eventType,summary,location,start,end,reminders,attendees(self,responseStatus))';
const SINGLE_EVENT_FIELDS = 'id,status,summary,location,start,end,reminders,attendees(self,responseStatus)';

type Row = Record<string, unknown>;
const record = (value: unknown): Row | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const calendarId = new RegExp(calendarIdPattern, 'u');

export interface CalendarDefaults {
  /** `primary` for the main calendar, so the owner's address is never stored or pushed. */
  id: string;
  primary?: boolean;
  /** Popup reminders the calendar gives a timed event that uses its defaults. */
  defaultMinutes: readonly number[];
}

export type PlannedEventAlert = NewCalendarEventAlert & { readonly sharedKey: string };

function popupMinutes(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const minutes = value.flatMap((entry) => {
    const reminder = record(entry);
    return reminder?.method === 'popup' && Number.isInteger(reminder.minutes) &&
      (reminder.minutes as number) >= 0 && (reminder.minutes as number) <= MAX_REMINDER_MINUTES
      ? [reminder.minutes as number] : [];
  });
  return [...new Set(minutes)].sort((left, right) => left - right);
}

function validDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/u.test(value) && Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value;
}

function eventStart(value: unknown): { start: Date; allDay: boolean } | undefined {
  const start = record(value);
  if (typeof start?.dateTime === 'string' && /^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/u.test(start.dateTime)) {
    const date = new Date(start.dateTime);
    return Number.isFinite(date.getTime()) ? { start: date, allDay: false } : undefined;
  }
  if (typeof start?.date === 'string' && validDate(start.date)) {
    // All-day reminders count back from midnight; the owner's time zone is Copenhagen.
    try { return { start: copenhagenDateStart(start.date), allDay: true }; } catch { return undefined; }
  }
  return undefined;
}

function declined(event: Row): boolean {
  return Array.isArray(event.attendees) && event.attendees.some((entry) => {
    const attendee = record(entry);
    return attendee?.self === true && attendee.responseStatus === 'declined';
  });
}

/** One line of plain text for storage, never shown on the lock screen as it is. */
function storedText(value: unknown, limit: number): string {
  if (typeof value !== 'string') return '';
  const line = markdownToPlainText(value).replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim();
  return Array.from(line).slice(0, limit).join('');
}

/** The reminder times an event asks for. A timed event without its own reminders takes the calendar's defaults; an all-day event alerts only with its own. */
export function eventReminderMinutes(event: Row, allDay: boolean, defaults: readonly number[]): { minutes: number[]; usesDefault: boolean } {
  const reminders = record(event.reminders);
  const usesDefault = reminders === undefined || reminders.useDefault === true;
  if (usesDefault) return { minutes: allDay ? [] : [...defaults], usesDefault: true };
  return { minutes: popupMinutes(reminders.overrides), usesDefault: false };
}

/** The alerts one event wants that fire between now and the end of the planning window. */
export function plannedEventAlerts(event: Row, calendar: CalendarDefaults, now: Date): PlannedEventAlert[] {
  if (typeof event.id !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/u.test(event.id)) return [];
  if (event.status === 'cancelled' || event.eventType === 'workingLocation' || declined(event)) return [];
  const timing = eventStart(event.start);
  if (!timing || timing.start.getTime() <= now.getTime()) return [];
  const { minutes, usesDefault } = eventReminderMinutes(event, timing.allDay, calendar.defaultMinutes);
  const occurrenceIdentity = sha256(JSON.stringify(['calendar_event_alert', calendar.id, event.id]));
  const title = storedText(event.summary, 300) || '(No title)';
  const place = storedText(event.location, 300);
  const sharedKey = `${typeof event.iCalUID === 'string' ? event.iCalUID : `${calendar.id}\u0000${event.id}`}\u0000${timing.start.toISOString()}`;
  return minutes.flatMap((minutesBefore) => {
    const fireAt = new Date(timing.start.getTime() - minutesBefore * 60_000);
    if (fireAt.getTime() <= now.getTime() - PAST_TOLERANCE_MS || fireAt.getTime() > now.getTime() + EVENT_ALERT_PLAN_AHEAD_MS) return [];
    return [{
      idempotencyKey: sha256(JSON.stringify(['calendar_event_alert', calendar.id, event.id, fireAt.toISOString()])),
      occurrenceIdentity,
      sharedKey,
      calendarId: calendar.id,
      eventId: event.id as string,
      title,
      place,
      eventStart: timing.start,
      allDay: timing.allDay,
      minutesBefore,
      usesDefault,
      fireAt,
      localTime: localTimeLabel(fireAt),
    }];
  });
}

export type EventAlertCheck =
  | { state: 'current'; title: string; place: string; start: Date; allDay: boolean }
  | { state: 'changed' }
  | { state: 'unavailable' };

function eventPath(calendarId: string, eventId: string, query: URLSearchParams): string {
  return `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}?${query}`;
}

/**
 * Reads the event again right before its alert goes out (one Google read). A moved, edited, declined, cancelled or
 * deleted event, or a reminder that is no longer on it, is `changed` and never alerts at the old time.
 */
export async function checkEventAlert(
  google: GoogleApiClient,
  details: CalendarEventAlertDetails,
  signal: AbortSignal,
): Promise<EventAlertCheck> {
  let event: Row;
  try {
    event = await google.request('calendar', eventPath(details.calendarId, details.eventId,
      new URLSearchParams({ maxAttendees: '1', fields: SINGLE_EVENT_FIELDS })), { method: 'GET', signal });
  } catch (error) {
    if (error instanceof GoogleApiError && (error.statusCode === 404 || error.statusCode === 410)) return { state: 'changed' };
    return { state: 'unavailable' };
  }
  if (event.status === 'cancelled' || declined(event)) return { state: 'changed' };
  const timing = eventStart(event.start);
  if (!timing || timing.allDay !== details.allDay || timing.start.getTime() !== details.eventStart.getTime()) return { state: 'changed' };
  const reminders = eventReminderMinutes(event, timing.allDay, []);
  if (reminders.usesDefault !== details.usesDefault ||
      !details.usesDefault && !reminders.minutes.includes(details.minutesBefore)) return { state: 'changed' };
  return { state: 'current', title: storedText(event.summary, 300), place: storedText(event.location, 300), start: timing.start, allDay: timing.allDay };
}

/** The lock-screen alert: the event's title, then its start and place, as plain text within the reminder push limits. */
export function eventAlertText(event: { title: string; place: string; start: Date; allDay: boolean }, now: Date): { title: string; body: string } {
  const title = event.title && !shouldRedact(event.title)
    ? shortenAtWord(event.title, (candidate) => Array.from(candidate).length <= TITLE_LIMIT) : GENERIC_TITLE;
  const today = dayKey(now);
  const tomorrow = dayKey(new Date(copenhagenDateStart(today).getTime() + 36 * 60 * 60_000));
  const day = dayKey(event.start) === today ? 'today' : dayKey(event.start) === tomorrow ? 'tomorrow'
    : new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Copenhagen', weekday: 'short', day: 'numeric', month: 'short' }).format(event.start);
  const when = event.allDay ? `All day ${day}` : day === 'today' ? `Starts at ${localTimeLabel(event.start)}`
    : `Starts ${day} at ${localTimeLabel(event.start)}`;
  const place = event.place && !shouldRedact(event.place) ? event.place : '';
  const body = place ? shortenAtWord(`${when} · ${place}`, (candidate) => Array.from(candidate).length <= BODY_LIMIT) : when;
  return { title, body };
}

export function eventAlertNotificationId(schedule: Pick<OwnerReminderSchedule, 'id' | 'fireAt'>): string {
  return `event-alert-${sha256(`calendar-event-alert:${schedule.id}:${schedule.fireAt.toISOString()}`).slice(0, 48)}`;
}

/** Why an event alert did not reach a device; Chat says it once. */
export type EventAlertMiss = 'missed_time' | 'verification_exhausted' | 'no_subscription' | 'delivery_failed';

const MISS_REASONS: Readonly<Record<EventAlertMiss, string>> = {
  missed_time: 'it was due after the event had started',
  verification_exhausted: 'Google Calendar could not be read to check that the event was unchanged',
  no_subscription: 'no phone is registered for notifications',
  delivery_failed: 'the notification could not be delivered',
};

/**
 * The finding behind an event alert: its delivery state and the outbox's item. A delivered alert writes nothing to Chat;
 * with `miss` the same finding writes one short Chat line saying the alert did not reach a device and why.
 */
export function eventAlertFinding(
  schedule: Pick<OwnerReminderSchedule, 'id' | 'fireAt'>,
  text: { title: string; body: string },
  event: { start: Date },
  now: Date,
  miss?: EventAlertMiss,
): FindingInput {
  return {
    dedupeKey: sha256(`calendar_event_alert|${schedule.id}|${schedule.fireAt.toISOString()}`).slice(0, 32),
    ...(miss ? {
      shareReminderInChat: true as const,
      reminderChatText: `Event alert not delivered: ${text.title} (${text.body}). Reason: ${MISS_REASONS[miss]}.`,
    } : {}),
    title: Array.from(`${text.title} · ${text.body}`).slice(0, 200).join(''),
    body: 'Alert before a calendar event.',
    category: 'deadline',
    suggestionScope: 'unknown',
    ownerRequested: true,
    urgency: 'normal',
    dueAt: schedule.fireAt.toISOString(),
    eventStartAt: event.start.toISOString(),
    evidence: [{ source: 'calendar', label: 'Calendar event', observedAt: now.toISOString() }],
    runId: null,
  };
}

/** Wraps the Google client so a calendar write made through Jarvis (tools or the owner Calendar API) re-plans the alerts at once. */
export function withCalendarWriteSignal(client: GoogleApiClient, onWrite: () => void): GoogleApiClient {
  return {
    // The backend spreads this wrapper and Drive calls the transfer methods detached from it.
    ...(client.calendarProviders ? { calendarProviders: client.calendarProviders } : {}),
    ...(client.calendarCounts ? { calendarCounts: client.calendarCounts.bind(client) } : {}),
    ...(client.openReadSession ? { openReadSession: client.openReadSession.bind(client) } : {}),
    ...(client.openGmailSession ? { openGmailSession: client.openGmailSession.bind(client) } : {}),
    ...(client.download ? { download: client.download.bind(client) } : {}),
    ...(client.uploadFile ? { uploadFile: client.uploadFile.bind(client) } : {}),
    async request(api, path, options) {
      const write = api === 'calendar' && (options.method ?? 'GET') !== 'GET';
      try {
        return await client.request(api, path, options);
      } finally {
        // An uncertain write may have happened; planning again is harmless either way.
        if (write) {
          try { onWrite(); } catch { /* Planning runs on its next interval. */ }
        }
      }
    },
  };
}

export interface EventAlertPlanLogger {
  info?: (data: Record<string, string | number>, message: string) => void;
  warn?: (data: Record<string, string | number>, message: string) => void;
}

export type EventAlertPlanResult =
  | { state: 'off' }
  | { state: 'failed'; reason: string; googleReads: number }
  | { state: 'planned'; planned: number; cancelled: number; googleReads: number; calendars: number; failedCalendars: number };

export function createCalendarEventAlertPlanner(options: {
  google: GoogleApiClient;
  store: CalendarEventAlertStore;
  /** The owner's "event alerts" setting. Off means no Google read and no planning at all. */
  enabled: () => Promise<boolean>;
  now: () => Date;
  onPlanned?: (fireAt: Date) => void;
  logger?: EventAlertPlanLogger;
  intervalMs?: number;
  firstRunDelayMs?: number;
  triggerDelayMs?: number;
}) {
  let stopped = false;
  let running: Promise<EventAlertPlanResult> | undefined;
  let again = false;
  let interval: ReturnType<typeof setTimeout> | undefined;
  let pending: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const log = (level: 'info' | 'warn', data: Record<string, string | number>) => {
    try { options.logger?.[level]?.(data, 'calendar.event_alerts'); } catch { /* Logging cannot change planning. */ }
  };

  async function plan(signal: AbortSignal): Promise<EventAlertPlanResult> {
    if (!await options.enabled()) return { state: 'off' };
    const now = options.now();
    let googleReads = 0;
    const session = await options.google.openReadSession?.('calendar', signal);
    const get = session?.get ?? ((path: string) => options.google.request('calendar', path, { method: 'GET', signal }));
    let list: Row;
    try {
      googleReads += 1;
      list = await get(`/users/me/calendarList?${new URLSearchParams({
        minAccessRole: 'reader', maxResults: '250',
        fields: 'items(id,accessRole,selected,primary,defaultReminders(method,minutes))',
      })}`);
    } catch (error) {
      return { state: 'failed', reason: error instanceof GoogleApiError ? `calendar_list_${error.kind}` : 'calendar_list_failed', googleReads };
    }
    // The calendars switched on: Google's `selected` flag, which is also what the iPhone Calendar shows by default.
    const calendars: CalendarDefaults[] = (Array.isArray(list.items) ? list.items : [])
      .map(record).filter((item): item is Row => item?.selected === true && typeof item.id === 'string' && calendarId.test(item.id))
      .sort((left, right) => Number(right.primary === true) - Number(left.primary === true))
      .slice(0, MAX_CALENDARS)
      .map((item) => ({
        id: item.primary === true ? 'primary' : item.id as string,
        primary: item.primary === true,
        defaultMinutes: popupMinutes(item.defaultReminders),
      }));
    const unread = new Set<string>();
    const wanted = new Map<string, PlannedEventAlert>();
    const shared = new Set<string>();
    for (const calendar of calendars) {
      let pageToken: string | undefined;
      try {
        for (let page = 0; page < MAX_PAGES; page += 1) {
          const query = new URLSearchParams({
            singleEvents: 'true', orderBy: 'startTime', showDeleted: 'false', maxAttendees: '1',
            maxResults: String(PAGE_SIZE), timeMin: now.toISOString(),
            timeMax: new Date(now.getTime() + EVENT_ALERT_READ_AHEAD_MS).toISOString(), fields: EVENT_FIELDS,
          });
          if (pageToken) query.set('pageToken', pageToken);
          googleReads += 1;
          const payload = await get(`/calendars/${encodeURIComponent(calendar.id)}/events?${query}`);
          for (const event of (Array.isArray(payload.items) ? payload.items : []).map(record)) {
            if (!event) continue;
            for (const alert of plannedEventAlerts(event, calendar, now)) {
              // The same event shown on two calendars alerts once, from the calendar listed first (the main one).
              const sharedKey = `${alert.sharedKey}\u0000${alert.minutesBefore}`;
              if (shared.has(sharedKey) && !wanted.has(alert.idempotencyKey)) continue;
              shared.add(sharedKey);
              wanted.set(alert.idempotencyKey, alert);
            }
          }
          pageToken = typeof payload.nextPageToken === 'string' && payload.nextPageToken ? payload.nextPageToken : undefined;
          if (!pageToken) break;
        }
        // A calendar with more events than two pages is not read to its end: its alerts are not cancelled on a guess.
        if (pageToken) unread.add(calendar.id);
      } catch {
        if (signal.aborted) throw new DOMException('Planning stopped', 'AbortError');
        unread.add(calendar.id);
      }
    }
    const main = calendars.find((calendar) => calendar.primary);
    if (main && unread.has(main.id)) {
      // Another calendar's copy of a main-calendar event has its own key and would alert a second time, so this run plans
      // nothing from the other calendars and cancels nothing on them.
      for (const [key, alert] of wanted) if (alert.calendarId !== main.id) wanted.delete(key);
      for (const calendar of calendars) unread.add(calendar.id);
    }
    const sorted = [...wanted.values()].sort((left, right) => left.fireAt.getTime() - right.fireAt.getTime());
    const kept = sorted.slice(0, MAX_PLANNED);
    const cutoff = sorted.length > MAX_PLANNED ? kept.at(-1)!.fireAt.getTime() : Number.POSITIVE_INFINITY;
    const keys = new Set(kept.map((alert) => alert.idempotencyKey));
    const scheduled = await options.store.scheduledCalendarEventAlerts(calendarEventAlertLimit);
    let cancelled = 0;
    for (const { schedule, details } of scheduled) {
      if (keys.has(schedule.idempotencyKey) || unread.has(details.calendarId)) continue;
      // A due alert is the ticker's: it reads the event again before it sends. One past the cut-off was not compared.
      if (schedule.fireAt.getTime() <= now.getTime() || schedule.fireAt.getTime() > cutoff) continue;
      if (await options.store.cancelCalendarEventAlert(schedule.id, 'event_changed')) cancelled += 1;
    }
    const known = new Map(scheduled.map((row) => [row.schedule.idempotencyKey, row]));
    let planned = 0;
    for (const alert of kept) {
      const current = known.get(alert.idempotencyKey);
      if (current) {
        // Same alert time, newer details (a move that kept the fire time, a new title or place): refresh what is stored,
        // so the check before sending compares against the event as it is now.
        const { schedule, details } = current;
        if (schedule.taskTitle !== alert.title || details.eventStart.getTime() !== alert.eventStart.getTime() ||
            details.allDay !== alert.allDay || details.minutesBefore !== alert.minutesBefore ||
            details.usesDefault !== alert.usesDefault || details.place !== alert.place) {
          await options.store.planCalendarEventAlert(alert, now);
        }
        continue;
      }
      const { schedule, created } = await options.store.planCalendarEventAlert(alert, now);
      if (!created) continue;
      planned += 1;
      try { options.onPlanned?.(schedule.fireAt); } catch { /* The ticker also wakes on its own reads. */ }
    }
    return { state: 'planned', planned, cancelled, googleReads, calendars: calendars.length, failedCalendars: unread.size };
  }

  async function run(): Promise<EventAlertPlanResult> {
    if (running) {
      again = true;
      return running;
    }
    const current = (async () => {
      let result: EventAlertPlanResult;
      do {
        again = false;
        const startedAt = Date.now();
        try {
          result = await plan(AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]));
        } catch {
          result = { state: 'failed', reason: controller.signal.aborted ? 'stopped' : 'plan_failed', googleReads: 0 };
        }
        if (result.state === 'planned') {
          log('info', { planned: result.planned, cancelled: result.cancelled, googleReads: result.googleReads,
            calendars: result.calendars, failedCalendars: result.failedCalendars, durationMs: Date.now() - startedAt });
        } else if (result.state === 'failed') {
          log('warn', { reason: result.reason, googleReads: result.googleReads });
        }
      } while (again && !stopped);
      return result;
    })().finally(() => { running = undefined; });
    running = current;
    return current;
  }

  function scheduleInterval(delay: number) {
    if (stopped) return;
    interval = setTimeout(() => {
      interval = undefined;
      void run().finally(() => scheduleInterval(options.intervalMs ?? EVENT_ALERT_PLAN_INTERVAL_MS));
    }, delay);
    interval.unref?.();
  }

  return {
    run,
    /** Plans again soon, after a calendar write through Jarvis or a settings change. Several triggers in a row run once. */
    trigger(): void {
      if (stopped || pending) return;
      pending = setTimeout(() => {
        pending = undefined;
        void run();
      }, options.triggerDelayMs ?? 2_000);
      pending.unref?.();
    },
    start(): void {
      if (!interval) scheduleInterval(options.firstRunDelayMs ?? 60_000);
    },
    async stop(): Promise<void> {
      stopped = true;
      if (interval) clearTimeout(interval);
      if (pending) clearTimeout(pending);
      controller.abort();
      await running?.catch(() => undefined);
    },
  };
}
