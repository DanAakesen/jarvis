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
type Page = { events: Record<string, unknown>[]; truncated: boolean; incomplete: boolean; accessRole?: string };
type Stage = 'discovery' | 'query' | 'read' | 'write';
type Change = Appointment & { scope?: 'following' };

// A voice caller can stop waiting without cancelling an in-flight read shared with the app.
async function reflex<T>(signal: AbortSignal, work: (deadline: AbortSignal) => Promise<T>) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(1000)]);
  deadline.throwIfAborted();
  let stop: () => void;
  const expired = new Promise<never>((_, reject) => {
    stop = () => reject(unavailable());
    deadline.addEventListener('abort', stop, { once: true });
  });
  try { return await Promise.race([work(deadline), expired]); }
  finally { deadline.removeEventListener('abort', stop!); }
}

export class ICloudCalendar {
  private discovery: Promise<Session> | undefined;
  private cache: { result: Session | CalendarError; until: number } | undefined;
  private configured = false;
  private logger?: FastifyInstance['log'];
  private readonly reads = new Map<string, Promise<Page>>();
  constructor(
    private readonly store: ICloudCredentials | undefined,
    private readonly timeZone: string,
    private readonly now: () => Date,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private async observe<T>(stage: Stage, action: () => Promise<T>) {
    try { return await action(); }
    catch (error) {
      const safe = error instanceof CalendarError ? error : unavailable();
      if (safe.appleStatus === 401 || safe.appleStatus === 403) this.cache = undefined;
      if (safe.state !== 'not_connected') {
        this.logger?.warn({ stage, appleStatus: safe.appleStatus ?? null }, 'calendar.icloud_failed');
      }
      throw safe;
    }
  }

  // Cache absence as well as successful discovery. Writes always recheck privileges.
  private async session(fresh = false) {
    if (!fresh && this.cache && this.cache.until > this.now().getTime()) {
      if (this.cache.result instanceof CalendarError) throw this.cache.result;
      return this.cache.result;
    }
    if (this.discovery) return this.discovery;
    this.cache = undefined;
    const pending: Promise<Session> = this.observe('discovery', async () => {
      const signal = AbortSignal.timeout(4500);
      const account = await this.store?.read(signal);
      if (this.discovery !== pending) throw disconnected();
      this.configured = Boolean(account);
      if (!account) throw disconnected();
      const client = new CalDav(account, this.fetcher);
      const calendars = await client.discover(signal);
      if (this.discovery !== pending) throw disconnected();
      return { client, calendars };
    });
    this.discovery = pending;
    try {
      const result = await pending;
      if (this.discovery === pending) this.cache = { result, until: this.now().getTime() + 60_000 };
      return result;
    } catch (error) {
      if (this.discovery === pending && error instanceof CalendarError) {
        if (error.state === 'needs_sign_in') this.configured = true;
        // Avoid hammering the vault during a transient outage, including on cold start.
        const ttl = error.state === 'not_connected' ? 60_000 : 5000;
        this.cache = { result: error, until: this.now().getTime() + ttl };
      }
      throw error;
    } finally { if (this.discovery === pending) this.discovery = undefined; }
  }

  private reset(configured: boolean) {
    this.cache = undefined;
    this.discovery = undefined;
    this.configured = configured;
    this.reads.clear();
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
    this.logger = app.log;
    const path = '/calendar/icloud';
    app.get(path, async (_request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return { state: (await this.list()).state };
    });
    app.put(path, { bodyLimit: 1024 }, async (request, reply) => {
      try {
        const account = parseAccount(request.body);
        const signal = AbortSignal.timeout(8000);
        await this.observe('discovery', () => new CalDav(account, this.fetcher).discover(signal));
        if (!this.store) throw disconnected();
        await this.store.saveVerified(account, signal);
        this.reset(true);
        return { state: 'connected' };
      } catch (error) { return calendarFailure(error, reply); }
    });
    app.delete(path, async (_request, reply) => {
      try {
        if (!this.store) throw disconnected();
        await this.store.remove(AbortSignal.timeout(4500));
        this.reset(false);
        return { state: 'not_connected' };
      } catch (error) { return calendarFailure(error, reply); }
    });
  }

  private async collection(id: string, session?: Session, fresh = false) {
    const { client, calendars } = session ?? await this.session(fresh);
    const calendar = calendars.find((item) => item.id === id);
    if (!calendar) throw new CalendarError(404, 'iCloud calendar not found.');
    return { client, calendar };
  }

  async agenda(window: Window, signal: AbortSignal) {
    try {
      return await reflex(signal, async (deadline) => {
        const session = await this.session();
        deadline.throwIfAborted();
        const calendars = session.calendars.slice(0, 20);
        const pages = await Promise.allSettled(calendars.map((calendar) => this.range(calendar.id, window, session)));
        const events = pages.flatMap((page) => page.status === 'fulfilled' ? page.value.events : []);
        const incompleteCalendarIds = pages.flatMap((page, i) =>
          page.status === 'rejected' || page.value.incomplete ? [calendars[i]!.id] : []);
        const unavailable = pages.some((page) => page.status === 'rejected');
        const truncated = session.calendars.length > 20 || unavailable || pages.some((page) => page.status === 'fulfilled' && page.value.truncated);
        return { events, truncated, unavailable, incompleteCalendarIds };
      });
    } catch {
      // An absent or never-configured optional secret must not change Google-only answers.
      return { events: [], truncated: this.configured, unavailable: this.configured, incompleteCalendarIds: [] };
    }
  }

  reflexDetail(id: string, signal: AbortSignal) {
    return reflex(signal, (deadline) => this.detail(eventParts(id).calendarId, id, deadline));
  }

  range(id: string, window: Window, session?: Session): Promise<Page> {
    const key = JSON.stringify([id, window]);
    const reading = this.reads.get(key);
    if (reading) return reading;
    if (this.reads.size >= 20) {
      this.logger?.warn({ stage: 'query', appleStatus: null }, 'calendar.icloud_busy');
      return Promise.reject(unavailable());
    }
    const promise = (async () => {
      const signal = AbortSignal.timeout(6500);
      const { client, calendar } = await this.collection(id, session);
      const resources = await this.observe('query', () => client.query(calendar, window.from, window.to, signal));
      const events: Record<string, unknown>[] = [];
      let incomplete = false;
      for (const resource of resources) {
        if (signal.aborted || events.length > 2000) { incomplete = true; break; }
        if (!resource) { incomplete = true; continue; }
        try { events.push(...readEvents(resource, calendar, this.timeZone, window)); }
        catch { incomplete = true; }
      }
      if (incomplete) this.logger?.warn({ stage: 'query', appleStatus: 207 }, 'calendar.icloud_incomplete');
      events.sort(byStart);
      return { events: events.slice(0, 200), truncated: incomplete || events.length > 200, incomplete };
    })().catch((error) => { throw error instanceof CalendarError ? error : unavailable(); })
      .finally(() => { if (this.reads.get(key) === promise) this.reads.delete(key); });
    this.reads.set(key, promise);
    return promise;
  }

  private async target(calendarId: string | undefined, id: string, fresh = false) {
    const parts = eventParts(id);
    if (parts.calendarId !== calendarId) {
      throw new CalendarError(400, 'Send the matching iCloud calendar and event IDs.');
    }
    const { client, calendar } = await this.collection(calendarId, undefined, fresh);
    return { client, calendar, url: new URL(parts.file + '.ics', calendar.url), ...parts };
  }

  async detail(calendarId: string | undefined, id: string, signal = AbortSignal.timeout(4500)) {
    const { client, calendar, url, occurrence, file } = await this.target(calendarId, id);
    const [event] = await this.observe('read', async () => {
      const resource = await client.get(url, signal);
      return readEvents({ ...resource, file }, calendar, this.timeZone, undefined, occurrence);
    });
    if (!event) throw new CalendarError(404, 'iCloud event not found.');
    const { timeZone, ...detail } = event;
    return { event: detail, timeZone };
  }

  async write(calendarId: string | undefined, id: string, input: Change | undefined, tag?: string, following = false) {
    const signal = AbortSignal.timeout(9000);
    const { client, calendar, url, occurrence, file } = await this.target(calendarId, id, true);
    if (calendar.readOnly) throw new CalendarError(403, 'This iCloud calendar is read-only.');
    if (following || occurrence || input?.scope || input?.recurrence !== undefined) {
      throw new CalendarError(400, 'Repeating iCloud events are read-only, including this and later occurrences.');
    }
    if (input?.workMirror !== undefined || input?.noteId !== undefined || input?.reminders !== undefined) {
      throw new CalendarError(400, 'iCloud does not support work mirroring, note links or reminder changes here.');
    }
    const existing = tag === undefined ? undefined : await this.observe('read', async () => {
      const current = await client.get(url, signal);
      if (!strongTag.test(tag) || tag !== current.etag) throw new CalendarError(409, 'Refresh the calendar to see the current event.');
      return checkWritable(current.text);
    });
    await this.observe('write', () => {
      const text = input && serialize(input, file, this.now(), this.timeZone, existing);
      return client.write(url, text, tag, signal);
    });
  }
}

export function byStart(left: Record<string, unknown>, right: Record<string, unknown>) {
  return Date.parse(String(left.start)) - Date.parse(String(right.start));
}
