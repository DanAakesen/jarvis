import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { CalendarProvider } from '../proactive/sources/calendar-reader.js';
import type { Appointment } from '../google/calendar-edit-routes.js';
import { CalDav, cloudCalendarPattern, eventParts, resourceParts, strongTag, unavailable, type Collection } from './caldav.js';
import { CalendarError, type ConnectionState, type ICloudCredentials } from './credentials.js';
import { checkWritable, readEvents, serialize } from './events.js';
import { editOccurrence, editSeries, recurringSeries, repeats, splitSeries } from './series.js';
import { eventBlocks } from './ics.js';
import { withWriteClaim, type ClaimStore, type WriteGuard } from './write-claims.js';

export const calendarPattern = (google: string) => `(?!icloud_)(?:${google})|^${cloudCalendarPattern}$`;
const disconnected = () => new CalendarError(409, 'Connect iCloud Calendar first.', 'not_connected');

// Either write may already have landed. A retry must use the same draft and original revision.
class PartlyChangedSeries extends CalendarError {
  constructor(readonly keepOriginalToken?: string) {
    super(503, keepOriginalToken
      ? 'The replacement is missing. Check Apple Calendar before choosing to keep the unchanged original.'
      : 'The series may be partly changed. Check this and later dates in Apple Calendar before retrying the same edit.');
  }
}

export function calendarFailure(error: unknown, reply: FastifyReply) {
  const safe = error instanceof CalendarError ? error : unavailable();
  const code = safe instanceof PartlyChangedSeries ? { code: 'series_partly_changed', keepOriginalToken: safe.keepOriginalToken } : {};
  return reply.code(safe.status).send({ error: safe.message, ...code });
}

const discoveryTtl = 15 * 60_000;
// Floating DATE/DATE-TIME filters depend on the CalDAV server's timezone (up to 26h from any IANA zone).
const personalOverfetchMs = 26 * 3_600_000;

type Session = { client: CalDav; calendars: Collection[] };
type Rejection = { client: CalDav; error: CalendarError };
type Access = 'owner' | 'write' | 'personal';
type Window = { from: Date; to: Date; query?: string | undefined; seriesCapable?: boolean };
type Page = { events: Record<string, unknown>[]; truncated: boolean; incomplete: boolean; accessRole?: string };
type Stage = 'discovery' | 'query' | 'read' | 'write';
type Change = Appointment & { scope?: 'following' };

// An existing client cannot distinguish a moved split from a deleted event.
export const supportsSeries = (headers: Record<string, unknown>) => headers['x-jarvis-icloud-series'] === '1';

// Compare complete calendars without depending on property order, line folding or generated
// timestamps. Keep each property's component boundary, including overrides and time zones.
function contents(text: string) {
  const stack: string[][] = [[]];
  for (const line of unfolded(text).split('\n')) {
    if (!line || /^(?:DTSTAMP|LAST-MODIFIED):/iu.test(line)) continue;
    if (/^BEGIN:/iu.test(line)) stack.push([]);
    if (/^END:/iu.test(line) && stack.length > 1) {
      const component = stack.pop()!;
      stack.at(-1)!.push(digest([...component.sort(), line]));
    } else stack.at(-1)!.push(line);
  }
  return JSON.stringify(stack);
}

const unfolded = (text: string) => text.replace(/\r?\n[ \t]/gu, '').replace(/\r\n/gu, '\n');
const digest = (fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 32);

function splitIdentity(url: URL, calendarId: string, occurrence: string, tag: string, input: Change) {
  // All cuts of the same original revision contend for ONE If-None-Match: * resource.
  // This is the cross-worker claim, including after a lost reply or process restart.
  const slot = digest(['jarvis-series-split', calendarId, url.pathname, tag]);
  const fields = Object.keys(input).sort().map(key => [key, input[key as keyof Change]]);
  // The standard UID survives a server dropping X-properties. Bind the request and both
  // halves into it, using the slot alone as the placeholder in the digest's own input.
  const uid = (before: string, after: string) =>
    slot + '-' + digest([slot, occurrence, fields, contents(before), contents(after)]);
  return {
    slot, request: digest([slot, occurrence, fields]), url: new URL(slot + '.ics', url),
    mark(before: string, after: string) {
      const value = uid(before, after);
      return after.replace(/^UID:[^\r\n]+/gmu, line => line === 'UID:' + slot ? 'UID:' + value : line);
    },
    confirms(before: string, after: string) {
      const text = unfolded(after);
      const ids = [...text.matchAll(/^UID:([^\n]+)$/gimu)];
      if (!ids.length || ids.length !== eventBlocks(text).length) return false;
      const expected = uid(before, text.replace(/^UID:[^\n]+$/gimu, 'UID:' + slot));
      return ids.every(match => match[1] === expected);
    },
  };
}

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
    private readonly claims?: ClaimStore,
  ) {}

  private async observe<T>(stage: Stage, action: () => Promise<T>, report = true) {
    try { return await action(); }
    catch (error) {
      const safe = error instanceof CalendarError ? error : unavailable();
      if (safe.appleStatus === 403 && !(this.cache?.result instanceof CalendarError)) this.cache = undefined;
      if (report && safe.state !== 'not_connected') {
        this.logger?.warn({ stage, appleStatus: safe.appleStatus ?? null }, 'calendar.icloud_failed');
      }
      throw safe;
    }
  }

  // Cache absence as well as successful discovery. Writes always recheck privileges.
  private async session(access: Access = 'owner', rejected?: Rejection) {
    const fresh = access === 'write' && !rejected;
    if (this.cache && this.cache.until > this.now().getTime()) {
      if (this.cache.result instanceof CalendarError) {
        if (!fresh || this.cache.result.state === 'needs_sign_in') throw this.cache.result;
      } else if (!fresh && this.cache.result.client !== rejected?.client) return this.cache.result;
    }
    if (this.discovery) return this.discovery;
    this.cache = undefined;
    const pending: Promise<Session> = this.observe('discovery', async () => {
      const signal = AbortSignal.timeout(4500);
      // Share the vault recheck across concurrent 401s. Never probe Apple again with a refused pair.
      for (;;) {
        signal.throwIfAborted();
        const account = await this.store?.read(signal);
        if (!account) throw disconnected();
        if (rejected?.client.uses(account)) throw rejected.error;
        const client = new CalDav(account, this.fetcher);
        try { return { client, calendars: await client.discover(signal) }; }
        catch (error) {
          if (!(error instanceof CalendarError) || error.appleStatus !== 401) throw error;
          rejected = { client, error };
        }
      }
    }, access !== 'personal');
    this.discovery = pending;
    try {
      const result = await pending;
      this.cache = { result, until: this.now().getTime() + discoveryTtl };
      return result;
    } catch (error) {
      if (error instanceof CalendarError) {
        // Avoid hammering the vault during a transient outage, including on cold start.
        const ttl = error.state === 'needs_sign_in' ? discoveryTtl : error.state === 'not_connected' ? 60_000 : 5000;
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

  private async withCalendar<T>(id: string, access: Access, signal: AbortSignal,
    action: (client: CalDav, calendar: Collection) => Promise<T>) {
    let session = await this.session(access);
    for (;;) {
      signal.throwIfAborted();
      const { client, calendars } = session;
      const calendar = calendars.find((item) => item.id === id);
      if (!calendar) throw new CalendarError(404, 'iCloud calendar not found.');
      try { return await action(client, calendar); }
      catch (error) {
        if (!(error instanceof CalendarError) || error.appleStatus !== 401) throw error;
        // A replacement may change the account, collection URL or privileges. Resolve the ID again.
        session = await this.session(access, { client, error });
      }
    }
  }

  async discover(signal: AbortSignal, work: readonly string[]) {
    const started = performance.now();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(1000)]);
    let session: Session;
    try { session = await bounded(deadline, () => this.session('personal')); }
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
        const run = <T>(id: string, stage: 'read' | 'query',
          action: (client: CalDav, calendar: Collection, signal: AbortSignal) => Promise<T>) => {
          const signal = limit ??= AbortSignal.any([read, AbortSignal.timeout(budget)]);
          return bounded(signal, () => this.withCalendar(id, 'personal', signal, (client, calendar) =>
            this.observe(stage, () => action(client, calendar, signal), false)));
        };
        return calendars.map(({ id: key }) => ({
          key,
          range: (window: Window) => run(key, 'query', (client, calendar, signal) => this.query(client, calendar, window, signal, true)),
          exact: (id: string) => run(key, 'read', async (client, calendar, signal) => {
            const { file, occurrence } = resourceParts(id);
            const resource = await client.get(new URL(file + '.ics', calendar.url), signal).catch(error => {
              if (error instanceof CalendarError && error.status === 404) return undefined;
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
    const signal = AbortSignal.timeout(6500);
    const promise = this.withCalendar(id, 'owner', signal, (client, calendar) =>
      this.observe('query', () => this.query(client, calendar, window, signal)))
      .catch((error) => { throw error instanceof CalendarError ? error : unavailable(); })
      .finally(() => { if (this.reads.get(key) === promise) this.reads.delete(key); });
    this.reads.set(key, promise);
    return promise;
  }

  private async query(client: CalDav, calendar: Collection, window: Window, signal: AbortSignal, personal = false) {
    const queryFrom = personal ? new Date(window.from.getTime() - personalOverfetchMs) : window.from;
    const queryTo = personal ? new Date(window.to.getTime() + personalOverfetchMs) : window.to;
    const resources = await client.query(calendar, queryFrom, queryTo, signal);
    const events: Record<string, unknown>[] = [];
    let incomplete = false;
    for (const resource of resources) {
      if (signal.aborted) { incomplete = true; break; }
      if (!resource) { incomplete = true; continue; }
      try { events.push(...readEvents(resource, calendar, this.timeZone, window, undefined, personal ? client : undefined, window.seriesCapable)); }
      catch { incomplete = true; }
      if (events.length > 2000) { incomplete = true; break; }
    }
    if (personal) return { events, truncated: incomplete, incomplete };
    if (incomplete) this.logger?.warn({ stage: 'query', appleStatus: 207 }, 'calendar.icloud_incomplete');
    events.sort(byStart);
    return { events: events.slice(0, 200), truncated: incomplete || events.length > 200, incomplete };
  }

  private target(calendarId: string | undefined, id: string) {
    const parts = eventParts(id);
    if (parts.calendarId !== calendarId) {
      throw new CalendarError(400, 'Send the matching iCloud calendar and event IDs.');
    }
    return parts;
  }

  async detail(calendarId: string | undefined, id: string, signal = AbortSignal.timeout(4500), seriesCapable = false) {
    const { calendarId: key, occurrence, file } = this.target(calendarId, id);
    const [event] = await this.withCalendar(key, 'owner', signal, (client, calendar) => this.observe('read', async () => {
      const resource = await client.get(new URL(file + '.ics', calendar.url), signal);
      return readEvents({ ...resource, file }, calendar, this.timeZone, undefined, occurrence, undefined, seriesCapable);
    }));
    if (!event) throw new CalendarError(404, 'iCloud event not found.');
    const { timeZone, ...detail } = event;
    return { event: detail, timeZone };
  }

  async write(calendarId: string | undefined, id: string, input: Change | undefined, tag?: string, following = false,
    seriesCapable = false) {
    const signal = AbortSignal.timeout(9000);
    const { calendarId: key, occurrence, file } = this.target(calendarId, id);
    return this.withCalendar(key, 'write', signal, (client, calendar) =>
      this.writeEvent(client, calendar, file, occurrence, input, tag, following, signal, seriesCapable));
  }

  // Owner-only resolution is separate from PATCH. It can release a reservation,
  // never create, shorten or delete an event. A fresh request cannot use an old token.
  async keepOriginal(calendarId: string | undefined, id: string, input: Change, tag: string, token: string) {
    const { calendarId: key, occurrence, file } = this.target(calendarId, id);
    if (!occurrence || input.scope !== 'following' || !strongTag.test(tag)) throw new CalendarError(400, 'Send the original split request.');
    const signal = AbortSignal.timeout(9000);
    return this.withCalendar(key, 'write', signal, async (client, calendar) => {
      if (calendar.readOnly) throw new CalendarError(403, 'This iCloud calendar is read-only.');
      const url = new URL(file + '.ics', calendar.url);
      const identity = splitIdentity(url, key, occurrence, tag, input);
      await withWriteClaim(this.claims, key, file, { ...identity, keepOriginal: token }, this.now, async guard => {
        const [original, replacement] = await Promise.all([
          this.readReplacement(client, url, signal), this.readReplacement(client, identity.url, signal),
        ]);
        if (original?.etag !== tag || replacement) {
          throw new CalendarError(409, 'The series changed. Check both events in Apple Calendar.');
        }
        await guard.verify();
      });
    });
  }

  private async writeEvent(client: CalDav, calendar: Collection, file: string, occurrence: string | undefined,
    input: Change | undefined, tag: string | undefined, following: boolean, signal: AbortSignal, seriesCapable: boolean) {
    const url = new URL(file + '.ics', calendar.url);
    if (calendar.readOnly) throw new CalendarError(403, 'This iCloud calendar is read-only.');
    if (input?.workMirror !== undefined || input?.noteId !== undefined || input?.reminders !== undefined) {
      throw new CalendarError(400, 'iCloud does not support work mirroring, note links or reminder changes here.');
    }
    if (tag === undefined) {
      if (!input || following || occurrence || input.scope || input.recurrence !== undefined) {
        throw new CalendarError(400, 'Jarvis can’t create repeating iCloud events yet.');
      }
      return this.observe('write', () => withWriteClaim(this.claims, calendar.id, file, undefined, this.now, async guard => {
        await guard.verify();
        await client.write(url, serialize(input, file, this.now(), this.timeZone), undefined, signal);
      }));
    }
    const identity = seriesCapable && occurrence && input?.scope === 'following'
      ? splitIdentity(url, calendar.id, occurrence, tag, input) : undefined;
    return withWriteClaim(this.claims, calendar.id, file, identity, this.now, guard =>
      this.updateEvent(client, url, file, occurrence, input, tag, following, signal, seriesCapable, identity, guard));
  }

  private async updateEvent(client: CalDav, url: URL, file: string, occurrence: string | undefined, input: Change | undefined,
    tag: string, following: boolean, signal: AbortSignal, seriesCapable: boolean,
    identity: ReturnType<typeof splitIdentity> | undefined, guard: WriteGuard) {
    const current = await this.observe('read', () => client.get(url, signal));
    if (!strongTag.test(tag) || tag !== current.etag) {
      if (identity && strongTag.test(tag) && strongTag.test(current.etag ?? '')) {
        const copy = await this.readReplacement(client, identity.url, signal);
        if (copy && identity.confirms(current.text, copy.text)) return;
      }
      throw new CalendarError(409, 'Refresh the calendar to see the current event.');
    }
    await this.observe('write', async () => {
      const update = async (text: string | undefined) => {
        await guard.verify();
        await client.write(url, text, tag, signal);
      };
      if (!repeats(current.text)) {
        if (following || occurrence || input?.scope) {
          throw new CalendarError(400, 'This iCloud event doesn’t repeat. Refresh the calendar.');
        }
        if (input?.recurrence !== undefined) {
          throw new CalendarError(400, 'Jarvis can’t turn a single iCloud event into a repeating one yet.');
        }
        const existing = checkWritable(current.text);
        return update(input && serialize(input, file, this.now(), this.timeZone, existing));
      }
      if (!input) {
        throw new CalendarError(400, 'Repeating iCloud events can’t be deleted in Jarvis. Delete them in Apple Calendar.');
      }
      if (!seriesCapable) throw new CalendarError(400, 'Update Jarvis to edit repeating iCloud events.');
      const series = recurringSeries(current.text);
      if (!series) {
        throw new CalendarError(400, 'This repeating event can’t be edited safely in Jarvis. Edit it in Apple Calendar.');
      }
      // The master ID means every date. An occurrence ID never widens beyond the scope the owner sent.
      if (occurrence === undefined) {
        if (input.scope) throw new CalendarError(400, 'Choose the date where the change should start.');
        return update(editSeries(series, input, this.now(), this.timeZone));
      }
      if (input.scope !== 'following') {
        return update(editOccurrence(series, occurrence, input, this.now(), this.timeZone));
      }
      if (!identity) throw new CalendarError(400, 'Choose the date where the change should start.');
      const split = splitSeries(series, occurrence, input, this.now(), this.timeZone, identity.slot);
      if (split.next === undefined) return update(split.text);
      await this.writeSplit(client, { url, text: split.text, tag },
        { url: identity.url, text: identity.mark(split.text, split.next) }, signal, guard);
    });
  }

  private async readReplacement(client: CalDav, url: URL, signal: AbortSignal) {
    try {
      const copy = await client.get(url, signal);
      if (!strongTag.test(copy.etag ?? '')) throw new PartlyChangedSeries();
      return copy;
    } catch (error) {
      if (error instanceof CalendarError && error.status === 404) return undefined;
      throw new PartlyChangedSeries();
    }
  }

  // Never compensate with DELETE. Even a matching preimage can change between GET and DELETE,
  // e.g. a concurrent retry may have just shortened the original. Resume from the fixed UID.
  private async writeSplit(client: CalDav, old: { url: URL; text: string; tag: string },
    next: { url: URL; text: string }, signal: AbortSignal, guard: WriteGuard) {
    let copy = await this.readReplacement(client, next.url, signal);
    if (!copy) {
      // An acknowledged or ambiguous create followed by a missing copy could be
      // a deletion in Apple Calendar. Never recreate it on a guess.
      if (guard.resuming) throw new PartlyChangedSeries(guard.offerRecovery());
      await guard.reserve();
      await guard.dispatch();
      let failed: unknown;
      try { await client.write(next.url, next.text, undefined, signal); }
      catch (error) {
        if (error instanceof CalendarError && [401, 403].includes(error.appleStatus ?? 0)) { guard.denied(); throw error; }
        failed = error;
      }
      copy = await this.readReplacement(client, next.url, AbortSignal.timeout(4000));
      if (!copy) {
        // A 5xx and an immediate 404 can precede a late commit. Preserve the
        // original provider error and the dispatched reservation in that case.
        if (failed instanceof CalendarError && failed.appleStatus) throw failed;
        throw new PartlyChangedSeries();
      }
      if (contents(copy.text) !== contents(next.text) && !(failed instanceof CalendarError && failed.status === 409)) {
        throw new PartlyChangedSeries();
      }
    }
    if (contents(copy.text) !== contents(next.text)) {
      throw new CalendarError(409, 'The following events differ. Check the series in Apple Calendar.');
    }
    await guard.dispatch();
    // Even an acknowledged PUT says nothing about a native client's concurrent edit
    // to the other resource. Confirm both halves before releasing the reservation.
    await client.write(old.url, old.text, old.tag, signal).catch(() => undefined);
    const check = AbortSignal.timeout(4000);
    const [earlier, later] = await Promise.all([
      this.readReplacement(client, old.url, check), this.readReplacement(client, next.url, check),
    ]);
    if (!earlier || !later || later.etag !== copy.etag || contents(earlier.text) !== contents(old.text) ||
        contents(later.text) !== contents(next.text)) throw new PartlyChangedSeries();
  }
}

export function byStart(left: Record<string, unknown>, right: Record<string, unknown>) {
  return Date.parse(String(left.start)) - Date.parse(String(right.start));
}
