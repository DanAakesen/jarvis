import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Appointment } from '../google/calendar-edit-routes.js';
import { CalDav, cloudCalendarPattern, eventParts, strongTag, unavailable, type Collection } from './caldav.js';
import { CalendarError, parseAccount, type ConnectionState, type ICloudCredentials } from './credentials.js';
import { checkWritable, readEvents, serialize } from './events.js';

export const calendarPattern = (google: string) => `(?!icloud_)(?:${google})|^${cloudCalendarPattern}$`;
const disconnected = () => new CalendarError(409, 'Connect iCloud Calendar first.', 'not_connected');

export function calendarFailure(error: unknown, reply: FastifyReply) {
  const safe = error instanceof CalendarError ? error : unavailable();
  return reply.code(safe.status).send({ error: safe.message });
}

type Session = { client: CalDav; calendars: Collection[] };
type Window = { from: Date; to: Date; query?: string | undefined };
type Page = { events: Record<string, unknown>[]; truncated: boolean; accessRole?: string };
type Change = Appointment & { scope?: 'following' };

export class ICloudCalendar {
  private discovery: Promise<Session> | undefined;
  private readonly reads = new Map<string, Promise<Page>>();
  constructor(
    private readonly store: ICloudCredentials | undefined,
    private readonly timeZone: string,
    private readonly now: () => Date,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  // Share in-flight requests only. A later write must see current credentials and privileges.
  private session() {
    this.discovery ??= (async () => {
      const signal = AbortSignal.timeout(4500);
      const account = await this.store?.read(signal);
      if (!account) throw disconnected();
      const client = new CalDav(account, this.fetcher);
      const calendars = await client.discover(signal);
      return { client, calendars };
    })().finally(() => { this.discovery = undefined; });
    return this.discovery;
  }

  async list() {
    try {
      const { calendars } = await this.session();
      return {
        state: 'connected' as ConnectionState,
        calendars: calendars.map(({ id, name, colour, readOnly }) => ({
          id, name, colour, readOnly, source: 'icloud', accessRole: readOnly ? 'reader' : 'writer', primary: false, selected: true,
        })),
      };
    } catch (error) {
      return { state: error instanceof CalendarError ? error.state : 'unavailable' as const, calendars: [] };
    }
  }

  register(app: FastifyInstance) {
    const path = '/calendar/icloud';
    app.get(path, async (_request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return { state: (await this.list()).state };
    });
    app.put(path, { bodyLimit: 1024 }, async (request, reply) => {
      try {
        const account = parseAccount(request.body);
        const signal = AbortSignal.timeout(8000);
        await new CalDav(account, this.fetcher).discover(signal);
        if (!this.store) throw disconnected();
        await this.store.saveVerified(account, signal);
        return { state: 'connected' };
      } catch (error) { return calendarFailure(error, reply); }
    });
    app.delete(path, async (_request, reply) => {
      try {
        if (!this.store) throw disconnected();
        await this.store.remove(AbortSignal.timeout(4500));
        return { state: 'not_connected' };
      } catch (error) { return calendarFailure(error, reply); }
    });
  }

  private async collection(id: string, session?: Session) {
    const { client, calendars } = session ?? await this.session();
    const calendar = calendars.find((item) => item.id === id);
    if (!calendar) throw new CalendarError(404, 'iCloud calendar not found.');
    return { client, calendar };
  }

  async agenda(window: Window, signal: AbortSignal) {
    try {
      const session = await this.session();
      signal.throwIfAborted();
      const pages = await Promise.allSettled(session.calendars.slice(0, 20).map((calendar) => this.range(calendar.id, window, session)));
      const events = pages.flatMap((page) => page.status === 'fulfilled' ? page.value.events : []);
      const incomplete = session.calendars.length > 20 || pages.some((page) => page.status === 'rejected' || page.value.truncated);
      return { events, incomplete };
    } catch (error) {
      return { events: [], incomplete: !(error instanceof CalendarError && error.state === 'not_connected') };
    }
  }

  range(id: string, window: Window, session?: Session): Promise<Page> {
    const key = JSON.stringify([id, window]);
    const reading = this.reads.get(key);
    if (reading) return reading;
    if (this.reads.size >= 20) return Promise.reject(unavailable());
    const promise = (async () => {
      const signal = AbortSignal.timeout(6500);
      const { client, calendar } = await this.collection(id, session);
      const resources = await client.query(calendar, window.from, window.to, signal);
      const events: Record<string, unknown>[] = [];
      for (const resource of resources) {
        signal.throwIfAborted();
        events.push(...readEvents(resource, calendar, this.timeZone, window));
        if (events.length > 2000) throw unavailable();
      }
      events.sort(byStart);
      return { events: events.slice(0, 200), truncated: events.length > 200 };
    })().catch((error) => { throw error instanceof CalendarError ? error : unavailable(); })
      .finally(() => this.reads.delete(key));
    this.reads.set(key, promise);
    return promise;
  }

  private async target(calendarId: string | undefined, id: string) {
    const parts = eventParts(id);
    if (parts.calendarId !== calendarId) {
      throw new CalendarError(400, 'Send the matching iCloud calendar and event IDs.');
    }
    const { client, calendar } = await this.collection(calendarId);
    return { client, calendar, url: new URL(parts.file + '.ics', calendar.url), ...parts };
  }

  async detail(calendarId: string | undefined, id: string) {
    const { client, calendar, url, occurrence, file } = await this.target(calendarId, id);
    const resource = await client.get(url, AbortSignal.timeout(4500));
    const [event] = readEvents({ ...resource, file }, calendar, this.timeZone, undefined, occurrence);
    if (!event) throw new CalendarError(404, 'iCloud event not found.');
    const { timeZone, ...detail } = event;
    return { event: detail, timeZone };
  }

  async write(calendarId: string | undefined, id: string, input: Change | undefined, tag?: string, following = false) {
    const signal = AbortSignal.timeout(9000);
    const { client, calendar, url, occurrence, file } = await this.target(calendarId, id);
    if (calendar.readOnly) throw new CalendarError(403, 'This iCloud calendar is read-only.');
    if (following || occurrence || input?.scope || input?.recurrence !== undefined) {
      throw new CalendarError(400, 'Repeating iCloud events are read-only, including this and later occurrences.');
    }
    if (input?.workMirror !== undefined || input?.noteId !== undefined || input?.reminders !== undefined) {
      throw new CalendarError(400, 'iCloud does not support work mirroring, note links or reminder changes here.');
    }
    let existing;
    if (tag !== undefined) {
      const current = await client.get(url, signal);
      if (!strongTag.test(tag) || tag !== current.etag) throw new CalendarError(409, 'Refresh the calendar to see the current event.');
      existing = checkWritable(current.text);
    }
    const text = input && serialize(input, file, this.now(), this.timeZone, existing);
    await client.write(url, text, tag, signal);
  }
}

export function byStart(left: Record<string, unknown>, right: Record<string, unknown>) {
  return Date.parse(String(left.start)) - Date.parse(String(right.start));
}
