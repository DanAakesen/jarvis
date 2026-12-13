import type { FastifyInstance, FastifyReply } from 'fastify';
import type { CalendarProvider } from '../proactive/sources/calendar-reader.js';
import type { Appointment } from '../google/calendar-edit-routes.js';
import { CalDav, cloudCalendarPattern, eventParts, resourceParts, strongTag, unavailable, type Collection } from './caldav.js';
import { CalendarError, type ConnectionState, type ICloudCredentials } from './credentials.js';
import { checkWritable, readEvents, serialize } from './events.js';

export const calendarPattern = (google: string) => `(?!icloud_)(?:${google})|^${cloudCalendarPattern}$`;
const disconnected = () => new CalendarError(409, 'Connect iCloud Calendar first.', 'not_connected');

export function calendarFailure(error: unknown, reply: FastifyReply) {
  const safe = error instanceof CalendarError ? error : unavailable();
  return reply.code(safe.status).send({ error: safe.message });
}

const discoveryTtl = 15 * 60_000;

type Session = { client: CalDav; calendars: Collection[] };
type Window = { from: Date; to: Date; query?: string | undefined };
type Page = { events: Record<string, unknown>[]; truncated: boolean; incomplete: boolean; accessRole?: string };
type Stage = 'discovery' | 'query' | 'read' | 'write';
type Change = Appointment & { scope?: 'following' };

// Discovery can be shared with the app, but waiting on it cannot hold up a wake or Voice.
async function bounded<T>(deadline: AbortSignal, work: () => Promise<T>) {
  deadline.throwIfAborted();
  let stop: () => void;
  const expired = new Promise<never>((_, reject) => {
    stop = () => reject(unavailable());
    deadline.addEventListener('abort', stop, { once: true });
  });
  try { return await Promise.race([work(), expired]); }
  finally { deadline.removeEventListener('abort', stop!); }
}

export class ICloudCalendar implements CalendarProvider {
  readonly bestEffort = true;
  readonly pollChanges = false;
  private discovery: Promise<Session> | undefined;
  private cache: { result: Session | CalendarError; until: number } | undefined;
  private logger?: FastifyInstance['log'];
  private readonly reads = new Map<string, Promise<Page>>();
  constructor(
    private readonly store: ICloudCredentials | undefined,
    private readonly timeZone: string,
    private readonly now: () => Date,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private async observe<T>(stage: Stage, action: () => Promise<T>, report = true) {
    try { return await action(); }
    catch (error) {
      const safe = error instanceof CalendarError ? error : unavailable();
      if (safe.state === 'needs_sign_in') this.cache = { result: safe, until: this.now().getTime() + discoveryTtl };
      else if (safe.appleStatus === 403) this.cache = undefined;
      if (report && safe.state !== 'not_connected') {
        this.logger?.warn({ stage, appleStatus: safe.appleStatus ?? null }, 'calendar.icloud_failed');
      }
      throw safe;
    }
  }

  // Cache absence as well as successful discovery. Writes always recheck privileges.
  private async session(fresh = false, report = true) {
    if (this.cache && this.cache.until > this.now().getTime()) {
      if (this.cache.result instanceof CalendarError) {
        if (!fresh || this.cache.result.state === 'needs_sign_in') throw this.cache.result;
      } else if (!fresh) return this.cache.result;
    }
    if (this.discovery) return this.discovery;
    this.cache = undefined;
    const pending: Promise<Session> = this.observe('discovery', async () => {
      const signal = AbortSignal.timeout(4500);
      const account = await this.store?.read(signal);
      if (!account) throw disconnected();
      const client = new CalDav(account, this.fetcher);
      const calendars = await client.discover(signal);
      return { client, calendars };
    }, report);
    this.discovery = pending;
    try {
      const result = await pending;
      this.cache = { result, until: this.now().getTime() + discoveryTtl };
      return result;
    } catch (error) {
      if (error instanceof CalendarError && error.state !== 'needs_sign_in') {
        // Avoid hammering the vault during a transient outage, including on cold start.
        const ttl = error.state === 'not_connected' ? 60_000 : 5000;
        this.cache = { result: error, until: this.now().getTime() + ttl };
      }
      throw error;
    } finally { this.discovery = undefined; }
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
    // Reject before Fastify parses a body. Only the owner's PC handles credential input.
    const refuse = async (_request: unknown, reply: FastifyReply) =>
      reply.code(501).send({ error: 'Manage the iCloud connection from the PC setup script.' });
    app.route({ method: ['PUT', 'DELETE'], url: path, preParsing: refuse, handler: refuse });
  }

  private async collection(id: string, fresh = false) {
    const { client, calendars } = await this.session(fresh);
    const calendar = calendars.find((item) => item.id === id);
    if (!calendar) throw new CalendarError(404, 'iCloud calendar not found.');
    return { client, calendar };
  }

  async discover(signal: AbortSignal, work: readonly string[]) {
    const started = performance.now();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(1000)]);
    let session: Session;
    try { session = await bounded(deadline, () => this.session(false, false)); }
    catch (error) {
      if (error instanceof CalendarError && error.state === 'not_connected') return { state: 'not_connected' as const };
      throw error;
    }
    const { client, calendars } = session;
    if (work.some(address => client.matches(address))) return { state: 'unavailable' as const };
    let remaining = Math.max(0, 1000 - Math.ceil(performance.now() - started));
    return {
      state: 'connected' as const,
      calendars: (read: AbortSignal) => {
        // Charge discovery and Apple I/O, not earlier Google batches or a primary ID lookup.
        const budget = remaining;
        remaining = 1000;
        let limit: AbortSignal | undefined;
        const run = <T>(stage: 'read' | 'query', action: (signal: AbortSignal) => Promise<T>) => {
          // A turn may still hold a successful discovery after another read saw a 401.
          if (this.cache?.result instanceof CalendarError && this.cache.result.state === 'needs_sign_in' &&
              this.cache.until > this.now().getTime()) return Promise.reject<T>(this.cache.result);
          const signal = limit ??= AbortSignal.any([read, AbortSignal.timeout(budget)]);
          return bounded(signal, () => this.observe(stage, () => action(signal), false));
        };
        return calendars.map(calendar => ({
          key: calendar.id,
          range: (window: Window) => run('query', signal => this.query(client, calendar, window, signal, true)),
          exact: (id: string) => run('read', async signal => {
            const { file, occurrence } = resourceParts(id);
            const resource = await client.get(new URL(file + '.ics', calendar.url), signal).catch(error => {
              if (error instanceof CalendarError && error.appleStatus === 404) return undefined;
              throw error;
            });
            if (!resource) return undefined;
            return readEvents({ ...resource, file }, calendar, this.timeZone, undefined, occurrence, client)[0];
          }),
        }));
      },
    };
  }

  range(id: string, window: Window): Promise<Page> {
    const key = JSON.stringify([id, window]);
    const reading = this.reads.get(key);
    if (reading) return reading;
    if (this.reads.size >= 20) {
      this.logger?.warn({ stage: 'query', appleStatus: null }, 'calendar.icloud_busy');
      return Promise.reject(unavailable());
    }
    const promise = (async () => {
      const signal = AbortSignal.timeout(6500);
      const { client, calendar } = await this.collection(id);
      return this.observe('query', () => this.query(client, calendar, window, signal));
    })().catch((error) => { throw error instanceof CalendarError ? error : unavailable(); })
      .finally(() => { if (this.reads.get(key) === promise) this.reads.delete(key); });
    this.reads.set(key, promise);
    return promise;
  }

  private async query(client: CalDav, calendar: Collection, window: Window, signal: AbortSignal, personal = false) {
    const resources = await client.query(calendar, window.from, window.to, signal);
    const events: Record<string, unknown>[] = [];
    let incomplete = false;
    for (const resource of resources) {
      if (signal.aborted || events.length > 2000) { incomplete = true; break; }
      if (!resource) { incomplete = true; continue; }
      try { events.push(...readEvents(resource, calendar, this.timeZone, window, undefined, personal ? client : undefined)); }
      catch { incomplete = true; }
    }
    if (personal) return { events, truncated: incomplete, incomplete };
    if (incomplete) this.logger?.warn({ stage: 'query', appleStatus: 207 }, 'calendar.icloud_incomplete');
    events.sort(byStart);
    return { events: events.slice(0, 200), truncated: incomplete || events.length > 200, incomplete };
  }

  private async target(calendarId: string | undefined, id: string, fresh = false) {
    const parts = eventParts(id);
    if (parts.calendarId !== calendarId) {
      throw new CalendarError(400, 'Send the matching iCloud calendar and event IDs.');
    }
    const { client, calendar } = await this.collection(calendarId, fresh);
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
