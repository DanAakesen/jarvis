import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyRequest } from 'fastify';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, onTestFinished as afterFixture, vi } from 'vitest';
import { localDateTimeUtc } from '../calendar-time.js';
import { createApprovalInterpreter, type ApprovalInterpreter } from '../core/approval-interpreter.js';
import { vaultCredentials, type Account, type ICloudCredentials } from '../icloud/credentials.js';
import { ICloudCalendar } from '../icloud/calendar.js';
import { calendarDiscovery } from '../proactive/sources/calendar-reader.js';
import { defaultProactiveSettings } from '../proactive/store.js';
import { readWakeSources } from '../pi/brain/wake-sources.js';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { coreModule } from '../core/index.js';
import { toolCancel } from '../core/windows-origin.js';
import { ToolFailure, ToolRefusal } from '../core/tool-registry.js';
import * as nativeResults from '../core/native-results.js';
import { receiptOutcome } from '../pi/action-outcome.js';
import { confirmToolCall } from '../core/tool-calls.js';
import { createGoogleApiClient, GoogleApiError, type GoogleApiClient } from './api-client.js';
import { createGoogleTokenProvider } from './oauth.js';
import {
  mirrorEmailHash,
  recordWorkMirrorEmailChange,
  runWorkCalendarMirrorBackfill,
  WORK_MIRROR_BACKFILL_KEY,
  WORK_MIRROR_CLEANUP_KEY,
  WORK_MIRROR_EMAIL_KEY,
  WORK_MIRROR_PATCH_DELAY_MS,
  WORK_MIRROR_PRIVATE_KEY,
} from './calendar-mirror.js';
import { matchesReplacement } from './calendar-series.js';
import { createGoogleModule, travelLegIds } from './tools.js';
import { PendingGoogleActions } from './pending-actions.js';
import { googleWriteTurn } from './write-ledger.js';
import type { InternalSettingGuard, SettingsStore } from '../core/settings.js';

type Json = Record<string, unknown>;
interface Call { readonly method: string; readonly path: string; readonly ifMatch?: string; readonly sendUpdates?: string | null; readonly body?: unknown }

const now = () => new Date('2026-11-23T07:15:00Z');
const danMessage = { id: '101', sessionId: '7', role: 'dan', text: 'Please do it.', model: null, at: new Date('2026-11-23T07:00:00Z') };
const event = (id: string, summary: string | undefined, from: string, to: string, extra: Json = {}): Json => ({
  id, ...(summary === undefined ? {} : { summary }),
  start: { dateTime: `2026-11-23T${from}:00+01:00` }, end: { dateTime: `2026-11-23T${to}:00+01:00` }, ...extra,
});

/**
 * A Google client with a scripted calendar and mailbox: it lists and finds the events it is given, an unknown id is "not found",
 * and `fail` can make a request fail (`nth` counts the requests with that method and path).
 */
function scriptedGoogle(options: {
  events?: Json[];
  calendarProviders?: GoogleApiClient['calendarProviders'];
  calendars?: Json[];
  calendarList?: Json;
  secondary?: Json[];
  calendarPage?: (query: URLSearchParams) => Json;
  fail?: (call: Call, nth: number) => GoogleApiError | undefined;
  onRequest?: (call: Call, signal?: AbortSignal) => Promise<void> | void;
  normalizeCalendarWrite?: (event: Json) => Json;
  sent?: Json;
} = {}) {
  const events = options.events ?? [];
  const calls: Call[] = [];
  const client: GoogleApiClient = {
    calendarProviders: options.calendarProviders ?? [],
    async request(_api, path, { method = 'GET', ifMatch, body, signal }) {
      signal?.throwIfAborted();
      const call = { method, path: path.split('?')[0]!, sendUpdates: new URLSearchParams(path.split('?')[1] ?? '').get('sendUpdates'), ...(ifMatch ? { ifMatch } : {}), ...(body ? { body } : {}) };
      calls.push(call);
      await options.onRequest?.(call, signal);
      signal?.throwIfAborted();
      const failure = options.fail?.(call, calls.filter((other) => other.method === method && other.path === call.path).length);
      if (failure) throw failure;
      if (call.path === '/users/me/calendarList') return options.calendarList ?? { items: options.calendars ?? [{ id: 'fixture.owner@gmail.com', primary: true, accessRole: 'owner' }] };
      if (call.path.startsWith('/calendars/fixture%40group.calendar.google.com/events')) {
        const rows = options.secondary ?? [];
        if (path.includes('privateExtendedProperty')) return { items: [] };
        if (call.path.endsWith('/events')) return { items: rows };
        return rows.find(row => call.path.endsWith('/' + String(row.id)))!;
      }
      if (method === 'POST' && call.path === '/calendars/primary/events' && call.body && typeof call.body === 'object') {
        const normalized = options.normalizeCalendarWrite?.(call.body as Json) ?? { id: `created-${calls.length}`, ...(call.body as Json) };
        const inserted = { ...normalized, etag: '"written-v1"' } as Json;
        if (typeof inserted.id === 'string') events.push(inserted);
        return inserted;
      }
      if (method === 'PATCH' && call.body && typeof call.body === 'object') {
        const index = events.findIndex((item) => call.path.endsWith(`/${String(item.id)}`));
        if (index >= 0) events[index] = { ...events[index], ...(call.body as Json), etag: '"written-v2"' };
        return events[index] ?? { id: 'written' };
      }
      if (options.sent && call.path === '/users/me/messages/send') return options.sent;
      if (method !== 'GET') return { id: 'written' };
      if (call.path === '/calendars/primary/events') return options.calendarPage?.(new URLSearchParams(path.split('?')[1])) ?? { items: events };
      if (call.path === '/users/me/labels') return { labels: [{ id: 'Label_1', name: 'Travel' }] };
      const found = events.find((item) => call.path.endsWith(`/${String(item.id)}`));
      if (!found) throw new GoogleApiError('not-found', 404);
      return found;
    },
  };
  return { client, calls, events };
}

/** One tool call as the dispatcher reports it: the result, a refusal or a failure. */
function tools(options: Parameters<typeof scriptedGoogle>[0] = {}, settingsStore?: SettingsStore, pendingActions = new PendingGoogleActions(),
  provider?: GoogleApiClient) {
  const { client, calls, events } = scriptedGoogle(options);
  const module = createGoogleModule(provider ?? client, { timeZone: 'Europe/Copenhagen', now, pendingActions, ...(settingsStore ? { settingsStore } : {}) });
  const request = (message: typeof danMessage | null, wakeRunId?: string) => ({
    headers: wakeRunId ? { 'x-jarvis-brain': wakeRunId } : {}, principal: { objectId: 'owner' },
    agentPrincipal: wakeRunId ? { objectId: 'pi' } : null, ...(wakeRunId ? { jarvisPi: 'wake' } : {}), log: { error() {} },
    ...(message ? { jarvisConversationMessage: message } : {}),
  }) as unknown as FastifyRequest;
  const call = async (name: string, input: Json, message: typeof danMessage | null = danMessage, wakeRunId?: string, signal: AbortSignal = AbortSignal.timeout(5_000)) => {
    try {
      return { outcome: 'ok', result: await module.tools.find((tool) => tool.name === name)!.execute(input, request(message, wakeRunId), signal) };
    } catch (error) {
      if (error instanceof ToolRefusal) return { outcome: 'refused', result: { refused: error.message } };
      if (error instanceof ToolFailure) return { outcome: 'error', result: { error: error.message } };
      throw error;
    }
  };
  const readout = (name: string, result: unknown, input: Json, language?: 'da' | 'en') => module.tools.find((tool) => tool.name === name)!.readout?.(result, input, language);
  const evidence = (name: string, result: unknown, input: Json) => module.tools.find((tool) => tool.name === name)!.searchEvidence?.(result, input);
  return { call, calls, events, readout, evidence, pendingActions };
}

const writes = (calls: readonly Call[]) => calls.filter((call) => call.method !== 'GET');
const throttled = () => new GoogleApiError('throttled', 429);

// Google's page token is valid only for the original query.
function calendarPages(pages: Json[][]) {
  let original: string;
  return (query: URLSearchParams) => {
    const index = Number(query.get('pageToken') ?? 0);
    query.delete('pageToken');
    if (index === 0) original = query.toString();
    if (query.toString() !== original || !pages[index]) throw new GoogleApiError('rejected', 400);
    return { items: pages[index], ...(index + 1 < pages.length ? { nextPageToken: String(index + 1) } : {}) };
  };
}

describe('personal calendar coverage', () => {
  const calendars = [
    { id: 'fixture.owner@gmail.com', primary: true, accessRole: 'owner' },
    { id: 'fixture@group.calendar.google.com', dataOwner: 'fixture.owner@gmail.com', accessRole: 'reader' },
    { id: 'fixture.shared@gmail.com', accessRole: 'reader' },
    { id: 'shared@group.calendar.google.com', dataOwner: 'fixture.shared@gmail.com', accessRole: 'owner' },
    { id: 'work@example.test', accessRole: 'owner' },
    { id: 'feed@import.calendar.google.com', dataOwner: 'fixture.owner@gmail.com', accessRole: 'owner' },
    { id: 'unknown@group.calendar.google.com', accessRole: 'writer' },
    { id: 'team@group.calendar.google.com', dataOwner: 'work@example.test', accessRole: 'owner' },
  ];
  const booking = { subject: 'Workshop', startDateTime: '2026-11-23T09:00:00Z', endDateTime: '2026-11-23T11:00:00Z' };
  const slot = { startDateTime: booking.startDateTime, endDateTime: booking.endDateTime, durationMinutes: 30 };

  it('checks an owned secondary booking but never queries another person’s primary or group, work, feeds or unverified calendars', async () => {
    const secondary = [event('visit', booking.subject, '10:00', '12:00')];
    const { call, calls } = tools({ calendars, secondary });
    expect(await call('calendar_create_event', booking, null, 'wake')).toMatchObject({ outcome: 'refused',
      result: { refused: expect.stringContaining('already on the calendar') } });
    const agenda = await call('calendar_today_agenda', {});
    const id = (agenda.result as { events: Json[] }).events[0]!.id;
    expect(id).toMatch(/^pc_/u);
    expect(await call('calendar_list_events', { eventId: id })).toMatchObject({ result: { event: { id, subject: booking.subject } } });
    expect(await call('calendar_next_event', {})).toMatchObject({ result: { event: { id } } });
    expect(await call('calendar_find_free_slots', slot)).toMatchObject({ result: { slots: [] } });
    expect(calls.every(c => /^\/(?:users\/me\/calendarList|calendars\/(?:primary|fixture%40group.calendar.google.com)\/events)/u.test(c.path))).toBe(true);
    expect(writes(calls)).toEqual([]);
  });

  it.each([403, 404])('skips a stale secondary calendar (%i) and still writes the missing event to primary', async status => {
    const failure = new GoogleApiError(status === 403 ? 'forbidden' : 'not-found', status);
    const { call, calls } = tools({ calendars, fail: c => c.path.includes('fixture%40') ? failure : undefined });
    expect(await call('calendar_create_event', booking, null, 'wake')).toMatchObject({ result: { status: 'completed' } });
    expect(calls.some(c => c.path.includes('fixture%40'))).toBe(true);
    expect(writes(calls).map(c => c.path)).toEqual(['/calendars/primary/events']);
  });

  it('skips a zero-length event without losing the rest of the agenda', async () => {
    const { call } = tools({ events: [event('point', 'Marker', '09:00', '09:00'), event('visit', 'Visit', '10:00', '12:00')] });
    expect(await call('calendar_today_agenda', {})).toMatchObject({ result: { events: [{ id: 'visit' }] } });
  });

  describe('the words for a read the model never answered', () => {
    it('tells a verified empty day apart from one that could not be fully read, and names the day it covered', async () => {
      const { call, readout } = tools();
      const { result } = await call('calendar_today_agenda', {});
      expect(result).toMatchObject({ date: '2026-11-23', events: [] });
      expect(readout('calendar_today_agenda', result, {})).toBe('There is nothing in your calendar today, Monday 23 November.');
      expect(readout('calendar_today_agenda', { ...(result as Json), partial: true }, {})).toContain("couldn't read all of your calendars");
      // A result recorded before midnight is not "today" once the day has changed.
      expect(readout('calendar_today_agenda', { ...(result as Json), date: '2026-11-22' }, {})).toBe('There is nothing in your calendar on Sunday 22 November.');
    });

    it('reads the recorded agenda back and leaves the model-visible result unchanged', async () => {
      const { call, readout } = tools({ events: [event('visit', 'Visit', '10:00', '12:00')] });
      const { result } = await call('calendar_today_agenda', {});
      expect(readout('calendar_today_agenda', result, {})).toBe('You have one event today, Monday 23 November. 10:00 to 12:00, Visit.');
      expect(JSON.stringify(result)).not.toContain('You have one event');
    });

    it('answers in the language of the turn, from the same verified result', async () => {
      const { call, readout } = tools({ events: [event('visit', 'Visit', '10:00', '12:00')] });
      const empty = tools();
      const { result } = await call('calendar_today_agenda', {});
      expect(readout('calendar_today_agenda', result, {}, 'da')).toBe('Du har én aftale i dag, mandag den 23. november. 10:00 til 12:00, Visit.');
      expect(readout('calendar_today_agenda', (await empty.call('calendar_today_agenda', {})).result, {}, 'da')).toBe('Der er ikke noget i din kalender i dag, mandag den 23. november.');
      const input = { start: '2026-11-23', end: '2026-11-23' };
      const ranged = await call('calendar_list_events', input);
      expect(readout('calendar_list_events', ranged.result, input, 'da')).toContain('mandag den 23. november');
    });

    it('answers a ranged search from its own range, and not an event lookup or a result of another shape', async () => {
      const { call, readout } = tools({ events: [event('visit', 'Visit', '10:00', '12:00')] });
      const input = { start: '2026-11-23', end: '2026-11-23', query: 'visit' };
      const { result } = await call('calendar_list_events', input);
      expect(readout('calendar_list_events', result, input)).toBe('Your calendar on Monday 23 November has one event that matches that search. 10:00 to 12:00, Visit.');
      expect(readout('calendar_list_events', result, { eventId: 'visit' })).toBeUndefined();
      expect(readout('calendar_list_events', { event: { id: 'visit' } }, input)).toBeUndefined();
      expect(readout('calendar_list_events', result, { start: 'soon', end: 'later' })).toBeUndefined();
    });
  });

  it('uses primary silently for ordinary reads on an unverified owner but refuses free-slot verification on primary-only or list failure', async () => {
    const { call, calls } = tools({
      calendars: [{ ...calendars[0], id: 'owner@example.test' }, ...calendars.slice(1)],
      events: [event('visit', 'Visit', '10:00', '11:00')],
      fail: (c, nth) => c.path === '/users/me/calendarList' && nth === 3 ? throttled() : undefined,
    });
    expect(await call('calendar_today_agenda', {})).toMatchObject({ outcome: 'ok', result: { events: [{ id: 'visit' }] } });
    expect(await call('calendar_find_free_slots', slot)).toMatchObject({ outcome: 'error', result: { error: expect.stringContaining('incomplete') } });
    expect(await call('calendar_find_free_slots', slot)).toMatchObject({ outcome: 'error', result: { error: expect.stringContaining('incomplete') } });
    expect(calls.filter(c => c.path.includes('/events')).map(c => c.path)).toEqual(['/calendars/primary/events']);
  });

  it('leaves a failed read retryable and adds only the missing leg beside a free drive on a second provider', async () => {
    let incomplete = true;
    const drive = event('owner-leg', 'Drive Origin → Destination', '09:15', '10:00', { transparency: 'transparent' });
    const { call, calls } = tools({ calendarProviders: [
      { discover: async () => ({ state: 'not_connected' }) },
      { discover: async () => ({ state: 'connected', calendars: () => [{
        key: 'other:shared', exact: async id => id === drive.id ? drive : undefined,
        range: async () => ({ events: [drive], incomplete, truncated: false }),
      }] }) },
    ] });
    const there = { from: 'Origin', to: 'Destination', summary: 'Outbound estimate',
      startDateTime: '2026-11-23T08:00:00Z', endDateTime: booking.startDateTime };
    const plan = { ...booking, location: 'Destination', mailThreadId: 'confirmation',
      journey: { there, back: { from: there.to, to: there.from, summary: 'Return estimate',
        startDateTime: booking.endDateTime, endDateTime: '2026-11-23T12:00:00Z' } } };
    const create = (wake: string) => call('calendar_create_event', plan, null, wake);
    expect(await create('wake-1')).toMatchObject({ outcome: 'error', result: { error: expect.stringContaining('incomplete') } });
    expect(await call('calendar_find_free_slots', slot)).toMatchObject({ outcome: 'error' });
    expect(writes(calls)).toEqual([]);
    incomplete = false;
    const lists = () => calls.filter(c => c.path === '/users/me/calendarList').length;
    const before = lists();
    const added = await create('wake-1');
    expect(lists() - before).toBe(1);
    expect(added).toMatchObject({ result: { journey: { there: 'covered', back: 'added' }, retryJourney: false } });
    expect(receiptOutcome(declared('calendar_create_event'), plan, added.result)).toMatchObject({
      kind: 'changed', confirmation: expect.stringContaining('return travel added'),
    });
    expect(receiptOutcome(declared('calendar_create_event'), plan, (await create('wake-3')).result)).toEqual({ kind: 'unchanged' });
    expect(writes(calls).map(c => [c.path, (c.body as Json).summary])).toEqual([
      ['/calendars/primary/events', 'Workshop'], ['/calendars/primary/events', 'Return estimate'],
    ]);
  });

  it('marks calendar_list_events partial on incomplete range coverage while omitting partial on complete and maxResults-truncated reads', async () => {
    const range = { start: '2026-11-23', end: '2026-11-23' };

    // Complete empty read (with an unconnected optional provider) omits partial.
    const completeEmpty = tools({
      calendars,
      calendarProviders: [{ bestEffort: true, discover: async () => ({ state: 'not_connected' }) }],
    });
    const emptyOut = await completeEmpty.call('calendar_list_events', range);
    expect(emptyOut).toEqual({
      outcome: 'ok',
      result: { timeZone: 'Europe/Copenhagen', events: [], truncated: false },
    });
    expect('partial' in (emptyOut.result as Json)).toBe(false);

    // Complete nonempty read over maxResults reports truncated: true without partial.
    const completeTruncated = tools({
      calendars,
      events: [event('e1', 'First', '09:00', '10:00'), event('e2', 'Second', '11:00', '12:00')],
      secondary: [event('e3', 'Third', '13:00', '14:00')],
    });
    const truncOut = await completeTruncated.call('calendar_list_events', { ...range, maxResults: 2 });
    expect(truncOut).toMatchObject({
      outcome: 'ok',
      result: { events: [{ id: 'e1' }, { id: 'e2' }], truncated: true },
    });
    expect('partial' in (truncOut.result as Json)).toBe(false);
    // eventId path stays intact without partial.
    const byId = await completeTruncated.call('calendar_list_events', { eventId: 'e1' });
    expect(byId).toMatchObject({ outcome: 'ok', result: { event: { id: 'e1', subject: 'First' } } });
    expect('partial' in (byId.result as Json)).toBe(false);

    // Cached primaryOnly discovery marks both empty and nonempty range reads partial without altering legacy agenda or strict free slots.
    for (const primaryEvents of [[], [event('visit', 'Visit', '10:00', '11:00')]]) {
      const degradedList = tools({
        events: primaryEvents,
        fail: c => c.path === '/users/me/calendarList' ? new GoogleApiError('forbidden', 403) : undefined,
      });
      await calendarDiscovery.run({}, async () => {
        const first = await degradedList.call('calendar_list_events', range);
        const second = await degradedList.call('calendar_list_events', range);
        for (const out of [first, second]) {
          expect(out).toMatchObject({
            outcome: 'ok',
            result: { events: primaryEvents.map(e => ({ id: e.id })), truncated: false, partial: true },
          });
        }
        const agenda = await degradedList.call('calendar_today_agenda', {});
        expect(agenda).toMatchObject({ outcome: 'ok', result: { events: primaryEvents.map(e => ({ id: e.id })), truncated: false, partial: true } });
        expect(await degradedList.call('calendar_find_free_slots', slot)).toMatchObject({
          outcome: 'error', result: { error: expect.stringContaining('incomplete') },
        });
      });
      expect(degradedList.calls.filter(c => c.path === '/users/me/calendarList')).toHaveLength(1);
    }

    // Stale unavailable Google secondary calendar (403 empty, 404 nonempty) preserves best-effort events with partial: true.
    const secondaryEmpty = tools({
      calendars,
      fail: c => c.path.includes('fixture%40') ? new GoogleApiError('forbidden', 403) : undefined,
    });
    expect(await secondaryEmpty.call('calendar_list_events', range)).toEqual({
      outcome: 'ok',
      result: { timeZone: 'Europe/Copenhagen', events: [], truncated: false, partial: true, warning: expect.any(String) },
    });

    const secondaryNonEmpty = tools({
      calendars,
      events: [event('visit', 'Visit', '10:00', '11:00')],
      fail: c => c.path.includes('fixture%40') ? new GoogleApiError('not-found', 404) : undefined,
    });
    expect(await secondaryNonEmpty.call('calendar_list_events', range)).toMatchObject({
      outcome: 'ok',
      result: { events: [{ id: 'visit' }], truncated: false, partial: true },
    });

    // Optional provider discovery failure (empty) and incomplete range with maxResults truncation (nonempty) both set partial: true.
    const providerDown = tools({
      calendars,
      calendarProviders: [{ bestEffort: true, discover: async () => ({ state: 'unavailable' }) }],
    });
    expect(await providerDown.call('calendar_list_events', range)).toEqual({
      outcome: 'ok',
      result: { timeZone: 'Europe/Copenhagen', events: [], truncated: false, partial: true, warning: expect.any(String) },
    });

    const providerIncomplete = tools({
      calendars,
      events: [event('e1', 'First', '09:00', '10:00'), event('e2', 'Second', '11:00', '12:00')],
      calendarProviders: [{
        bestEffort: true,
        discover: async () => ({
          state: 'connected',
          calendars: () => [{
            key: 'icloud:family',
            exact: async () => undefined,
            range: async () => ({ events: [], incomplete: true, truncated: false }),
          }],
        }),
      }],
    });
    expect(await providerIncomplete.call('calendar_list_events', { ...range, maxResults: 1 })).toMatchObject({
      outcome: 'ok',
      result: { events: [{ id: 'e1' }], truncated: true, partial: true },
    });
  });
});

describe('bounded calendar pagination', () => {
  const meeting = (id: string) => event(id, id, '14:00', '15:00');
  const declined = (id: string) => ({ ...meeting(id), attendees: [{ self: true, responseStatus: 'declined' }] });

  it('lists a second-page meeting after a short first page and reports omitted meetings', async () => {
    const { call } = tools({ calendarPage: calendarPages([[meeting('A')], [meeting('B'), meeting('C')]]) });
    expect(await call('calendar_list_events', { start: '2026-11-23', end: '2026-11-24', maxResults: 2 }))
      .toMatchObject({ outcome: 'ok', result: { events: [{ id: 'A' }, { id: 'B' }], truncated: true } });
  });

  it.each([true, false])('finds the next meeting within the first 100 records (100th accepted: %s)', async accepted => {
    const { call } = tools({ calendarPage: calendarPages([
      Array.from({ length: 49 }, (_, i) => declined('first-' + i)),
      Array.from({ length: 50 }, (_, i) => declined('second-' + i)),
      [accepted ? meeting('hundredth') : declined('hundredth'), meeting('beyond-limit')],
    ]) });
    expect(await call('calendar_next_event', {})).toMatchObject({
      outcome: 'ok', result: { event: accepted ? { id: 'hundredth' } : null, truncated: !accepted },
    });
  });
});

describe('finding free time', () => {
  it('ignores events Dan declined and events that were cancelled', async () => {
    const declined = event('declined', 'Budget review', '14:00', '15:00', { attendees: [{ email: 'dan@example.com', self: true, responseStatus: 'declined' }] });
    const cancelled = event('cancelled', 'Cancelled workshop', '15:00', '16:00', { status: 'cancelled' });
    const { call } = tools({ events: [event('dentist', 'Dentist', '11:00', '12:00'), declined, cancelled] });
    expect(await call('calendar_find_free_slots', { startDateTime: '2026-11-23T09:00:00+01:00', endDateTime: '2026-11-23T17:00:00+01:00', durationMinutes: 60 }))
      .toMatchObject({ outcome: 'ok', result: { slots: [
        { start: '2026-11-23T08:00:00.000Z', end: '2026-11-23T10:00:00.000Z' }, { start: '2026-11-23T11:00:00.000Z', end: '2026-11-23T16:00:00.000Z' },
      ] } });
  });

  it('still blocks the time of an event saved without a title', async () => {
    const { call } = tools({ events: [event('untitled', undefined, '10:00', '11:00'), event('lunch', 'Lunch', '13:00', '14:00')] });
    expect(await call('calendar_find_free_slots', { startDateTime: '2026-11-23T09:00:00+01:00', endDateTime: '2026-11-23T12:00:00+01:00', durationMinutes: 30 }))
      .toMatchObject({ outcome: 'ok', result: { slots: [
        { start: '2026-11-23T08:00:00.000Z', end: '2026-11-23T09:00:00.000Z' }, { start: '2026-11-23T10:00:00.000Z', end: '2026-11-23T11:00:00.000Z' },
      ] } });
  });

  const dayWindow = { startDateTime: '2026-11-23T09:00:00+01:00', endDateTime: '2026-11-23T17:00:00+01:00', durationMinutes: 60 };
  const ownedCalendars = [
    { id: 'fixture.owner@gmail.com', primary: true, accessRole: 'owner' },
    { id: 'fixture@group.calendar.google.com', dataOwner: 'fixture.owner@gmail.com', accessRole: 'reader' },
    { id: 'work@example.test', accessRole: 'owner' },
  ];
  const incompleteError = { outcome: 'error', result: { error: expect.stringContaining('incomplete') } };

  it('returns verified empty and fully busy windows while preserving transparent, declined, overlapping, all-day and unconnected provider semantics', async () => {
    const empty = tools({
      calendars: ownedCalendars,
      calendarProviders: [{ bestEffort: true, discover: async () => ({ state: 'not_connected' }) }],
    });
    expect(await empty.call('calendar_find_free_slots', dayWindow)).toEqual({
      outcome: 'ok',
      result: {
        timeZone: 'Europe/Copenhagen',
        durationMinutes: 60,
        slots: [{
          start: '2026-11-23T08:00:00.000Z',
          end: '2026-11-23T16:00:00.000Z',
          startLocal: '23 November 2026 at 09:00',
          endLocal: '23 November 2026 at 17:00',
        }],
        truncated: false,
      },
    });
    expect(empty.calls.some(c => c.path.includes('work%40'))).toBe(false);

    const overlapping = tools({
      calendars: ownedCalendars,
      events: [
        event('outer', 'Outer', '10:00', '12:00'),
        event('inner', 'Inner', '10:30', '11:00'),
        event('free-all-day', 'Trip', '00:00', '00:00', { start: { date: '2026-11-23' }, end: { date: '2026-11-24' }, transparency: 'transparent' }),
      ],
      secondary: [
        event('overlap', 'Overlap', '11:30', '13:00'),
        event('declined-sec', 'Declined', '13:00', '15:00', { attendees: [{ self: true, responseStatus: 'declined' }] }),
      ],
    });
    expect(await overlapping.call('calendar_find_free_slots', dayWindow)).toMatchObject({
      outcome: 'ok',
      result: {
        truncated: false,
        slots: [
          { start: '2026-11-23T08:00:00.000Z', end: '2026-11-23T09:00:00.000Z' },
          { start: '2026-11-23T12:00:00.000Z', end: '2026-11-23T16:00:00.000Z' },
        ],
      },
    });

    const busyAllDay = tools({
      calendars: ownedCalendars,
      secondary: [{ id: 'ooo', summary: 'Out of office', start: { date: '2026-11-23' }, end: { date: '2026-11-24' } }],
    });
    expect(await busyAllDay.call('calendar_find_free_slots', dayWindow)).toEqual({
      outcome: 'ok',
      result: { timeZone: 'Europe/Copenhagen', durationMinutes: 60, slots: [], truncated: false },
    });
  });

  it.each([
    ['unavailable', async () => ({ state: 'unavailable' as const })],
    ['needs_sign_in', async () => ({ state: 'needs_sign_in' as const })],
    ['thrown error', async () => { throw new Error('Apple CalDAV unavailable'); }],
  ])('refuses free slots when an optional provider discovery fails (%s) while keeping ordinary reads working', async (_label, discover) => {
    const { call } = tools({
      events: [event('visit', 'Visit', '10:00', '11:00')],
      calendarProviders: [{ bestEffort: true, discover }],
    });
    await calendarDiscovery.run({}, async () => {
      expect(await call('calendar_today_agenda', {})).toMatchObject({ outcome: 'ok', result: { events: [{ id: 'visit' }] } });
      expect(await call('calendar_find_free_slots', dayWindow)).toMatchObject(incompleteError);
      expect(await call('calendar_list_events', { start: '2026-11-23', end: '2026-11-23' })).toMatchObject({
        outcome: 'ok', result: { events: [{ id: 'visit' }] },
      });
    });
  });

  it.each([
    ['rejected range', async () => { throw new Error('CalDAV timeout'); }],
    ['incomplete page', async () => ({ events: [], incomplete: true, truncated: false })],
    ['truncated page', async () => ({ events: [], incomplete: false, truncated: true })],
  ])('refuses free slots when an optional provider range fails or is partial (%s) even after cached discovery', async (_label, range) => {
    let healthy = true;
    const { call } = tools({
      events: [event('visit', 'Visit', '10:00', '11:00')],
      calendarProviders: [{
        bestEffort: true,
        discover: async () => ({ state: 'connected', calendars: () => [{
          key: 'icloud:personal',
          exact: async () => undefined,
          range: async () => healthy ? { events: [], incomplete: false, truncated: false } : range(),
        }] }),
      }],
    });
    await calendarDiscovery.run({}, async () => {
      expect(await call('calendar_today_agenda', {})).toMatchObject({ outcome: 'ok', result: { events: [{ id: 'visit' }] } });
      healthy = false;
      expect(await call('calendar_find_free_slots', dayWindow)).toMatchObject(incompleteError);
      expect(await call('calendar_today_agenda', {})).toMatchObject({ outcome: 'ok', result: { events: [{ id: 'visit' }] } });
    });
  });

  it.each([
    [400, new GoogleApiError('rejected', 400)],
    [403, new GoogleApiError('forbidden', 403)],
    [404, new GoogleApiError('not-found', 404)],
  ])('refuses free slots when a Google secondary calendar fails (%i) without breaking stale secondary skips on ordinary reads', async (status, failure) => {
    const { call } = tools({
      calendars: ownedCalendars,
      events: [event('visit', 'Visit', '10:00', '11:00')],
      fail: c => c.path.includes('fixture%40') ? failure : undefined,
    });
    expect(await call('calendar_find_free_slots', dayWindow)).toMatchObject(incompleteError);
    if (status !== 400) {
      expect(await call('calendar_today_agenda', {})).toMatchObject({ outcome: 'ok', result: { events: [{ id: 'visit' }] } });
    }
  });

  it.each([
    ['list 400', { fail: (c: Call) => c.path === '/users/me/calendarList' ? new GoogleApiError('rejected', 400) : undefined }],
    ['list 403', { fail: (c: Call) => c.path === '/users/me/calendarList' ? new GoogleApiError('forbidden', 403) : undefined }],
    ['list 429', { fail: (c: Call) => c.path === '/users/me/calendarList' ? throttled() : undefined }],
    ['list 503', { fail: (c: Call) => c.path === '/users/me/calendarList' ? new GoogleApiError('unavailable', 503) : undefined }],
    ['missing primary', { calendars: [{ id: 'fixture@group.calendar.google.com', dataOwner: 'fixture.owner@gmail.com', accessRole: 'owner' }] }],
    ['work-excluded primary', { calendars: [{ id: 'fixture.owner@gmail.com', primary: true, accessRole: 'owner' }] }],
  ])('refuses free slots on failed or degraded discovery (%s), including cached primary-only discovery', async (label, opts) => {
    const workSettings: SettingsStore | undefined = label === 'work-excluded primary'
      ? { read: async () => ({ [WORK_MIRROR_EMAIL_KEY]: JSON.stringify('fixture.owner@gmail.com') }), write: async () => {} }
      : undefined;
    const { call, calls } = tools({ events: [event('visit', 'Visit', '10:00', '11:00')], ...opts }, workSettings);
    await calendarDiscovery.run({}, async () => {
      if (label === 'list 400' || label === 'list 403' || label === 'missing primary' || label === 'work-excluded primary') {
        expect(await call('calendar_today_agenda', {})).toMatchObject({ outcome: 'ok', result: { events: [{ id: 'visit' }] } });
      }
      const eventsBefore = calls.filter(c => c.path.includes('/events')).length;
      expect(await call('calendar_find_free_slots', dayWindow)).toMatchObject(incompleteError);
      expect(calls.filter(c => c.path.includes('/events')).length).toBe(eventsBefore);
    });
  });

  it('refuses free slots on malformed calendar data across primary, optional providers and calendar list while legacy optional reads still recover', async () => {
    const badPrimary = tools({ events: [{ id: 'bad', summary: 'Corrupt', start: { dateTime: '2026-11-23T12:00:00Z' }, end: { dateTime: '2026-11-23T10:00:00Z' } }] });
    expect(await badPrimary.call('calendar_find_free_slots', dayWindow)).toMatchObject(incompleteError);

    const mixedAllDay = tools({ events: [{ id: 'mix', start: { date: '2026-11-23' }, end: { dateTime: '2026-11-23T12:00:00Z' } }] });
    expect(await mixedAllDay.call('calendar_find_free_slots', dayWindow)).toMatchObject(incompleteError);

    const badList = tools({ calendarList: { items: 'not-an-array' } });
    expect(await badList.call('calendar_find_free_slots', dayWindow)).toMatchObject(incompleteError);

    const truncatedGoogle = tools({ calendarPage: () => ({ items: [event('loop', 'Loop', '10:00', '11:00')], nextPageToken: 'same' }) });
    expect(await truncatedGoogle.call('calendar_find_free_slots', dayWindow)).toMatchObject(incompleteError);

    const badOptional = tools({
      events: [event('visit', 'Visit', '10:00', '11:00')],
      calendarProviders: [{
        bestEffort: true,
        discover: async () => ({ state: 'connected', calendars: () => [{
          key: 'icloud:family',
          exact: async () => undefined,
          range: async () => ({
            events: [null as unknown as Json, { id: 'bad-opt', start: { dateTime: 'not-a-date' }, end: { dateTime: '2026-11-23T12:00:00Z' } }],
            incomplete: false,
            truncated: false,
          }),
        }] }),
      }],
    });
    expect(await badOptional.call('calendar_today_agenda', {})).toMatchObject({ outcome: 'ok', result: { events: [{ id: 'visit' }] } });
    expect(await badOptional.call('calendar_find_free_slots', dayWindow)).toMatchObject(incompleteError);
  });

  it('propagates cancellation before discovery, during optional provider discovery and during range reads without emitting free slots', async () => {
    const preAborted = new AbortController();
    preAborted.abort(new DOMException('cancelled', 'AbortError'));
    const pre = tools();
    await expect(pre.call('calendar_find_free_slots', dayWindow, danMessage, undefined, preAborted.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(pre.calls).toEqual([]);

    const duringDiscover = new AbortController();
    const discoverRun = tools({
      calendarProviders: [{
        bestEffort: true,
        discover: async (signal) => {
          duringDiscover.abort(new DOMException('cancelled', 'AbortError'));
          expect(signal.aborted).toBe(true);
          // Match ICloudCalendar converting aborted discovery into an unavailable error.
          throw new Error('Calendar unavailable');
        },
      }],
    });
    await expect(discoverRun.call('calendar_find_free_slots', dayWindow, danMessage, undefined, duringDiscover.signal)).rejects.toMatchObject({ name: 'AbortError' });

    const duringRange = new AbortController();
    const rangeRun = tools({
      calendarProviders: [{
        bestEffort: true,
        discover: async () => ({ state: 'connected', calendars: (signal) => [{
          key: 'icloud:family',
          exact: async () => undefined,
          range: async () => {
            duringRange.abort(new DOMException('cancelled', 'AbortError'));
            expect(signal.aborted).toBe(true);
            throw new Error('Calendar unavailable');
          },
        }] }),
      }],
    });
    await expect(rangeRun.call('calendar_find_free_slots', dayWindow, danMessage, undefined, duringRange.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('all-day entries read back by the days they cover', () => {
  const trip = { id: 'trip', etag: '"t"', summary: 'Trip', start: { date: '2026-11-24' }, end: { date: '2026-11-27' } };
  // Google's end stays exclusive; the model also gets the last day, so it never reports the day after.
  const read = { start: '2026-11-24', end: '2026-11-27', allDay: true, endExclusive: true, lastDay: '2026-11-26' };

  it('names the last day on agenda, search, detail and next reads, and in the delete question', async () => {
    const { call } = tools({ events: [trip] });
    expect(await call('calendar_today_agenda', {})).toMatchObject({ result: { events: [read] } });
    expect(await call('calendar_list_events', { start: '2026-11-24', end: '2026-11-30' })).toMatchObject({ result: { events: [read] } });
    expect(await call('calendar_list_events', { eventId: 'trip' })).toMatchObject({ result: { event: read } });
    expect(await call('calendar_next_event', {})).toMatchObject({ result: { event: read } });
    expect(await call('calendar_delete_event', { eventId: 'trip' }))
      .toMatchObject({ result: { summary: 'Delete "Trip" (2026-11-24 to 2026-11-26, all day) from Google Calendar.' } });
  });

  it('describes created and series entries without presenting the exclusive end as a day', async () => {
    const created = await tools().call('calendar_create_events', { events: [
      { subject: 'One', startDate: '2026-12-01', endDate: '2026-12-02' }, { subject: 'Two', startDate: '2026-12-03', endDate: '2026-12-05' },
    ] });
    expect((created.result as { items: Json[] }).items.map(item => item.summary)).toEqual([
      'Create "One" as an all-day event on 2026-12-01; attendees: none.',
      'Create "Two" as an all-day event from 2026-12-03 through 2026-12-04 (inclusive); attendees: none.',
    ]);
    const master = { id: 'camp', etag: '"m"', summary: 'Camp', recurrence: ['RRULE:FREQ=WEEKLY;COUNT=3'], start: { date: '2026-11-24' }, end: { date: '2026-11-27' } };
    const occurrence = { ...master, id: 'camp_20261201', recurrence: undefined, recurringEventId: 'camp', originalStartTime: { date: '2026-12-01' },
      start: { date: '2026-12-01' }, end: { date: '2026-12-04' } };
    const { call, calls } = tools({ events: [master, occurrence] });
    expect(await call('calendar_move_event', { eventId: 'camp_20261201', scope: 'series', startDate: '2026-12-02', endDate: '2026-12-05' }))
      .toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('ends 2026-11-27 (exclusive, so the last day is 2026-11-26)') } });
    expect(writes(calls)).toEqual([]);
  });
});

describe('the words for a next event or free time the model never answered', () => {
  const dayWindow = { startDateTime: '2026-11-23T09:00:00+01:00', endDateTime: '2026-11-23T17:00:00+01:00', durationMinutes: 60 };
  const meeting = (id: string) => event(id, id, '14:00', '15:00');

  it('names the next event from the verified result in both languages, and leaves the model-visible result unchanged', async () => {
    const { call, readout } = tools({ events: [event('visit', 'Visit', '10:00', '12:00')] });
    const { result } = await call('calendar_next_event', {});
    expect(readout('calendar_next_event', result, {})).toBe('Your next event is Monday 23 November, 10:00 to 12:00, Visit.');
    expect(readout('calendar_next_event', result, {}, 'da')).toBe('Din næste aftale er mandag den 23. november, 10:00 til 12:00, Visit.');
    expect(JSON.stringify(result)).not.toContain('Your next event');
  });

  it('says nothing is coming only when the search finished, and not when it stopped at the page limit', async () => {
    const empty = tools();
    const finished = (await empty.call('calendar_next_event', {})).result;
    const none = empty.readout('calendar_next_event', finished, {});
    expect(none).toContain('nothing in your calendar in the next 60 days');
    const declined = (id: string) => ({ ...meeting(id), attendees: [{ self: true, responseStatus: 'declined' }] });
    const busy = tools({ calendarPage: calendarPages([
      Array.from({ length: 49 }, (_, i) => declined('first-' + i)),
      Array.from({ length: 50 }, (_, i) => declined('second-' + i)),
      [declined('hundredth'), meeting('beyond-limit')],
    ]) });
    const stopped = (await busy.call('calendar_next_event', {})).result;
    expect(stopped).toMatchObject({ event: null, truncated: true });
    for (const language of ['en', 'da'] as const) {
      expect(busy.readout('calendar_next_event', stopped, {}, language)).not.toBe(empty.readout('calendar_next_event', finished, {}, language));
    }
  });

  it('never calls the next event certain, or none coming, when a calendar could not be read, and leaves a complete read as it was', async () => {
    const providerDown = (): GoogleApiClient['calendarProviders'] => [{ bestEffort: true, discover: async () => ({ state: 'unavailable' }) }];
    const found = tools({ events: [event('visit', 'Visit', '10:00', '12:00')], calendarProviders: providerDown() });
    const seen = (await found.call('calendar_next_event', {})).result;
    expect(seen).toMatchObject({ event: { id: 'visit' }, truncated: false, partial: true, warning: expect.any(String) });
    expect(found.readout('calendar_next_event', seen, {}))
      .toBe('The next event I found is Monday 23 November, 10:00 to 12:00, Visit. Some calendars could not be read, so there may be an earlier one.');
    expect(found.readout('calendar_next_event', seen, {}, 'da')).toContain('Den næste aftale, jeg fandt, er mandag den 23. november');
    const none = tools({ calendarProviders: providerDown() });
    const unseen = (await none.call('calendar_next_event', {})).result;
    expect(unseen).toMatchObject({ event: null, truncated: false, partial: true });
    expect(none.readout('calendar_next_event', unseen, {})).toContain("can't say whether");
    expect(none.readout('calendar_next_event', unseen, {}, 'da')).toContain('kan ikke sige');
    const whole = tools({ events: [event('visit', 'Visit', '10:00', '12:00')] });
    const complete = (await whole.call('calendar_next_event', {})).result;
    expect(complete).not.toHaveProperty('partial');
    expect(complete).not.toHaveProperty('warning');
    expect(whole.readout('calendar_next_event', complete, {})).toBe('Your next event is Monday 23 November, 10:00 to 12:00, Visit.');
  });

  it('lists the open stretches of the asked window in both languages, and says plainly when none is open', async () => {
    const { call, readout } = tools({ events: [event('dentist', 'Dentist', '11:00', '12:00')] });
    const { result } = await call('calendar_find_free_slots', dayWindow);
    expect(readout('calendar_find_free_slots', result, dayWindow)).toBe(
      'You have 2 open stretches of at least 60 minutes on Monday 23 November between 09:00 and 17:00. 09:00 to 11:00. 12:00 to 17:00.',
    );
    expect(readout('calendar_find_free_slots', result, dayWindow, 'da')).toContain('Du har 2 ledige tidsrum');
    const full = tools({ events: [event('all-day', 'Offsite', '00:00', '23:59')] });
    const { result: none } = await full.call('calendar_find_free_slots', dayWindow);
    expect(none).toMatchObject({ slots: [] });
    expect(full.readout('calendar_find_free_slots', none, dayWindow)).toContain('no open stretch');
  });

  it('gives no words for a window it cannot read, or a result of another shape', async () => {
    const { call, readout } = tools();
    const { result } = await call('calendar_find_free_slots', dayWindow);
    expect(readout('calendar_find_free_slots', result, { startDateTime: 'soon', endDateTime: 'later' })).toBeUndefined();
    expect(readout('calendar_find_free_slots', { event: null }, dayWindow)).toBeUndefined();
    expect(readout('calendar_next_event', { slots: [] }, {})).toBeUndefined();
  });

  it('keeps a mail search as evidence of the search, never as what a message says, and a calendar answer as the answer', () => {
    const { evidence } = tools();
    expect(evidence('mail_search', { messages: [] }, { query: 'invoice' })).toBe(true);
    expect(evidence('calendar_next_event', { event: null }, {})).toBeUndefined();
  });
});

describe('repeating a write', () => {
  const create = { subject: 'Dentist', startDateTime: '2026-11-26T14:00:00+01:00', endDateTime: '2026-11-26T14:45:00+01:00' };
  const batch = {
    events: [
      { subject: 'Train to Aarhus', startDateTime: '2026-12-04T08:12:00+01:00', endDateTime: '2026-12-04T10:55:00+01:00' },
      { subject: 'Dinner with Lars', startDateTime: '2026-12-04T19:00:00+01:00', endDateTime: '2026-12-04T21:30:00+01:00' },
    ],
  };

  it('changes an owner appointment once with its receipt, keeps his later edits and matches Jarvis writes after restart', async () => {
    const wake = '00000000-0000-4000-8000-000000000701';
    const values = new Map<string, string>();
    const store = { read: async () => ({}), readInternal: async (key: string) => values.get(key),
      writeInternal: async (key: string, value: string) => { values.set(key, value); } } as SettingsStore;
    const ownerEvent = event('appointment', 'Sample', '14:00', '15:00', { etag: '"owner"' });
    const first = tools({ events: [ownerEvent] }, store);
    const leg = { toEventId: 'appointment', summary: 'Travel', from: 'Sample A', to: 'Sample B',
      startDateTime: '2026-11-23T12:00:00Z', endDateTime: '2026-11-23T13:00:00Z' };
    await first.call('calendar_add_travel_buffer', leg, null, wake);
    const { call, calls, events } = tools({ events: first.events }, store);
    const update = (eventId: string, title: string) => call('calendar_update_event', { eventId, title }, null, wake);
    // Dan's own appointment: a wake may change it, and says from what to what.
    const later = { eventId: 'appointment', startDateTime: '2026-11-23T15:00:00+01:00', endDateTime: '2026-11-23T16:00:00+01:00' };
    const moved = await call('calendar_update_event', later, null, wake);
    expect(moved).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(receiptOutcome(declared('calendar_update_event'), later, moved.result)).toEqual({ kind: 'changed',
      confirmation: 'I changed the event "Sample" on your calendar: time from 23 Nov 14:00–15:00 to 23 Nov 15:00–16:00.' });
    expect(writes(calls)[0]).toMatchObject({ ifMatch: '"owner"' });
    // Once Dan edits it again, his edit sticks.
    Object.assign(events[0]!, { etag: '"owner-edit"', summary: 'Sample, his time' });
    expect(await update('appointment', 'Moved')).toEqual({ outcome: 'refused',
      result: { refused: 'Dan changed this event after I last wrote it. Leave it unchanged and do not retry.' } });
    const id = travelLegIds('appointment').there;
    expect(await update(id, 'Revised travel')).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(await update(id, 'Revised travel')).toMatchObject({ outcome: 'ok', result: { changed: false } });
    expect(writes(calls)[1]).toMatchObject({ ifMatch: '"written-v1"' });
    Object.assign(events[1]!, { etag: '"owner-edit"', start: { dateTime: '2026-11-23T11:15:00Z' } });
    expect(await update(id, 'Travel')).toMatchObject({ outcome: 'refused' });
    // An entry Jarvis made from mail, with no proof of its last write, stays as it is.
    events.push(event('from-mail', 'Booked', '18:00', '19:00', { etag: '"v1"', extendedProperties: { private: { jarvisMailThread: 'thread-1' } } }));
    expect(await update('from-mail', 'Renamed')).toEqual({ outcome: 'refused',
      result: { refused: 'I cannot verify this is still the event I added. Leave it unchanged and do not retry.' } });
    expect(writes(calls)).toHaveLength(2);
  });

  it('does not mistake an exclusive all-day end date for a one-day-longer PI update', async () => {
    const allDay = {
      id: 'all-day', summary: 'Conference', start: { date: '2026-12-07' }, end: { date: '2026-12-08' }, etag: '"all-day-v1"',
    };
    const { call, calls } = tools({ normalizeCalendarWrite: () => allDay });
    await call('calendar_create_event', { subject: 'Conference', startDate: '2026-12-07', endDate: '2026-12-08' },
      null, '00000000-0000-4000-8000-000000000700');
    expect(await call('calendar_update_event', {
      eventId: 'all-day', startDateTime: '2026-12-07T00:00:00+01:00', endDateTime: '2026-12-09T00:00:00+01:00',
    }, null, '00000000-0000-4000-8000-000000000703')).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(calls.find(item => item.method === 'PATCH')).toMatchObject({
      path: '/calendars/primary/events/all-day', sendUpdates: 'none', ifMatch: '"written-v1"',
      body: {
        start: { dateTime: '2026-12-06T23:00:00.000Z', timeZone: 'Europe/Copenhagen' },
        end: { dateTime: '2026-12-08T23:00:00.000Z', timeZone: 'Europe/Copenhagen' },
      },
    });
  });

  it('converts an all-day event when a wake explicitly requests timed midnight boundaries', async () => {
    const allDay = {
      id: 'all-day-midnight', summary: 'Conference', start: { date: '2026-12-07' }, end: { date: '2026-12-08' }, etag: '"all-day-v1"',
    };
    const { call, calls } = tools({ normalizeCalendarWrite: () => allDay });
    await call('calendar_create_event', { subject: 'Conference', startDate: '2026-12-07', endDate: '2026-12-08' },
      null, '00000000-0000-4000-8000-000000000700');
    expect(await call('calendar_update_event', {
      eventId: 'all-day-midnight', startDateTime: '2026-12-07T00:00:00+01:00', endDateTime: '2026-12-08T00:00:00+01:00',
    }, null, '00000000-0000-4000-8000-000000000704')).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(calls.find(item => item.method === 'PATCH')).toMatchObject({
      path: '/calendars/primary/events/all-day-midnight', sendUpdates: 'none', ifMatch: '"written-v1"',
      body: {
        start: { dateTime: '2026-12-06T23:00:00.000Z', timeZone: 'Europe/Copenhagen' },
        end: { dateTime: '2026-12-07T23:00:00.000Z', timeZone: 'Europe/Copenhagen' },
      },
    });
  });

  it('checks a second page before adding a same-titled event in a wake', async () => {
    const same = { id: 'second', summary: 'Sample', start: { date: '2026-11-23' }, end: { date: '2026-11-24' } };
    const { call, calls } = tools({ calendarPage: calendarPages([[], [same]]) });
    const result = await call('calendar_create_event', { subject: 'Sample', startDate: '2026-11-23', endDate: '2026-11-24' },
      null, '00000000-0000-4000-8000-000000000701');
    expect(result).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('already on the calendar') } });
    expect(writes(calls)).toHaveLength(0);
  });

  it('lets a wake create a guest-free event once, without Google updates, and refuses guests or a same-titled event at that time', async () => {
    const wake = '00000000-0000-4000-8000-000000000702';
    const stay = { subject: 'Invented stay', startDate: '2026-11-26', endDate: '2026-11-28', location: 'Invented place' };
    const { call, calls } = tools({ normalizeCalendarWrite: (body) => ({ id: 'created-stay', ...body }) });
    const guest = (input: Json) => ({ ...input, attendees: ['guest@example.com'] });
    expect(await call('calendar_create_event', guest(stay), null, wake))
      .toEqual({ outcome: 'refused', result: { refused: 'Background calendar changes cannot change guests or send invitations.' } });
    expect(writes(calls)).toHaveLength(0);

    expect(await call('calendar_create_event', stay, null, wake))
      .toMatchObject({ outcome: 'ok', result: { status: 'completed', eventId: 'created-stay' } });
    expect(writes(calls)).toEqual([expect.objectContaining({ method: 'POST', sendUpdates: 'none', body: { summary: 'Invented stay', start: { date: '2026-11-26' }, end: { date: '2026-11-28' }, location: 'Invented place' } })]);
    // A later wake finds the entry, whatever its case, and adds nothing.
    expect(await call('calendar_create_event', { ...stay, subject: ' invented STAY ' }, null, '00000000-0000-4000-8000-000000000705'))
      .toEqual({ outcome: 'refused', result: { refused: 'This event is already on the calendar, with the same title, time and place. Nothing was created.' } });
    expect(writes(calls)).toHaveLength(1);
  });

  it('adds a wake booking that shares a title but not the time or place, and refuses only the same entry', async () => {
    const booked = event('booked', 'Invented class', '10:00', '11:00', {
      location: 'Invented Hall, 1 Sample Street', extendedProperties: { private: { jarvisMailThread: 'thread-a' } },
    });
    const events = [booked];
    // The scripted client would otherwise answer Google's mail-thread lookup with every event.
    const { call, calls } = tools({ events, calendarPage: query => ({ items: query.has('privateExtendedProperty') ? [] : events }) });
    const add = (from: string, to: string, extra: Json = {}) => call('calendar_create_event', {
      subject: 'Invented class', startDateTime: `2026-11-23T${from}:00+01:00`, endDateTime: `2026-11-23T${to}:00+01:00`, ...extra,
    }, null, '00000000-0000-4000-8000-000000003021');
    for (const extra of [{}, { location: 'Invented Hall' }, { location: 'Invented Hall', mailThreadId: 'threadb' }]) {
      expect(await add('10:00', '11:00', extra)).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('same title, time and place') } });
    }
    expect(writes(calls)).toEqual([]);
    for (const [from, to, extra] of [
      ['10:00', '12:00', {}], ['10:30', '11:00', {}], ['10:00', '11:00', { location: 'Other Hall', mailThreadId: 'threadc' }],
    ] as const) {
      expect(await add(from, to, extra)).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    }
    expect(writes(calls)).toHaveLength(3);
  });

  it.each([false, true])('links both legs to one confirmation and retries only a missing leg (interrupted=%s)', async interrupted => {
    const { call, calls, events } = tools({
      fail: (c, n) => interrupted && c.method === 'POST' && n === 2 ? throttled() : undefined,
    });
    const leg = { from: 'Origin', to: 'Destination', summary: 'Outbound estimate',
      startDateTime: '2026-12-20T08:00:00Z', endDateTime: '2026-12-20T09:00:00Z' };
    const booking = {
      subject: 'Workshop', location: 'Destination', mailThreadId: 'original-1',
      startDateTime: '2026-12-20T09:00:00Z', endDateTime: '2026-12-20T11:00:00Z',
      journey: { there: leg, back: { ...leg, from: leg.to, to: leg.from, summary: 'Return estimate',
        startDateTime: '2026-12-20T11:00:00Z', endDateTime: '2026-12-20T12:00:00Z' } },
    };
    const create = (n: number) => call('calendar_create_event', booking, null, '00000000-0000-4000-8000-00000000070' + n);
    const first = await create(1);
    expect(first).toMatchObject({ outcome: 'ok', result: { status: 'completed', retryJourney: interrupted,
      journey: { there: interrupted ? 'retry' : 'added', back: 'added' } } });
    expect(receiptOutcome(declared('calendar_create_event'), booking, first.result)).toMatchObject({
      kind: 'changed', confirmation: expect.stringContaining(interrupted ? 'outbound travel still needs checking' : 'outbound travel added, return travel added'),
    });
    const primary = String(events[0]!.id);
    const legs = travelLegIds(primary);
    if (interrupted) events.find(e => e.id === legs.back)!.status = 'cancelled';
    const retry = await create(interrupted ? 1 : 2);
    expect(retry).toMatchObject({ outcome: 'ok', result: { eventId: primary, resumed: true, retryJourney: false,
      journey: { there: interrupted ? 'added' : 'covered', back: interrupted ? 'removed' : 'covered' } } });
    if (interrupted) {
      expect(receiptOutcome(declared('calendar_create_event'), booking, retry.result)).toMatchObject({
        kind: 'changed', confirmation: expect.not.stringMatching(/return|conflict/u),
      });
    }
    expect(events.map(e => e.id).sort()).toEqual([primary, legs.there, legs.back].sort());
    expect(writes(calls).filter(c => c.method === 'PATCH')).toEqual([]);
    const again = await create(3);
    expect(receiptOutcome(declared('calendar_create_event'), booking, again.result)).toEqual({ kind: 'unchanged' });
    const later = await call('calendar_create_event', { ...booking, startDateTime: '2026-12-27T09:00:00Z',
      endDateTime: '2026-12-27T11:00:00Z', journey: { there: 'not_needed', back: 'not_needed' } },
    null, '00000000-0000-4000-8000-000000000704');
    expect(later).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('tell Dan in one line') } });
    expect(writes(calls)).toHaveLength(interrupted ? 4 : 3);
  });

  it('keys a wake entry to its mail thread, so a reworded or later entry from the same thread is never added, even after a deletion', async () => {
    const { call, calls, events } = tools({ normalizeCalendarWrite: (body) => ({ id: 'thread-stay', ...body }) });
    const stay = { subject: 'Invented stay', startDate: '2026-12-20', endDate: '2026-12-22', mailThreadId: 'thread1a' };
    expect(await call('calendar_create_event', stay, null, '00000000-0000-4000-8000-000000000707')).toMatchObject({ outcome: 'ok' });
    expect(writes(calls)[0]?.body).toMatchObject({ extendedProperties: { private: { jarvisMailThread: 'thread1a' } } });
    // Google returns a deleted event for the thread key, but without its properties.
    events[0]!.status = 'cancelled';
    delete events[0]!.extendedProperties;
    expect(await call('calendar_create_event', { ...stay, subject: 'Reworded stay', startDate: '2026-12-21' }, null, '00000000-0000-4000-8000-000000000708'))
      .toEqual({ outcome: 'refused', result: { refused: 'Google Calendar already has an event from this mail thread, or had one that was deleted. Nothing was created. If this mail is a new booking in the same thread, tell Dan in one line.' } });
    expect(writes(calls)).toHaveLength(1);
  });

  it('never sends mail, deletes, moves or batch-creates for Dan in a wake, and leaves the owner path as it was', async () => {
    const { call, calls } = tools({ events: [event('planning', 'Planning', '10:00', '11:00', { etag: '"v1"' })] });
    const wake = '00000000-0000-4000-8000-000000000709';
    const refusals = await Promise.all([
      call('mail_send', { to: ['someone@example.com'], subject: 'Invented', body: 'Invented.' }, null, wake),
      call('calendar_delete_event', { eventId: 'planning' }, null, wake),
      call('calendar_move_event', { eventId: 'planning', startDateTime: '2026-11-23T12:00:00+01:00', endDateTime: '2026-11-23T13:00:00+01:00' }, null, wake),
      call('mail_delete_draft', { draftId: 'draft-1' }, null, wake),
      call('calendar_create_events', { events: [
        { subject: 'One', startDate: '2026-12-01', endDate: '2026-12-02' }, { subject: 'Two', startDate: '2026-12-03', endDate: '2026-12-04' },
      ] }, null, wake),
    ]);
    expect(refusals.map(({ outcome }) => outcome)).toEqual(Array(5).fill('refused'));
    expect(calls).toEqual([]);
    expect(await call('mail_send', { to: ['someone@example.com'], subject: 'Invented', body: 'Invented.' }))
      .toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
  });

  it('tries again when Google refused the first attempt before changing anything', async () => {
    const { call, calls } = tools({ fail: (item, nth) => (item.method === 'POST' && nth === 1 ? throttled() : undefined) });
    expect(await call('calendar_create_event', create))
      .toMatchObject({ outcome: 'error', result: { error: 'Google is rate-limiting requests. Try again shortly.' } });
    expect(await call('calendar_create_event', create)).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(writes(calls)).toHaveLength(2);
  });

  it('does not send again when the first attempt may have gone through', async () => {
    const { call, calls } = tools({ fail: (item, nth) => (item.method === 'POST' && nth === 1 ? new GoogleApiError('uncertain', 500) : undefined) });
    const first = await call('calendar_create_event', create);
    expect(first.outcome).toBe('error');
    expect(await call('calendar_create_event', create)).toEqual(first);
    expect(writes(calls)).toHaveLength(1);
  });

  it('does not send again after it succeeded, and marks the replay', async () => {
    const { call, calls } = tools();
    const mail = { to: ['maria.jensen@example.com'], subject: 'Lunch', body: 'See you at one.' };
    const first = await call('mail_send', mail);
    expect(first).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(first.result).not.toHaveProperty('confirmationCode');
    const replay = await call('mail_send', mail);
    expect(replay).toEqual({
      outcome: 'ok',
      result: { ...(first.result as Record<string, unknown>), replayed: true },
    });
    expect(confirmToolCall('mail_send', 'ok', replay.result)).toBe('Already handled; nothing was changed.');
    expect(writes(calls)).toHaveLength(1);
  });

  it('reports a 2xx calendar create with no id in the body as unverified, not completed', async () => {
    const { call } = tools({ normalizeCalendarWrite: (body) => ({ ...body }) });
    const response = await call('calendar_create_event', create);
    expect(response).toMatchObject({
      outcome: 'ok',
      result: {
        status: 'unverified',
        detail: expect.stringContaining('did not return an event id'),
      },
    });
    expect(confirmToolCall('calendar_create_event', 'ok', response.result)).toContain('did not return an event id');
  });

  it('tries a batch again when none of its events was created', async () => {
    const { call, calls } = tools({ fail: (item, nth) => (item.method === 'POST' && nth === 1 ? throttled() : undefined) });
    expect(await call('calendar_create_events', batch)).toMatchObject({
      outcome: 'ok',
      result: {
        status: 'partial',
        detail: '0 of 2 calendar events confirmed. 1 failed. 1 not attempted.',
        items: [{ status: 'failed' }, { status: 'not_attempted' }],
      },
    });
    expect(await call('calendar_create_events', batch)).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(writes(calls)).toHaveLength(3);
  });

  it('does not create the events of a batch again when its first attempt may have gone through', async () => {
    const { call, calls } = tools({ fail: (item, nth) => (item.method === 'POST' && nth === 1 ? new GoogleApiError('uncertain', 500) : undefined) });
    const first = await call('calendar_create_events', batch);
    expect(first).toMatchObject({ result: { status: 'partial', items: [
      { status: 'unverified', detail: 'The result is unverified. Check the calendar before trying again.' }, { status: 'not_attempted' },
    ] } });
    const replay = await call('calendar_create_events', batch);
    expect(replay).toEqual({
      outcome: 'ok',
      result: { ...(first.result as Record<string, unknown>), replayed: true },
    });
    expect(confirmToolCall('calendar_create_events', 'ok', replay.result)).toBe((first.result as Json).detail);
    expect(writes(calls)).toHaveLength(1);
  });

  it('does not create the events of a partly created batch twice', async () => {
    const { call, calls } = tools({ fail: (item, nth) => (item.method === 'POST' && nth === 2 ? throttled() : undefined) });
    const first = await call('calendar_create_events', batch);
    expect(first).toMatchObject({ result: { status: 'partial', items: [{ status: 'completed' }, { status: 'failed' }] } });
    const replay = await call('calendar_create_events', batch);
    expect(replay).toEqual({
      outcome: 'ok',
      result: { ...(first.result as Record<string, unknown>), replayed: true },
    });
    expect(confirmToolCall('calendar_create_events', 'ok', replay.result)).toBe((first.result as Json).detail);
    expect(writes(calls)).toHaveLength(2);
  });

  it('says plainly when too many changes were made in the last ten minutes', async () => {
    const { call } = tools();
    for (let index = 0; index < 50; index += 1) {
      expect(await call('calendar_create_event', { ...create, subject: `Booking ${index}` })).toMatchObject({ outcome: 'ok' });
    }
    expect(await call('calendar_create_event', { ...create, subject: 'One too many' })).toMatchObject({
      outcome: 'refused',
      result: { refused: 'Too many calendar and mail changes were requested in the last 10 minutes (the limit is 50). Wait a few minutes and try again.' },
    });
  });

  // SQL settings rows outlive the module, as across a restart or the two revisions of a deploy.
  const sqlStore = (broken = () => false, values = new Map<string, string>()) => {
    return {
      read: async () => ({}),
      readInternal: async (key: string) => values.get(key),
      compareAndWriteInternal: async (key: string, expected: string | undefined, value: string,
        guards: readonly InternalSettingGuard[] = []) => {
        if (broken()) throw new Error('offline');
        if (values.get(key) !== expected || guards.some(guard => values.get(guard.key) !== guard.expected)) {
          return { ok: false as const, current: values.get(key) };
        }
        values.set(key, value);
        for (const guard of guards) if (guard.replaceWith !== undefined) values.set(guard.key, guard.replaceWith);
        return { ok: true as const };
      },
    } as unknown as SettingsStore;
  };
  it.each(['rejected', 'uncertain', 'missing id', 'complete'] as const)(
    'reports an incomplete Calendar batch before saving its first result (%s)', async outcome => {
      const order: string[] = [];
      const shared = sqlStore();
      const { call, calls } = tools({
        onRequest(request) { if (request.method === 'POST') order.push('sent'); },
        fail: () => outcome === 'rejected' ? new GoogleApiError('rejected', 400)
          : outcome === 'uncertain' ? new GoogleApiError('uncertain', 503) : undefined,
        ...(outcome === 'missing id' ? { normalizeCalendarWrite: () => ({}) } : {}),
      }, {
        ...shared,
        async compareAndWriteInternal(key, expected, value, guards) {
          if (order.length && (key.startsWith('google.write.') || key.startsWith('google.batch.'))) order.push('store');
          return shared.compareAndWriteInternal!(key, expected, value, guards);
        },
      });
      const observe = vi.fn(() => {
        order.push('observed');
        throw new Error('an observer cannot change the result');
      });
      const answer = await googleWriteTurn.run({ onIncompleteCalendarBatch: observe }, () => call('calendar_create_events', batch));
      const complete = outcome === 'complete';
      expect(observe.mock.calls).toEqual(complete ? [] : [[]]);
      expect(order.slice(0, complete ? 2 : 3)).toEqual(complete ? ['sent', 'store'] : ['sent', 'observed', 'store']);
      expect(answer.result).toMatchObject({ status: complete ? 'completed' : 'partial', items: [
        { status: complete ? 'completed' : outcome === 'rejected' ? 'failed' : 'unverified' },
        { status: complete ? 'completed' : 'not_attempted' },
      ] });
      expect(writes(calls)).toHaveLength(complete ? 2 : 1);
    },
  );
  const lunch = { to: ['maria.jensen@example.com'], subject: 'Lunch', body: 'See you at one.' };
  const effects = [
    { name: 'mail_send', input: lunch, reworded: { ...lunch, body: 'See you at 13:00.' }, place: 'Check Gmail Sent' },
    { name: 'calendar_create_event', input: create, reworded: { ...create, subject: 'Dentist appointment' }, place: 'Check Google Calendar' },
  ];
  const nextMessage = { ...danMessage, id: '102' };

  it.each([
    'token1', 'send1', 'ledger1', 'token2', 'earlier then token', 'send2', 'send2 rejected', 'send2 uncertain', 'ledger2',
  ] as const)('marks incomplete Live speech synchronously at Calendar Stop (%s)', async when => {
    const shared = sqlStore();
    const earlier = when === 'earlier then token';
    if (earlier) {
      const saved = await tools({}, shared).call('calendar_create_event', batch.events[0]!);
      expect(saved.result).toMatchObject({ status: 'completed' });
    }
    const stop = new AbortController();
    const observe = vi.fn();
    const settled = vi.fn();
    const dispatch = vi.fn(() => settled);
    const handoffs: number[][] = [];
    let atStop: number | undefined;
    const stopNow = () => {
      stop.abort();
      atStop = observe.mock.calls.length;
    };
    let tokens = 0;
    let posts = 0;
    const signals: AbortSignal[] = [];
    const provider = createGoogleApiClient({
      tokens: { getToken: async () => {
        tokens++;
        if (when === 'token' + tokens || earlier) stopNow();
        return 'fixture';
      } },
      fetch: async (_url, init) => {
        posts++;
        handoffs.push([dispatch.mock.calls.length, settled.mock.calls.length]);
        signals.push(init!.signal!);
        if (when.startsWith('send' + posts)) stopNow();
        if (posts === 2 && when === 'send2 rejected') return Response.json({}, { status: 400 });
        if (posts === 2 && when === 'send2 uncertain') return Response.json({}, { status: 503 });
        return Response.json({ id: 'confirmed' + posts });
      },
    });
    const worker = tools({}, { ...shared, async compareAndWriteInternal(key, expected, value, guards) {
      if (key.startsWith('google.write.') && value.includes('"result"') && when === 'ledger' + posts) stopNow();
      return shared.compareAndWriteInternal!(key, expected, value, guards);
    } }, undefined, provider);
    const { result } = await googleWriteTurn.run({ onIncompleteCalendarBatch: observe, onCalendarBatchDispatch: dispatch }, () =>
      toolCancel.run(stop.signal, () => worker.call('calendar_create_events', batch)));
    const risky = when !== 'token1' && when !== 'ledger2';
    expect(atStop).toBe(risky ? 1 : 0);
    expect(observe.mock.calls).toEqual(risky ? [[]] : []);
    expect(posts).toBe(when === 'token1' || earlier ? 0 : when.startsWith('send2') || when === 'ledger2' ? 2 : 1);
    expect(signals.every(signal => !signal.aborted)).toBe(true);
    const second = posts < 2 ? 'not_attempted' : when === 'send2 rejected' ? 'failed' :
      when === 'send2 uncertain' ? 'unverified' : 'completed';
    expect(handoffs).toEqual(Array(posts).fill([1, 0]));
    expect(dispatch).toHaveBeenCalledTimes(posts ? 1 : 0);
    expect(settled.mock.calls).toEqual(posts ? [[second === 'completed']] : []);
    expect(result).toMatchObject({ items: [
      { status: when === 'token1' ? 'not_attempted' : 'completed' }, { status: second },
    ] });
  });

  it.each(['expired', 'first claim', 'second claim', 'token', 'in flight'] as const)(
    'honors turn Stop at the Calendar dispatch boundary (%s)', async when => {
      const stop = new AbortController();
      const values = new Map<string, string>();
      const shared = sqlStore(undefined, values);
      let claims = 0;
      let posts = 0;
      const provider = createGoogleApiClient({
        tokens: { getToken: async () => {
          if (when === 'token') stop.abort();
          return 'fixture';
        } },
        fetch: async (_url, init) => {
          posts++;
          if (when === 'in flight') stop.abort();
          expect(init?.signal?.aborted).toBe(false);
          return Response.json({ id: 'booked' });
        },
      });
      const worker = tools({}, { ...shared, async compareAndWriteInternal(key, expected, value, guards) {
        const result = await shared.compareAndWriteInternal!(key, expected, value, guards);
        if (result.ok && key.startsWith('google.write.') && value.includes('"owner"')) {
          claims++;
          if ((when === 'first claim' && claims === 1) || (when === 'second claim' && claims === 2)) stop.abort();
        }
        return result;
      } }, undefined, provider);
      if (when === 'expired') stop.abort();
      const { result } = await toolCancel.run(stop.signal, () => worker.call('calendar_create_events', batch));
      const firstDone = when === 'second claim' || when === 'in flight';
      expect(stop.signal.aborted).toBe(true);
      expect(posts).toBe(firstDone ? 1 : 0);
      expect(result).toMatchObject({ items: [{ status: firstDone ? 'completed' : 'not_attempted' }, { status: 'not_attempted' }] });
      expect(result).not.toHaveProperty('outcomeUnknown');
      for (const [key, value] of values) if (key.startsWith('google.write.')) expect(value).not.toContain('"owner"');
      const retry = tools({}, shared);
      await retry.call('calendar_create_events', batch);
      expect(writes(retry.calls)).toHaveLength(firstDone ? 0 : 2);
      const replay = tools({}, shared);
      await replay.call('calendar_create_events', batch);
      expect(writes(replay.calls)).toHaveLength(0);
    });

  it.each([
    { fault: 'rejected', title: '1 of 2 calendar events confirmed. 1 failed.' },
    { fault: 'uncertain', title: '1 of 2 calendar events confirmed. 1 unverified.' },
    { fault: 'none', title: '2 of 2 calendar events confirmed.' },
  ])('stages an accurate Calendar card when the second booking has fault $fault', async ({ fault, title }) => {
    const staged = vi.spyOn(nativeResults, 'stageVerifiedCalendarEvents');
    afterFixture(() => { staged.mockRestore(); });
    const worker = tools({ fail: (item, nth) => item.method === 'POST' && nth === 2 && fault !== 'none'
      ? fault === 'rejected' ? throttled() : new GoogleApiError('uncertain') : undefined });
    const context: nativeResults.NativeResultTurnContext = { ownerId: 'owner', turnId: '101', staged: [], deletedCalendarEvents: [] };
    const input = { events: batch.events.map(event => ({ ...event, attendees: ['fixture@example.com'] })) };
    const { result } = await nativeResults.nativeResultTurn.run(context, () => worker.call('calendar_create_events', input));
    const buffer = new nativeResults.NativeResultBuffer();
    const card = buffer.recordToolResult({
      ownerId: context.ownerId, turnId: context.turnId, toolName: 'calendar_create_events', toolInput: input, result, staged: context.staged,
    }).calendarResult;
    expect(card?.fallbackView.title).toBe(title);
    expect(card?.exactIndexAlignment).toBe(true);
    const confirmed = fault === 'none' ? 2 : 1;
    const reason = fault === 'uncertain' ? 'Check Google Calendar before retrying.' : 'Only confirmed events are shown.';
    const detail = fault === 'uncertain' ? title + ' ' + reason : title;
    expect(result).toMatchObject(fault === 'none'
      ? { status: 'completed', detail: '2 of 2 calendar events were created. The requested events are complete.' }
      : { status: 'partial', detail, error: detail });
    if (fault === 'uncertain') expect(result).toHaveProperty('outcomeUnknown', true);
    else expect(result).not.toHaveProperty('outcomeUnknown');
    expect(staged.mock.calls[0]?.[1]).toEqual({
      title, totalDisplayed: confirmed, ...(fault === 'none' ? {} : { incompleteReason: reason }),
    });
    const reply = buffer.finalizeChatReply({ ownerId: context.ownerId, turnId: context.turnId, blocks: [] });
    expect(reply.blocks).toHaveLength(1);
    const block = reply.blocks[0]!;
    expect(block.title).toBe(title);
    expect(reply.nativeResults).toMatchObject([{ ...card!.payload, blockId: block.id }]);
    expect(block.summary).toContain('Train to Aarhus');
    if (fault === 'none') {
      expect(card?.fallbackView.source.status).toBe('complete');
      expect(card?.fallbackView.source).not.toHaveProperty('reason');
      expect(block.source).not.toHaveProperty('reason');
      expect(block.summary).toContain('Dinner with Lars');
    } else {
      const source = { status: 'partial', reason };
      expect(block).toMatchObject({ source, data: { view: { title, source } } });
      expect(block.summary).toMatch(/^Confirmed events include Train to Aarhus/u);
      expect(block.summary).not.toContain('Dinner with Lars');
      expect(block.summary).not.toContain(reason);
      expect(block.summary).not.toContain(title);
    }
    expect(card?.payload).toEqual({ kind: 'calendar', events: Array.from({ length: confirmed }, (_, index) =>
      ({ calendarId: 'primary', eventId: 'created-' + (index + 1), readOnly: false })) });
    expect(card?.fallbackView.data.items).toHaveLength(confirmed);
    expect(JSON.stringify(card)).not.toContain('fixture@example.com');
    if (fault !== 'none') expect(JSON.stringify(card)).not.toContain('Dinner with Lars');
  });

  it.each(['split seal', 'claim rollback', 'claim committed', 'refusal receipt', 'rollback receipt', 'success receipt'])(
    'atomic batch survives %s with no dispatch inferred from missing evidence', async fault => {
      const values = new Map<string, string>();
      const shared = sqlStore(() => false, values);
      let interrupted = false;
      let rolledBack = false;
      const first = tools({ fail: item => fault === 'refusal receipt' && item.method === 'POST' ? throttled() : undefined }, {
        ...shared,
        async readInternal(key) {
          if (interrupted) throw new Error('offline until restart');
          return shared.readInternal!(key);
        },
        async compareAndWriteInternal(key, expected, value, guards) {
          if (interrupted) throw new Error('offline until restart');
          const event = key.startsWith('google.write.');
          if (event && !rolledBack && (fault === 'claim rollback' || fault === 'rollback receipt')) {
            rolledBack = true;
            interrupted = fault === 'claim rollback';
            throw new Error('transaction rolled back');
          }
          const result = await shared.compareAndWriteInternal!(key, expected, value, guards);
          const split = key.startsWith('google.targets.') && expected?.includes('preflight') && !value.includes('preflight') && value !== '[]';
          const receipt = key.startsWith('google.batch.') && (value === '[]' || value.includes('completed'));
          if (result.ok && ((fault === 'split seal' && split) || (fault === 'claim committed' && event) ||
            (fault.endsWith('receipt') && receipt))) {
            interrupted = true;
            throw new Error('commit acknowledgement lost');
          }
          return result;
        },
      });
      await first.call('calendar_create_events', batch);
      const retry = tools({}, shared);
      const recovered = await retry.call('calendar_create_events', batch);
      const replay = tools({}, shared);
      await replay.call('calendar_create_events', batch);
      const posts = [first, retry, replay].map(worker => writes(worker.calls).length);
      const confirmed = fault === 'split seal' || fault === 'success receipt';
      expect(posts).toEqual(confirmed ? [2, 0, 0] : fault === 'claim committed' ? [0, 0, 0] :
        [fault === 'refusal receipt' ? 1 : 0, 2, 0]);
      expect(interrupted).toBe(fault !== 'split seal');
      expect(recovered.result).toMatchObject(fault === 'claim committed' ?
        { status: 'partial', outcomeUnknown: true } : { status: 'completed' });
    });

  const writeCases = [...effects, { name: 'calendar_create_events', input: batch }];
  it.each([
    ...writeCases.map(test => ({ ...test, fault: 'claim cleanup', failure: 'OAuth' })),
    ...['OAuth', 'cancellation', '429'].map(failure => ({ name: 'calendar_create_events', input: batch, fault: 'batch settlement', failure })),
  ])('$name recovers from one $fault rollback after $failure without retrying Google', async ({ name, input, fault, failure }) => {
    const shared = sqlStore();
    const stop = new AbortController();
    let attempts = 0;
    let posts = 0;
    let refreshes = 0;
    const provider = createGoogleApiClient({
      tokens: createGoogleTokenProvider({
        getCredentials: async () => ({ clientId: 'fixture', clientSecret: 'fixture', refreshToken: 'fixture' }),
        onInvalidGrant: async () => {},
        fetch: async () => {
          refreshes++;
          return failure === 'OAuth' ? new Response(null, { status: 503 }) : Response.json({ access_token: 'fixture', expires_in: 3600 });
        },
      }),
      fetch: async () => { posts++; return new Response(null, { status: 429 }); },
    });
    const worker = tools({}, { ...shared, async compareAndWriteInternal(key, expected, value, guards) {
      if (value === '[]' && key.startsWith(fault === 'claim cleanup' ? 'google.write.' : 'google.batch.') && ++attempts === 1) {
        throw new Error('transaction rolled back');
      }
      const result = await shared.compareAndWriteInternal!(key, expected, value, guards);
      if (result.ok && failure === 'cancellation' && key.startsWith('google.write.')) stop.abort();
      return result;
    } }, undefined, provider);
    const failed = await worker.call(name, input, danMessage, undefined, stop.signal);
    expect(failed.result).not.toHaveProperty('outcomeUnknown');
    expect(refreshes).toBe(failure === 'cancellation' ? 0 : 1);
    const retry = tools({}, shared);
    const replay = tools({}, shared);
    await retry.call(name, input);
    await replay.call(name, input);
    expect([posts, writes(retry.calls).length, writes(replay.calls).length]).toEqual([
      failure === '429' ? 1 : 0, name === 'calendar_create_events' ? 2 : 1, 0,
    ]);
    expect(attempts).toBe(2);
  });

  it.each(writeCases)('$name stale cleanup after a lost commit reply cannot remove an identical successor', async ({ name, input }) => {
    for (const confirmed of [false, true]) {
      const values = new Map<string, string>();
      const shared = sqlStore(() => false, values);
      const successor = tools(confirmed ? {} : { fail: () => new GoogleApiError('uncertain') }, shared);
      const target = name === 'calendar_create_events' ? 'google.batch.' : 'google.write.';
      let lost = false;
      let after: Map<string, string> | undefined;
      const first = tools({ fail: () => throttled() }, { ...shared, async compareAndWriteInternal(key, expected, value, guards) {
        const result = await shared.compareAndWriteInternal!(key, expected, value, guards);
        if (result.ok && !lost && key.startsWith(target) && value === '[]') {
          lost = true;
          await successor.call(name, input);
          after = new Map(values);
          throw new Error('cleanup committed and acknowledgement lost');
        }
        return result;
      } });
      await first.call(name, input);
      expect(lost).toBe(true);
      expect(values).toEqual(after);
      expect(writes(first.calls)).toHaveLength(1);
      expect(writes(successor.calls)).toHaveLength(confirmed && name === 'calendar_create_events' ? 2 : 1);
      const replay = tools({}, shared);
      const result = await replay.call(name, input);
      expect(writes(replay.calls)).toHaveLength(0);
      expect(result.result).toMatchObject(confirmed ? { status: 'completed' } :
        name === 'calendar_create_events' ? { outcomeUnknown: true } : { status: 'unverified' });
    }
  });

  it.each(writeCases)('$name bounds cleanup attempts and retains a claim through a persistent outage', async ({ name, input }) => {
    const shared = sqlStore();
    let attempts = 0;
    const first = tools({ fail: () => throttled() }, { ...shared, async compareAndWriteInternal(key, expected, value, guards) {
      if (value === '[]') {
        attempts++;
        throw new Error('persistent write failure');
      }
      return shared.compareAndWriteInternal!(key, expected, value, guards);
    } });
    await first.call(name, input);
    expect(writes(first.calls)).toHaveLength(1);
    expect(attempts).toBe(name === 'calendar_create_events' ? 4 : 2);
    const retry = tools({}, shared);
    await retry.call(name, input);
    expect(writes(retry.calls)).toHaveLength(0);
  });

  it.each(writeCases)('$name keeps the claim after a possible provider write', async ({ name, input }) => {
    for (const fault of ['connection', 'response', 'abort', 'unclassified']) {
      const shared = sqlStore();
      const stop = new AbortController();
      let posts = 0;
      const provider: GoogleApiClient = fault === 'unclassified' ? {
        async request() {
          posts++;
          throw new GoogleApiError('unavailable');
        },
      } : createGoogleApiClient({
        tokens: { getToken: async () => 'fixture' },
        fetch: async () => {
          posts++;
          if (fault === 'response') return new Response('invalid json');
          if (fault === 'abort') stop.abort();
          throw new Error('lost response');
        },
      });
      await tools({}, shared, undefined, provider).call(name, input, danMessage, undefined, stop.signal);
      expect(posts).toBe(1);
      const retry = tools({}, shared);
      const result = await retry.call(name, input);
      expect(writes(retry.calls)).toHaveLength(0);
      expect(result.result).toMatchObject(name === 'calendar_create_events' ?
        { outcomeUnknown: true, items: [{ status: 'unverified' }, { status: 'not_attempted' }] } : { status: 'unverified' });
    }
  });

  it.each(writeCases)('$name retries a proven token outage before provider HTTP on the same and fresh worker', async ({ name, input }) => {
    for (const restart of [false, true]) {
      let refreshes = 0;
      let posts = 0;
      const shared = sqlStore();
      const tokens = createGoogleTokenProvider({
        getCredentials: async () => ({ clientId: 'fixture', clientSecret: 'fixture', refreshToken: 'fixture' }),
        onInvalidGrant: async () => {},
        fetch: async () => ++refreshes === 1 ? new Response(null, { status: 503 }) :
          Response.json({ access_token: 'fixture', expires_in: 3600 }),
      });
      const provider = createGoogleApiClient({ tokens, fetch: async (_url, init) => {
        expect(init?.method).toBe('POST');
        return Response.json({ id: 'created-' + ++posts });
      } });
      const worker = () => tools({}, shared, undefined, provider);
      const first = worker();
      const failed = await first.call(name, input);
      expect([refreshes, posts]).toEqual([1, 0]);
      const retry = await (restart ? worker() : first).call(name, input);
      await worker().call(name, input);
      expect([refreshes, posts]).toEqual([2, name === 'calendar_create_events' ? 2 : 1]);
      expect(failed.result).not.toHaveProperty('outcomeUnknown');
      expect(retry.result).toMatchObject({ status: 'completed' });
    }
  });

  it.each(writeCases)('$name retries cancellation after claim and before perform', async ({ name, input }) => {
    const shared = sqlStore();
    const stop = new AbortController();
    const first = tools({}, { ...shared, async compareAndWriteInternal(key, expected, value, guards) {
      const result = await shared.compareAndWriteInternal!(key, expected, value, guards);
      if (result.ok && key.startsWith('google.write.')) stop.abort();
      return result;
    } });
    const failed = await first.call(name, input, danMessage, undefined, stop.signal);
    expect(writes(first.calls)).toHaveLength(0);
    expect(failed.result).not.toHaveProperty('outcomeUnknown');
    expect(await first.call(name, input)).toMatchObject({ result: { status: 'completed' } });
    expect(writes(first.calls)).toHaveLength(name === 'calendar_create_events' ? 2 : 1);
    const replay = tools({}, shared);
    await replay.call(name, input);
    expect(writes(replay.calls)).toHaveLength(0);
  });

  it.each(['reservation acknowledgement', 'marker acknowledgement', 'target read and cleanup'])(
    'recovers an undispatched batch after storage loses the %s', async fault => {
      const values = new Map<string, string>();
      const shared = sqlStore(() => false, values);
      let injected = false;
      const first = tools({}, {
        ...shared,
        async readInternal(key) {
          if (fault === 'target read and cleanup' && (injected || key.startsWith('google.write.'))) {
            injected = true;
            throw new Error('storage offline');
          }
          return shared.readInternal!(key);
        },
        async compareAndWriteInternal(key, expected, value, guards) {
          if (fault === 'target read and cleanup' && injected) throw new Error('storage offline');
          const result = await shared.compareAndWriteInternal!(key, expected, value, guards);
          if (!injected && result.ok && ((fault === 'reservation acknowledgement' && key.startsWith('google.targets.')) ||
            (fault === 'marker acknowledgement' && key.startsWith('google.batch.')))) {
            injected = true;
            throw new Error('commit acknowledgement lost');
          }
          return result;
        },
      });
      expect(await first.call('calendar_create_events', batch)).toMatchObject({ outcome: 'error' });
      expect(injected).toBe(true);
      expect(writes(first.calls)).toHaveLength(0);
      const contender = tools({}, shared);
      const [train, dinner] = batch.events;
      await contender.call('calendar_create_events', { events: [dinner, { ...train, subject: 'Rephrased Training' }] });
      await contender.call('calendar_create_event', dinner!);
      expect(writes(contender.calls)).toHaveLength(0);
      const recovered = tools({}, shared);
      const result = await recovered.call('calendar_create_events', batch);
      expect({ result: result.result, posts: writes(recovered.calls).length }).toMatchObject({
        result: { status: 'completed', items: [{ status: 'completed' }, { status: 'completed' }] }, posts: 2,
      });
      const replay = tools({}, shared);
      expect(await replay.call('calendar_create_events', batch)).toMatchObject({ result: { status: 'completed', replayed: true } });
      expect(writes(replay.calls)).toHaveLength(0);
    });

  it.each(['before', 'after'])('fences the losing worker when another retries %s the first event claim', async order => {
    const shared = sqlStore();
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const successorPaused = Promise.withResolvers<void>();
    const successorResume = Promise.withResolvers<void>();
    const first = tools({}, { ...shared, async compareAndWriteInternal(key, expected, value, guards) {
      const admission = key.startsWith('google.write.') && guards?.some(guard => guard.replaceWith !== undefined);
      if (admission && order === 'before') {
        paused.resolve();
        await resume.promise;
      }
      const result = await shared.compareAndWriteInternal!(key, expected, value, guards);
      if (admission && order === 'after' && result.ok) {
        paused.resolve();
        await resume.promise;
      }
      return result;
    } });
    const second = tools({}, { ...shared, async compareAndWriteInternal(key, expected, value, guards) {
      if (key.startsWith('google.write.') && guards?.some(guard => guard.replaceWith !== undefined)) {
        successorPaused.resolve();
        await successorResume.promise;
      }
      return shared.compareAndWriteInternal!(key, expected, value, guards);
    } });
    const original = first.call('calendar_create_events', batch);
    await paused.promise;
    const retry = second.call('calendar_create_events', batch);
    try {
      if (order === 'before') {
        await successorPaused.promise;
        resume.resolve();
        await original;
      } else {
        expect(await retry).toMatchObject({ result: { status: 'partial', replayed: true } });
      }
      // The winner is paused. Neither a stale finish nor a changed request may
      // clear its reservation and sneak a POST past the single-event guard.
      const contender = tools({}, shared);
      const [train, dinner] = batch.events;
      await contender.call('calendar_create_events', { events: [dinner, { ...train, subject: 'Rephrased Training' }] });
      await contender.call('calendar_create_event', dinner!);
      expect(writes(contender.calls)).toHaveLength(0);
    } finally {
      resume.resolve();
      successorResume.resolve();
    }
    const outcomes = await Promise.all([original, retry]);
    expect(outcomes[order === 'before' ? 1 : 0]).toMatchObject({ result: { status: 'completed' } });
    expect([writes(first.calls).length, writes(second.calls).length]).toEqual(order === 'before' ? [0, 2] : [2, 0]);
    const replay = tools({}, shared);
    expect(await replay.call('calendar_create_events', batch)).toMatchObject({ result: { replayed: true, status: 'completed' } });
    expect(writes(replay.calls)).toHaveLength(0);
  });

  it.each(['{}', '{"owner":"5b0e7a11-3c2d-4f10-9a01-000000000001"}'])(
    'never supersedes an ambiguous marker %s without a surviving reservation or event row', async marker => {
      const values = new Map<string, string>();
      const shared = sqlStore(() => false, values);
      await tools({}, shared).call('calendar_create_events', batch);
      const key = [...values.keys()].find(name => name.startsWith('google.batch.'))!;
      values.clear();
      values.set(key, marker);
      for (let restart = 0; restart < 2; restart++) {
        const retry = tools({}, shared);
        expect(await retry.call('calendar_create_events', batch)).toMatchObject({
          result: { replayed: true, items: [{ status: 'unverified' }, { status: 'not_attempted' }] },
        });
        await retry.call('calendar_create_event', batch.events[1]!);
        expect(writes(retry.calls)).toHaveLength(0);
        expect(values.get(key)).toBe(marker);
      }
    });

  it('reserves the whole request before target reads even when another worker rewrites and reverses the batch', async () => {
    const shared = sqlStore();
    const claimed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let pause = true;
    const a = tools({ fail: item => item.method === 'POST' ? new GoogleApiError('uncertain') : undefined }, {
      ...shared,
      async readInternal(key) {
        if (pause && key.startsWith('google.write.')) {
          pause = false;
          claimed.resolve();
          await resume.promise;
        }
        return shared.readInternal!(key);
      },
    });
    const b = tools({}, shared);
    const first = a.call('calendar_create_events', batch);
    await claimed.promise;
    const [training, dinner] = batch.events;
    try {
      await b.call('calendar_create_events', { events: [dinner, { ...training, subject: 'Rephrased Training' }] });
      expect(writes(b.calls)).toHaveLength(0);
    } finally {
      resume.resolve();
      await first;
    }
    expect(writes(a.calls)).toHaveLength(1);
    const after = tools({}, shared);
    await after.call('calendar_create_event', dinner!);
    expect(writes(after.calls)).toHaveLength(0);
    expect(await after.call('calendar_create_event', create)).toMatchObject({ result: { status: 'completed' } });
    expect(await after.call('calendar_create_event', dinner!, nextMessage)).toMatchObject({ result: { status: 'completed' } });
    expect(writes(after.calls)).toHaveLength(2);
  });

  it('does not continue the untouched tail with a single event after an unknown first booking', async () => {
    const shared = sqlStore();
    const first = tools({ fail: item => item.method === 'POST' ? new GoogleApiError('uncertain') : undefined }, shared);
    await first.call('calendar_create_events', batch);
    const retry = tools({}, shared);
    expect(await retry.call('calendar_create_event', batch.events[1]!)).toMatchObject({ outcome: 'refused' });
    expect(writes(retry.calls)).toHaveLength(0);
  });

  it('guards a single claim paused just before CAS against a newly reserved batch, including after a crash', async () => {
    const values = new Map<string, string>();
    const shared = sqlStore(() => false, values);
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let crash: Map<string, string> | undefined;
    const single = tools({}, { ...shared, async compareAndWriteInternal(key, expected, value, guards) {
      if (key.startsWith('google.write.')) {
        paused.resolve();
        await resume.promise;
      }
      return shared.compareAndWriteInternal!(key, expected, value, guards);
    } });
    const pending = single.call('calendar_create_event', batch.events[1]!);
    await paused.promise;
    const first = tools({ fail: item => item.method === 'POST' ? new GoogleApiError('uncertain') : undefined }, {
      ...shared, async compareAndWriteInternal(key, expected, value, guards) {
        const result = await shared.compareAndWriteInternal!(key, expected, value, guards);
        if (key.startsWith('google.write.') && result.ok) crash = new Map(values);
        return result;
      },
    });
    try {
      await first.call('calendar_create_events', batch);
    } finally {
      resume.resolve();
    }
    expect(await pending).toMatchObject({ outcome: 'refused' });
    expect(writes(single.calls)).toHaveLength(0);
    expect(crash).toBeDefined();
    const restarted = tools({}, sqlStore(() => false, crash));
    const [train, dinner] = batch.events;
    await restarted.call('calendar_create_event', dinner!);
    await restarted.call('calendar_create_events', { events: [dinner, { ...train, subject: 'Rephrased Training' }] });
    expect(writes(restarted.calls)).toHaveLength(0);
    expect(await restarted.call('calendar_create_events', { events: [create, { ...create, subject: 'Pickup' }] }))
      .toMatchObject({ result: { status: 'completed' } });
    expect(writes(restarted.calls)).toHaveLength(2);
  });

  it('adopts an older partial batch receipt on exact replay and protects the untouched target', async () => {
    const values = new Map<string, string>();
    const shared = sqlStore(() => false, values);
    await tools({ fail: item => item.method === 'POST' ? new GoogleApiError('uncertain') : undefined }, shared)
      .call('calendar_create_events', batch);
    // Older versions persisted the content-keyed receipt and first claim only.
    for (const key of values.keys()) if (key.startsWith('google.targets.')) values.delete(key);
    const old = tools({}, shared);
    expect(await old.call('calendar_create_events', batch)).toMatchObject({
      result: { replayed: true, items: [{ status: 'unverified' }, { status: 'not_attempted' }] },
    });
    const retry = tools({}, shared);
    expect(await retry.call('calendar_create_event', batch.events[1]!)).toMatchObject({ outcome: 'refused' });
    expect([...writes(old.calls), ...writes(retry.calls)]).toHaveLength(0);
    expect(JSON.stringify([...values])).not.toMatch(/Aarhus|Dinner|2026-12/u);
  });

  it('releases its own preflight claim when reading a target fails before dispatch', async () => {
    const shared = sqlStore();
    const other = { events: [create, { subject: 'Pickup',
      startDateTime: '2026-11-26T16:00:00+01:00', endDateTime: '2026-11-26T16:45:00+01:00' }] };
    const concurrent = tools({ fail: item => item.method === 'POST' ? new GoogleApiError('uncertain') : undefined }, shared);
    let started: Promise<unknown> | undefined;
    const failed = tools({}, { ...shared, async readInternal(key) {
      if (key.startsWith('google.write.')) {
        started ??= concurrent.call('calendar_create_events', other);
        await started;
        throw new Error('target read failed');
      }
      return shared.readInternal!(key);
    } });
    expect(await failed.call('calendar_create_events', batch)).toMatchObject({ outcome: 'error' });
    expect(writes(failed.calls)).toHaveLength(0);
    expect(writes(concurrent.calls)).toHaveLength(1);
    const retry = tools({}, shared);
    expect(await retry.call('calendar_create_events', batch)).toMatchObject({ result: { status: 'completed' } });
    expect(writes(retry.calls)).toHaveLength(2);
    expect(await retry.call('calendar_create_event', other.events[1]!)).toMatchObject({ outcome: 'refused' });
    expect(writes(retry.calls)).toHaveLength(2);
  });

  it.each(effects)('$name retains an unsettled claim through old row redaction and another restart',
    async ({ name, input, place }) => {
      const values = new Map<string, string>();
      const store = sqlStore(() => false, values);
      await tools({ fail: item => item.method === 'POST' ? new GoogleApiError('uncertain') : undefined }, store).call(name, input);
      const [key, raw] = [...values][0]!;
      const [entry] = JSON.parse(raw);
      expect(entry).toEqual({ content: expect.stringMatching(/^[a-f0-9]{64}$/u), owner: expect.stringMatching(/^[a-f0-9-]{36}$/u) });
      for (const result of [undefined, { status: 'unverified', detail: 'private text' }]) {
        values.set(key, JSON.stringify([{ ...entry, label: 'private title', result }]));
        const readOnly = tools({}, sqlStore(() => true, values));
        expect((await readOnly.call(name, input)).result).toMatchObject({ status: 'unverified', replayed: true });
        expect(writes(readOnly.calls)).toHaveLength(0);
        for (let restart = 0; restart < 2; restart++) {
          const { call, calls } = tools({}, store);
          const replay = await call(name, input);
          expect(replay.result).toMatchObject({ status: 'unverified', detail: expect.stringContaining(place), replayed: true });
          expect(receiptOutcome(declared(name), input, replay.result).kind).toBe('unconfirmed');
          expect(writes(calls)).toHaveLength(0);
          expect(values.get(key)).toBe(raw);
        }
      }
      const legacy = JSON.stringify([{ content: entry.content }]);
      values.set(key, legacy);
      const restart = tools({}, store);
      expect((await restart.call(name, input)).result).toMatchObject({ status: 'unverified', replayed: true });
      expect(writes(restart.calls)).toHaveLength(0);
      expect(values.get(key)).toBe(legacy);
    });

  it.each(effects)('$name keeps the claim when Google succeeded but the result save failed', async ({ name, input }) => {
    let attempts = 0;
    const store = sqlStore(() => ++attempts === 2);
    expect(await tools({}, store).call(name, input)).toMatchObject({ result: { status: 'completed' } });
    const { call, calls } = tools({}, store);
    expect(await call(name, input)).toMatchObject({ result: { status: 'unverified', replayed: true } });
    expect(writes(calls)).toHaveLength(0);
  });

  it.each([
    { name: 'mail_send', first: lunch, other: { ...lunch, subject: 'Invoice', body: 'Please pay the invoice.' } },
    { name: 'calendar_create_event', first: create, other: { ...create, subject: 'School pickup' } },
  ])('$name allows two distinct actions at the same target in the original turn and records only replay evidence',
    async ({ name, first, other }) => {
      const values = new Map<string, string>();
      const store = sqlStore(() => false, values);
      const original = tools({}, store);
      for (const input of [first, other]) expect(await original.call(name, input)).toMatchObject({ result: { status: 'completed' } });
      expect(writes(original.calls)).toHaveLength(2);
      expect(values.size).toBe(1);
      const entries = JSON.parse([...values.values()][0]!);
      expect(entries).toHaveLength(2);
      for (const entry of entries) expect(entry).toEqual({
        content: expect.stringMatching(/^[a-f0-9]{64}$/u),
        result: { status: 'completed', ...(name === 'mail_send' ? {} : { eventId: expect.any(String) }) },
      });
      const retry = tools({}, store);
      for (const input of [other, first]) expect(await retry.call(name, input)).toMatchObject({ result: { replayed: true } });
      expect(writes(retry.calls)).toHaveLength(0);
    });

  it('creates different events asked for together at one start, once each, also when retried after a restart', async () => {
    const store = sqlStore();
    const before = tools({}, store);
    const restarted = tools({}, store);
    const events = [create, { ...create, subject: 'School pickup' }, { ...create, subject: 'Call the plumber' }];
    for (const [instance, replayed] of [[before, false], [before, true], [restarted, true]] as const) {
      const outcomes = await Promise.all(events.map(input => instance.call('calendar_create_event', input)));
      for (const outcome of outcomes) {
        expect(outcome).toMatchObject({ outcome: 'ok', result: { status: 'completed', ...(replayed ? { replayed } : {}) } });
      }
    }
    expect(writes(before.calls)).toHaveLength(3);
    expect(writes(restarted.calls)).toHaveLength(0);
  });

  it.each(effects)('$name writes once when the same and a reworded call arrive together, also at a second instance',
    async ({ name, input, reworded }) => {
      const store = sqlStore();
      const first = tools({}, store);
      const second = tools({}, store);
      const [, , other] = await Promise.all([first.call(name, input), second.call(name, input), first.call(name, reworded)]);
      expect([...writes(first.calls), ...writes(second.calls)]).toHaveLength(1);
      expect(other).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('for this request') } });
    });

  it.each(effects)('$name is written once across a restart, and again only when Dan asks in a new message',
    async ({ name, input, reworded }) => {
      const store = sqlStore();
      const before = tools({}, store);
      const first = await before.call(name, input);
      const { call, calls } = tools({}, store);
      const replay = await call(name, input);
      expect(replay).toEqual({ outcome: 'ok', result: { ...(first.result as Json), replayed: true } });
      expect(confirmToolCall(name, 'ok', replay.result)).toBe('Already handled; nothing was changed.');
      expect(await call(name, reworded)).toMatchObject({ outcome: 'refused' });
      expect(writes(calls)).toHaveLength(0);
      expect(await call(name, input, nextMessage)).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
      expect(writes(calls)).toHaveLength(1);
    });

  it.each(effects)('$name is never resent after a lost answer, and says that nobody knows',
    async ({ name, input, reworded, place }) => {
      const store = sqlStore();
      const lost = tools({ fail: (item) => item.method === 'POST' ? new GoogleApiError('uncertain', 500) : undefined }, store);
      expect((await lost.call(name, input)).outcome).toBe('error');
      const { call, calls } = tools({}, store);
      const again = await call(name, input);
      expect(again).toMatchObject({ outcome: 'ok', result: { status: 'unverified', replayed: true } });
      expect(confirmToolCall(name, 'ok', again.result)).toContain(place);
      expect(receiptOutcome(declared(name), input, again.result).kind).toBe('unconfirmed');
      const changed = await call(name, reworded);
      expect(changed).toMatchObject({ outcome: 'ok', result: { replayed: true, status: 'unverified', detail: expect.stringContaining(place) } });
      expect(receiptOutcome(declared(name), reworded, changed.result).kind).toBe('unconfirmed');
      expect(writes(calls)).toHaveLength(0);
    });

  it.each(effects)('$name may be tried again after Google refused it, also in other words',
    async ({ name, input, reworded }) => {
      const store = sqlStore();
      const refused = tools({ fail: (item) => item.method === 'POST' ? throttled() : undefined }, store);
      expect((await refused.call(name, input)).outcome).toBe('error');
      const { call, calls } = tools({}, store);
      expect(await call(name, reworded)).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
      expect(writes(calls)).toHaveLength(1);
    });

  it.each(effects)('$name does nothing while it cannot be recorded, and works once it can', async ({ name, input }) => {
    let offline = true;
    const { call, calls } = tools({}, sqlStore(() => offline));
    expect(await call(name, input)).toMatchObject({ outcome: 'error', result: { error: expect.stringContaining('did not send or create') } });
    expect(writes(calls)).toHaveLength(0);
    offline = false;
    expect(await call(name, input)).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(writes(calls)).toHaveLength(1);
  });

  it('does not call a mail sent when Gmail gives no message id', async () => {
    const store = sqlStore();
    const first = await tools({ sent: {} }, store).call('mail_send', lunch);
    expect(first).toMatchObject({ outcome: 'ok', result: { status: 'unverified' } });
    const { call, calls } = tools({}, store);
    const again = await call('mail_send', lunch);
    expect(again).toMatchObject({ result: { status: 'unverified', replayed: true } });
    expect(confirmToolCall('mail_send', 'ok', again.result)).toContain('Check Gmail Sent');
    expect(writes(calls)).toHaveLength(0);
  });

  it('adds only the new event of a batch, so a second event at one time can still be asked for', async () => {
    const store = sqlStore();
    const second = { ...create, subject: 'School pickup' };
    await tools({}, store).call('calendar_create_event', create);
    const { call, calls } = tools({}, store);
    expect(await call('calendar_create_event', second)).toMatchObject({ outcome: 'refused' });
    expect(await call('calendar_create_events', { events: [create, second] }))
      .toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(writes(calls)).toEqual([expect.objectContaining({ body: expect.objectContaining({ summary: 'School pickup' }) })]);
  });

  it('keeps the rest of an interrupted batch untouched after a restart, even in reverse order', async () => {
    const store = sqlStore();
    await tools({ fail: (item) => item.method === 'POST' ? new GoogleApiError('uncertain', 500) : undefined }, store)
      .call('calendar_create_events', batch);
    const { call, calls } = tools({}, store);
    expect(await call('calendar_create_events', batch)).toMatchObject({
      result: { status: 'partial', outcomeUnknown: true, replayed: true, items: [{ status: 'unverified' }, { status: 'not_attempted' }] },
    });
    expect(await call('calendar_create_events', { events: [...batch.events].reverse() })).toMatchObject({
      result: { status: 'partial', outcomeUnknown: true, items: [{ status: 'not_attempted' }, { status: 'unverified' }] },
    });
    const [unknown, untouched] = batch.events;
    const rewritten = { ...unknown, subject: 'Train journey' };
    expect(await call('calendar_create_events', { events: [untouched, rewritten, unknown] })).toMatchObject({
      result: { status: 'partial', outcomeUnknown: true, items: [
        { status: 'not_attempted' }, { status: 'not_attempted' }, { status: 'unverified' },
      ] },
    });
    expect(writes(calls)).toHaveLength(0);
    expect(await call('calendar_create_events', batch, nextMessage)).toMatchObject({ result: { status: 'completed' } });
    expect(writes(calls)).toHaveLength(2);
  });

  it('never treats an unresolved claim as permission to add a rewritten event at the same time', async () => {
    const store = sqlStore();
    const lost = tools({ fail: item => item.method === 'POST' ? new GoogleApiError('uncertain') : undefined }, store);
    await lost.call('calendar_create_event', create);
    const changed = { ...create, subject: 'Dental appointment' };
    const { call, calls } = tools({}, store);
    for (const events of [[create, changed], [changed, create]]) {
      const replay = await call('calendar_create_events', { events });
      expect(replay.result).toMatchObject({ outcomeUnknown: true, items: events.map(event =>
        ({ status: event === create ? 'unverified' : 'not_attempted' })) });
    }
    expect(writes(calls)).toHaveLength(0);
    expect(await call('calendar_create_events', { events: [create, changed] }, nextMessage))
      .toMatchObject({ result: { status: 'completed' } });
    expect(writes(calls)).toHaveLength(2);
  });

  it('keeps a confirmed first item and a definite rejection distinct across a batch restart', async () => {
    const store = sqlStore();
    const first = tools({ fail: (item, nth) => item.method === 'POST' && nth === 2 ? throttled() : undefined }, store);
    await first.call('calendar_create_events', batch);
    const { call, calls } = tools({}, store);
    const replay = await call('calendar_create_events', batch);
    expect(replay.result).toMatchObject({ status: 'partial', replayed: true, items: [{ status: 'completed' }, { status: 'failed' }] });
    expect(replay.result).not.toHaveProperty('outcomeUnknown');
    expect(writes(calls)).toHaveLength(0);
  });

  it('lets only one replica begin a batch even if the second reverses the requested order', async () => {
    const values = new Map<string, string>();
    const store = sqlStore(() => false, values);
    const first = tools({}, store);
    const second = tools({}, store);
    const outcomes = await Promise.all([
      first.call('calendar_create_events', batch),
      second.call('calendar_create_events', { events: [...batch.events].reverse() }),
    ]);
    expect([writes(first.calls).length, writes(second.calls).length].sort()).toEqual([0, 2]);
    expect(outcomes.filter(item => (item.result as Json).replayed)).toHaveLength(1);
    const [key, value] = [...values].find(([name]) => name.startsWith('google.batch.'))!;
    expect(key).toMatch(/^google\.batch\.[a-f0-9]{64}$/u);
    expect(Object.keys(JSON.parse(value))).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/u), expect.stringMatching(/^[a-f0-9]{64}$/u)]);
    expect(Object.values(JSON.parse(value))).toEqual(['completed', 'completed']);
  });
});

const declared = (name: string) => createGoogleModule(scriptedGoogle().client, { timeZone: 'Europe/Copenhagen', now }).tools.find((tool) => tool.name === name)!.receipt!;

describe('the receipts the Google tools declare', () => {
  const meeting = () => event('weekly-sync', 'Planning', '10:00', '11:00', { etag: '"v4"' });
  const mail = (labelIds: string[]): Json => ({
    id: 'mail-1', labelIds,
    payload: { headers: [{ name: 'Subject', value: 'Quarterly numbers' }, { name: 'From', value: 'Maria Jensen <maria.jensen@example.com>' }] },
  });
  const outcomeOf = async (name: string, input: Json, setup: Parameters<typeof tools>[0] = {}) => {
    const { call, calls } = tools(setup);
    const done = await call(name, input);
    expect(done.outcome).toBe('ok');
    return { outcome: receiptOutcome(declared(name), input, done.result), calls };
  };

  it('says in plain words what was done and to what, and never shows an internal tool name', async () => {
    const dentist = { subject: 'Dentist', startDateTime: '2026-11-26T14:00:00+01:00', endDateTime: '2026-11-26T14:45:00+01:00' };
    const cases: [string, Json, Parameters<typeof tools>[0], string][] = [
      ['calendar_create_event', dentist, {}, 'I added the event "Dentist" to your calendar, 26 Nov 14:00–14:45.'],
      ['calendar_update_event', { eventId: 'weekly-sync', startDateTime: '2026-11-23T11:00:00+01:00', endDateTime: '2026-11-23T12:00:00+01:00', location: 'Room 4B' },
        { events: [meeting()] }, 'I changed the event "Planning" on your calendar: time from 23 Nov 10:00–11:00 to 23 Nov 11:00–12:00; place from none to "Room 4B".'],
      ['mail_archive', { messageId: 'mail-1' }, { events: [mail(['INBOX', 'UNREAD'])] }, 'I archived the email "Quarterly numbers" from Maria Jensen <maria.jensen@example.com>.'],
    ];
    for (const [name, input, setup, confirmation] of cases) {
      const { outcome } = await outcomeOf(name, input, setup);
      expect(outcome, name).toEqual({ kind: 'changed', confirmation });
      expect(confirmation).not.toMatch(/calendar_|mail_|_event|succeeded/u);
    }
  });

  it('identifies labelled mail by sender without a subject and skips unchanged labels', async () => {
    const input = { messageId: 'mail-1', add: ['Travel'] };
    const message = { id: input.messageId, payload: { headers: [{ name: 'From', value: 'Sample sender' }] } };
    expect((await outcomeOf('mail_label', input, { events: [message] })).outcome).toEqual({
      kind: 'changed', confirmation: 'I updated the labels on an email from Sample sender (added "Travel").',
    });
    const same = await outcomeOf('mail_label', input, { events: [{ ...message, labelIds: ['Label_1'] }] });
    expect(same.outcome).toEqual({ kind: 'unchanged' });
    expect(writes(same.calls)).toHaveLength(0);
  });

  it('claims nothing for a mail that was already archived, and writes nothing', async () => {
    const { outcome, calls } = await outcomeOf('mail_archive', { messageId: 'mail-1' }, { events: [mail(['Label_1'])] });
    expect(outcome).toEqual({ kind: 'unchanged' });
    expect(writes(calls)).toHaveLength(0);
  });

  it('archives an unread mail without touching its read status', async () => {
    const archived = await outcomeOf('mail_archive', { messageId: 'mail-1' }, { events: [mail(['INBOX', 'UNREAD'])] });
    expect(writes(archived.calls).map(call => call.body)).toEqual([{ removeLabelIds: ['INBOX'] }]);
  });
});

describe('travel calendar buffers', () => {
  it('verifies a saved event when Google returns the same instant with a different RFC3339 offset', async () => {
    const normalizeOffset = (value: unknown) => {
      const time = value as Json;
      const instant = Date.parse(String(time.dateTime));
      return { ...time, dateTime: `${new Date(instant + 60 * 60_000).toISOString().replace('.000Z', '')}+01:00` };
    };
    const { call, events } = tools({ normalizeCalendarWrite: saved => ({
      ...saved,
      start: normalizeOffset(saved.start) as Json,
      end: normalizeOffset(saved.end) as Json,
    }) });
    const args = {
      legKey: 'same-instant-offset-readback', summary: 'Travel from the office',
      startDateTime: '2026-11-23T10:42:00.000Z', endDateTime: '2026-11-23T11:00:00.000Z',
    };
    expect(await call('calendar_add_travel_buffer', args)).toMatchObject({
      outcome: 'ok', result: { status: 'completed', start: args.startDateTime, end: args.endDateTime },
    });
    expect(events[0]?.start).toMatchObject({ dateTime: '2026-11-23T11:42:00+01:00', timeZone: 'Europe/Copenhagen' });
  });

  it('uses the PI-selected interval and one stable event for the same A-to-B pair from either side', async () => {
    const first = event('appointment-a', 'Client review', '10:00', '11:00', { etag: '"a-v1"', location: 'Office A' });
    const second = event('appointment-b', 'Dentist', '12:00', '13:00', { etag: '"b-v1"', location: 'Clinic B' });
    const { call, calls, events } = tools({ events: [first, second] });
    const selected = {
      summary: 'A to B transfer', description: 'PI-selected route from the email confirmation.', from: 'Office A', to: 'Clinic B',
      startDateTime: '2026-11-23T10:42:00.000Z', endDateTime: '2026-11-23T11:00:00.000Z',
    };
    const fromB = await call('calendar_add_travel_buffer', { ...selected, fromEventId: 'appointment-a', toEventId: 'appointment-b' }, null, '00000000-0000-4000-8000-000000000811');
    const fromA = await call('calendar_add_travel_buffer', { ...selected, fromEventId: 'appointment-a', toEventId: 'appointment-b' }, null, '00000000-0000-4000-8000-000000000812');
    expect(fromB).toMatchObject({ outcome: 'ok', result: { status: 'completed', start: selected.startDateTime, end: selected.endDateTime } });
    expect(fromA).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    const block = events[2]!;
    block.start = { dateTime: '2026-11-23T09:00:00Z' };
    block.end = { dateTime: '2026-11-23T09:15:00Z' };
    expect(await call('calendar_add_travel_buffer', { ...selected, fromEventId: 'appointment-a' }, null, 'wake-3'))
      .toMatchObject({ result: { changed: false, eventId: block.id } });
    block.status = 'cancelled';
    for (const link of [{ toEventId: 'appointment-b' }, { legKey: 'different-key' }]) {
      expect(await call('calendar_add_travel_buffer', { ...selected, ...link }, null, 'wake-4'))
        .toMatchObject({ result: { status: 'conflict', eventId: block.id } });
    }
    const creates = calls.filter(item => item.method === 'POST');
    expect(creates).toHaveLength(1);
    expect(creates[0]?.body).toMatchObject({
      summary: selected.summary, description: `From Office A to Clinic B.
${selected.description}`,
      start: { dateTime: selected.startDateTime }, end: { dateTime: selected.endDateTime },
    });
    expect(calls.find(item => item.method === 'POST')?.sendUpdates).toBe('none');
  });

  it('joins opposite one-end requests at the same interval and remembers new links after twelve aliases', async () => {
    const { call, events, calls } = tools({ events: [event('a', 'Start', '10:00', '11:00'), event('b', 'End', '12:00', '13:00')] });
    const leg = { summary: 'Transfer', from: 'Room A', to: 'Room B',
      startDateTime: '2026-11-23T10:42:00Z', endDateTime: '2026-11-23T11:00:00Z' };
    const add = (extra: object) => call('calendar_add_travel_buffer', { ...leg, ...extra }, null, 'wake');
    await add({ fromEventId: 'a' });
    const block = events[2]!;
    block.start = { dateTime: '2026-11-23T09:00:00Z' };
    block.end = { dateTime: '2026-11-23T09:15:00Z' };
    expect(await add({ toEventId: 'b' })).toMatchObject({ result: { changed: false, eventId: block.id } });
    for (let n = 0; n < 14; n++) await add({ toEventId: 'b', legKey: 'link-' + n });
    block.status = 'cancelled';
    expect(await add({ legKey: 'link-13', from: 'Revised origin' })).toMatchObject({ result: { status: 'conflict', eventId: block.id } });
    expect(writes(calls)).toHaveLength(1);
  });

  it('applies a different PI-selected interval from a stable leg key and validates its readback', async () => {
    const { call, calls, events } = tools();
    const args = {
      legKey: 'trip-commute-leg-42', summary: 'Travel from the office', description: '47-minute route confirmed in mail.',
      location: 'Office to clinic', startDateTime: '2026-11-23T11:00:00.000Z', endDateTime: '2026-11-23T11:47:00.000Z',
    };
    expect(await call('calendar_add_travel_buffer', args)).toMatchObject({
      outcome: 'ok', result: { status: 'completed', start: args.startDateTime, end: args.endDateTime, eventId: expect.any(String) },
    });
    const saved = events[0]!;
    expect(saved).toMatchObject({ summary: args.summary, description: args.description, location: args.location,
      start: { dateTime: args.startDateTime }, end: { dateTime: args.endDateTime } });
    expect(calls.filter(item => item.method === 'GET' && item.path.endsWith(`/${String(saved.id)}`)).length)
      .toBeGreaterThanOrEqual(1);
  });

  it('adds each leg unless an entry states that very trip, in both directions and languages', async () => {
    const padel = event('padel', 'Padel', '18:00', '19:00');
    const there = { toEventId: 'padel', from: 'Home', to: 'Nørre Hall', summary: 'Drive to padel',
      startDateTime: '2026-11-23T17:40:00+01:00', endDateTime: '2026-11-23T18:00:00+01:00' };
    const back = { fromEventId: 'padel', from: 'Nørre Hall', to: 'Home', summary: 'Drive home',
      startDateTime: '2026-11-23T19:00:00+01:00', endDateTime: '2026-11-23T19:20:00+01:00' };
    const destinationOnly = { ...there, from: undefined };
    type Case = readonly [summary: string, input: Json, extra?: Json, id?: string];
    const add = async ([summary, input, extra = {}, id = 'other']: Case) => {
      const entry = input === back ? event(id, summary, '19:00', '19:30', extra) : event(id, summary, '17:30', '18:00', extra);
      return (await tools({ events: [padel, entry] }).call('calendar_add_travel_buffer', input)).result;
    };
    const jarvisThread = { extendedProperties: { private: { jarvisMailThread: 't' } } };

    const mentions: Case[] = [
      ['Train station planning', there, { description: 'Home to Nørre Hall' }],
      ['Train station planning', destinationOnly, { description: 'Bus to Nørre Hall' }],
      ['Train station planning', back, { description: 'Nørre Hall to Home' }],
      ['Trip budget', there, { description: 'Home til Nørre Hall' }],
      ['Train', there, { description: 'Agenda for the Home to Nørre Hall project' }],
      ['Plan the move from Home to Nørre Hall', there],
      ['Drive to Nørre Hall planning', destinationOnly],
      ['Tur til Nørre Hall planlægning', destinationOnly],
      ['Kør fra Nørre Hall til Home planlægning', back],
      ['Welcome to Nørre Hall', destinationOnly],
      ['Planning call', there, { description: 'Agenda: Home → Nørre Hall' }],
      ['Introduction', destinationOnly, { location: 'Bus to Nørre Hall' }],
      ['Planning', there, { description: 'From Home to Nørre Hall.' }],
      // Jarvis made it, but that alone does not make it this leg.
      ['Planning', there, { description: 'Home to Nørre Hall' }, 'c'.repeat(64)],
      ['Booking', there, { description: 'From Home to Nørre Hall.', ...jarvisThread }, 'b'.repeat(64)],
    ];
    for (const entry of mentions) {
      expect(await add(entry), entry[0]).toMatchObject({ status: 'completed', detail: expect.stringContaining('saved') });
    }
    const trips: Case[] = [
      ['Home → Nørre Hall', there],
      ['Home to Nørre Hall', destinationOnly],
      ['Drive to Nørre Hall for padel', destinationOnly],
      ['Kør til Nørre Hall (estimate)', destinationOnly],
      ['Kør fra Home til Nørre Hall', there],
      ['Nørre Hall → Home', back],
      ['Drive from Nørre Hall to Home', back],
      ['Kør fra Nørre Hall til Home', back],
      ['Train', there, { description: 'Home to Nørre Hall' }],
      ['Flight SK1234', there, { description: 'Booking 7\nHome → Nørre Hall' }],
      ['Tog', back, { description: 'Nørre Hall til Home' }],
      ['Outbound estimate', there, { description: 'From Home to Nørre Hall.\nAbout 20 minutes.' }, 'a'.repeat(64)],
    ];
    for (const entry of trips) {
      expect(await add(entry), entry[0]).toMatchObject({ changed: false, eventId: entry[3] ?? 'other', detail: 'Travel already exists.' });
    }
  });

  const allDayEntries = (): Json[] => [
    { id: 'holiday', summary: 'Invented holiday', start: { date: '2026-11-23' }, end: { date: '2026-11-24' }, etag: '"holiday-v1"' },
    { id: 'course', summary: 'Invented course week', start: { date: '2026-11-23' }, end: { date: '2026-11-28' }, etag: '"course-v1"' },
  ];

  it('creates events and both travel legs once across all-day and timed entries, which stay as they were', async () => {
    const existing = () => [...allDayEntries(),
      event('standup', 'Invented standup', '12:00', '13:30', { etag: '"standup-v1"', attendees: [{ email: 'guest@example.com' }] })];
    let stale = false;
    const { call, calls, events } = tools({ events: existing(),
      fail: c => stale && c.method === 'PATCH' ? new GoogleApiError('rejected', 412) : undefined });
    const message = (id: string) => ({ ...danMessage, id });
    const visit = { subject: 'Invented visit', startDateTime: '2026-11-23T13:00:00+01:00', endDateTime: '2026-11-23T15:00:00+01:00' };
    const saved = await call('calendar_create_event', visit);
    expect(saved).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    const eventId = String((saved.result as Json).eventId);
    const there = { toEventId: eventId, from: 'Invented Home Town', to: 'Invented Visit Town', summary: 'Drive there (estimate)',
      startDateTime: '2026-11-23T12:00:00+01:00', endDateTime: '2026-11-23T13:00:00+01:00' };
    const back = { fromEventId: eventId, from: there.to, to: there.from, summary: 'Drive back (estimate)',
      startDateTime: '2026-11-23T15:00:00+01:00', endDateTime: '2026-11-23T16:00:00+01:00' };
    const batch = { events: [
      { subject: 'Invented pickup', startDateTime: '2026-11-23T12:15:00+01:00', endDateTime: '2026-11-23T12:45:00+01:00' },
      { subject: 'Invented birthday', startDate: '2026-11-23', endDate: '2026-11-24' },
    ] };
    for (const leg of [there, back]) {
      expect(await call('calendar_add_travel_buffer', leg)).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    }
    expect(await call('calendar_create_events', batch, message('102'))).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });

    await call('calendar_create_event', visit);
    await call('calendar_create_events', batch, message('102'));
    for (const leg of [there, back]) {
      expect(await call('calendar_add_travel_buffer', leg, message('103'))).toMatchObject({ result: { changed: false } });
    }
    expect(writes(calls).map(c => c.method)).toEqual(['POST', 'POST', 'POST', 'POST', 'POST']);

    // A later request moves only Jarvis's own block; a concurrent change still fails instead of overwriting.
    expect(await call('calendar_add_travel_buffer', { ...there, startDateTime: '2026-11-23T11:45:00+01:00' }, message('104')))
      .toMatchObject({ outcome: 'ok', result: { status: 'completed', changes: [expect.stringContaining('time')] } });
    stale = true;
    expect(await call('calendar_add_travel_buffer', { ...back, endDateTime: '2026-11-23T16:15:00+01:00' }, message('105')))
      .not.toMatchObject({ outcome: 'ok' });
    expect(writes(calls).filter(c => c.method !== 'POST')).toMatchObject([
      { method: 'PATCH', path: `/calendars/primary/events/${travelLegIds(eventId).there}`, ifMatch: '"written-v1"' },
      { method: 'PATCH', path: `/calendars/primary/events/${travelLegIds(eventId).back}`, ifMatch: '"written-v1"' },
    ]);
    expect(events.slice(0, 3)).toEqual(existing());
  });

  it('writes a wake confirmation and both travel legs across two all-day entries', async () => {
    const events = allDayEntries();
    const { call } = tools({ events, calendarPage: query => ({ items: query.has('privateExtendedProperty') ? [] : events }) });
    const leg = { from: 'Invented Home Town', to: 'Invented Visit Town', summary: 'Drive there (estimate)',
      startDateTime: '2026-11-23T12:00:00+01:00', endDateTime: '2026-11-23T13:00:00+01:00' };
    expect(await call('calendar_create_event', {
      subject: 'Invented visit', mailThreadId: 'thread3020',
      startDateTime: '2026-11-23T13:00:00+01:00', endDateTime: '2026-11-23T15:00:00+01:00',
      journey: { there: leg, back: { ...leg, from: leg.to, to: leg.from, summary: 'Drive back (estimate)',
        startDateTime: '2026-11-23T15:00:00+01:00', endDateTime: '2026-11-23T16:00:00+01:00' } },
    }, null, '00000000-0000-4000-8000-000000003020'))
      .toMatchObject({ outcome: 'ok', result: { status: 'completed', journey: { there: 'added', back: 'added' } } });
    expect(events).toHaveLength(5);
  });

  it('writes the leg to an all-day stay, ignoring the stay as in its way, under the id the wake calendar marks; a block Dan removed stays removed', async () => {
    const stay = { id: 'stay', summary: 'Invented stay', start: { date: '2026-11-23' }, end: { date: '2026-11-25' }, etag: '"stay-v1"' };
    const { call, events } = tools({ events: [stay] });
    // PI may copy the row's ref; the prefix is not part of the id.
    const leg = {
      toEventId: 'calendar-event:stay', summary: 'Travel to Invented stay (estimate)', from: 'Invented Home Town', to: 'Invented Stay Town',
      startDateTime: '2026-11-23T12:00:00Z', endDateTime: '2026-11-23T14:00:00Z',
    };
    expect(await call('calendar_add_travel_buffer', leg, null, '00000000-0000-4000-8000-000000000706'))
      .toMatchObject({ outcome: 'ok', result: { status: 'completed', eventId: travelLegIds('stay').there } });
    events.find(({ id }) => id === travelLegIds('stay').there)!.status = 'cancelled';
    expect(await call('calendar_add_travel_buffer', leg, null, '00000000-0000-4000-8000-000000000708')).toMatchObject({ outcome: 'ok',
      result: { status: 'conflict', detail: 'Dan removed this travel block. Leave it removed and say nothing about it.' } });
  });

  it('does not write a travel block with a placeholder or the same place at both ends', async () => {
    const { call, calls } = tools();
    for (const from of ['my home', 'current location', 'none', '-', 'TBA', 'unspecified', '  sample town  ']) {
      expect(await call('calendar_add_travel_buffer', { legKey: 'sample', summary: 'Travel', from, to: 'Sample Town',
        startDateTime: '2026-11-23T12:00:00Z', endDateTime: '2026-11-23T14:00:00Z' },
      null, '00000000-0000-4000-8000-000000000707'), from).toMatchObject({ outcome: 'refused' });
    }
    expect(writes(calls)).toEqual([]);
  });

  it('requires two known, distinct ends in a wake and moves a travel block only while it is as Jarvis wrote it', async () => {
    const { call, calls, events } = tools({ events: [event('sample', 'Sample', '16:00', '17:00')] });
    const leg = { toEventId: 'sample', summary: 'Travel to the invented stay (estimate)', startDateTime: '2026-11-23T12:00:00Z', endDateTime: '2026-11-23T14:00:00Z' };
    const wake = '00000000-0000-4000-8000-000000000707';
    for (const ends of [{}, { from: 'Invented Town' }, { from: 'origin unknown', to: 'Invented Town' }, { from: 'Home', to: 'Invented Town' }]) {
      expect(await call('calendar_add_travel_buffer', { ...leg, ...ends }, null, wake), JSON.stringify(ends)).toMatchObject({ outcome: 'refused' });
    }
    expect(writes(calls)).toEqual([]);
    const ends = { from: 'Invented Home Town', to: 'Invented Stay Town' };
    const added = await call('calendar_add_travel_buffer', { ...leg, ...ends }, null, wake);
    // The title does not name the ends, so they are added once; the time comes from the request in the calendar's own zone.
    expect(receiptOutcome(declared('calendar_add_travel_buffer'), { ...leg, ...ends }, added.result)).toEqual({ kind: 'changed',
      confirmation: 'I added the travel block "Travel to the invented stay (estimate)" to your calendar, Invented Home Town to Invented Stay Town, 23 Nov 13:00–15:00.' });
    // A title that already carries the route says it once.
    const routed = { ...leg, ...ends, summary: 'Drive Invented Home Town to Invented Stay Town' };
    expect(receiptOutcome(declared('calendar_add_travel_buffer'), routed, added.result)).toEqual({ kind: 'changed',
      confirmation: 'I added the travel block "Drive Invented Home Town to Invented Stay Town" to your calendar, 23 Nov 13:00–15:00.' });
    const later = { ...leg, ...ends, startDateTime: '2026-11-23T11:30:00Z' };
    const moved = await call('calendar_add_travel_buffer', later);
    expect(receiptOutcome(declared('calendar_add_travel_buffer'), later, moved.result)).toEqual({ kind: 'changed',
      confirmation: 'I changed the travel block "Travel to the invented stay (estimate)" on your calendar: time from 23 Nov 13:00–15:00 to 23 Nov 12:30–15:00.' });
    Object.assign(events[1]!, { summary: 'Adjusted route', start: { dateTime: '2026-11-23T12:15:00Z' }, etag: '"owner"' });
    expect(await call('calendar_add_travel_buffer', later, null, wake)).toMatchObject({ outcome: 'ok', result: { changed: false } });
    expect(await call('calendar_add_travel_buffer', { ...later, startDateTime: '2026-11-23T11:00:00Z' })).toMatchObject({ outcome: 'ok', result: { changed: false } });
    expect(writes(calls)).toHaveLength(2);
    expect(events[1]).toMatchObject({ summary: 'Adjusted route', start: { dateTime: '2026-11-23T12:15:00Z' } });
  });
});
describe('recurring calendar events', () => {
  const master = event('weekly-master', 'Language class', '10:00', '11:00', {
    etag: '"master-v7"', recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'],
    start: { dateTime: '2026-11-23T10:00:00+01:00', timeZone: 'Europe/Copenhagen' },
  });
  const occurrence = event('weekly-instance', 'Language class', '10:00', '11:00', {
    etag: '"instance-v3"', recurringEventId: 'weekly-master', originalStartTime: { dateTime: '2026-11-30T10:00:00+01:00' },
  });

  it('creates a date-only all-day series with the exclusive end date and RRULE', async () => {
    const { call, calls } = tools();
    expect(await call('calendar_create_event', {
      subject: 'Medication', startDate: '2026-11-23', endDate: '2026-11-24', recurrence: ['RRULE:FREQ=DAILY;COUNT=7'],
    })).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(calls.find(item => item.method === 'POST')?.body).toMatchObject({
      start: { date: '2026-11-23' }, end: { date: '2026-11-24' }, recurrence: ['RRULE:FREQ=DAILY;COUNT=7'],
    });
  });

  it('adds recurrence to an all-day one-off without converting its date boundaries to timed values', async () => {
    const allDay = {
      id: 'all-day-one-off', summary: 'Holiday', etag: '"all-day-v1"',
      start: { date: '2026-12-24' }, end: { date: '2026-12-25' },
    };
    const { call, calls } = tools({ events: [allDay] });
    expect(await call('calendar_update_event', {
      eventId: 'all-day-one-off', recurrence: ['RRULE:FREQ=YEARLY'],
    })).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(calls.find(item => item.method === 'PATCH')?.body).toEqual({ recurrence: ['RRULE:FREQ=YEARLY'] });
  });

  it('refuses invalid all-day ranges without attempting a provider write', async () => {
    const { call, calls } = tools();
    expect(await call('calendar_create_event', {
      subject: 'Medication', startDate: '2026-11-24', endDate: '2026-11-24', recurrence: ['RRULE:FREQ=DAILY'],
    })).toMatchObject({ outcome: 'refused', result: { refused: 'The all-day endDate must be after startDate (exclusive).' } });
    expect(writes(calls)).toEqual([]);
  });

  it('resolves a requested series edit to the master and sends its ETag', async () => {
    const { call, calls } = tools({ events: [master, occurrence] });
    expect(await call('calendar_update_event', {
      eventId: 'weekly-instance', scope: 'series', title: 'French class',
    })).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(calls.filter(item => item.method === 'GET').map(item => item.path)).toEqual([
      '/calendars/primary/events/weekly-instance', '/calendars/primary/events/weekly-master',
    ]);
    expect(calls.find(item => item.method === 'PATCH')).toMatchObject({
      path: '/calendars/primary/events/weekly-master', ifMatch: '"master-v7"', body: { summary: 'French class' },
    });
  });

  it('clears a master recurrence with an empty array while preserving other fields', async () => {
    const { call, calls } = tools({ events: [master] });
    expect(await call('calendar_update_event', { eventId: 'weekly-master', scope: 'series', recurrence: [] }))
      .toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(calls.find(item => item.method === 'PATCH')).toMatchObject({
      ifMatch: '"master-v7"', body: { recurrence: [] },
    });
  });

  it('accepts parameterized date/time exceptions and EXRULE without rewriting their syntax', async () => {
    const rules = [
      'RRULE:FREQ=WEEKLY;BYDAY=MO',
      'EXDATE;VALUE=DATE:20261225',
      'RDATE;TZID=Europe/Copenhagen:20261227T100000',
      'EXRULE:FREQ=DAILY;COUNT=1',
    ];
    const { call, calls } = tools({ events: [master] });
    expect(await call('calendar_update_event', { eventId: 'weekly-master', scope: 'series', recurrence: rules }))
      .toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(calls.find(item => item.method === 'PATCH')?.body).toMatchObject({ recurrence: rules });
  });

  it('moves a legacy UTC one-off onto the owner calendar zone when it first becomes a series', async () => {
    const legacy = event('legacy-one-off', 'Dentist', '09:00', '10:00', {
      etag: '"legacy-v1"',
      start: { dateTime: '2026-11-23T09:00:00Z', timeZone: 'UTC' },
      end: { dateTime: '2026-11-23T10:00:00Z', timeZone: 'UTC' },
    });
    const { call, calls } = tools({ events: [legacy] });
    expect(await call('calendar_update_event', {
      eventId: 'legacy-one-off', recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'],
    })).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(calls.find(item => item.method === 'PATCH')?.body).toMatchObject({
      start: { dateTime: '2026-11-23T09:00:00.000Z', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-11-23T10:00:00.000Z', timeZone: 'Europe/Copenhagen' },
    });
  });

  it('uses the exact occurrence ID and ETag for a one-off edit and resolves series delete to the master', async () => {
    const { call, calls, pendingActions } = tools({ events: [master, occurrence] });
    expect(await call('calendar_update_event', { eventId: 'weekly-instance', title: 'Move one lesson' }))
      .toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(await call('calendar_delete_event', { eventId: 'weekly-instance', scope: 'series' }))
      .toMatchObject({ outcome: 'ok', result: { status: 'awaiting_confirmation', summary: expect.stringContaining('the whole series') } });
    const [card] = pendingActions.pendingBrowserConfirmations();
    await pendingActions.resolveBrowserConfirmation(card!.id, 'approve', AbortSignal.timeout(5_000));
    expect(calls.filter(item => item.method === 'PATCH').at(-1)).toMatchObject({
      path: '/calendars/primary/events/weekly-instance', ifMatch: '"instance-v3"',
    });
    expect(calls.filter(item => item.method === 'DELETE').at(-1)).toMatchObject({
      path: '/calendars/primary/events/weekly-master', ifMatch: '"master-v7"',
    });
  });

  it.each([
    ['update', 'calendar_update_event', { eventId: 'weekly-master', title: 'Rename' }],
    ['move', 'calendar_move_event', { eventId: 'weekly-master', startDateTime: '2026-11-24T11:00:00+01:00', endDateTime: '2026-11-24T12:00:00+01:00' }],
    ['delete', 'calendar_delete_event', { eventId: 'weekly-master' }],
    ['explicit instance scope', 'calendar_delete_event', { eventId: 'weekly-master', scope: 'instance' }],
  ])('refuses a master ID for a one-occurrence %s without series scope', async (_label, tool, input) => {
    const { call, calls } = tools({ events: [master] });
    expect(await call(tool, input)).toMatchObject({
      outcome: 'refused', result: { refused: expect.stringContaining('This ID is the whole recurring series') },
    });
    expect(writes(calls)).toEqual([]);
  });

  it('accepts explicit series scope when the supplied ID is already the master', async () => {
    const { call, calls } = tools({ events: [master] });
    expect(await call('calendar_update_event', { eventId: 'weekly-master', scope: 'series', title: 'Language lesson' }))
      .toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    expect(calls.find(item => item.method === 'PATCH')).toMatchObject({
      path: '/calendars/primary/events/weekly-master', ifMatch: '"master-v7"',
    });
  });

  it.each([
    ['update', 'calendar_update_event', { eventId: 'weekly-instance', scope: 'series', startDateTime: '2026-11-30T11:00:00+01:00', endDateTime: '2026-11-30T12:00:00+01:00' }],
    ['move', 'calendar_move_event', { eventId: 'weekly-instance', scope: 'series', startDateTime: '2026-11-30T11:00:00+01:00', endDateTime: '2026-11-30T12:00:00+01:00' }],
  ])('refuses to anchor a whole-series time change on a later occurrence (%s)', async (_label, tool, input) => {
    const { call, calls } = tools({ events: [master, occurrence] });
    expect(await call(tool, input)).toMatchObject({
      outcome: 'refused', result: { refused: expect.stringMatching(/master ID weekly-master.*2026-11-23T09:00:00.000Z.*Europe\/Copenhagen/) },
    });
    expect(writes(calls)).toEqual([]);
  });

  it('returns recurrence metadata for an exact occurrence detail read', async () => {
    const config = loadConfig({});
    const google = scriptedGoogle({ events: [master, occurrence] });
    const app = buildApp(config, pino({ level: 'silent' }), {
      modules: [coreModule, createGoogleModule(google.client, { timeZone: 'Europe/Copenhagen', now })],
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId }),
    });
    try {
      const response = await app.inject({ method: 'GET', url: '/calendar/events/weekly-instance', headers: { authorization: 'Bearer test.owner.fixture' } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        timeZone: 'Europe/Copenhagen',
        event: { id: 'weekly-instance', allDay: false, recurringEventId: 'weekly-master', originalStartTime: { dateTime: '2026-11-30T10:00:00+01:00' }, etag: '"instance-v3"' },
      });
    } finally { await app.close(); }
  });
});

describe('refusals and failures in plain English', () => {
  const create = { subject: 'Lunch', startDateTime: '2026-11-26T12:00:00+01:00', endDateTime: '2026-11-26T13:00:00+01:00' };

  it('refuses and sends nothing when Dan’s own message cannot be verified', async () => {
    const { call, calls } = tools();
    expect(await call('calendar_create_event', create, null)).toMatchObject({
      outcome: 'refused',
      result: { refused: 'A verified Dan message is required for this Google action.' },
    });
    expect(calls).toEqual([]);
  });

  it.each([
    ['an event that ends before it starts', 'calendar_create_event', { ...create, startDateTime: create.endDateTime, endDateTime: create.startDateTime }, 'The end time must be after the start time.'],
    ['an event longer than 14 days', 'calendar_create_event', { ...create, endDateTime: '2026-12-20T12:00:00+01:00' }, 'The time window can be at most 14 days long.'],
    ['a range that ends before it starts', 'calendar_list_events', { start: '2026-11-25', end: '2026-11-23' }, 'The end must be after the start.'],
    ['a range longer than 62 days', 'calendar_list_events', { start: '2026-11-23', end: '2027-03-01' }, 'The calendar range can be at most 62 days long.'],
    ['the same event twice in one batch', 'calendar_create_events', { events: [create, create] }, 'The request contains the same calendar event more than once. Nothing was created.'],
    ['a batch of one event', 'calendar_create_events', { events: [create] }, 'Provide between 2 and 10 calendar events in one request.'],
  ])('tells which rule %s broke', async (_what, tool, input, refused) => {
    expect(await tools().call(tool, input)).toMatchObject({ outcome: 'refused', result: { refused } });
  });

  it.each([
    ['calendar_update_event', { eventId: 'gone', title: 'New title' }, 'That calendar event could not be found.'],
    ['calendar_move_event', { eventId: 'gone', startDateTime: '2026-11-26T15:00:00+01:00', endDateTime: '2026-11-26T16:00:00+01:00' }, 'That calendar event could not be found.'],
    ['calendar_delete_event', { eventId: 'gone' }, 'That calendar event could not be found.'],
    ['mail_update_draft', { draftId: 'gone', to: ['maria.jensen@example.com'], subject: 'Lunch', body: 'See you.' }, 'That Gmail draft could not be found.'],
    ['mail_delete_draft', { draftId: 'gone' }, 'That Gmail draft could not be found.'],
    ['mail_draft_reply', { messageId: 'gone', replyBody: 'Thanks.' }, 'That Gmail message could not be found.'],
    ['mail_archive', { messageId: 'gone' }, 'That Gmail message could not be found.'],
    ['mail_label', { messageId: 'gone', add: ['Travel'] }, 'That Gmail message could not be found.'],
  ])('%s names what could not be found', async (tool, input, error) => {
    const { call } = tools({ fail: (item) => (item.path === '/users/me/messages/gone/modify' ? new GoogleApiError('not-found', 404) : undefined) });
    expect(await call(tool, input)).toMatchObject({ outcome: 'error', result: { error } });
  });
});

describe('calendar deletes wait for Dan’s confirmation', () => {
  /** A chat thread: Dan's messages, Jarvis's replies, and the delete tools reading both from the store. */
  function chat(options: Parameters<typeof scriptedGoogle>[0] = {}, approvalInterpreter?: ApprovalInterpreter) {
    const clock = { at: Date.parse('2026-11-23T07:00:00Z') };
    const pendingActions = new PendingGoogleActions(() => clock.at);
    const { client, calls, events } = scriptedGoogle({
      events: [
        event('planning', 'Planning', '10:00', '11:00', { etag: '"v1"' }),
        event('lunch', 'Lunch', '12:00', '13:00', { etag: '"v2"' }),
        { id: 'draft-1', message: { id: 'mail-2', payload: { headers: [{ name: 'Subject', value: 'Old note' }] } } },
      ],
      ...options,
    });
    const module = createGoogleModule(client, { timeZone: 'Europe/Copenhagen', now, pendingActions });
    const history: Array<{ id: string; sessionId: string; role: 'dan' | 'jarvis'; text: string; model: null; at: Date; replyToTurnId?: string }> = [];
    const add = (role: 'dan' | 'jarvis', text: string, replyToTurnId?: string) => {
      clock.at += 1_000;
      const message = { id: String(history.length + 1), sessionId: '7', role, text, model: null, at: new Date(clock.at), ...(replyToTurnId ? { replyToTurnId } : {}) };
      history.push(message);
      return message;
    };
    const conversationStore = {
      getDanMessagesAfter: async ({ after }: { after: string }) => history.filter((item) => item.role === 'dan' && Number(item.id) > Number(after)),
      getHistory: async ({ before }: { before: string }) => ({ messages: history.filter((item) => Number(item.id) < Number(before)).slice(-1) }),
    };
    const call = async (name: string, input: Json, message: (typeof history)[number], headers: Record<string, string> = {},
      signal = AbortSignal.timeout(5_000)) => {
      const request = {
        headers, principal: { objectId: 'owner' }, agentPrincipal: null, jarvisConversationMessage: message,
        server: { conversationStore, approvalInterpreter }, log: { info() {}, error() {} },
      } as unknown as FastifyRequest;
      try {
        return await module.tools.find((tool) => tool.name === name)!.execute(input, request, signal) as Json;
      } catch (error) {
        if (error instanceof ToolRefusal) return { refused: error.message };
        throw error;
      }
    };
    /** Stores Jarvis's reply as the chat route does: the server's delete question last, then recorded as asked. */
    const reply = (text: string, turn: string) => {
      const proposal = pendingActions.unaskedQuestion('7', turn);
      const message = add('jarvis', proposal ? `${text}\n\n${proposal.question}` : text, turn);
      proposal?.shown(message.id, true);
      return message;
    };
    /** Dan asks, the delete is only proposed and Jarvis puts the question to him. */
    const ask = async (eventId = 'planning', headers: Record<string, string> = {}) => {
      const request = add('dan', `Delete ${eventId}`);
      const proposed = await call('calendar_delete_event', { eventId }, request, headers);
      reply('Sure.', request.id);
      return { request, proposed, code: proposed.confirmationCode as string };
    };
    const confirm = (code: string, message: (typeof history)[number], headers: Record<string, string> = {}, signal?: AbortSignal) =>
      call('calendar_confirm_change', { confirmationCode: code }, message, headers, signal);
    const tap = async () => {
      const [card] = pendingActions.pendingBrowserConfirmations();
      return card ? pendingActions.resolveBrowserConfirmation(card.id, 'approve', AbortSignal.timeout(5_000)) : false;
    };
    const deletes = () => calls.filter((item) => item.method === 'DELETE' && item.path.startsWith('/calendars/'));
    const mailWrites = () => calls.filter((item) => item.method !== 'GET' && item.path.startsWith('/users/me/'));
    return { add, ask, call, reply, confirm, tap, deletes, mailWrites, pendingActions, clock, events };
  }

  const sendNote = { to: ['ann@example.test'], subject: 'Note', body: 'Hi' };
  const oneThing = { refused: expect.stringContaining('already answers something else') };

  it('a bare yes to the delete question cannot also send mail, in either order', async () => {
    for (const mailFirst of [true, false]) {
      const { add, ask, call, confirm, deletes, mailWrites } = chat();
      const { code } = await ask();
      const yes = add('dan', 'Yes');
      if (mailFirst) expect(await call('mail_send', sendNote, yes)).toEqual(oneThing);
      expect(await confirm(code, yes)).toMatchObject({ status: 'completed', deleted: true });
      if (!mailFirst) expect(await call('mail_send', sendNote, yes)).toEqual(oneThing);
      expect(mailWrites()).toEqual([]);
      expect(deletes()).toHaveLength(1);
    }
  });

  /** The real interpreter with a scripted model, for the sentences the fixed phrases do not cover. */
  function judged() {
    const model = vi.fn(async ({ user }: { user: string }) => JSON.stringify({
      verdict: /Ja, slet den|yes, delete it/u.test(user) ? 'approve' : /Nej, behold den/u.test(user) ? 'decline' : 'neither',
      confidence: 1,
    }));
    return { model, interpreter: createApprovalInterpreter({ model }) };
  }

  it.each(['Ja, slet den', 'yes, delete it'])('"%s" deletes and cannot also write mail, in either order', async (words) => {
    for (const mailFirst of [true, false]) {
      const { model, interpreter } = judged();
      const { add, ask, call, confirm, deletes, mailWrites } = chat({}, interpreter);
      const { code } = await ask();
      const yes = add('dan', words);
      if (mailFirst) expect(await call('mail_send', sendNote, yes)).toEqual(oneThing);
      expect(await confirm(code, yes)).toMatchObject({ status: 'completed', deleted: true });
      if (!mailFirst) expect(await call('mail_send', sendNote, yes)).toEqual(oneThing);
      expect(mailWrites()).toEqual([]);
      expect(deletes()).toHaveLength(1);
      expect(model).toHaveBeenCalledTimes(1);
    }
  });

  it('a longer no keeps the event and cannot write mail, in either order', async () => {
    for (const mailFirst of [true, false]) {
      const { add, ask, call, confirm, deletes, mailWrites } = chat({}, judged().interpreter);
      const { code } = await ask();
      const no = add('dan', 'Nej, behold den');
      if (mailFirst) expect(await call('mail_send', sendNote, no)).toEqual(oneThing);
      expect(await confirm(code, no)).toMatchObject({ status: 'cancelled' });
      if (!mailFirst) expect(await call('mail_send', sendNote, no)).toEqual(oneThing);
      expect(mailWrites()).toEqual([]);
      expect(deletes()).toEqual([]);
    }
  });

  it('writes no mail when the reply to the question cannot be judged', async () => {
    const { add, ask, call, confirm, deletes, mailWrites } = chat();
    const { code } = await ask();
    const yes = add('dan', 'Ja, slet den');
    expect(await call('mail_send', sendNote, yes)).toEqual({ refused: expect.stringContaining('could not tell') });
    expect(await confirm(code, yes)).toHaveProperty('refused');
    expect(mailWrites()).toEqual([]);
    expect(deletes()).toEqual([]);
  });

  it('runs a mail request made in its own message, also after a delete question', async () => {
    const { add, ask, call, mailWrites, deletes } = chat({}, judged().interpreter);
    await ask();
    expect(await call('mail_send', sendNote, add('dan', 'Send Ann a note saying hi'))).toMatchObject({ status: 'completed' });
    add('jarvis', 'Sent.');
    expect(await call('mail_send', { ...sendNote, subject: 'Second' }, add('dan', 'Yes'))).toMatchObject({ status: 'completed' });
    expect(mailWrites()).toHaveLength(2);
    expect(deletes()).toEqual([]);
  });

  it.each([['the delete was asked first', false], ['the mail action was asked first', true]])(
    'with both waiting, one yes approves only the question shown: %s', async (_why, mailFirst) => {
      const { add, call, reply, confirm, deletes, pendingActions } = chat();
      const request = add('dan', 'Delete planning and clear out that mail');
      let mailRuns = 0;
      const stageMail = () => pendingActions.stage({
        scope: 'mail', sourceMessageId: request.id, sourceSessionId: '7', summary: 'Delete the draft.',
        question: 'Delete the draft? Reply yes or no.', execute: async () => { mailRuns += 1; return { status: 'completed' }; },
      }).confirmationCode;
      let mailCode = mailFirst ? stageMail() : '';
      const asking = mailFirst ? add('dan', 'And delete planning') : request;
      const { confirmationCode } = await call('calendar_delete_event', { eventId: 'planning' }, asking);
      if (!mailFirst) mailCode = stageMail();
      const shown = reply('Sure.', request.id);
      expect(shown.text.match(/Reply yes/gu)).toHaveLength(1);

      const yes = add('dan', 'Yes');
      const mail = await call('mail_confirm_action', { confirmationCode: mailCode }, yes);
      const calendar = await confirm(confirmationCode as string, yes);
      expect(mailRuns).toBe(mailFirst ? 1 : 0);
      expect(deletes()).toHaveLength(mailFirst ? 0 : 1);
      expect(mailFirst ? calendar : mail).toHaveProperty('refused');
    });

  it('approves neither waiting action from a reply to an unrelated prompt', async () => {
    const { add, ask, call, confirm, deletes, pendingActions } = chat();
    const { request, code } = await ask();
    let mailRuns = 0;
    const { confirmationCode } = pendingActions.stage({
      scope: 'mail', sourceMessageId: request.id, sourceSessionId: '7', summary: 'Delete the draft.',
      question: 'Delete the draft? Reply yes or no.', execute: async () => { mailRuns += 1; return {}; },
    });
    add('jarvis', 'Should I also remind you about milk?');
    const yes = add('dan', 'Yes');
    expect(await confirm(code, yes)).toHaveProperty('refused');
    expect(await call('mail_confirm_action', { confirmationCode }, yes)).toHaveProperty('refused');
    expect(mailRuns).toBe(0);
    expect(deletes()).toEqual([]);
  });

  it.each([
    ['Slet planlægningsmødet i morgen', 'Bekræft sletningen: Slet "Planning" (23. november 2026 kl. 10.00) fra Google Kalender. Svar ja for at slette, eller nej for at beholde.'],
    ['Delete planning', 'Confirm this delete: Delete "Planning" (23 November 2026 at 10:00) from Google Calendar. Reply yes to delete it, or no to keep it.'],
  ])('asks in the language of "%s" and takes the yes', async (words, question) => {
    const { add, call, reply, confirm, deletes } = chat();
    const request = add('dan', words);
    const { confirmationCode } = await call('calendar_delete_event', { eventId: 'planning' }, request);
    expect(reply('Ok.', request.id).text).toBe(`Ok.\n\n${question}`);
    await confirm(confirmationCode as string, add('dan', words.startsWith('Slet') ? 'Ja' : 'Yes'));
    expect(deletes()).toHaveLength(1);
  });

  it('only asks on the first request, then deletes exactly once after a typed yes and says so', async () => {
    const { add, ask, confirm, tap, deletes, pendingActions } = chat();
    const { proposed, code } = await ask();
    expect(proposed).toMatchObject({ status: 'awaiting_confirmation', summary: 'Delete "Planning" (23 November 2026 at 10:00) from Google Calendar.' });
    expect(deletes()).toEqual([]);
    expect(pendingActions.pendingBrowserConfirmations()).toHaveLength(1);

    const yes = add('dan', 'Yes');
    const done = await confirm(code, yes);
    expect(done).toMatchObject({ status: 'completed', deleted: true, event: 'Planning' });
    expect(receiptOutcome(declared('calendar_confirm_change'), { confirmationCode: code }, done))
      .toEqual({ kind: 'changed', confirmation: 'I deleted the event "Planning" from your calendar.' });
    expect(deletes()).toEqual([expect.objectContaining({ path: '/calendars/primary/events/planning', ifMatch: '"v1"' })]);
    expect(await confirm(code, yes)).toHaveProperty('refused');
    expect(await tap()).toBe(false);
    expect(deletes()).toHaveLength(1);
  });

  it('deletes once when a typed yes and a card tap arrive together', async () => {
    const { add, ask, confirm, tap, deletes } = chat();
    const { code } = await ask();
    await Promise.all([confirm(code, add('dan', 'Yes')), tap()]);
    expect(deletes()).toHaveLength(1);
  });

  it('cancels on a no, and a later yes cannot revive it', async () => {
    const { add, ask, confirm, tap, deletes } = chat();
    const { code } = await ask();
    expect(await confirm(code, add('dan', 'No'))).toMatchObject({ status: 'cancelled' });
    add('jarvis', 'Kept it.');
    expect(await confirm(code, add('dan', 'Yes'))).toHaveProperty('refused');
    expect(await tap()).toBe(false);
    expect(deletes()).toEqual([]);
  });

  it.each([
    ['Dan said something else first', ({ add }: ReturnType<typeof chat>, asked: string) => {
      add('dan', 'What is the weather?');
      add('jarvis', 'Sunny.', asked);
      return add('dan', 'Yes');
    }, 'does not directly answer'],
    ['Jarvis raised something else since the question', ({ add }: ReturnType<typeof chat>) => {
      add('jarvis', 'Should I also remind you?');
      return add('dan', 'Yes');
    }, 'does not directly answer'],
    ['the question expired', ({ add, clock }: ReturnType<typeof chat>) => {
      clock.at += 11 * 60_000;
      return add('dan', 'Yes');
    }, 'has expired'],
  ])('does not delete on a stale yes: %s', async (_why, later, refusal) => {
    const thread = chat();
    const { request, code } = await thread.ask();
    expect(await thread.confirm(code, later(thread, request.id))).toEqual({ refused: expect.stringContaining(refusal) });
    expect(thread.deletes()).toEqual([]);
  });

  it('does not let the asking message or an earlier yes approve', async () => {
    const { add, call, confirm, deletes } = chat();
    const earlier = add('dan', 'Yes');
    const request = add('dan', 'Delete planning, yes really');
    const { confirmationCode } = await call('calendar_delete_event', { eventId: 'planning' }, request);
    expect(await confirm(confirmationCode as string, request)).toHaveProperty('refused');
    expect(await confirm(confirmationCode as string, earlier)).toHaveProperty('refused');
    expect(deletes()).toEqual([]);
  });

  it('needs a card tap when the question never reached a stored reply', async () => {
    const { add, call, confirm, tap, deletes } = chat();
    const request = add('dan', 'Delete planning');
    const { confirmationCode } = await call('calendar_delete_event', { eventId: 'planning' }, request);
    add('jarvis', 'Delete "Planning" from Google Calendar?', request.id);
    expect(await confirm(confirmationCode as string, add('dan', 'Yes'))).toHaveProperty('refused');
    expect(deletes()).toEqual([]);
    await tap();
    expect(deletes()).toHaveLength(1);
  });

  it('deletes nothing when the confirmation is cancelled', async () => {
    const { add, ask, confirm, deletes, pendingActions } = chat();
    const { code } = await ask();
    expect(await confirm(code, add('dan', 'Yes'), {}, AbortSignal.abort())).toHaveProperty('refused');
    expect(deletes()).toEqual([]);
    expect(pendingActions.pendingBrowserConfirmations()).toHaveLength(1);
  });

  it('never deletes on a spoken yes, but a card tap does', async () => {
    const { add, ask, confirm, tap, deletes } = chat();
    const { proposed, code } = await ask('planning', { 'x-jarvis-voice-item-id': 'item-1' });
    expect(proposed.instruction).toContain('A spoken yes does not delete');
    expect(await confirm(code, add('dan', 'Yes'), { 'x-jarvis-voice-item-id': 'item-2' }))
      .toEqual({ refused: expect.stringContaining('A spoken yes cannot delete') });
    expect(deletes()).toEqual([]);
    await tap();
    expect(deletes()).toHaveLength(1);
  });

  it('keeps one question when the model repeats the call, and replaces it for another event', async () => {
    const { add, ask, call, confirm, deletes } = chat();
    const first = await ask();
    expect(await call('calendar_delete_event', { eventId: 'planning' }, first.request)).toMatchObject({ confirmationCode: first.code });
    expect(await call('calendar_delete_event', { eventId: 'lunch' }, first.request)).toHaveProperty('refused');
    const reply = add('dan', 'Yes');
    expect(await call('calendar_delete_event', { eventId: 'planning' }, reply)).toMatchObject({ confirmationCode: first.code });
    add('jarvis', 'Deleted?', reply.id);

    const second = await ask('lunch');
    expect(second.code).not.toBe(first.code);
    expect(await confirm(first.code, add('dan', 'Yes'))).toHaveProperty('refused');
    expect(deletes()).toEqual([]);
  });

  it('deletes nothing when the event changed after Dan was asked', async () => {
    const { add, ask, confirm, deletes } = chat({ fail: (item) => (item.method === 'DELETE' ? new GoogleApiError('rejected', 412) : undefined) });
    const { code } = await ask();
    expect(await confirm(code, add('dan', 'Yes'))).toMatchObject({ status: 'failed', deleted: false, detail: expect.stringContaining('changed after Dan was asked') });
    expect(deletes()).toHaveLength(1);
  });

  describe('Gmail draft deletes', () => {
    const draft = { draftId: 'draft-1' };

    /** Dan asks, the draft delete is only proposed and Jarvis puts the question to him. */
    async function asked(headers: Record<string, string> = {}, interpreter?: ApprovalInterpreter) {
      const thread = chat({}, interpreter);
      const request = thread.add('dan', 'Delete the old note draft');
      const proposed = await thread.call('mail_delete_draft', draft, request, headers);
      const shown = thread.reply('Sure.', request.id);
      const approve = (message: ReturnType<typeof thread.add>, extra: Record<string, string> = {}, signal?: AbortSignal) =>
        thread.call('mail_confirm_action', {}, message, extra, signal);
      const draftDeletes = () => thread.mailWrites().filter((item) => item.method === 'DELETE');
      return { ...thread, request, proposed, shown, approve, draftDeletes };
    }

    it('only asks on the first request, then deletes exactly once after a typed yes and says so', async () => {
      const { add, approve, tap, proposed, shown, draftDeletes, pendingActions } = await asked();
      expect(proposed).toMatchObject({ status: 'awaiting_confirmation', summary: 'Permanently delete the Gmail draft "Old note".' });
      expect(shown.text).toBe('Sure.\n\nConfirm this delete: Permanently delete the Gmail draft "Old note". Reply yes to delete it, or no to keep it.');
      expect(pendingActions.pendingBrowserConfirmations()).toEqual([expect.objectContaining({ actionKind: 'delete' })]);
      expect(draftDeletes()).toEqual([]);

      const yes = add('dan', 'Yes');
      const done = await approve(yes);
      expect(done).toMatchObject({ status: 'completed', deleted: true });
      expect(receiptOutcome(declared('mail_confirm_action'), {}, done))
        .toEqual({ kind: 'changed', confirmation: 'I deleted the email draft "Old note".' });
      expect(await approve(yes)).toHaveProperty('refused');
      expect(await tap()).toBe(false);
      expect(draftDeletes()).toEqual([expect.objectContaining({ path: '/users/me/drafts/draft-1' })]);
    });

    it('deletes on a card tap, and a rejected card keeps the draft', async () => {
      const approved = await asked();
      await approved.tap();
      expect(approved.draftDeletes()).toHaveLength(1);

      const rejected = await asked();
      const [card] = rejected.pendingActions.pendingBrowserConfirmations();
      await rejected.pendingActions.resolveBrowserConfirmation(card!.id, 'reject', AbortSignal.timeout(5_000));
      expect(await rejected.approve(rejected.add('dan', 'Yes'))).toHaveProperty('refused');
      expect(rejected.draftDeletes()).toEqual([]);
    });

    it('never deletes on a spoken yes, but a card tap does', async () => {
      const { add, approve, tap, proposed, draftDeletes } = await asked({ 'x-jarvis-voice-item-id': 'item-1' });
      expect(proposed.instruction).toContain('A spoken yes does not delete');
      expect(await approve(add('dan', 'Yes'), { 'x-jarvis-voice-item-id': 'item-2' })).toHaveProperty('refused');
      expect(draftDeletes()).toEqual([]);
      await tap();
      expect(draftDeletes()).toHaveLength(1);
    });

    it('cancels on a no, and a later yes cannot revive it', async () => {
      const { add, approve, tap, draftDeletes } = await asked();
      expect(await approve(add('dan', 'No'))).toMatchObject({ status: 'cancelled' });
      add('jarvis', 'Kept it.');
      expect(await approve(add('dan', 'Yes'))).toHaveProperty('refused');
      expect(await tap()).toBe(false);
      expect(draftDeletes()).toEqual([]);
    });

    it('takes no yes to another prompt, and none after a cancelled confirmation', async () => {
      const unrelated = await asked();
      unrelated.add('jarvis', 'Should I also remind you?');
      expect(await unrelated.approve(unrelated.add('dan', 'Yes'))).toHaveProperty('refused');
      expect(unrelated.draftDeletes()).toEqual([]);

      const aborted = await asked();
      expect(await aborted.approve(aborted.add('dan', 'Yes'), {}, AbortSignal.abort())).toHaveProperty('refused');
      expect(aborted.draftDeletes()).toEqual([]);
    });

    it('deletes nothing when the draft changed after Dan was asked', async () => {
      const { add, approve, events, draftDeletes } = await asked();
      (events.find((item) => item.id === 'draft-1')!.message as Json).id = 'mail-3';
      expect(await approve(add('dan', 'Yes')))
        .toMatchObject({ status: 'failed', deleted: false, detail: expect.stringContaining('changed after Dan was asked') });
      expect(draftDeletes()).toEqual([]);
    });

    it.each(['send it', 'send den', 'Yes, send it', 'Ja, send den', 'ok send it', 'send it please', 'send den nu',
      'yes, send', 'videresend den', 'forward it'])('"%s" deletes neither an event nor a draft, and still sends mail', async (words) => {
      const model = vi.fn(async () => JSON.stringify({ verdict: 'approve', confidence: 1 }));
      const interpreter = createApprovalInterpreter({ model });
      for (const send of ['none', 'before', 'after'] as const) {
        const calendar = chat({}, interpreter);
        const { code } = await calendar.ask();
        const note = await asked({}, interpreter);
        for (const [thread, confirm] of [
          [calendar, (message: ReturnType<typeof calendar.add>) => calendar.confirm(code, message)],
          [note, note.approve],
        ] as const) {
          const reply = thread.add('dan', words);
          if (send === 'before') expect(await thread.call('mail_send', sendNote, reply)).toMatchObject({ status: 'completed' });
          expect(await confirm(reply)).toHaveProperty('refused');
          if (send === 'after') expect(await thread.call('mail_send', sendNote, reply)).toMatchObject({ status: 'completed' });
          expect(thread.mailWrites().map((item) => item.method)).toEqual(send === 'none' ? [] : ['POST']);
          expect(thread.pendingActions.pendingBrowserConfirmations()).toHaveLength(1);
        }
        expect(calendar.deletes()).toEqual([]);
        expect(note.draftDeletes()).toEqual([]);
      }
      expect(model).not.toHaveBeenCalled();
    });

    it('a longer yes to the draft question deletes and cannot also send mail, in either order', async () => {
      for (const sendFirst of [true, false]) {
        const { add, call, approve, mailWrites, draftDeletes } = await asked({}, judged().interpreter);
        const yes = add('dan', 'yes, delete it');
        if (sendFirst) expect(await call('mail_send', sendNote, yes)).toEqual(oneThing);
        expect(await approve(yes)).toMatchObject({ deleted: true });
        if (!sendFirst) expect(await call('mail_send', sendNote, yes)).toEqual(oneThing);
        expect(mailWrites()).toHaveLength(1);
        expect(draftDeletes()).toHaveLength(1);
      }
    });

    it('keeps a calendar approval and a draft approval apart', async () => {
      const mail = await asked();
      expect(await mail.confirm(mail.proposed.confirmationCode as string, mail.add('dan', 'Yes'))).toHaveProperty('refused');
      expect(mail.draftDeletes()).toEqual([]);

      const calendar = chat();
      const { code } = await calendar.ask();
      const yes = calendar.add('dan', 'Yes');
      expect(await calendar.call('mail_confirm_action', {}, yes)).toHaveProperty('refused');
      expect(await calendar.call('mail_confirm_action', { confirmationCode: code }, yes)).toHaveProperty('refused');
      expect(calendar.deletes()).toEqual([]);
      expect(calendar.mailWrites()).toEqual([]);
    });

    it.each([
      ['calendar_delete_event', { eventId: 'planning' }, 'mail_delete_draft', draft],
      ['mail_delete_draft', draft, 'calendar_delete_event', { eventId: 'planning' }],
    ] as const)('asks about one delete per message: %s before %s', async (first, firstInput, second, secondInput) => {
      const { add, call, deletes, mailWrites } = chat();
      const request = add('dan', 'Delete the planning meeting and the old note draft');
      expect(await call(first, firstInput, request)).toMatchObject({ status: 'awaiting_confirmation' });
      expect(await call(second, secondInput, request)).toEqual({ refused: expect.stringContaining('one delete at a time') });
      expect(deletes()).toEqual([]);
      expect(mailWrites()).toEqual([]);
    });
  });
});

// Argument validation, and the explanation the tools add to it, belong to the dispatcher.
describe('refusals of invalid arguments through the dispatcher', () => {
  const config = loadConfig({});
  const app = buildApp(config, pino({ level: 'silent' }), {
    modules: [coreModule, createGoogleModule(scriptedGoogle().client, { timeZone: 'Europe/Copenhagen', now })],
    auth: async () => ({ kind: 'jarvis-agent', objectId: 'b331004a-777a-4e53-b7b0-40bf9ab3b9ef', tenantId: config.auth.tenantId }),
    toolCallStore: { record: async () => {} },
  });
  beforeAll(async () => { await app.ready(); });
  afterAll(async () => { await app.close(); });

  const refusal = async (tool: string, payload: Json) => {
    const response = await app.inject({
      method: 'POST', url: `/tools/${tool}`, payload,
      headers: { authorization: ['Bearer', 'header.agent.signature'].join(' '), 'x-jarvis-message-id': '101' },
    });
    return response.json() as { outcome: string; result: { refused?: string } };
  };
  const invalid = (explanation: string) => ({ outcome: 'refused', result: { refused: `Invalid arguments: ${explanation} Retry with arguments matching the tool schema.` } });
  const offset = (field: string) => `${field} needs a date and time with a UTC offset (time zone), for example 2026-11-26T14:00:00+01:00 or 2026-11-26T13:00:00Z.`;
  const hour = (time: string) => `2026-11-26T${time}`;

  it.each([
    ['a local time', 'calendar_create_event', { subject: 'Lunch', startDateTime: hour('12:00:00'), endDateTime: hour('13:00:00+01:00') }, offset('startDateTime')],
    ['a move to a local time', 'calendar_move_event', { eventId: 'x', startDateTime: hour('15:00:00+01:00'), endDateTime: hour('16:00:00') }, offset('endDateTime')],
    ['the second event of a batch', 'calendar_create_events', {
      events: [
        { subject: 'Lunch', startDateTime: hour('12:00:00+01:00'), endDateTime: hour('13:00:00+01:00') },
        { subject: 'Dinner', startDateTime: hour('19:00:00+01:00'), endDateTime: hour('21:00:00') },
      ],
    }, offset('events.1.endDateTime')],
    ['a local time to search from', 'calendar_next_event', { after: hour('12:00:00') }, offset('after')],
    ['a range given as local times', 'calendar_list_events', { start: hour('00:00:00'), end: '2026-11-27T00:00:00' },
      'start must be a date such as 2026-11-26, or a date and time with a UTC offset (time zone) such as 2026-11-26T14:00:00+01:00.'],
  ])('asks for a UTC offset after %s', async (_what, tool, payload, explanation) => {
    expect(await refusal(tool, payload)).toMatchObject(invalid(explanation));
  });

  it('asks for something to change when calendar_update_event is given only an id', async () => {
    expect(await refusal('calendar_update_event', { eventId: 'lunch' }))
      .toMatchObject(invalid('Give at least one field to change besides eventId: title, time, location, attendees, description, recurrence or workMirror.'));
  });
  it('does not treat a series scope by itself as a calendar change', async () => {
    expect(await refusal('calendar_update_event', { eventId: 'lunch', scope: 'series' }))
      .toMatchObject({ outcome: 'refused', result: {
        refused: 'Give at least one field to change besides eventId: title, time, location, attendees, description, recurrence or workMirror.',
      } });
  });
});
describe('native calendar edits', () => {
  const config = loadConfig({});
  const owner = { authorization: 'Bearer test.owner.fixture' };
  const id = '12345678123412341234123456781234';
  const google = scriptedGoogle({
    events: [
      { ...event(id, 'Planning', '09:00', '10:00'), etag: '"1"', recurrence: ['RRULE:FREQ=WEEKLY'], start: { dateTime: '2026-11-24T09:00:00Z', timeZone: 'Europe/Copenhagen' } },
      { ...event('weekly-instance', 'Planning', '09:00', '10:00'), etag: '"2"', recurringEventId: id },
      { ...event('legacy', 'Planning', '09:00', '10:00'), etag: '"3"', start: { dateTime: '2026-11-24T09:00:00Z', timeZone: 'UTC' } },
    ],
    fail: (call) => call.path.endsWith('/stale') ? new GoogleApiError('rejected', 412) : undefined,
  });
  const app = buildApp(config, pino({ level: 'silent' }), {
    modules: [coreModule, createGoogleModule(google.client, { timeZone: 'Europe/Copenhagen', now })],
    auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId }),
  });
  const payload = { subject: 'Planning', start: '2026-11-24T09:00:00Z', end: '2026-11-24T10:00:00Z', allDay: false };
  afterAll(() => app.close());
  it('creates only signed-in appointments with a stable provider id and positive duration', async () => {
    const create = { method: 'POST' as const, url: '/calendar/events', payload: { ...payload, id } };
    expect((await app.inject(create)).statusCode).toBe(401);
    expect((await app.inject({ ...create, headers: owner, payload: { ...create.payload, end: payload.start } })).statusCode).toBe(400);
    expect((await app.inject({ ...create, headers: owner })).statusCode).toBe(201);
  });
  it('edits and deletes a specific version and reports stale appointments', async () => {
    const change = { method: 'PATCH' as const, url: '/calendar/events/' + id, payload };
    expect((await app.inject({ ...change, headers: owner })).statusCode).toBe(400);
    const headers = { ...owner, 'if-match': '"1"' };
    expect((await app.inject({ ...change, headers })).statusCode).toBe(204);
    expect((await app.inject({ ...change, headers, url: '/calendar/events/stale' })).statusCode).toBe(409);
    expect((await app.inject({ method: 'DELETE', url: change.url, headers })).statusCode).toBe(204);
  });
  it('creates optional recurrence fields, preserves provider time zone, and clears recurrence explicitly', async () => {
    const create = { method: 'POST' as const, url: '/calendar/events', headers: owner, payload: {
      ...payload, id, location: 'Room 2', description: 'Bring notes', recurrence: ['RRULE:FREQ=WEEKLY;COUNT=4', 'EXDATE;VALUE=DATE:20261225'],
    } };
    expect((await app.inject(create)).statusCode).toBe(201);
    expect(google.calls.filter(item => item.method === 'POST').at(-1)?.body).toMatchObject({
      recurrence: ['RRULE:FREQ=WEEKLY;COUNT=4', 'EXDATE;VALUE=DATE:20261225'], location: 'Room 2', description: 'Bring notes',
    });
    const update = await app.inject({
      method: 'PATCH', url: '/calendar/events/' + id, headers: { ...owner, 'if-match': '"1"' },
      payload: { ...payload, recurrence: [], location: '' },
    });
    expect(update.statusCode).toBe(204);
    const patchCall = google.calls.filter(item => item.method === 'PATCH').at(-1);
    expect(patchCall?.body).toMatchObject({
      start: { timeZone: 'Europe/Copenhagen' }, end: { timeZone: 'Europe/Copenhagen' }, recurrence: [], location: '',
    });
    const instanceRuleEdit = await app.inject({
      method: 'PATCH', url: '/calendar/events/weekly-instance', headers: { ...owner, 'if-match': '"2"' },
      payload: { ...payload, recurrence: ['RRULE:FREQ=DAILY'] },
    });
    expect(instanceRuleEdit.statusCode).toBe(400);
    const legacySeries = await app.inject({
      method: 'PATCH', url: '/calendar/events/legacy', headers: { ...owner, 'if-match': '"3"' },
      payload: { ...payload, recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TU'] },
    });
    expect(legacySeries.statusCode).toBe(204);
    expect(google.calls.filter(item => item.method === 'PATCH').at(-1)?.body).toMatchObject({
      start: { dateTime: '2026-11-24T09:00:00Z', timeZone: 'Europe/Copenhagen' },
    });
  });
});

describe('several calendars and splitting a series', () => {
  const config = loadConfig({});
  const owner = { authorization: 'Bearer test.owner.fixture' };
  const master = {
    id: 'lesson', iCalUID: 'lesson@x', etag: '"m1"', summary: 'Lesson', recurrence: ['RRULE:FREQ=WEEKLY;COUNT=6'],
    start: { dateTime: '2026-11-09T10:00:00+01:00', timeZone: 'Europe/Copenhagen' }, end: { dateTime: '2026-11-09T11:00:00+01:00' },
  };
  const occurrence = {
    id: 'lesson_20261123', etag: '"i1"', summary: 'Lesson', recurringEventId: 'lesson', location: 'Room 2',
    start: { dateTime: '2026-11-23T10:00:00+01:00' }, end: { dateTime: '2026-11-23T11:00:00+01:00' },
    originalStartTime: { dateTime: '2026-11-23T10:00:00+01:00' }, extendedProperties: { private: { jarvisNoteId: 'old' } },
  };
  const first = {
    ...occurrence, id: 'lesson_20261109', etag: '"f1"', start: master.start, end: master.end, originalStartTime: master.start,
  };
  const deletedLater = { id: 'lesson_20261130', status: 'cancelled', recurringEventId: 'lesson', originalStartTime: { dateTime: '2026-11-30T10:00:00+01:00' } };
  let exceptions: Json[] = [deletedLater];
  let exceptionsPage: Json[] | undefined;
  let previousPage: Json[] | undefined;
  let replacement: Json | undefined;
  let interrupt = false;
  const weekly = ['2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30'].map((day) => ({ originalStartTime: { dateTime: `${day}T10:00:00+01:00` } }));
  const calls: Call[] = [];
  let calendarList: () => Json = () => ({ items: [] });
  const client: GoogleApiClient = {
    async request(_api, path, { method = 'GET', ifMatch, body }) {
      const [pathname, query = ''] = path.split('?');
      calls.push({ method, path: pathname!, ...(ifMatch ? { ifMatch } : {}), ...(body ? { body } : {}) });
      if (pathname === '/users/me/calendarList') return calendarList();
      if (pathname === '/calendars/holidays%23x/events') {
        return { accessRole: 'reader', items: [{ id: 'h1', summary: 'Holiday', start: { date: '2026-11-24' }, end: { date: '2026-11-25' }, transparency: 'transparent' }] };
      }
      if (interrupt && method === 'POST') {
        if (replacement) throw new GoogleApiError('rejected', 409);
        replacement = body as Json;
      }
      if (replacement && pathname === '/calendars/primary/events/' + String(replacement.id)) return replacement;
      if (interrupt && method === 'PATCH' && calls.filter(call => call.method === 'PATCH').length === 1) throw new GoogleApiError('unavailable', 503);
      const next = new URLSearchParams(query).has('pageToken');
      if (pathname === '/calendars/primary/events' && method === 'GET' && query.includes('iCalUID')) {
        return exceptionsPage && !next ? { items: exceptionsPage, nextPageToken: 'more' } : { items: exceptions };
      }
      if (pathname === '/calendars/primary/events' && method === 'GET') return { items: [event('p1', 'Planning', '09:00', '10:00')] };
      if (pathname === '/calendars/primary/events/lesson/instances') {
        return previousPage && !next ? { items: previousPage, nextPageToken: 'more' } : { items: weekly };
      }
      if (pathname === '/calendars/primary/events/lesson') return master;
      if (pathname === '/calendars/primary/events/lesson_20261123') return occurrence;
      if (pathname === '/calendars/primary/events/lesson_20261109') return first;
      return { id: 'written' };
    },
  };
  const app = buildApp(config, pino({ level: 'silent' }), {
    modules: [coreModule, createGoogleModule(client, { timeZone: 'Europe/Copenhagen', now })],
    auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId }),
  });
  afterAll(() => app.close());
  const day = '?from=2026-11-23T00:00:00%2B01:00&to=2026-11-26T00:00:00%2B01:00';

  it('reads only the primary calendar, as before, when no calendar is named', async () => {
    calls.length = 0;
    const response = await app.inject({ method: 'GET', url: '/calendar/events' + day, headers: owner });
    expect(response.json()).toMatchObject({ events: [{ id: 'p1', calendarId: 'primary', readOnly: false }] });
    expect(calls.map((call) => call.path)).toEqual(['/calendars/primary/events']);
  });

  it('merges named calendars in time order and marks the read-only ones', async () => {
    const response = await app.inject({ method: 'GET', url: '/calendar/events' + day + '&q=holi&calendarIds=primary,holidays%23x', headers: owner });
    expect(response.json()).toMatchObject({ events: [
      { id: 'p1', calendarId: 'primary', readOnly: false, allDay: false }, { id: 'h1', calendarId: 'holidays#x', readOnly: true, allDay: true, transparency: 'free' },
    ] });
    expect((await app.inject({ method: 'GET', url: '/calendar/events?calendarIds=bad/id', headers: owner })).statusCode).toBe(400);
  });

  it('lists calendars, and says consent is needed instead of failing when Google denies the scope', async () => {
    calendarList = () => ({ items: [{ id: 'me', summary: 'Me', summaryOverride: 'Mine', backgroundColor: '#112233', accessRole: 'owner', primary: true, selected: true }, { id: 'other', summary: 'Other', accessRole: 'reader' }] });
    expect((await app.inject({ method: 'GET', url: '/calendar/calendars', headers: owner })).json()).toEqual({ status: 'ok', iCloud: 'not_connected', calendars: [
      { id: 'me', name: 'Mine', source: 'google', readOnly: false, colour: '#112233', accessRole: 'owner', primary: true, selected: true },
      { id: 'other', name: 'Other', source: 'google', readOnly: true, accessRole: 'reader', primary: false, selected: false },
    ] });
    calendarList = () => { throw new GoogleApiError('forbidden', 403); };
    const denied = await app.inject({ method: 'GET', url: '/calendar/calendars', headers: owner });
    expect(denied.statusCode).toBe(200);
    expect(denied.json()).toEqual({ status: 'needs_consent', iCloud: 'not_connected', calendars: [] });
  });

  const following = {
    method: 'PATCH' as const, url: '/calendar/events/lesson_20261123', headers: { ...owner, 'if-match': '"i1"' },
    payload: { subject: 'Lesson', start: '2026-11-23T10:00:00+01:00', end: '2026-11-23T11:00:00+01:00', allDay: false, scope: 'following' },
  };
  it.each(['EXDATE:20261116T090000Z', 'RDATE:20261125T090000Z'])('leaves both halves untouched for an unsafe split with %s', async extra => {
    calls.length = 0;
    master.recurrence.push(extra);
    try {
      const result = await app.inject(following);
      expect(result.statusCode).toBe(400);
      expect(result.json().error).toMatch(/series/iu);
      expect(writes(calls)).toEqual([]);
    } finally { master.recurrence.pop(); }
  });

  it.each(['2026-11-16', '2026-11-30'])('refuses to delete a moved occurrence from %s found on a later exception page', async day => {
    calls.length = 0;
    exceptionsPage = [];
    exceptions = [{ ...deletedLater, status: 'confirmed', originalStartTime: { dateTime: day + 'T10:00:00+01:00' },
      start: { dateTime: '2026-12-01T10:00:00+01:00' } }];
    try {
      const result = await app.inject({ method: 'DELETE', url: following.url + '?scope=following', headers: following.headers });
      expect(result.statusCode).toBe(400);
      expect(writes(calls)).toEqual([]);
    } finally { exceptionsPage = undefined; exceptions = [deletedLater]; }
  });

  it('counts earlier instances on all pages before shortening a counted series', async () => {
    calls.length = 0;
    previousPage = [weekly.shift()!];
    try {
      expect((await app.inject(following)).statusCode).toBe(200);
      expect((writes(calls)[0]!.body as Json).recurrence).toContain('RRULE:FREQ=WEEKLY;COUNT=4');
    } finally { weekly.unshift(previousPage[0] as typeof weekly[number]); previousPage = undefined; }
  });

  it('does not silently reinstate a deleted occurrence when the repeat days change', async () => {
    calls.length = 0;
    const result = await app.inject({ ...following, payload: { ...following.payload, recurrence: ['RRULE:FREQ=DAILY'] } });
    expect(result.statusCode).toBe(400);
    expect(writes(calls)).toEqual([]);
  });

  it('keeps a UTC repeat in UTC when the calendar default is different', async () => {
    calls.length = 0;
    const zone = master.start.timeZone;
    master.start.timeZone = 'UTC';
    try {
      expect((await app.inject(following)).statusCode).toBe(200);
      expect(writes(calls)[0]!.body).toMatchObject({ start: { timeZone: 'UTC' }, end: { timeZone: 'UTC' } });
    } finally { master.start.timeZone = zone; }
  });

  it('after a partial split closes the original only for a matching, still live replacement', async () => {
    calls.length = 0;
    interrupt = true;
    try {
      expect((await app.inject(following)).statusCode).toBeGreaterThanOrEqual(500);
      const changed = await app.inject({ ...following, payload: { ...following.payload, subject: 'Different lesson' } });
      expect(changed.statusCode).toBe(409);
      expect(changed.json().error).toContain('Change one occurrence or the whole series instead');
      const copy = replacement!;
      replacement = { ...copy, status: 'cancelled' };
      const cancelled = await app.inject(following);
      expect(cancelled.statusCode).toBe(409);
      expect(cancelled.json().error).toContain('cancelled');
      expect(cancelled.json().error).not.toContain('overlap');
      const guests = [{ self: true }, { email: 'guest@example.test' }];
      expect(matchesReplacement({ ...copy, attendees: guests }, { ...copy, attendees: [{ email: 'Guest@example.test' }] })).toBe(true);
      expect(matchesReplacement({ ...copy, attendees: guests }, copy)).toBe(false);
      replacement = { ...copy, attendees: [{ self: true }] };
      expect(calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
      expect((await app.inject(following)).statusCode).toBe(200);
      expect(calls.filter(call => call.method === 'PATCH')).toHaveLength(2);
    } finally { interrupt = false; replacement = undefined; }
  });

  it('splits a series at one occurrence: the old one ends before it and a new one carries the rest', async () => {
    calls.length = 0;
    const change = {
      method: 'PATCH' as const, url: '/calendar/events/lesson_20261123', headers: { ...owner, 'if-match': '"i1"' },
      payload: { subject: 'Lesson', start: '2026-11-23T11:00:00+01:00', end: '2026-11-23T12:00:00+01:00', allDay: false, scope: 'following', reminders: { minutes: [10] }, transparency: 'free', noteId: 'n-1' },
    };
    expect((await app.inject({ ...change, headers: { ...owner, 'if-match': '"old"' } })).statusCode).toBe(409);
    exceptions = [{ ...deletedLater, status: 'confirmed' }];
    expect((await app.inject(change)).statusCode).toBe(400);
    exceptions = [deletedLater];
    calls.length = 0;
    const response = await app.inject(change);
    expect(response.statusCode).toBe(200);
    const [created] = calls.filter((call) => call.method === 'POST');
    expect(response.json()).toEqual({ id: (created!.body as Json).id });
    expect(created!.body).toMatchObject({
      recurrence: ['RRULE:FREQ=WEEKLY;COUNT=4', 'EXDATE;TZID=Europe/Copenhagen:20261130T110000'], location: 'Room 2', transparency: 'transparent',
      reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 10 }] },
      extendedProperties: { private: { jarvisNoteId: 'n-1' } }, start: { timeZone: 'Europe/Copenhagen' },
    });
    expect(calls.find((call) => call.method === 'PATCH')).toMatchObject({
      path: '/calendars/primary/events/lesson', ifMatch: '"m1"', body: { recurrence: ['RRULE:FREQ=WEEKLY;UNTIL=20261123T085959Z'] },
    });
  });
  it('replaces a series when its first occurrence is split, and a null note unlinks the copy', async () => {
    calls.length = 0;
    const response = await app.inject({
      method: 'PATCH', url: '/calendar/events/lesson_20261109', headers: { ...owner, 'if-match': '"f1"' },
      payload: { subject: 'Lesson', start: '2026-11-09T11:00:00+01:00', end: '2026-11-09T12:00:00+01:00', allDay: false, scope: 'following', noteId: null },
    });
    expect(response.statusCode).toBe(200);
    const created = calls.find((call) => call.method === 'POST')!.body as Json;
    expect(created).toMatchObject({ recurrence: ['RRULE:FREQ=WEEKLY;COUNT=6', 'EXDATE;TZID=Europe/Copenhagen:20261130T110000'] });
    expect(created).not.toHaveProperty('extendedProperties');
    expect(calls.filter((call) => call.method !== 'GET').map((call) => [call.method, call.path])).toEqual([
      ['POST', '/calendars/primary/events'], ['DELETE', '/calendars/primary/events/lesson'],
    ]);
  });

  it('rejects calendar ids made only of dots', async () => {
    expect((await app.inject({ method: 'GET', url: '/calendar/events?calendarIds=..', headers: owner })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/calendar/events/lesson?calendarId=..', headers: owner })).statusCode).toBe(400);
  });
});

describe('all-day and timed calendar event switching (#2422)', () => {
  const config = loadConfig({});
  const owner = { authorization: 'Bearer test.owner.fixture' };

  /** Mirrors Google Calendar RFC 7396 merge-patch rules: PATCH merges start/end unless the opposite key is explicitly null. */
  function mergeGoogleEventTime(existing: unknown, patch: unknown): Record<string, unknown> {
    const merged: Record<string, unknown> = {
      ...(existing && typeof existing === 'object' ? existing as Record<string, unknown> : {}),
      ...(patch && typeof patch === 'object' ? patch as Record<string, unknown> : {}),
    };
    for (const [key, value] of Object.entries(merged)) {
      if (value === null) delete merged[key];
    }
    return merged;
  }

  it('clears the opposite start/end field on PATCH for single events and whole series in both directions', async () => {
    const allDaySingle = {
      id: 'allday-single', etag: '"a1"', summary: 'Offsite',
      start: { date: '2026-11-24' }, end: { date: '2026-11-25' },
    };
    const timedSingle = {
      id: 'timed-single', etag: '"t1"', summary: 'Review',
      start: { dateTime: '2026-11-24T09:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-11-24T10:00:00+01:00', timeZone: 'Europe/Copenhagen' },
    };
    const allDaySeries = {
      id: 'allday-series', etag: '"as1"', summary: 'Sprint Day',
      recurrence: ['RRULE:FREQ=WEEKLY;UNTIL=20261231', 'EXDATE;VALUE=DATE:20261201'],
      start: { date: '2026-11-24' }, end: { date: '2026-11-25' },
    };
    const timedSeries = {
      id: 'timed-series', etag: '"ts1"', summary: 'Standup',
      // 2026-12-30T23:30:00Z and 2026-11-30T23:30:00Z are 00:30 local on Dec 31 and Dec 1 in Europe/Copenhagen (+01:00).
      recurrence: ['RRULE:FREQ=WEEKLY;UNTIL=20261230T233000Z', 'EXDATE:20261130T233000Z'],
      start: { dateTime: '2026-11-24T00:30:00+01:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-11-24T01:00:00+01:00', timeZone: 'Europe/Copenhagen' },
    };
    const google = scriptedGoogle({ events: [allDaySingle, timedSingle, allDaySeries, timedSeries] });
    const app = buildApp(config, pino({ level: 'silent' }), {
      modules: [coreModule, createGoogleModule(google.client, { timeZone: 'Europe/Copenhagen', now })],
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId }),
    });
    try {
      // Single event: all-day -> timed
      const toTimed = await app.inject({
        method: 'PATCH', url: '/calendar/events/allday-single', headers: { ...owner, 'if-match': '"a1"' },
        payload: { subject: 'Offsite', start: '2026-11-24T09:00:00+01:00', end: '2026-11-24T10:30:00+01:00', allDay: false },
      });
      expect(toTimed.statusCode).toBe(204);
      const toTimedBody = google.calls.filter((c) => c.method === 'PATCH').at(-1)!.body as Json;
      expect(toTimedBody.start).toEqual({ date: null, dateTime: '2026-11-24T09:00:00+01:00', timeZone: 'Europe/Copenhagen' });
      expect(toTimedBody.end).toEqual({ date: null, dateTime: '2026-11-24T10:30:00+01:00', timeZone: 'Europe/Copenhagen' });
      expect(mergeGoogleEventTime(allDaySingle.start, toTimedBody.start)).toEqual({ dateTime: '2026-11-24T09:00:00+01:00', timeZone: 'Europe/Copenhagen' });

      // Single event: timed -> all-day (exclusive end date)
      const toAllDay = await app.inject({
        method: 'PATCH', url: '/calendar/events/timed-single', headers: { ...owner, 'if-match': '"t1"' },
        payload: { subject: 'Review', start: '2026-11-24', end: '2026-11-25', allDay: true },
      });
      expect(toAllDay.statusCode).toBe(204);
      const toAllDayBody = google.calls.filter((c) => c.method === 'PATCH').at(-1)!.body as Json;
      expect(toAllDayBody.start).toEqual({ date: '2026-11-24', dateTime: null, timeZone: null });
      expect(toAllDayBody.end).toEqual({ date: '2026-11-25', dateTime: null, timeZone: null });
      expect(mergeGoogleEventTime(timedSingle.start, toAllDayBody.start)).toEqual({ date: '2026-11-24' });
      expect(mergeGoogleEventTime(timedSingle.end, toAllDayBody.end)).toEqual({ date: '2026-11-25' });

      // Whole series: all-day -> timed
      const seriesToTimed = await app.inject({
        method: 'PATCH', url: '/calendar/events/allday-series', headers: { ...owner, 'if-match': '"as1"' },
        payload: { subject: 'Sprint Day', start: '2026-11-24T10:00:00+01:00', end: '2026-11-24T11:00:00+01:00', allDay: false },
      });
      expect(seriesToTimed.statusCode).toBe(204);
      const seriesToTimedBody = google.calls.filter((c) => c.method === 'PATCH').at(-1)!.body as Json;
      expect(seriesToTimedBody.start).toEqual({ date: null, dateTime: '2026-11-24T10:00:00+01:00', timeZone: 'Europe/Copenhagen' });
      expect(seriesToTimedBody.end).toEqual({ date: null, dateTime: '2026-11-24T11:00:00+01:00', timeZone: 'Europe/Copenhagen' });
      expect(seriesToTimedBody.recurrence).toEqual(['RRULE:FREQ=WEEKLY;UNTIL=20261231T225959Z', 'EXDATE;TZID=Europe/Copenhagen:20261201T100000']);

      // Whole series: timed -> all-day
      const seriesToAllDay = await app.inject({
        method: 'PATCH', url: '/calendar/events/timed-series', headers: { ...owner, 'if-match': '"ts1"' },
        payload: { subject: 'Standup', start: '2026-11-24', end: '2026-11-25', allDay: true },
      });
      expect(seriesToAllDay.statusCode).toBe(204);
      const seriesToAllDayBody = google.calls.filter((c) => c.method === 'PATCH').at(-1)!.body as Json;
      expect(seriesToAllDayBody.start).toEqual({ date: '2026-11-24', dateTime: null, timeZone: null });
      expect(seriesToAllDayBody.end).toEqual({ date: '2026-11-25', dateTime: null, timeZone: null });
      expect(seriesToAllDayBody.recurrence).toEqual(['RRULE:FREQ=WEEKLY;UNTIL=20261231', 'EXDATE;VALUE=DATE:20261201']);
    } finally {
      await app.close();
    }
  });

  it('subtracts one day from UNTIL when switching a split timed series to all-day and preserves end-of-local-day UNTIL east and west of UTC', async () => {
    const splitEast = {
      id: 'split-east', etag: '"se1"', summary: 'Weekly Sync',
      // Series split at 2026-03-02 09:00 Europe/Copenhagen (+01:00) -> untilBefore = 20260302T075959Z (08:59:59 local).
      recurrence: ['RRULE:FREQ=WEEKLY;UNTIL=20260302T075959Z'],
      start: { dateTime: '2026-02-09T09:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-02-09T10:00:00+01:00', timeZone: 'Europe/Copenhagen' },
    };
    const endOfDayEast = {
      id: 'eod-east', etag: '"ee1"', summary: 'East EOD',
      // 2026-03-01 23:59:59 Europe/Copenhagen (+01:00) = 20260301T225959Z.
      recurrence: ['RRULE:FREQ=WEEKLY;UNTIL=20260301T225959Z'],
      start: { dateTime: '2026-02-09T09:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-02-09T10:00:00+01:00', timeZone: 'Europe/Copenhagen' },
    };
    const splitWest = {
      id: 'split-west', etag: '"sw1"', summary: 'West Split',
      // Series split at 2026-03-02 09:00 America/New_York (-05:00) -> untilBefore = 20260302T135959Z (08:59:59 local).
      recurrence: ['RRULE:FREQ=WEEKLY;UNTIL=20260302T135959Z'],
      start: { dateTime: '2026-02-09T09:00:00-05:00', timeZone: 'America/New_York' },
      end: { dateTime: '2026-02-09T10:00:00-05:00', timeZone: 'America/New_York' },
    };
    const endOfDayWest = {
      id: 'eod-west', etag: '"ew1"', summary: 'West EOD',
      // 2026-03-01 23:59:59 America/New_York (-05:00) = 20260302T045959Z (next UTC day, still March 1 local).
      recurrence: ['RRULE:FREQ=WEEKLY;UNTIL=20260302T045959Z'],
      start: { dateTime: '2026-02-09T09:00:00-05:00', timeZone: 'America/New_York' },
      end: { dateTime: '2026-02-09T10:00:00-05:00', timeZone: 'America/New_York' },
    };
    const google = scriptedGoogle({ events: [splitEast, endOfDayEast, splitWest, endOfDayWest] });
    const app = buildApp(config, pino({ level: 'silent' }), {
      modules: [coreModule, createGoogleModule(google.client, { timeZone: 'Europe/Copenhagen', now })],
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId }),
    });
    try {
      for (const [id, etag, summary] of [
        ['split-east', '"se1"', 'Weekly Sync'],
        ['eod-east', '"ee1"', 'East EOD'],
        ['split-west', '"sw1"', 'West Split'],
        ['eod-west', '"ew1"', 'West EOD'],
      ] as const) {
        const res = await app.inject({
          method: 'PATCH', url: `/calendar/events/${id}`, headers: { ...owner, 'if-match': etag },
          payload: { subject: summary, start: '2026-02-09', end: '2026-02-10', allDay: true },
        });
        expect(res.statusCode).toBe(204);
        const body = google.calls.filter((c) => c.method === 'PATCH').at(-1)!.body as Json;
        expect(body.recurrence).toEqual(['RRULE:FREQ=WEEKLY;UNTIL=20260301']);
      }
    } finally {
      await app.close();
    }
  });

  it('switches a following series split cleanly between all-day and timed in both directions', async () => {
    const timedMaster = {
      id: 'tm', iCalUID: 'tm@x', etag: '"tm1"', summary: 'Check-in',
      recurrence: ['RRULE:FREQ=WEEKLY;UNTIL=20261231T225959Z'],
      start: { dateTime: '2026-11-09T10:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-11-09T11:00:00+01:00', timeZone: 'Europe/Copenhagen' },
    };
    const timedOcc = {
      id: 'tm_20261123', etag: '"to1"', summary: 'Check-in', recurringEventId: 'tm',
      start: { dateTime: '2026-11-23T10:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-11-23T11:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      originalStartTime: { dateTime: '2026-11-23T10:00:00+01:00', timeZone: 'Europe/Copenhagen' },
    };
    const allDayMaster = {
      id: 'am', iCalUID: 'am@x', etag: '"am1"', summary: 'Focus Day',
      recurrence: ['RRULE:FREQ=WEEKLY;UNTIL=20261231'],
      start: { date: '2026-11-09' }, end: { date: '2026-11-10' },
    };
    const allDayOcc = {
      id: 'am_20261123', etag: '"ao1"', summary: 'Focus Day', recurringEventId: 'am',
      start: { date: '2026-11-23' }, end: { date: '2026-11-24' },
      originalStartTime: { date: '2026-11-23' },
    };
    const calls: Call[] = [];
    const client: GoogleApiClient = {
      async request(_api, path, { method = 'GET', ifMatch, body }) {
        const [pathname, query = ''] = path.split('?');
        calls.push({ method, path: pathname!, ...(ifMatch ? { ifMatch } : {}), ...(body ? { body } : {}) });
        if (method === 'GET' && query.includes('iCalUID=tm%40x')) {
          return { items: [{ id: 'tm_20261130', status: 'cancelled', recurringEventId: 'tm', originalStartTime: { dateTime: '2026-11-30T10:00:00+01:00' } }] };
        }
        if (method === 'GET' && query.includes('iCalUID=am%40x')) {
          return { items: [{ id: 'am_20261130', status: 'cancelled', recurringEventId: 'am', originalStartTime: { date: '2026-11-30' } }] };
        }
        if (pathname?.endsWith('/tm')) return timedMaster;
        if (pathname?.endsWith('/tm_20261123')) return timedOcc;
        if (pathname?.endsWith('/am')) return allDayMaster;
        if (pathname?.endsWith('/am_20261123')) return allDayOcc;
        return { id: 'written' };
      },
    };
    const app = buildApp(config, pino({ level: 'silent' }), {
      modules: [coreModule, createGoogleModule(client, { timeZone: 'Europe/Copenhagen', now })],
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId }),
    });
    try {
      // Timed -> all-day (scope: following)
      const timedToAllDay = await app.inject({
        method: 'PATCH', url: '/calendar/events/tm_20261123', headers: { ...owner, 'if-match': '"to1"' },
        payload: { subject: 'Check-in', start: '2026-11-23', end: '2026-11-24', allDay: true, scope: 'following' },
      });
      expect(timedToAllDay.statusCode).toBe(200);
      const postedAllDay = calls.filter((c) => c.method === 'POST').at(-1)!.body as Json;
      expect(postedAllDay.start).toEqual({ date: '2026-11-23' });
      expect(postedAllDay.end).toEqual({ date: '2026-11-24' });
      expect(postedAllDay.recurrence).toEqual(['RRULE:FREQ=WEEKLY;UNTIL=20261231', 'EXDATE;VALUE=DATE:20261130']);

      // All-day -> timed (scope: following)
      const allDayToTimed = await app.inject({
        method: 'PATCH', url: '/calendar/events/am_20261123', headers: { ...owner, 'if-match': '"ao1"' },
        payload: { subject: 'Focus Day', start: '2026-11-23T09:00:00+01:00', end: '2026-11-23T10:00:00+01:00', allDay: false, scope: 'following' },
      });
      expect(allDayToTimed.statusCode).toBe(200);
      const postedTimed = calls.filter((c) => c.method === 'POST').at(-1)!.body as Json;
      expect(postedTimed.start).toEqual({ dateTime: '2026-11-23T09:00:00+01:00', timeZone: 'Europe/Copenhagen' });
      expect(postedTimed.end).toEqual({ dateTime: '2026-11-23T10:00:00+01:00', timeZone: 'Europe/Copenhagen' });
      expect(postedTimed.recurrence).toEqual(['RRULE:FREQ=WEEKLY;UNTIL=20261231T225959Z', 'EXDATE;TZID=Europe/Copenhagen:20261130T090000']);
    } finally {
      await app.close();
    }
  });

  it('sends no null start/end fields on ordinary timed and all-day edits when the kind does not change', async () => {
    const timedEvent = {
      id: 'ord-timed', etag: '"ot1"', summary: 'Review',
      start: { dateTime: '2026-11-24T09:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-11-24T10:00:00+01:00', timeZone: 'Europe/Copenhagen' },
    };
    const allDayEvent = {
      id: 'ord-allday', etag: '"oa1"', summary: 'Offsite',
      start: { date: '2026-11-24', timeZone: 'Europe/Copenhagen' },
      end: { date: '2026-11-25', timeZone: 'Europe/Copenhagen' },
    };
    const google = scriptedGoogle({ events: [timedEvent, allDayEvent] });
    const app = buildApp(config, pino({ level: 'silent' }), {
      modules: [coreModule, createGoogleModule(google.client, { timeZone: 'Europe/Copenhagen', now })],
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId }),
    });
    try {
      expect((await app.inject({
        method: 'PATCH', url: '/calendar/events/ord-timed', headers: { ...owner, 'if-match': '"ot1"' },
        payload: { subject: 'Review', start: '2026-11-24T10:00:00+01:00', end: '2026-11-24T11:00:00+01:00', allDay: false },
      })).statusCode).toBe(204);
      const routeTimed = google.calls.filter((c) => c.method === 'PATCH').at(-1)!.body as Json;
      expect(routeTimed.start).toEqual({ dateTime: '2026-11-24T10:00:00+01:00', timeZone: 'Europe/Copenhagen' });
      expect(routeTimed.end).toEqual({ dateTime: '2026-11-24T11:00:00+01:00', timeZone: 'Europe/Copenhagen' });

      expect((await app.inject({
        method: 'PATCH', url: '/calendar/events/ord-allday', headers: { ...owner, 'if-match': '"oa1"' },
        payload: { subject: 'Offsite', start: '2026-11-25', end: '2026-11-26', allDay: true },
      })).statusCode).toBe(204);
      const routeAllDay = google.calls.filter((c) => c.method === 'PATCH').at(-1)!.body as Json;
      expect(routeAllDay.start).toEqual({ date: '2026-11-25' });
      expect(routeAllDay.end).toEqual({ date: '2026-11-26' });
    } finally {
      await app.close();
    }

    const { call, calls } = tools({ events: [timedEvent, allDayEvent] });
    expect(await call('calendar_update_event', {
      eventId: 'ord-timed', startDateTime: '2026-11-24T11:00:00+01:00', endDateTime: '2026-11-24T12:00:00+01:00',
    })).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    const toolTimed = calls.filter((c) => c.method === 'PATCH').at(-1)!.body as Json;
    expect(toolTimed.start).toEqual({ dateTime: '2026-11-24T10:00:00.000Z', timeZone: 'Europe/Copenhagen' });
    expect(toolTimed.end).toEqual({ dateTime: '2026-11-24T11:00:00.000Z', timeZone: 'Europe/Copenhagen' });

    expect(await call('calendar_move_event', {
      eventId: 'ord-allday', startDate: '2026-11-26', endDate: '2026-11-27',
    })).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    const toolAllDay = calls.filter((c) => c.method === 'PATCH').at(-1)!.body as Json;
    expect(toolAllDay.start).toEqual({ date: '2026-11-26' });
    expect(toolAllDay.end).toEqual({ date: '2026-11-27' });
  });

  it('switches events between all-day and timed via calendar_update_event and calendar_move_event', async () => {
    const allDayEvent = {
      id: 'chat-allday', etag: '"ca1"', summary: 'Conference',
      start: { date: '2026-11-24' }, end: { date: '2026-11-25' },
    };
    const timedEvent = {
      id: 'chat-timed', etag: '"ct1"', summary: 'Workshop',
      start: { dateTime: '2026-11-24T09:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-11-24T11:00:00+01:00', timeZone: 'Europe/Copenhagen' },
    };
    const { call, calls } = tools({ events: [allDayEvent, timedEvent] });

    // calendar_update_event: all-day -> timed
    const updTimed = await call('calendar_update_event', {
      eventId: 'chat-allday',
      startDateTime: '2026-11-24T13:00:00+01:00',
      endDateTime: '2026-11-24T14:30:00+01:00',
    });
    expect(updTimed).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    const updTimedPatch = calls.filter((c) => c.method === 'PATCH').at(-1)!.body as Json;
    expect(updTimedPatch.start).toEqual({ date: null, dateTime: '2026-11-24T12:00:00.000Z', timeZone: 'Europe/Copenhagen' });
    expect(updTimedPatch.end).toEqual({ date: null, dateTime: '2026-11-24T13:30:00.000Z', timeZone: 'Europe/Copenhagen' });

    // calendar_update_event: timed -> all-day (exclusive end date)
    const updAllDay = await call('calendar_update_event', {
      eventId: 'chat-timed',
      startDate: '2026-11-24',
      endDate: '2026-11-26',
    });
    expect(updAllDay).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    const updAllDayPatch = calls.filter((c) => c.method === 'PATCH').at(-1)!.body as Json;
    expect(updAllDayPatch.start).toEqual({ date: '2026-11-24', dateTime: null, timeZone: null });
    expect(updAllDayPatch.end).toEqual({ date: '2026-11-26', dateTime: null, timeZone: null });

    // calendar_move_event: all-day -> timed and timed -> all-day
    const moveTimed = await call('calendar_move_event', {
      eventId: 'chat-timed',
      startDateTime: '2026-11-25T10:00:00+01:00',
      endDateTime: '2026-11-25T11:00:00+01:00',
    });
    expect(moveTimed).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    const moveTimedPatch = calls.filter((c) => c.method === 'PATCH').at(-1)!.body as Json;
    expect(moveTimedPatch.start).toEqual({ date: null, dateTime: '2026-11-25T09:00:00.000Z', timeZone: 'Europe/Copenhagen' });
    expect(moveTimedPatch.end).toEqual({ date: null, dateTime: '2026-11-25T10:00:00.000Z', timeZone: 'Europe/Copenhagen' });

    const moveAllDay = await call('calendar_move_event', {
      eventId: 'chat-allday',
      startDate: '2026-11-27',
      endDate: '2026-11-28',
    });
    expect(moveAllDay).toMatchObject({ outcome: 'ok', result: { status: 'completed' } });
    const moveAllDayPatch = calls.filter((c) => c.method === 'PATCH').at(-1)!.body as Json;
    expect(moveAllDayPatch.start).toEqual({ date: '2026-11-27', dateTime: null, timeZone: null });
    expect(moveAllDayPatch.end).toEqual({ date: '2026-11-28', dateTime: null, timeZone: null });
  });
});

describe('work calendar mirror', () => {
  const mirrorEmail = 'work@example.com';
  const makeSettings = (email = mirrorEmail, privateVisibility = true) => {
    const raw: Record<string, string> = {};
    const internal = new Map<string, string>();
    if (email) raw[WORK_MIRROR_EMAIL_KEY] = JSON.stringify(email);
    raw[WORK_MIRROR_PRIVATE_KEY] = JSON.stringify(privateVisibility);
    const store: SettingsStore = {
      read: async () => ({ ...raw }),
      write: async (patch, _appearance, _watches, _profile, internalWrites) => {
        if (patch.calendar?.workMirrorEmail !== undefined) raw[WORK_MIRROR_EMAIL_KEY] = JSON.stringify(patch.calendar.workMirrorEmail);
        if (patch.calendar?.workMirrorPrivate !== undefined) raw[WORK_MIRROR_PRIVATE_KEY] = JSON.stringify(patch.calendar.workMirrorPrivate);
        for (const entry of internalWrites ?? []) internal.set(entry.key, entry.value);
      },
      readInternal: async (key) => internal.get(key),
      writeInternal: async (key, value) => { internal.set(key, value); },
    };
    return { store, raw, internal };
  };

  const makeReq = (wake: boolean) => ({
    headers: wake ? { 'x-jarvis-brain': 'wake-1' } : {},
    principal: { objectId: 'owner' },
    agentPrincipal: wake ? { objectId: 'pi' } : null,
    ...(wake ? { jarvisPi: 'wake' } : {}),
    log: { error() {}, warn() {} },
    jarvisConversationMessage: danMessage,
  }) as unknown as FastifyRequest;

  it('invites the work address on eligible writes, respects wake sendUpdates silence with other guests, and keeps empty settings unchanged', async () => {
    const empty = makeSettings('');
    const emptyGoogle = scriptedGoogle();
    const emptyTools = createGoogleModule(emptyGoogle.client, { timeZone: 'Europe/Copenhagen', now, settingsStore: empty.store }).tools;
    const runEmpty = (name: string, args: Json, wake = false) => emptyTools.find((t) => t.name === name)!.execute(
      args, makeReq(wake), new AbortController().signal,
    );
    await runEmpty('calendar_create_event', { subject: 'Dentist', startDateTime: '2026-11-23T10:00:00+01:00', endDateTime: '2026-11-23T11:00:00+01:00' }, true);
    expect(emptyGoogle.calls.at(-1)).toMatchObject({ method: 'POST', sendUpdates: 'none' });
    expect((emptyGoogle.calls.at(-1)!.body as Json)).not.toHaveProperty('attendees');
    expect((emptyGoogle.calls.at(-1)!.body as Json)).not.toHaveProperty('visibility');

    const active = makeSettings(mirrorEmail, true);
    const soloEvent = event('solo', 'Dentist', '10:00', '11:00', {
      etag: '"1"', organizer: { self: true }, attendees: [{ email: mirrorEmail, responseStatus: 'needsAction' }],
    });
    const sharedEvent = event('shared', 'Lunch', '12:00', '13:00', {
      etag: '"2"', organizer: { self: true },
      attendees: [{ email: mirrorEmail, responseStatus: 'accepted' }, { email: 'colleague@example.com', responseStatus: 'accepted' }],
    });
    const google = scriptedGoogle({ events: [soloEvent, sharedEvent] });
    const tools = createGoogleModule(google.client, { timeZone: 'Europe/Copenhagen', now, settingsStore: active.store }).tools;
    const run = (name: string, args: Json, wake = false) => tools.find((t) => t.name === name)!.execute(
      args, makeReq(wake), new AbortController().signal,
    );

    // Wake creation succeeds with mirror (does not trip guest refusal), sets visibility: 'private' and sendUpdates=all.
    const created = await run('calendar_create_event', {
      subject: 'Physio', startDateTime: '2026-11-23T14:00:00+01:00', endDateTime: '2026-11-23T15:00:00+01:00',
    }, true);
    expect(google.calls.filter((c) => c.method === 'POST').at(-1)).toMatchObject({
      sendUpdates: 'all',
      body: { attendees: [{ email: mirrorEmail }], visibility: 'private' },
    });
    expect(created).not.toHaveProperty('guests');

    // A wake corrects the entry it just added, and Dan's own entry with another guest stays silent.
    await run('calendar_update_event', { eventId: (created as Json).eventId, title: 'Visit updated' }, true);
    expect(google.calls.filter((c) => c.method === 'PATCH').at(-1)).toMatchObject({ sendUpdates: 'all' });
    await run('calendar_update_event', { eventId: 'shared', title: 'Lunch updated' }, true);
    expect(google.calls.filter((c) => c.method === 'PATCH').at(-1)).toMatchObject({ sendUpdates: 'none' });

    // Travel buffer mirrors with private visibility and sendUpdates=all, and stays repeat-safe on replay.
    await run('calendar_add_travel_buffer', {
      summary: 'Travel to Dentist', startDateTime: '2026-11-23T09:30:00+01:00', endDateTime: '2026-11-23T10:00:00+01:00',
      toEventId: 'solo', from: 'Aarhus', to: 'Odense',
    }, true);
    const travelPost = google.calls.filter((c) => c.method === 'POST').at(-1);
    expect(travelPost).toMatchObject({
      sendUpdates: 'all',
      body: { attendees: [{ email: mirrorEmail }], visibility: 'private' },
    });
    const writesBeforeReplay = google.calls.filter((c) => c.method !== 'GET').length;
    await run('calendar_add_travel_buffer', {
      summary: 'Travel to Dentist', startDateTime: '2026-11-23T09:30:00+01:00', endDateTime: '2026-11-23T10:00:00+01:00',
      toEventId: 'solo', from: 'Aarhus', to: 'Odense',
    }, true);
    expect(google.calls.filter((c) => c.method !== 'GET').length).toBe(writesBeforeReplay);

    // Free and past events are not mirrored; disabling workMirrorPrivate omits visibility: 'private'.
    await run('calendar_create_event', {
      subject: 'Past note', startDateTime: '2026-11-22T09:00:00+01:00', endDateTime: '2026-11-22T10:00:00+01:00',
    });
    expect(google.calls.filter((c) => c.method === 'POST').at(-1)?.body).not.toHaveProperty('attendees');
    active.raw[WORK_MIRROR_PRIVATE_KEY] = 'false';
    await run('calendar_create_event', {
      subject: 'Public talk', startDateTime: '2026-11-24T10:00:00+01:00', endDateTime: '2026-11-24T11:00:00+01:00',
    });
    const noPrivate = google.calls.filter((c) => c.method === 'POST').at(-1);
    expect(noPrivate?.body).toMatchObject({ attendees: [{ email: mirrorEmail }] });
    expect(noPrivate?.body).not.toHaveProperty('visibility');
  });

  it('mirrors owner REST routes, preserves owner-set visibility, and ignores mirror in series split guard', async () => {
    const config = loadConfig({});
    const owner = { authorization: 'Bearer test.owner.fixture' };
    let mirrorChanges = 0;
    const { store, internal } = makeSettings(mirrorEmail, true);
    const master = {
      id: 'lesson', iCalUID: 'lesson@x', etag: '"m1"', summary: 'Lesson', organizer: { self: true },
      recurrence: ['RRULE:FREQ=WEEKLY;COUNT=4'], visibility: 'public',
      attendees: [{ email: mirrorEmail, responseStatus: 'accepted' }],
      start: { dateTime: '2026-11-23T10:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-11-23T11:00:00+01:00' },
    };
    const occurrence = {
      id: 'lesson_20261130', etag: '"i1"', summary: 'Lesson', recurringEventId: 'lesson', organizer: { self: true },
      attendees: [{ email: mirrorEmail, responseStatus: 'accepted' }],
      start: { dateTime: '2026-11-30T10:00:00+01:00' }, end: { dateTime: '2026-11-30T11:00:00+01:00' },
      originalStartTime: { dateTime: '2026-11-30T10:00:00+01:00' },
    };
    const publicEvent = event('pub', 'Open house', '14:00', '15:00', {
      etag: '"p1"', organizer: { self: true }, visibility: 'public',
    });
    const calls: Call[] = [];
    const client: GoogleApiClient = {
      async request(_api, path, { method = 'GET', ifMatch, body }) {
        const [pathname, query = ''] = path.split('?');
        calls.push({ method, path: pathname!, sendUpdates: new URLSearchParams(query).get('sendUpdates'), ...(ifMatch ? { ifMatch } : {}), ...(body ? { body } : {}) });
        if (pathname === '/calendars/primary/events' && method === 'GET' && query.includes('iCalUID')) return { items: [] };
        if (pathname === '/calendars/primary/events/lesson/instances') {
          return { items: ['2026-11-23', '2026-11-30'].map((d) => ({ originalStartTime: { dateTime: `${d}T10:00:00+01:00` } })) };
        }
        if (pathname === '/calendars/primary/events/lesson') return master;
        if (pathname === '/calendars/primary/events/lesson_20261130') return occurrence;
        if (pathname === '/calendars/primary/events/pub') return publicEvent;
        return { id: 'created-id' };
      },
    };
    const app = buildApp(config, pino({ level: 'silent' }), {
      modules: [coreModule, createGoogleModule(client, { timeZone: 'Europe/Copenhagen', now, settingsStore: store })],
      settingsStore: store,
      onCalendarWorkMirrorChanged: async () => { mirrorChanges += 1; },
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId }),
    });
    try {
      const created = await app.inject({
        method: 'POST', url: '/calendar/events', headers: owner,
        payload: { id: '0123456789abcdef0123456789abcdef', subject: 'Haircut', start: '2026-11-24T10:00:00+01:00', end: '2026-11-24T11:00:00+01:00', allDay: false },
      });
      expect(created.statusCode).toBe(201);
      expect(calls.find((c) => c.method === 'POST')).toMatchObject({
        sendUpdates: 'all', body: { attendees: [{ email: mirrorEmail }], visibility: 'private' },
      });

      // Updating an event that already has owner-set visibility ('public') leaves visibility untouched.
      const patched = await app.inject({
        method: 'PATCH', url: '/calendar/events/pub', headers: { ...owner, 'if-match': '"p1"' },
        payload: { subject: 'Open house', start: '2026-11-23T14:00:00+01:00', end: '2026-11-23T15:00:00+01:00', allDay: false },
      });
      expect(patched.statusCode).toBe(204);
      const patchCall = calls.filter((c) => c.method === 'PATCH').at(-1);
      expect(patchCall).toMatchObject({ sendUpdates: 'all', body: { attendees: [{ email: mirrorEmail }] } });
      expect(patchCall?.body).not.toHaveProperty('visibility');

      // "This and later" succeeds when the only guest on the series is the work mirror address.
      calls.length = 0;
      const split = await app.inject({
        method: 'PATCH', url: '/calendar/events/lesson_20261130', headers: { ...owner, 'if-match': '"i1"' },
        payload: { subject: 'Lesson', start: '2026-11-30T11:00:00+01:00', end: '2026-11-30T12:00:00+01:00', allDay: false, scope: 'following' },
      });
      expect(split.statusCode).toBe(200);
      expect(calls.find((c) => c.method === 'POST')).toMatchObject({
        sendUpdates: 'all', body: { attendees: [{ email: mirrorEmail }] },
      });
      expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({
        path: '/calendars/primary/events/lesson', sendUpdates: 'all',
      });

      // Deleting a mirrored event sends cancellation updates.
      const del = await app.inject({ method: 'DELETE', url: '/calendar/events/lesson', headers: { ...owner, 'if-match': '"m1"' } });
      expect(del.statusCode).toBe(204);
      expect(calls.find((c) => c.method === 'DELETE')).toMatchObject({ sendUpdates: 'all' });

      // Clearing workMirrorEmail via PATCH /settings updates defaults only without triggering retroactive
      // updates, invitations, cleanup passes, or mail for existing events.
      const cleared = await app.inject({
        method: 'PATCH', url: '/settings', headers: owner,
        payload: { settings: { calendar: { workMirrorEmail: '' } } },
      });
      expect(cleared.statusCode).toBe(200);
      expect(mirrorChanges).toBe(0);
      expect(internal.get(WORK_MIRROR_CLEANUP_KEY)).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('runs a bounded, idempotent, restart-safe backfill preserving guest details, skipping special types and counting refusals', async () => {
    const { store, raw, internal } = makeSettings(mirrorEmail, true);
    const guestWithDetails = {
      email: 'colleague@example.com', displayName: 'Colleague', optional: true, comment: 'Dialing in', additionalGuests: 1,
    };
    const items: Json[] = [
      event('eligible', 'Dentist', '10:00', '11:00', { etag: '"e1"', organizer: { self: true }, attendees: [guestWithDetails] }),
      event('public-own', 'Public talk', '12:00', '13:00', { etag: '"e2"', organizer: { self: true }, visibility: 'public' }),
      event('master', 'Gym', '14:00', '15:00', { etag: '"e3"', organizer: { self: true }, recurrence: ['RRULE:FREQ=WEEKLY'] }),
      event('refused-ev', 'Refused', '14:30', '15:00', { etag: '"er"', organizer: { self: true } }),
      event('ooo-ev', 'Out of office', '15:00', '16:00', { etag: '"eo"', organizer: { self: true }, eventType: 'outOfOffice' }),
      event('focus-ev', 'Focus', '16:00', '17:00', { etag: '"ef"', organizer: { self: true }, eventType: 'focusTime' }),
      event('occurrence', 'Gym', '14:00', '15:00', { etag: '"e4"', organizer: { self: true }, recurringEventId: 'master' }),
      event('already', 'Mirrored', '15:00', '16:00', { etag: '"e5"', organizer: { self: true }, attendees: [{ email: mirrorEmail }] }),
      event('other-org', 'Invited', '16:00', '17:00', { etag: '"e6"', organizer: { self: false } }),
      event('free-ev', 'Free note', '17:00', '18:00', { etag: '"e7"', organizer: { self: true }, transparency: 'transparent' }),
      event('opted-out-ev', 'Private errand', '17:30', '18:00', { etag: '"e9"', organizer: { self: true }, extendedProperties: { private: { jarvisWorkMirror: 'off' } } }),
      event('past-ev', 'Past', '06:00', '07:00', { etag: '"e8"', organizer: { self: true } }),
    ];
    const patches: Call[] = [];
    let listFields = '';
    const client: GoogleApiClient = {
      async request(_api, path, { method = 'GET', ifMatch, body }) {
        const [pathname, query = ''] = path.split('?');
        if (method === 'GET') {
          listFields = new URLSearchParams(query).get('fields') ?? '';
          return { items };
        }
        if (pathname === '/calendars/primary/events/refused-ev') {
          throw new GoogleApiError('rejected', 400);
        }
        patches.push({ method, path: pathname!, sendUpdates: new URLSearchParams(query).get('sendUpdates'), ...(ifMatch ? { ifMatch } : {}), ...(body ? { body } : {}) });
        return {};
      },
    };
    const first = await runWorkCalendarMirrorBackfill({
      google: client, settingsStore: store, timeZone: 'Europe/Copenhagen', now, signal: new AbortController().signal, patchDelayMs: 0,
    });
    expect(listFields).toContain(',attendees)');
    expect(listFields).toContain(',eventType,');
    expect(listFields).toContain('extendedProperties(private)');
    expect(first).toEqual({ status: 'completed', mirrored: 3, removed: 0, skipped: 9, refused: 1, failed: 0, truncated: false });
    expect(patches.map((p) => p.path)).toEqual([
      '/calendars/primary/events/eligible',
      '/calendars/primary/events/public-own',
      '/calendars/primary/events/master',
    ]);
    expect(patches[0]).toMatchObject({
      sendUpdates: 'all',
      body: { attendees: [guestWithDetails, { email: mirrorEmail }], visibility: 'private' },
    });
    expect(patches[1]?.body).not.toHaveProperty('visibility');
    expect(internal.get(WORK_MIRROR_BACKFILL_KEY)).toContain('"status":"completed"');

    // Second run for the same address does nothing; changing/clearing removes the old address and resumes after outage.
    patches.length = 0;
    const second = await runWorkCalendarMirrorBackfill({
      google: client, settingsStore: store, timeZone: 'Europe/Copenhagen', now, signal: new AbortController().signal, patchDelayMs: 0,
    });
    expect(second).toMatchObject({ status: 'skipped', mirrored: 0, removed: 0 });
    expect(patches).toHaveLength(0);

    // Changing address records retiring email, keeps it in guards until cleanup finishes, and cleans up after restart.
    const nextEmail = 'other-work@example.com';
    raw[WORK_MIRROR_EMAIL_KEY] = JSON.stringify(nextEmail);
    expect(await recordWorkMirrorEmailChange(store, mirrorEmail, nextEmail, now())).toBe(true);
    expect(internal.get(WORK_MIRROR_CLEANUP_KEY)).toContain(mirrorEmail);

    // While cleanup is pending, wake update treats the retiring address as a mirror address (not a real guest).
    const retiringEvent = event('retiring', 'Dentist', '10:00', '11:00', {
      etag: '"r1"', organizer: { self: true }, attendees: [{ email: mirrorEmail, responseStatus: 'accepted' }],
    });
    const wakeGoogle = scriptedGoogle({ events: [retiringEvent] });
    const wakeTools = createGoogleModule(wakeGoogle.client, { timeZone: 'Europe/Copenhagen', now, settingsStore: store }).tools;
    await wakeTools.find((t) => t.name === 'calendar_update_event')!.execute(
      { eventId: 'retiring', title: 'Dentist updated' }, makeReq(true), new AbortController().signal,
    );
    expect(wakeGoogle.calls.filter((c) => c.method === 'PATCH').at(-1)).toMatchObject({ sendUpdates: 'all' });

    // Interrupted cleanup (transient 503) stays pending and resumes on the next run, preserving other guests' details.
    let failCleanupOnce = true;
    const cleanupItems: Json[] = [
      event('has-old', 'Dentist', '10:00', '11:00', {
        etag: '"c1"', organizer: { self: true }, extendedProperties: { private: { jarvisWorkMirror: 'added:' + mirrorEmailHash(mirrorEmail) } },
        attendees: [guestWithDetails, { email: mirrorEmail, responseStatus: 'accepted' }],
      }),
    ];
    const cleanupPatches: Call[] = [];
    const cleanupClient: GoogleApiClient = {
      async request(_api, path, { method = 'GET', ifMatch, body }) {
        const [pathname, query = ''] = path.split('?');
        if (method === 'GET') return { items: cleanupItems };
        if (failCleanupOnce) { failCleanupOnce = false; throw new GoogleApiError('unavailable', 503); }
        cleanupPatches.push({ method, path: pathname!, sendUpdates: new URLSearchParams(query).get('sendUpdates'), ...(ifMatch ? { ifMatch } : {}), ...(body ? { body } : {}) });
        if (body && typeof body === 'object' && 'attendees' in body) {
          cleanupItems[0] = { ...cleanupItems[0], ...body };
        }
        return {};
      },
    };
    const partial = await runWorkCalendarMirrorBackfill({
      google: cleanupClient, settingsStore: store, timeZone: 'Europe/Copenhagen', now, signal: new AbortController().signal, patchDelayMs: 0,
    });
    expect(partial.status).toBe('partial');
    expect(internal.get(WORK_MIRROR_CLEANUP_KEY)).toContain(mirrorEmail);

    // A foreground edit while the swap is paused cannot cover the old proof with a second invitation.
    const editing = scriptedGoogle({ events: cleanupItems });
    const update = createGoogleModule(editing.client, { timeZone: 'Europe/Copenhagen', now, settingsStore: store })
      .tools.find(tool => tool.name === 'calendar_update_event')!;
    await update.execute({ eventId: 'has-old', title: 'Updated' }, makeReq(false), new AbortController().signal);
    expect(writes(editing.calls)[0]?.body).toEqual({ summary: 'Updated' });

    const resumed = await runWorkCalendarMirrorBackfill({
      google: cleanupClient, settingsStore: store, timeZone: 'Europe/Copenhagen', now, signal: new AbortController().signal, patchDelayMs: 0,
    });
    expect(resumed).toMatchObject({ status: 'completed', removed: 1, mirrored: 1, failed: 0 });
    expect(cleanupPatches).toHaveLength(1);
    expect(cleanupPatches[0]).toMatchObject({
      path: '/calendars/primary/events/has-old', sendUpdates: 'all', body: { attendees: [guestWithDetails, { email: nextEmail }], visibility: 'private' },
    });
    expect(internal.get(WORK_MIRROR_CLEANUP_KEY)).not.toContain(mirrorEmail);
  });

  it('keeps an unproven invitation on switch-off and never re-adds a removed invitation on backfill', async () => {
    const { store, raw } = makeSettings(mirrorEmail, true);
    const existing = event('original', 'Sample', '10:00', '11:00', { etag: '"o"', organizer: { self: true }, attendees: [{ email: mirrorEmail }] });
    const added = event('added', 'Another', '11:00', '12:00', { etag: '"a"', organizer: { self: true } });
    const google = scriptedGoogle({ events: [existing, added] });
    const pass = () => runWorkCalendarMirrorBackfill({ google: google.client, settingsStore: store, timeZone: 'UTC', now, signal: AbortSignal.timeout(2000), patchDelayMs: 0 });
    expect(await pass()).toMatchObject({ mirrored: 1 });
    google.events[1]!.attendees = [];
    raw[WORK_MIRROR_EMAIL_KEY] = JSON.stringify('');
    await recordWorkMirrorEmailChange(store, mirrorEmail, '', now());
    expect(await pass()).toMatchObject({ removed: 0 });
    raw[WORK_MIRROR_EMAIL_KEY] = JSON.stringify(mirrorEmail);
    await recordWorkMirrorEmailChange(store, '', mirrorEmail, now());
    expect(await pass()).toMatchObject({ mirrored: 0 });
    expect(writes(google.calls)).toHaveLength(1);
  });

  it('stops a stale backfill worker after an address edit and never sends it a retroactive invitation or overwrites the newer marker', async () => {
    const nextEmail = 'other@example.com';
    const { store, raw, internal } = makeSettings(mirrorEmail, true);
    const google = scriptedGoogle({
      events: [event('late', 'Late', '10:00', '11:00', { etag: '"l"', organizer: { self: true } })],
    });
    let edited = false;
    const racing: GoogleApiClient = {
      async request(api, path, opts) {
        if (!edited && (opts.method ?? 'GET') === 'GET') {
          edited = true;
          raw[WORK_MIRROR_EMAIL_KEY] = JSON.stringify(nextEmail);
          await recordWorkMirrorEmailChange(store, mirrorEmail, nextEmail, now());
        }
        return google.client.request(api, path, opts);
      },
    };
    const markerAfterEdit = () => internal.get(WORK_MIRROR_BACKFILL_KEY);
    const stale = await runWorkCalendarMirrorBackfill({
      google: racing, settingsStore: store, timeZone: 'UTC', now, signal: AbortSignal.timeout(2000), patchDelayMs: 0,
    });
    expect(stale).toMatchObject({ status: 'partial', reason: 'aborted', mirrored: 0 });
    expect(writes(google.calls).filter((call) => call.sendUpdates === 'all' && JSON.stringify(call.body).includes(mirrorEmail))).toHaveLength(0);
    // The edit's marker survives: it names the new address and is still pending.
    expect(markerAfterEdit()).toContain('"status":"pending"');
    expect(markerAfterEdit()).toContain(mirrorEmailHash(nextEmail));

    const current = await runWorkCalendarMirrorBackfill({
      google: google.client, settingsStore: store, timeZone: 'UTC', now, signal: AbortSignal.timeout(2000), patchDelayMs: 0,
    });
    expect(current).toMatchObject({ status: 'completed', mirrored: 1 });
    expect(writes(google.calls).every((call) => JSON.stringify(call.body).includes(nextEmail))).toBe(true);
  });

  it('checks the saved address before every invitation: an edit during the pause stops the next one, and only the already-sent one stays', async () => {
    const nextEmail = 'other@example.com';
    const { store, raw, internal } = makeSettings(mirrorEmail, true);
    const google = scriptedGoogle({
      events: [
        event('one', 'One', '10:00', '11:00', { etag: '"1"', organizer: { self: true } }),
        event('two', 'Two', '11:00', '12:00', { etag: '"2"', organizer: { self: true } }),
      ],
    });
    const result = await runWorkCalendarMirrorBackfill({
      google: google.client, settingsStore: store, timeZone: 'UTC', now, signal: AbortSignal.timeout(2000), patchDelayMs: 1,
      sleep: async () => {
        raw[WORK_MIRROR_EMAIL_KEY] = JSON.stringify(nextEmail);
        await recordWorkMirrorEmailChange(store, mirrorEmail, nextEmail, now());
      },
    });
    expect(result).toMatchObject({ status: 'partial', reason: 'aborted', mirrored: 1 });
    // The invitation sent before the edit cannot be recalled; the second one is never dispatched to the old address.
    const invitations = writes(google.calls).filter((call) => call.sendUpdates === 'all');
    expect(invitations).toHaveLength(1);
    expect(JSON.stringify(invitations[0]!.body)).toContain(mirrorEmail);
    expect(internal.get(WORK_MIRROR_BACKFILL_KEY)).toContain(mirrorEmailHash(nextEmail));
  });

  it('never removes or replaces a retired address after an A to B to A edit restored it, and a stale cleanup cannot erase a newer one', async () => {
    const addressB = 'other@example.com';
    const addressC = 'third@example.com';
    const { store, raw, internal } = makeSettings(mirrorEmail, true);
    raw[WORK_MIRROR_EMAIL_KEY] = JSON.stringify(addressB);
    await recordWorkMirrorEmailChange(store, mirrorEmail, addressB, now());
    const addedByJarvis = () => event('swap', 'Dentist', '10:00', '11:00', {
      etag: '"s1"', organizer: { self: true }, extendedProperties: { private: { jarvisWorkMirror: 'added:' + mirrorEmailHash(mirrorEmail) } },
      attendees: [{ email: mirrorEmail, responseStatus: 'accepted' }],
    });
    const google = scriptedGoogle({ events: [addedByJarvis()] });
    let edited = false;
    const racing: GoogleApiClient = {
      async request(api, path, opts) {
        if (!edited && (opts.method ?? 'GET') === 'GET') {
          edited = true;
          raw[WORK_MIRROR_EMAIL_KEY] = JSON.stringify(mirrorEmail);
          await recordWorkMirrorEmailChange(store, addressB, mirrorEmail, now());
        }
        return google.client.request(api, path, opts);
      },
    };
    const stale = await runWorkCalendarMirrorBackfill({
      google: racing, settingsStore: store, timeZone: 'UTC', now, signal: AbortSignal.timeout(2000), patchDelayMs: 0,
    });
    expect(stale).toMatchObject({ status: 'partial', reason: 'aborted', removed: 0, mirrored: 0 });
    expect(writes(google.calls)).toHaveLength(0);
    expect(internal.get(WORK_MIRROR_CLEANUP_KEY)).not.toContain(mirrorEmail);

    // A newer cleanup of the same address survives a stale pass that finishes with nothing left to remove.
    raw[WORK_MIRROR_EMAIL_KEY] = JSON.stringify(addressB);
    await recordWorkMirrorEmailChange(store, mirrorEmail, addressB, now());
    let listed = false;
    const emptyList: GoogleApiClient = {
      async request(_api, _path, opts) {
        if ((opts.method ?? 'GET') === 'GET' && !listed) {
          listed = true;
          raw[WORK_MIRROR_EMAIL_KEY] = JSON.stringify(mirrorEmail);
          await recordWorkMirrorEmailChange(store, addressB, mirrorEmail, now());
          raw[WORK_MIRROR_EMAIL_KEY] = JSON.stringify(addressC);
          await recordWorkMirrorEmailChange(store, mirrorEmail, addressC, now());
        }
        return { items: [] };
      },
    };
    await runWorkCalendarMirrorBackfill({
      google: emptyList, settingsStore: store, timeZone: 'UTC', now, signal: AbortSignal.timeout(2000), patchDelayMs: 0,
    });
    expect(internal.get(WORK_MIRROR_CLEANUP_KEY)).toContain(mirrorEmail);

    // The legitimate cleanup of the newer entry still removes the old address and invites the saved one.
    const cleanup = scriptedGoogle({ events: [addedByJarvis()] });
    const result = await runWorkCalendarMirrorBackfill({
      google: cleanup.client, settingsStore: store, timeZone: 'UTC', now, signal: AbortSignal.timeout(2000), patchDelayMs: 0,
    });
    expect(result).toMatchObject({ status: 'completed', removed: 1, mirrored: 1 });
    expect(writes(cleanup.calls)).toHaveLength(1);
    expect(JSON.stringify(writes(cleanup.calls)[0]!.body)).toContain(addressC);
    expect(JSON.stringify(writes(cleanup.calls)[0]!.body)).not.toContain(mirrorEmail);
    expect(internal.get(WORK_MIRROR_CLEANUP_KEY)).not.toContain(mirrorEmail);
  });

  it('keeps cap-truncated backfill and cleanup unfinished until the next pass completes the rest', async () => {
    const { store, raw, internal } = makeSettings(mirrorEmail, true);
    const items: Json[] = [
      event('done-0', 'Already', '09:00', '09:30', { etag: '"d0"', organizer: { self: true }, attendees: [{ email: mirrorEmail }] }),
      event('ev-1', 'One', '10:00', '10:30', { etag: '"e1"', organizer: { self: true } }),
      event('ev-2', 'Two', '11:00', '11:30', { etag: '"e2"', organizer: { self: true } }),
      event('ev-3', 'Three', '12:00', '12:30', { etag: '"e3"', organizer: { self: true } }),
    ];
    const client: GoogleApiClient = {
      async request(_api, path, { method = 'GET', body }) {
        if (method === 'GET') return { items };
        const id = path.split('?')[0]!.split('/').pop()!;
        const idx = items.findIndex((item) => item.id === id);
        if (idx >= 0 && body && typeof body === 'object' && 'attendees' in body) {
          items[idx] = { ...items[idx]!, ...body };
        }
        return {};
      },
    };
    const first = await runWorkCalendarMirrorBackfill({
      google: client, settingsStore: store, timeZone: 'Europe/Copenhagen', now, signal: new AbortController().signal, maxPatches: 2, patchDelayMs: 0,
    });
    expect(first).toMatchObject({ status: 'partial', reason: 'capped', mirrored: 2, skipped: 1, truncated: true });
    expect(internal.get(WORK_MIRROR_BACKFILL_KEY)).toContain('"status":"pending"');

    const second = await runWorkCalendarMirrorBackfill({
      google: client, settingsStore: store, timeZone: 'Europe/Copenhagen', now, signal: new AbortController().signal, maxPatches: 2, patchDelayMs: 0,
    });
    expect(second).toMatchObject({ status: 'completed', mirrored: 1, skipped: 3, truncated: false });
    expect(internal.get(WORK_MIRROR_BACKFILL_KEY)).toContain('"status":"completed"');

    // Clearing then restoring the same address resets backfill state and keeps cap-truncated cleanup pending until done.
    raw[WORK_MIRROR_EMAIL_KEY] = JSON.stringify('');
    await recordWorkMirrorEmailChange(store, mirrorEmail, '', now());
    const clean1 = await runWorkCalendarMirrorBackfill({
      google: client, settingsStore: store, timeZone: 'Europe/Copenhagen', now, signal: new AbortController().signal, maxPatches: 2, patchDelayMs: 0,
    });
    expect(clean1).toMatchObject({ status: 'partial', reason: 'capped', removed: 2, truncated: true });
    expect(internal.get(WORK_MIRROR_CLEANUP_KEY)).toContain(mirrorEmail);

    const clean2 = await runWorkCalendarMirrorBackfill({
      google: client, settingsStore: store, timeZone: 'Europe/Copenhagen', now, signal: new AbortController().signal, maxPatches: 2, patchDelayMs: 0,
    });
    expect(clean2).toMatchObject({ status: 'completed', removed: 1, truncated: false });
    expect(items[1]).toMatchObject({ extendedProperties: { private: { jarvisWorkMirror: 'cleared' } } });
    expect(internal.get(WORK_MIRROR_CLEANUP_KEY)).not.toContain(mirrorEmail);

    // Switching back to the original address re-runs backfill rather than skipping as previously completed.
    raw[WORK_MIRROR_EMAIL_KEY] = JSON.stringify(mirrorEmail);
    await recordWorkMirrorEmailChange(store, '', mirrorEmail, now());
    const readded = await runWorkCalendarMirrorBackfill({
      google: client, settingsStore: store, timeZone: 'Europe/Copenhagen', now, signal: new AbortController().signal, maxPatches: 10, patchDelayMs: 0,
    });
    expect(readded).toMatchObject({ status: 'completed', mirrored: 3, truncated: false });
  });

  it('stops on 403 rate/invite limits without marking backfill complete or dropping retiring addresses', async () => {
    const { store, internal } = makeSettings(mirrorEmail, true);
    const items: Json[] = [
      event('ev-1', 'One', '10:00', '10:30', { etag: '"e1"', organizer: { self: true } }),
      event('ev-2', 'Two', '11:00', '11:30', { etag: '"e2"', organizer: { self: true } }),
      event('ev-3', 'Three', '12:00', '12:30', { etag: '"e3"', organizer: { self: true } }),
    ];
    const delays: number[] = [];
    const client: GoogleApiClient = {
      async request(_api, path, { method = 'GET' }) {
        if (method === 'GET') return { items };
        if (path.includes('/ev-2')) throw new GoogleApiError('rateLimitExceeded', 403);
        return {};
      },
    };
    const res = await runWorkCalendarMirrorBackfill({
      google: client,
      settingsStore: store,
      timeZone: 'Europe/Copenhagen',
      now,
      signal: new AbortController().signal,
      sleep: async (ms) => { delays.push(ms); },
    });
    expect(res).toMatchObject({ status: 'partial', reason: 'rate_limited', mirrored: 1, refused: 0, failed: 1, truncated: true });
    expect(delays).toEqual([WORK_MIRROR_PATCH_DELAY_MS]);
    expect(internal.get(WORK_MIRROR_BACKFILL_KEY)).toContain('"status":"pending"');

    // A 403 during cleanup also stops partial without dropping the retiring address.
    const cleanup403 = makeSettings('', true);
    await recordWorkMirrorEmailChange(cleanup403.store, mirrorEmail, '', now());
    const cleanClient: GoogleApiClient = {
      async request(_api, _path, { method = 'GET' }) {
        if (method === 'GET') {
          return { items: [event('ev-old', 'Old', '10:00', '10:30', { etag: '"o1"', organizer: { self: true }, attendees: [{ email: mirrorEmail }],
            extendedProperties: { private: { jarvisWorkMirror: 'added:' + mirrorEmailHash(mirrorEmail) } } })] };
        }
        throw new GoogleApiError('rateLimitExceeded', 403);
      },
    };
    const cleanRes = await runWorkCalendarMirrorBackfill({
      google: cleanClient, settingsStore: cleanup403.store, timeZone: 'Europe/Copenhagen', now, signal: new AbortController().signal, patchDelayMs: 0,
    });
    expect(cleanRes).toMatchObject({ status: 'partial', reason: 'rate_limited', removed: 0, refused: 0, failed: 1, truncated: true });
    expect(cleanup403.internal.get(WORK_MIRROR_CLEANUP_KEY)).toContain(mirrorEmail);
  });

  it('keeps main receipt text when mirror is off and still completes writes when settings read fails', async () => {
    const existing = event('ev-1', 'Sync', '10:00', '11:00', {
      etag: '"1"', organizer: { self: true },
      attendees: [{ email: 'colleague@example.com', responseStatus: 'accepted' }],
    });

    // Setting off: passing attendees (even unchanged) still lists "the guests" in receipt changes as on main.
    const offGoogle = scriptedGoogle({ events: [existing] });
    const offTools = createGoogleModule(offGoogle.client, { timeZone: 'Europe/Copenhagen', now, settingsStore: makeSettings('').store }).tools;
    const offRes = await offTools.find((t) => t.name === 'calendar_update_event')!.execute(
      { eventId: 'ev-1', attendees: ['colleague@example.com'] }, makeReq(false), new AbortController().signal,
    );
    expect(offRes).toMatchObject({ status: 'completed', changes: ['the guests'] });

    // Setting on: adding a non-mirror guest lists "the guests"; adding only the mirror leaves "the guests" out.
    const onGoogle = scriptedGoogle({ events: [existing] });
    const onTools = createGoogleModule(onGoogle.client, { timeZone: 'Europe/Copenhagen', now, settingsStore: makeSettings(mirrorEmail, true).store }).tools;
    const onChanged = await onTools.find((t) => t.name === 'calendar_update_event')!.execute(
      { eventId: 'ev-1', attendees: ['colleague@example.com', 'other@example.com'] }, makeReq(false), new AbortController().signal,
    );
    expect(onChanged).toMatchObject({ status: 'completed', changes: ['the guests'] });
    const onMirrorOnly = await onTools.find((t) => t.name === 'calendar_update_event')!.execute(
      { eventId: 'ev-1', title: 'Sync renamed' }, makeReq(false), new AbortController().signal,
    );
    expect(onMirrorOnly).toMatchObject({ status: 'completed', changes: ['title from "Sync" to "Sync renamed"'] });

    // Broken settings store: Chat tool and owner route still complete the write as unmirrored instead of failing.
    const brokenStore: SettingsStore = {
      read: async () => { throw new Error('db timeout'); },
      write: async () => {},
    };
    const fallbackGoogle = scriptedGoogle();
    const fallbackTools = createGoogleModule(fallbackGoogle.client, { timeZone: 'Europe/Copenhagen', now, settingsStore: brokenStore }).tools;
    const created = await fallbackTools.find((t) => t.name === 'calendar_create_event')!.execute(
      { subject: 'Dentist', startDateTime: '2026-11-24T10:00:00+01:00', endDateTime: '2026-11-24T11:00:00+01:00' },
      makeReq(false), new AbortController().signal,
    );
    expect(created).toMatchObject({ status: 'completed' });
    expect(fallbackGoogle.calls.at(-1)?.body).not.toHaveProperty('attendees');

    const config = loadConfig({});
    const app = buildApp(config, pino({ level: 'silent' }), {
      modules: [coreModule, createGoogleModule(fallbackGoogle.client, { timeZone: 'Europe/Copenhagen', now, settingsStore: brokenStore })],
      settingsStore: brokenStore,
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId }),
    });
    try {
      const routeRes = await app.inject({
        method: 'POST', url: '/calendar/events', headers: { authorization: 'Bearer test.owner.fixture' },
        payload: { id: 'fedcba9876543210fedcba9876543210', subject: 'Haircut', start: '2026-11-24T12:00:00+01:00', end: '2026-11-24T13:00:00+01:00', allDay: false },
      });
      expect(routeRes.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  it('supports per-event workMirror opt-out, opt-in, reads, transparent refusal and series scopes on owner Calendar routes', async () => {
    const guestWithDetails = {
      email: 'colleague@example.com', displayName: 'Colleague', optional: true, comment: 'In person',
    };
    const mirroredWithGuest = event('mirrored-ev', 'Clinic', '10:00', '11:00', {
      etag: '"m1"', organizer: { self: true },
      attendees: [guestWithDetails, { email: mirrorEmail, responseStatus: 'accepted' }],
    });
    const optedOutEv = event('opted-out', 'Personal', '11:00', '12:00', {
      etag: '"o1"', organizer: { self: true },
      extendedProperties: { private: { jarvisWorkMirror: 'off', jarvisNoteId: 'note-1' } },
    });
    const freeEv = event('free-ev', 'Reminder', '12:00', '13:00', {
      etag: '"f1"', organizer: { self: true }, transparency: 'transparent',
    });
    const otherOrgEv = event('other-org', 'Invited', '13:00', '14:00', {
      etag: '"x1"', organizer: { self: false },
    });
    const pastEv = event('past-ev', 'Earlier', '06:00', '07:00', {
      etag: '"p1"', organizer: { self: true },
    });
    const seriesMaster = {
      id: 'lesson', iCalUID: 'lesson@example.com', etag: '"sm1"', summary: 'Lesson', organizer: { self: true },
      start: { dateTime: '2026-11-23T11:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-11-23T12:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      recurrence: ['RRULE:FREQ=WEEKLY'],
      attendees: [{ email: mirrorEmail }],
    };
    const seriesInstance = {
      id: 'lesson_20261130', etag: '"si1"', summary: 'Lesson', recurringEventId: 'lesson', organizer: { self: true },
      originalStartTime: { dateTime: '2026-11-30T11:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      start: { dateTime: '2026-11-30T11:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-11-30T12:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      attendees: [{ email: mirrorEmail }],
    };
    const optedOutMaster = {
      id: 'club', iCalUID: 'club@example.com', etag: '"cm1"', summary: 'Club', organizer: { self: true },
      start: { dateTime: '2026-11-23T18:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-11-23T19:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      recurrence: ['RRULE:FREQ=WEEKLY'],
      extendedProperties: { private: { jarvisWorkMirror: 'off', jarvisNoteId: 'club-note' } },
    };
    const optedOutInstance = {
      id: 'club_20261130', etag: '"ci1"', summary: 'Club', recurringEventId: 'club', organizer: { self: true },
      originalStartTime: { dateTime: '2026-11-30T18:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      start: { dateTime: '2026-11-30T18:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-11-30T19:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      extendedProperties: { private: { jarvisWorkMirror: 'off', jarvisNoteId: 'club-note' } },
    };
    const optedInOccurrenceOfOptedOutSeries = {
      id: 'club_20261207', etag: '"ci2"', summary: 'Club', recurringEventId: 'club', organizer: { self: true },
      originalStartTime: { dateTime: '2026-12-07T18:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      start: { dateTime: '2026-12-07T18:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      end: { dateTime: '2026-12-07T19:00:00+01:00', timeZone: 'Europe/Copenhagen' },
      attendees: [{ email: mirrorEmail }],
    };
    const optedOutWithGuest = event('opted-out-guest', 'Private dinner', '19:00', '20:00', {
      etag: '"og1"', organizer: { self: true },
      attendees: [guestWithDetails],
      extendedProperties: { private: { jarvisWorkMirror: 'off' } },
    });

    const byId = new Map<string, Json>([
      ['mirrored-ev', mirroredWithGuest],
      ['opted-out', optedOutEv],
      ['opted-out-guest', optedOutWithGuest],
      ['free-ev', freeEv],
      ['other-org', otherOrgEv],
      ['past-ev', pastEv],
      ['lesson', seriesMaster],
      ['lesson_20261130', seriesInstance],
      ['club', optedOutMaster],
      ['club_20261130', optedOutInstance],
      ['club_20261207', optedInOccurrenceOfOptedOutSeries],
    ]);
    const calls: Call[] = [];
    let listFields = '';
    const google: GoogleApiClient = {
      async request(_api, path, { method = 'GET', ifMatch, body }) {
        const [pathname, query = ''] = path.split('?');
        const params = new URLSearchParams(query);
        calls.push({ method, path: pathname!, sendUpdates: params.get('sendUpdates'), ...(ifMatch ? { ifMatch } : {}), ...(body ? { body } : {}) });
        if (method === 'GET' && pathname === '/calendars/primary/events') {
          if (params.get('iCalUID')) return { items: [] };
          listFields = params.get('fields') ?? '';
          return { items: [mirroredWithGuest, optedOutEv, freeEv, otherOrgEv, pastEv] };
        }
        if (method === 'GET' && pathname?.includes('/instances')) return { items: [] };
        if (method === 'GET') {
          const id = decodeURIComponent(pathname!.split('/').pop()!);
          return byId.get(id) ?? {};
        }
        return { id: (body as Json | undefined)?.id ?? 'created' };
      },
    };
    const { store, raw } = makeSettings(mirrorEmail, true);
    const config = loadConfig({});
    const app = buildApp(config, pino({ level: 'silent' }), {
      modules: [coreModule, createGoogleModule(google, { timeZone: 'Europe/Copenhagen', now, settingsStore: store })],
      settingsStore: store,
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId }),
    });
    const owner = { authorization: 'Bearer test.owner.fixture' };
    try {
      // Read semantics on GET /calendar/events and GET /calendar/events/:id.
      const listed = await app.inject({
        method: 'GET', url: '/calendar/events?from=2026-11-23T00:00:00Z&to=2026-11-24T00:00:00Z', headers: owner,
      });
      expect(listed.statusCode).toBe(200);
      expect(listFields).toContain('extendedProperties(private)');
      const eventsById = new Map<string, Json>(listed.json().events.map((item: Json) => [String(item.id), item]));
      expect(eventsById.get('mirrored-ev')?.workMirror).toBe(true);
      expect(eventsById.get('opted-out')?.workMirror).toBe(false);
      expect(eventsById.get('free-ev')?.workMirror).toBe(false);
      expect(eventsById.get('other-org')).not.toHaveProperty('workMirror');
      expect(eventsById.get('past-ev')).not.toHaveProperty('workMirror');

      const single = await app.inject({ method: 'GET', url: '/calendar/events/opted-out', headers: owner });
      expect(single.statusCode).toBe(200);
      expect(single.json().event).toMatchObject({ id: 'opted-out', workMirror: false, noteId: 'note-1' });

      // Opt-out on create never adds mirror address and writes jarvisWorkMirror=off alongside noteId.
      calls.length = 0;
      const createdOut = await app.inject({
        method: 'POST', url: '/calendar/events', headers: owner,
        payload: {
          id: '11112222333344445555666677778888', subject: 'Doctor',
          start: '2026-11-24T10:00:00+01:00', end: '2026-11-24T11:00:00+01:00', allDay: false,
          noteId: 'note-doc', workMirror: false,
        },
      });
      expect(createdOut.statusCode).toBe(201);
      expect(calls.at(-1)).toMatchObject({
        method: 'POST', sendUpdates: null,
        body: { extendedProperties: { private: { jarvisNoteId: 'note-doc', jarvisWorkMirror: 'off' } } },
      });
      expect(calls.at(-1)?.body).not.toHaveProperty('attendees');

      // Transparent + workMirror: true is refused on POST and PATCH with a plain 400 message.
      const freeCreate = await app.inject({
        method: 'POST', url: '/calendar/events', headers: owner,
        payload: {
          id: '22223333444455556666777788889999', subject: 'Free slot',
          start: '2026-11-24T10:00:00+01:00', end: '2026-11-24T11:00:00+01:00', allDay: false,
          transparency: 'free', workMirror: true,
        },
      });
      expect(freeCreate.statusCode).toBe(400);
      expect(freeCreate.json().error).toMatch(/Free events cannot be added to the work calendar/u);

      const freePatch = await app.inject({
        method: 'PATCH', url: '/calendar/events/free-ev', headers: { ...owner, 'if-match': '"f1"' },
        payload: { subject: 'Reminder', start: '2026-11-23T12:00:00+01:00', end: '2026-11-23T13:00:00+01:00', allDay: false, workMirror: true },
      });
      expect(freePatch.statusCode).toBe(400);
      expect(freePatch.json().error).toMatch(/Free events cannot be added to the work calendar/u);

      // Ineligible events (secondary calendar or not owner-organised) refuse workMirror true and false before transparent check and write nothing.
      calls.length = 0;
      const secondaryFree = await app.inject({
        method: 'POST', url: '/calendar/events', headers: owner,
        payload: {
          id: '33334444555566667777888899990000', calendarId: 'other@group.calendar.google.com', subject: 'Shared',
          start: '2026-11-24T10:00:00+01:00', end: '2026-11-24T11:00:00+01:00', allDay: false,
          transparency: 'free', workMirror: true,
        },
      });
      expect(secondaryFree.statusCode).toBe(400);
      expect(secondaryFree.json().error).toBe('This event cannot be mirrored to the work calendar.');
      const otherOrgFalse = await app.inject({
        method: 'PATCH', url: '/calendar/events/other-org', headers: { ...owner, 'if-match': '"x1"' },
        payload: { subject: 'Invited', start: '2026-11-23T14:00:00+01:00', end: '2026-11-23T15:00:00+01:00', allDay: false, workMirror: false },
      });
      expect(otherOrgFalse.statusCode).toBe(400);
      expect(otherOrgFalse.json().error).toBe('This event cannot be mirrored to the work calendar.');
      expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);

      // A Free edit releases a proven invitation, without opting out when it goes back to Busy.
      byId.set('marked', { ...mirroredWithGuest, id: 'marked',
        extendedProperties: { private: { jarvisWorkMirror: 'added:' + mirrorEmailHash(mirrorEmail) } } });
      const free = await app.inject({
        method: 'PATCH', url: '/calendar/events/marked', headers: { ...owner, 'if-match': '"m1"' },
        payload: { subject: 'Sample', start: '2026-11-23T10:00:00+01:00', end: '2026-11-23T11:00:00+01:00', allDay: false, transparency: 'free' },
      });
      expect(free.statusCode).toBe(204);
      expect(writes(calls).at(-1)?.body).toMatchObject({
        attendees: [guestWithDetails], extendedProperties: { private: { jarvisWorkMirror: 'cleared' } },
      });

      // Opt-out on an already-mirrored event removes only the mirror attendee, keeping other guests intact.
      calls.length = 0;
      const optOutPatch = await app.inject({
        method: 'PATCH', url: '/calendar/events/mirrored-ev', headers: { ...owner, 'if-match': '"m1"' },
        payload: { subject: 'Clinic', start: '2026-11-23T10:00:00+01:00', end: '2026-11-23T11:00:00+01:00', allDay: false, workMirror: false },
      });
      expect(optOutPatch.statusCode).toBe(204);
      expect(calls.filter((c) => c.method === 'PATCH').at(-1)).toMatchObject({
        sendUpdates: 'all',
        body: {
          attendees: [guestWithDetails],
          extendedProperties: { private: { jarvisWorkMirror: 'off' } },
        },
      });

      // Re-saving an already opted-out event with other guests sends no sendUpdates=all and keeps jarvisWorkMirror=off.
      calls.length = 0;
      const resaveOptedOutWithGuest = await app.inject({
        method: 'PATCH', url: '/calendar/events/opted-out-guest', headers: { ...owner, 'if-match': '"og1"' },
        payload: { subject: 'Private dinner updated', start: '2026-11-23T19:00:00+01:00', end: '2026-11-23T20:00:00+01:00', allDay: false, workMirror: false },
      });
      expect(resaveOptedOutWithGuest.statusCode).toBe(204);
      const resaveCall = calls.filter((c) => c.method === 'PATCH').at(-1);
      expect(resaveCall).toMatchObject({
        sendUpdates: null,
        body: { extendedProperties: { private: { jarvisWorkMirror: 'off' } } },
      });
      expect(resaveCall?.body).not.toHaveProperty('attendees');

      // Editing an already opted-out event without changing workMirror keeps it out without touching attendees.
      calls.length = 0;
      const editOptedOut = await app.inject({
        method: 'PATCH', url: '/calendar/events/opted-out', headers: { ...owner, 'if-match': '"o1"' },
        payload: { subject: 'Personal edited', start: '2026-11-23T11:00:00+01:00', end: '2026-11-23T12:00:00+01:00', allDay: false },
      });
      expect(editOptedOut.statusCode).toBe(204);
      const editOptedOutCall = calls.filter((c) => c.method === 'PATCH').at(-1);
      expect(editOptedOutCall?.sendUpdates).toBeNull();
      expect(editOptedOutCall?.body).not.toHaveProperty('attendees');

      // Opting back in clears jarvisWorkMirror and invites the work address with private visibility.
      calls.length = 0;
      const optInPatch = await app.inject({
        method: 'PATCH', url: '/calendar/events/opted-out', headers: { ...owner, 'if-match': '"o1"' },
        payload: { subject: 'Personal', start: '2026-11-23T11:00:00+01:00', end: '2026-11-23T12:00:00+01:00', allDay: false, workMirror: true },
      });
      expect(optInPatch.statusCode).toBe(204);
      expect(calls.filter((c) => c.method === 'PATCH').at(-1)).toMatchObject({
        sendUpdates: 'all',
        body: {
          attendees: [{ email: mirrorEmail }],
          visibility: 'private',
          extendedProperties: { private: { jarvisWorkMirror: 'added:' + mirrorEmailHash(mirrorEmail) } },
        },
      });

      // Series scope: single occurrence opt-out removes mirror only from that occurrence; following split opts out the new series; splitting an opted-out series carries jarvisWorkMirror=off.
      calls.length = 0;
      const instanceOut = await app.inject({
        method: 'PATCH', url: '/calendar/events/lesson_20261130', headers: { ...owner, 'if-match': '"si1"' },
        payload: { subject: 'Lesson', start: '2026-11-30T11:00:00+01:00', end: '2026-11-30T12:00:00+01:00', allDay: false, workMirror: false },
      });
      expect(instanceOut.statusCode).toBe(204);
      expect(calls.filter((c) => c.method === 'PATCH').at(-1)).toMatchObject({
        path: '/calendars/primary/events/lesson_20261130', sendUpdates: 'all',
        body: { attendees: [], extendedProperties: { private: { jarvisWorkMirror: 'off' } } },
      });

      calls.length = 0;
      const followingOut = await app.inject({
        method: 'PATCH', url: '/calendar/events/lesson_20261130', headers: { ...owner, 'if-match': '"si1"' },
        payload: { subject: 'Lesson', start: '2026-11-30T11:00:00+01:00', end: '2026-11-30T12:00:00+01:00', allDay: false, scope: 'following', workMirror: false },
      });
      expect(followingOut.statusCode).toBe(200);
      const followingPost = calls.find((c) => c.method === 'POST');
      expect(followingPost).toMatchObject({
        sendUpdates: null,
        body: { extendedProperties: { private: { jarvisWorkMirror: 'off' } } },
      });
      expect(followingPost?.body).not.toHaveProperty('attendees');
      expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({
        path: '/calendars/primary/events/lesson', sendUpdates: 'all',
      });

      calls.length = 0;
      const splitOptedOut = await app.inject({
        method: 'PATCH', url: '/calendar/events/club_20261130', headers: { ...owner, 'if-match': '"ci1"' },
        payload: { subject: 'Club moved', start: '2026-11-30T19:00:00+01:00', end: '2026-11-30T20:00:00+01:00', allDay: false, scope: 'following' },
      });
      expect(splitOptedOut.statusCode).toBe(200);
      const carriedPost = calls.find((c) => c.method === 'POST');
      expect(carriedPost).toMatchObject({
        sendUpdates: null,
        body: { extendedProperties: { private: { jarvisNoteId: 'club-note', jarvisWorkMirror: 'off' } } },
      });
      expect(carriedPost?.body).not.toHaveProperty('attendees');

      // Splitting or deleting scope: following on an opted-out series whose split occurrence was opted in sends sendUpdates=all when ending the old series.
      calls.length = 0;
      const splitOptedInOccurrence = await app.inject({
        method: 'PATCH', url: '/calendar/events/club_20261207', headers: { ...owner, 'if-match': '"ci2"' },
        payload: { subject: 'Club later', start: '2026-12-07T19:00:00+01:00', end: '2026-12-07T20:00:00+01:00', allDay: false, scope: 'following' },
      });
      expect(splitOptedInOccurrence.statusCode).toBe(200);
      expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({ path: '/calendars/primary/events/club', sendUpdates: 'all' });

      calls.length = 0;
      const deleteOptedInOccurrence = await app.inject({
        method: 'DELETE', url: '/calendar/events/club_20261207?scope=following', headers: { ...owner, 'if-match': '"ci2"' },
      });
      expect(deleteOptedInOccurrence.statusCode).toBe(204);
      expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({ path: '/calendars/primary/events/club', sendUpdates: 'all' });

      // When mirror is not configured, workMirror is absent on reads.
      raw[WORK_MIRROR_EMAIL_KEY] = JSON.stringify('');
      const unconfigured = await app.inject({ method: 'GET', url: '/calendar/events/mirrored-ev', headers: owner });
      expect(unconfigured.statusCode).toBe(200);
      expect(unconfigured.json().event).not.toHaveProperty('workMirror');
    } finally {
      await app.close();
    }
  });

  it('supports workMirror on Chat calendar tools with honest receipts and refuses transparent opt-in', async () => {
    const guestWithDetails = { email: 'colleague@example.com', displayName: 'Colleague', responseStatus: 'accepted' };
    const mirroredEv = event('ev-mirrored', 'Dentist', '10:00', '11:00', {
      etag: '"1"', organizer: { self: true },
      attendees: [guestWithDetails, { email: mirrorEmail, responseStatus: 'accepted' }],
    });
    const optedOutEv = event('ev-out', 'Errand', '11:00', '12:00', {
      etag: '"2"', organizer: { self: true },
      extendedProperties: { private: { jarvisWorkMirror: 'off' } },
    });
    const optedOutGuestEv = event('ev-out-guest', 'Team lunch', '11:30', '12:30', {
      etag: '"2g"', organizer: { self: true },
      attendees: [guestWithDetails],
      extendedProperties: { private: { jarvisWorkMirror: 'off' } },
    });
    const freeEv = event('ev-free', 'Free note', '12:00', '13:00', {
      etag: '"3"', organizer: { self: true }, transparency: 'transparent',
    });
    const otherOrgFreeEv = event('ev-other-free', 'Shared free', '13:00', '14:00', {
      etag: '"4"', organizer: { email: 'other@example.com' }, transparency: 'transparent',
    });
    const google = scriptedGoogle({ events: [mirroredEv, optedOutEv, optedOutGuestEv, freeEv, otherOrgFreeEv] });
    const { store } = makeSettings(mirrorEmail, true);
    const tools = createGoogleModule(google.client, { timeZone: 'Europe/Copenhagen', now, settingsStore: store }).tools;
    const createTool = tools.find((t) => t.name === 'calendar_create_event')!;
    const updateTool = tools.find((t) => t.name === 'calendar_update_event')!;
    const moveTool = tools.find((t) => t.name === 'calendar_move_event')!;
    const listTool = tools.find((t) => t.name === 'calendar_list_events')!;

    // Calling workMirror: true on an already-mirrored event sends no PATCH and returns changed: false with no receipt.
    google.calls.length = 0;
    const alreadyOn = await updateTool.execute(
      { eventId: 'ev-mirrored', workMirror: true }, makeReq(false), new AbortController().signal,
    ) as Json;
    expect(alreadyOn).toMatchObject({ status: 'completed', changed: false, eventId: 'ev-mirrored' });
    expect(google.calls.filter((c) => c.method === 'PATCH')).toEqual([]);
    expect(updateTool.receipt?.changed(alreadyOn, { eventId: 'ev-mirrored', workMirror: true })).toBeUndefined();

    // In a wake, workMirror: false or true on an event with other guests refuses instead of writing half a change.
    google.calls.length = 0;
    await expect(updateTool.execute(
      { eventId: 'ev-mirrored', workMirror: false }, makeReq(true), new AbortController().signal,
    )).rejects.toThrow(/other guests/u);
    await expect(updateTool.execute(
      { eventId: 'ev-out-guest', workMirror: true }, makeReq(true), new AbortController().signal,
    )).rejects.toThrow(/other guests/u);
    expect(google.calls.filter((c) => c.method === 'PATCH')).toEqual([]);

    await expect(updateTool.execute(
      { eventId: 'ev-out', workMirror: true }, makeReq(true), new AbortController().signal,
    )).rejects.toThrow(/owner can opt back in/u);

    // Ineligible events (not owner-organised, even if transparent) refuse both true and false before the transparent check.
    await expect(updateTool.execute(
      { eventId: 'ev-other-free', workMirror: true }, makeReq(false), new AbortController().signal,
    )).rejects.toThrow('This event cannot be mirrored to the work calendar.');
    await expect(updateTool.execute(
      { eventId: 'ev-other-free', workMirror: false }, makeReq(false), new AbortController().signal,
    )).rejects.toThrow('This event cannot be mirrored to the work calendar.');

    // calendar_move_event skips an opted-out event without adding the mirror attendee or sendUpdates=all.
    google.calls.length = 0;
    const movedOptedOut = await moveTool.execute({
      eventId: 'ev-out',
      startDateTime: '2026-11-24T11:00:00+01:00',
      endDateTime: '2026-11-24T12:00:00+01:00',
    }, makeReq(false), new AbortController().signal) as Json;
    expect(movedOptedOut).toMatchObject({ status: 'completed' });
    expect(movedOptedOut).not.toHaveProperty('workCalendarMirrored');
    const movePatch = google.calls.filter((c) => c.method === 'PATCH').at(-1);
    expect(movePatch?.sendUpdates).toBeNull();
    expect(movePatch?.body).not.toHaveProperty('attendees');

    // Create opted out: no mirror attendee, sets jarvisWorkMirror=off, receipt states kept out.
    const createInput = {
      subject: 'Private visit',
      startDateTime: '2026-11-24T10:00:00+01:00',
      endDateTime: '2026-11-24T11:00:00+01:00',
      workMirror: false,
    };
    const created = await createTool.execute(createInput, makeReq(false), new AbortController().signal) as Json;
    expect(created).toMatchObject({ status: 'completed', workCalendarOptedOut: true });
    expect(created).not.toHaveProperty('workCalendarMirrored');
    expect(google.calls.at(-1)).toMatchObject({
      method: 'POST', sendUpdates: null,
      body: { extendedProperties: { private: { jarvisWorkMirror: 'off' } } },
    });
    expect(google.calls.at(-1)?.body).not.toHaveProperty('attendees');
    expect(createTool.receipt?.changed(created, createInput)).toContain('kept it out of your work calendar');

    // Update already-mirrored event with workMirror: false removes only mirror attendee and reports removal in receipt.
    const removed = await updateTool.execute(
      { eventId: 'ev-mirrored', workMirror: false }, makeReq(false), new AbortController().signal,
    ) as Json;
    expect(removed).toMatchObject({ status: 'completed', workCalendarChange: 'removed' });
    expect(removed).not.toHaveProperty('workCalendarMirrored');
    expect(google.calls.filter((c) => c.method === 'PATCH').at(-1)).toMatchObject({
      sendUpdates: 'all',
      body: {
        attendees: [guestWithDetails],
        extendedProperties: { private: { jarvisWorkMirror: 'off' } },
      },
    });
    expect(updateTool.receipt?.changed(removed, { eventId: 'ev-mirrored', workMirror: false }))
      .toBe('I removed the event "Dentist" from your work calendar.');

    // Update opted-out event with workMirror: true clears opt-out, adds mirror with private visibility, and reports addition in receipt.
    const added = await updateTool.execute(
      { eventId: 'ev-out', workMirror: true }, makeReq(false), new AbortController().signal,
    ) as Json;
    expect(added).toMatchObject({ status: 'completed', workCalendarChange: 'added', workCalendarMirrored: true });
    expect(google.calls.filter((c) => c.method === 'PATCH').at(-1)).toMatchObject({
      sendUpdates: 'all',
      body: {
        attendees: [{ email: mirrorEmail }],
        visibility: 'private',
        extendedProperties: { private: { jarvisWorkMirror: 'added:' + mirrorEmailHash(mirrorEmail) } },
      },
    });
    expect(updateTool.receipt?.changed(added, { eventId: 'ev-out', workMirror: true }))
      .toBe('I added the event "Errand" to your work calendar.');

    // Transparent event + workMirror: true is refused.
    await expect(updateTool.execute(
      { eventId: 'ev-free', workMirror: true }, makeReq(false), new AbortController().signal,
    )).rejects.toThrow(/Free events cannot be added to the work calendar/u);

    // calendar_list_events returns workMirror read state.
    const singleRead = await listTool.execute({ eventId: 'ev-free' }, makeReq(false), new AbortController().signal) as Json;
    expect(singleRead.event).toMatchObject({ id: 'ev-free', workMirror: false });
  });

  it('recognises the primary calendar when clients pass its real Google calendar id', async () => {
    const ownerPrimaryId = 'owner@example.com';
    const mirroredEv = event('mirrored-ev', 'Clinic', '10:00', '11:00', {
      etag: '"m1"', organizer: { self: true },
      attendees: [{ email: 'guest@example.com' }, { email: mirrorEmail }],
    });
    const secondaryEv = event('sec-ev', 'Holiday', '11:00', '12:00', {
      etag: '"s1"', organizer: { self: true },
    });
    const calls: Call[] = [];
    let primaryLookups = 0;
    const google: GoogleApiClient = {
      async request(_api, path, { method = 'GET', ifMatch, body }) {
        const [pathname, query = ''] = path.split('?');
        const params = new URLSearchParams(query);
        calls.push({ method, path: pathname!, sendUpdates: params.get('sendUpdates'), ...(ifMatch ? { ifMatch } : {}), ...(body ? { body } : {}) });
        if (method === 'GET' && pathname === '/users/me/calendarList/primary') {
          primaryLookups += 1;
          return { id: ownerPrimaryId };
        }
        if (method === 'GET' && pathname === `/calendars/${encodeURIComponent(ownerPrimaryId)}/events`) {
          return { items: [mirroredEv] };
        }
        if (method === 'GET' && pathname === '/calendars/other%40group.calendar.google.com/events') {
          return { items: [secondaryEv] };
        }
        if (method === 'GET' && pathname?.endsWith('/events/mirrored-ev')) return mirroredEv;
        return { id: (body as Json | undefined)?.id ?? 'created' };
      },
    };
    const { store } = makeSettings(mirrorEmail, true);
    const config = loadConfig({});
    const app = buildApp(config, pino({ level: 'silent' }), {
      modules: [coreModule, createGoogleModule(google, { timeZone: 'Europe/Copenhagen', now, settingsStore: store })],
      settingsStore: store,
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId }),
    });
    const owner = { authorization: 'Bearer test.owner.fixture' };
    try {
      const listed = await app.inject({
        method: 'GET',
        url: `/calendar/events?from=2026-11-23T00:00:00Z&to=2026-11-24T00:00:00Z&calendarIds=${encodeURIComponent(ownerPrimaryId)},other@group.calendar.google.com`,
        headers: owner,
      });
      expect(listed.statusCode).toBe(200);
      const byId = new Map<string, Json>(listed.json().events.map((item: Json) => [String(item.id), item]));
      expect(byId.get('mirrored-ev')?.workMirror).toBe(true);
      expect(byId.get('sec-ev')).not.toHaveProperty('workMirror');

      // Case-insensitive match on single-event read reuses the cached primary id without another calendarList lookup.
      const single = await app.inject({
        method: 'GET', url: `/calendar/events/mirrored-ev?calendarId=${encodeURIComponent('OWNER@EXAMPLE.COM')}`, headers: owner,
      });
      expect(single.statusCode).toBe(200);
      expect(single.json().event).toMatchObject({ id: 'mirrored-ev', workMirror: true });

      // POST with real primary id + workMirror: false writes jarvisWorkMirror=off and never adds the mirror attendee.
      calls.length = 0;
      const created = await app.inject({
        method: 'POST', url: '/calendar/events', headers: owner,
        payload: {
          id: '44445555666677778888999900001111', calendarId: ownerPrimaryId, subject: 'Personal',
          start: '2026-11-24T10:00:00+01:00', end: '2026-11-24T11:00:00+01:00', allDay: false,
          workMirror: false,
        },
      });
      expect(created.statusCode).toBe(201);
      expect(calls.at(-1)).toMatchObject({
        method: 'POST', sendUpdates: null,
        body: { extendedProperties: { private: { jarvisWorkMirror: 'off' } } },
      });
      expect(calls.at(-1)?.body).not.toHaveProperty('attendees');

      // PATCH with real primary id + workMirror: false writes opt-out and removes only the mirror attendee.
      calls.length = 0;
      const patched = await app.inject({
        method: 'PATCH', url: '/calendar/events/mirrored-ev', headers: { ...owner, 'if-match': '"m1"' },
        payload: {
          calendarId: ownerPrimaryId, subject: 'Clinic',
          start: '2026-11-23T10:00:00+01:00', end: '2026-11-23T11:00:00+01:00', allDay: false,
          workMirror: false,
        },
      });
      expect(patched.statusCode).toBe(204);
      expect(calls.filter((c) => c.method === 'PATCH').at(-1)).toMatchObject({
        sendUpdates: 'all',
        body: {
          attendees: [{ email: 'guest@example.com' }],
          extendedProperties: { private: { jarvisWorkMirror: 'off' } },
        },
      });
      expect(primaryLookups).toBe(1);
    } finally {
      await app.close();
    }
  });
});

describe('iCloud in the owner Calendar API', () => {
  const config = loadConfig({});
  const legacy = { authorization: 'Bearer test.owner.fixture' };
  const owner = { ...legacy, 'x-jarvis-icloud-series': '1' };
  const pair = { account: 'fixture', appPassword: 'fake-test-only-pass' };
  const window = '?from=2026-03-26T00:00:00Z&to=2026-04-02T00:00:00Z';
  const base = '/calendar/events';
  const connect = '/calendar/icloud';
  const hold = (id: string, lines: string) => `BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nUID:${id}\nSUMMARY:${id}\n${lines}\nEND:VEVENT\nEND:VCALENDAR`;
  function fixture(store?: ICloudCredentials, options?: { filterReportUtc?: boolean }) {
    const google = scriptedGoogle({ calendarPage: () => ({ items: [{ id: 'g', summary: 'Google', start: { date: '2026-03-28' }, end: { date: '2026-03-29' } }] }) });
    const files = new Map([
      ['daily', hold('daily', 'DTSTART;TZID=Europe/Copenhagen:20260328T090000\nDTEND;TZID=Europe/Copenhagen:20260328T100000\nRRULE:FREQ=DAILY;COUNT=3')],
      ['holiday', hold('holiday', 'DTSTART;VALUE=DATE:20260329\nDTEND;VALUE=DATE:20260331')],
    ]);
    const state = { stored: undefined as Account | undefined, password: pair.appPassword, missingStatus: 404,
      beforeCreate: undefined as undefined | ((text: string, name: string) => Promise<void | Response>),
      legacyClaim: false,
      beforeCompare: undefined as undefined | (() => Promise<void>),
      beforeUpdate: undefined as undefined | (() => Promise<void>),
      afterReservation: undefined as undefined | ((phase?: string) => Promise<void>),
      normalize: undefined as undefined | ((text: string) => string),
      down: false, slow: false, race: false, discoveryDelay: 0, discoveries: 0, elapsed: 0,
      fault: undefined as undefined | ((method: string, name: string) => 'refused' | 'lost' | undefined) };
    const writes: string[] = [];
    const reports: Array<{ start: string; end: string }> = [];
    let version = 1;
    const tags = new Map<string, number>();
    const etagOf = (name: string) => `"v${tags.get(name) ?? 1}"`;
    // A change from another CalDAV client gives the resource a new ETag.
    const change = (name: string, text: string) => { files.set(name, text); tags.set(name, ++version); };
    const parseStamp = (value: string) => Date.parse(
      `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}Z`,
    );
    const matchesUtcDateRange = (text: string, rangeStart: number, rangeEnd: number) => {
      const startDate = /DTSTART;VALUE=DATE:(\d{4})(\d{2})(\d{2})/u.exec(text);
      if (!startDate) return true;
      const startMs = Date.UTC(Number(startDate[1]), Number(startDate[2]) - 1, Number(startDate[3]));
      const endDate = /DTEND;VALUE=DATE:(\d{4})(\d{2})(\d{2})/u.exec(text);
      const endMs = endDate
        ? Date.UTC(Number(endDate[1]), Number(endDate[2]) - 1, Number(endDate[3]))
        : startMs + 86_400_000;
      return startMs < rangeEnd && endMs > rangeStart;
    };
    const multi = (rows: string) => new Response(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${rows}</d:multistatus>`, { status: 207 });
    const row = (href: string, props: string) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop>
      <d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
    const server: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (state.slow) return new Promise<Response>(() => {});
      if (state.down) throw new Error(pair.appPassword);
      if (request.headers.get('authorization') !== 'Basic ' + Buffer.from(pair.account + ':' + state.password).toString('base64')) {
        return new Response(pair.appPassword, { status: 401 });
      }
      if (request.method === 'PROPFIND') {
        if (url.pathname === '/') {
          state.discoveries++;
          if (state.discoveryDelay) await delay(state.discoveryDelay);
          return multi(row('/', '<d:current-user-principal><d:href>/principal/</d:href></d:current-user-principal>'));
        }
        if (url.pathname === '/principal/') return multi(row(url.pathname, '<c:calendar-home-set><d:href>/home/</d:href></c:calendar-home-set>'));
        const owner = '<d:owner><d:href>/principal/</d:href></d:owner>';
        return multi(row('/home/feed/', owner + '<d:resourcetype><c:calendar/><c:subscribed/></d:resourcetype>') +
          row('/home/other/', '<d:owner><d:href>/other/</d:href></d:owner><d:resourcetype><c:calendar/></d:resourcetype>') +
          ['family', 'shared'].map((name) => row(`/home/${name}/`, `<d:displayname>${name}</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
          ${owner}<d:current-user-privilege-set><d:privilege><d:${name === 'family' ? 'write' : 'read'}/></d:privilege></d:current-user-privilege-set>`)).join(''));
      }
      if (request.method === 'REPORT') {
        if (!url.pathname.endsWith('/family/')) return multi('');
        const body = await request.text();
        const range = /<c:time-range start="([^"]+)" end="([^"]+)"\/>/u.exec(body);
        if (range) reports.push({ start: range[1]!, end: range[2]! });
        const entries = options?.filterReportUtc && range
          ? [...files].filter(([, text]) => matchesUtcDateRange(text, parseStamp(range[1]!), parseStamp(range[2]!)))
          : [...files];
        return multi(entries.map(([name, text]) => row(url.pathname + name + '.ics',
          `<d:getetag>${etagOf(name)}</d:getetag><c:calendar-data content-type="text/calendar" version="2.0"><![CDATA[${text}]]></c:calendar-data>`)).join(''));
      }
      const name = url.pathname.split('/').at(-1)!.slice(0, -4);
      const fault = state.fault?.(request.method, name);
      if (fault === 'refused') return new Response(null, { status: 500 });
      if (request.method === 'GET') {
        return files.has(name) ? new Response(files.get(name), { headers: { etag: etagOf(name) } })
          : new Response(null, { status: state.missingStatus });
      }
      // Check and commit atomically like a conditional PUT, even with multiple clients.
      const text = await request.text();
      if (request.headers.has('if-none-match')) {
        const response = await state.beforeCreate?.(text, name);
        if (response) return response;
      }
      if (request.headers.has('if-match')) await state.beforeUpdate?.();
      writes.push(request.method);
      if (state.race || (files.has(name) ? request.headers.get('if-match') !== etagOf(name) : request.headers.get('if-none-match') !== '*')) {
        return new Response(null, { status: 412 });
      }
      if (request.method === 'DELETE') files.delete(name);
      else files.set(name, state.normalize?.(text) ?? text);
      tags.set(name, ++version);
      if (fault === 'lost') throw new Error('connection reset');
      return new Response(null, { status: request.headers.has('if-none-match') ? 201 : 204, headers: { etag: etagOf(name) } });
    };
    const clock = () => new Date(now().getTime() + state.elapsed);
    const claims = new Map<string, string>();
    const worker = () => new ICloudCalendar(store ?? { read: async () => state.stored }, 'Europe/Copenhagen', clock, server, {
      readInternal: async key => claims.get(key),
      async compareAndWriteInternal(key, expected, value) {
        await state.beforeCompare?.();
        if (state.legacyClaim && value.includes('"recovery":')) {
          value = JSON.stringify(JSON.parse(value), (key, field) => key === 'phase' ? undefined : field);
        }
        // Same binary key alphabet and length as dbo.settings in 0001_core_tables.sql.
        if (!/^[a-z][-a-z0-9._]{0,127}$/u.test(key)) throw Error('CK_settings_key');
        if (claims.get(key) !== expected) return { ok: false, current: claims.get(key) };
        claims.set(key, value);
        if (state.afterReservation && value.includes('"pending":true')) await state.afterReservation(JSON.parse(value)[0]?.phase);
        return { ok: true };
      },
    });
    const iCloud = worker();
    const module = createGoogleModule({ ...google.client, calendarProviders: [iCloud] },
      { timeZone: 'Europe/Copenhagen', now: clock, iCloud });
    const app = buildApp(config, pino({ level: 'silent' }), {
      modules: [coreModule, module], auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId }),
    });
    const get = async (url: string) => (await app.inject({ method: 'GET', headers: owner, url })).json();
    const calendars = async () => {
      state.stored = pair;
      const result = await get('/calendar/calendars');
      expect(result.iCloud).toBe('connected');
      return result.calendars;
    };
    return { app, google, module, files, state, writes, reports, get, calendars, iCloud, change, worker };
  }

  it('starts without a vault secret and refuses connection changes before parsing the body', async ({ onTestFinished }) => {
    const { app, get, state } = fixture(vaultCredentials({ async getSecret() { throw { statusCode: 404 }; } }));
    onTestFinished(() => app.close());
    expect((await get(connect)).state).toBe('not_connected');
    expect((await app.inject({ method: 'PUT', url: connect, headers: { ...owner, 'content-type': 'application/json' }, payload: '{' })).statusCode).toBe(501);
    expect(state.discoveries).toBe(0);
    expect((await app.inject({ method: 'DELETE', url: connect, headers: owner })).statusCode).toBe(501);
  });

  it('uses a replacement on the same read and cools down only when Apple rejects the stored pair', async ({ onTestFinished }) => {
    let reads = 0;
    let stored = pair;
    const { app, state, files, iCloud, get } = fixture({ read: async () => { reads++; return stored; } });
    onTestFinished(() => app.close());
    files.set('visit', hold('Visit', 'DTSTART:20261123T090000Z\nDTEND:20261123T110000Z'));
    const { call } = tools({ calendarProviders: [iCloud] });
    const agenda = () => call('calendar_today_agenda', {});
    await calendarDiscovery.run({}, async () => {
      expect(await agenda()).toMatchObject({ result: { events: [{ subject: 'Visit' }] } });
      expect(reads).toBe(1);
      stored = { ...pair, appPassword: 'fake-next-only-pass' };
      state.password = stored.appPassword;
      state.elapsed += 14 * 60_000;
      // Both calendars reject the cached password. They share one check and one rediscovery.
      expect(await agenda()).toMatchObject({ result: { events: [{ subject: 'Visit' }] } });
      expect(reads).toBe(2);
      expect(state.discoveries).toBe(2);
      state.password = pair.appPassword;
      expect(await agenda()).toMatchObject({ result: { events: [] } });
      expect(await get(connect)).toEqual({ state: 'needs_sign_in' });
      stored = pair;
      state.elapsed += 14 * 60_000;
      expect(await agenda()).toMatchObject({ result: { events: [] } });
      expect(await get(connect)).toEqual({ state: 'needs_sign_in' });
      expect(reads).toBe(3);
      state.elapsed += 61_000;
      expect(await get(connect)).toEqual({ state: 'connected' });
      expect(reads).toBe(4);
    });
  });

  it('keeps Google wake text byte-identical within budget on absent, failed or stalled iCloud discovery', async ({ onTestFinished }) => {
    const { app, state, files, iCloud } = fixture();
    onTestFinished(() => app.close());
    const google = scriptedGoogle({ events: [event('visit', 'Existing visit', '10:00', '11:00')] });
    const counts: Json[] = [];
    const wake = async (providers: ICloudCalendar[]) => (await readWakeSources([], {
      now: now(), admittedWake: true, settings: defaultProactiveSettings(), signal: AbortSignal.timeout(12_000),
    }, undefined, undefined, { ...google.client, calendarProviders: providers, calendarCounts: value => counts.push(value) })).join('\n');
    const baseline = await wake([]);
    expect(baseline).toContain('Existing visit');
    expect(await wake([iCloud])).toEqual(baseline);
    state.stored = pair;
    state.elapsed += 61_000;
    files.set('other', hold('Other visit', 'DTSTART:20261123T150000Z\nDTEND:20261123T160000Z'));
    expect(await wake([iCloud])).toContain('Other visit');
    state.down = true;
    state.elapsed += 16 * 60_000;
    expect(await wake([iCloud])).toEqual(baseline);
    state.slow = true;
    state.elapsed += 61_000;
    expect(await wake([iCloud])).toEqual(baseline);
    expect(counts.filter(value => value.calendarsSkipped)).toEqual([{ calendarsSkipped: 1 }, { calendarsSkipped: 1 }]);
  }, 4_000);

  it('rejoins a slow discovery before the final check and starts the Apple read budget after the first batch', async ({ onTestFinished }) => {
    const { app, files, state, iCloud } = fixture();
    onTestFinished(() => app.close());
    state.stored = pair;
    state.discoveryDelay = 1500;
    files.set('visit', hold('Visit', 'DTSTART:20261123T090000Z\nDTEND:20261123T110000Z'));
    let writing = false;
    const { call, calls } = tools({ calendarProviders: [{
      discover: async () => ({ state: 'connected', calendars: () => [1, 2, 3].map(index => ({
        key: 'other:' + index, exact: async () => undefined,
        async range() {
          if (writing && index === 1) await delay(1100);
          return { events: [], incomplete: false, truncated: false };
        },
      })) }),
    }, iCloud] });
    await calendarDiscovery.run({}, async () => {
      expect(await call('calendar_today_agenda', {})).toMatchObject({ result: { events: [] } });
      writing = true;
      expect(await call('calendar_create_event', {
        subject: 'Visit', startDateTime: '2026-11-23T09:00:00Z', endDateTime: '2026-11-23T11:00:00Z',
      }, null, 'wake')).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('already on the calendar') } });
    });
    expect(state.discoveries).toBe(1);
    expect(calls.filter(c => c.path === '/users/me/calendarList')).toHaveLength(1);
    expect(writes(calls)).toEqual([]);
  }, 8_000);

  it('retries travel when its iCloud source is unavailable and treats 404 and 410 as missing', async ({ onTestFinished }) => {
    const { app, state, files, iCloud } = fixture();
    onTestFinished(() => app.close());
    state.stored = pair;
    files.set('visit', hold('Visit', 'DTSTART:20261123T090000Z\nDTEND:20261123T110000Z'));
    const { call, calls } = tools({ calendarProviders: [iCloud] });
    const agenda = await call('calendar_today_agenda', {});
    const toEventId = (agenda.result as { events: Json[] }).events[0]!.id;
    const travel = () => call('calendar_add_travel_buffer', {
      toEventId, summary: 'Outbound drive', from: 'Origin', to: 'Destination',
      startDateTime: '2026-11-23T08:30:00Z', endDateTime: '2026-11-23T09:00:00Z',
    }, null, 'wake');
    state.down = true;
    expect(await travel()).toMatchObject({ outcome: 'error', result: { error: expect.stringContaining('incomplete') } });
    state.down = false;
    files.delete('visit');
    expect(await travel()).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('missing') } });
    state.missingStatus = 410;
    expect(await travel()).toMatchObject({ outcome: 'refused', result: { refused: expect.stringContaining('missing') } });
    expect(writes(calls)).toEqual([]);
  });

  it('checks iCloud before writing, with one discovery and no iCloud writes even when a read fails', async ({ onTestFinished }) => {
    const { app, files, state, iCloud, writes: appleWrites } = fixture();
    onTestFinished(() => app.close());
    state.stored = pair;
    files.set('visit', hold('Visit', 'DTSTART:20261123T090000Z\nDTEND:20261123T110000Z'));
    const { call, calls } = tools({ calendarProviders: [iCloud] });
    const booking = { subject: 'Visit', startDateTime: '2026-11-23T09:00:00Z', endDateTime: '2026-11-23T11:00:00Z' };
    await calendarDiscovery.run({}, async () => {
      expect(await call('calendar_next_event', {})).toMatchObject({ result: { event: { subject: 'Visit' } } });
      state.elapsed += 61_000;
      expect(await call('calendar_find_free_slots', { ...booking, durationMinutes: 30 })).toMatchObject({ result: { slots: [] } });
      expect(await call('calendar_create_event', booking, null, 'wake')).toMatchObject({
        outcome: 'refused', result: { refused: expect.stringContaining('already on the calendar') },
      });
      expect(writes(calls)).toEqual([]);
      state.down = true;
      const { partial, warning, ...agenda } = (await call('calendar_today_agenda', {})).result as Json;
      expect(partial).toBe(true);
      expect(warning).toEqual(expect.any(String));
      expect(agenda).toEqual((await tools().call('calendar_today_agenda', {})).result);
      expect(await call('calendar_create_event', { ...booking, subject: 'Missing' }, null, 'wake')).toMatchObject({ result: { status: 'completed' } });
    });
    expect(state.discoveries).toBe(1);
    expect(writes(calls).map(c => c.path)).toEqual(['/calendars/primary/events']);
    expect(appleWrites).toEqual([]);
  });

  it('reads one week through DST with one shared discovery, opens the occurrence and keeps Google available during an outage', async ({ onTestFinished }) => {
    const { app, get, calendars, state, module, writes } = fixture();
    onTestFinished(() => app.close());
    const listed = await calendars();
    expect(listed).toHaveLength(3);
    const [main, family, shared] = listed;
    expect(main.source).toBe('google');
    expect(family).toMatchObject({ name: 'family', source: 'icloud', readOnly: false });
    expect(shared.readOnly).toBe(true);
    const url = base + window + '&calendarIds=primary,' + family.id + ',' + shared.id;
    const result = await get(url);
    expect(state.discoveries).toBe(1);
    expect(result.events.map((row: Json) => row.start)).toEqual([
      '2026-03-28', '2026-03-28T08:00:00.000Z', '2026-03-29', '2026-03-29T07:00:00.000Z', '2026-03-30T07:00:00.000Z',
    ]);
    expect(result.events[2]).toMatchObject({ allDay: true, end: '2026-03-31', source: 'icloud' });
    const occurrence = result.events[3];
    expect(occurrence).toMatchObject({
      readOnly: false, editScopes: ['this', 'following', 'series'], canDelete: false, etag: '"v1"', recurringEventId: expect.any(String),
    });
    const detail = base + '/' + occurrence.id + '?calendarId=' + family.id;
    expect(await get(detail)).toMatchObject({ timeZone: 'Europe/Copenhagen', event: { id: occurrence.id, start: occurrence.start } });
    expect((await app.inject({ method: 'DELETE', url: detail, headers: { ...owner, 'if-match': occurrence.etag } })).statusCode).toBe(400);
    expect(writes).toEqual([]);
    const tool = module.tools.find((item) => item.name === 'calendar_list_events')!;
    const agenda = await tool.execute({ start: '2026-03-26', end: '2026-04-01' }, {} as FastifyRequest, AbortSignal.timeout(5000));
    expect('partial' in (agenda as Json)).toBe(false);
    const id = (agenda as { events: Json[] }).events.find(e => e.start === occurrence.start)!.id;
    expect(id).toMatch(/^pc_[\w-]{1,117}$/u);
    const reference = 'calendar-event:' + id;
    expect(await tool.execute({ eventId: reference }, {} as FastifyRequest, AbortSignal.timeout(5000))).toMatchObject({
      event: { id, start: occurrence.start },
    });
    expect(await tools().call('calendar_delete_event', { eventId: reference })).toMatchObject({
      outcome: 'refused', result: { refused: expect.stringContaining('primary Google') },
    });
    state.down = true;
    state.elapsed += 16 * 60_000;
    expect(await get('/calendar/calendars')).toMatchObject({ iCloud: 'unavailable', calendars: [{ source: 'google' }] });
    expect(await get(url)).toMatchObject({ events: [{ id: 'g' }], failedCalendarIds: [family.id, shared.id], iCloud: 'unavailable' });
    expect(await tool.execute({ start: '2026-03-26', end: '2026-04-01' }, {} as FastifyRequest, AbortSignal.timeout(5000))).toMatchObject({
      events: [{ id: 'g' }], truncated: false, partial: true,
    });
  });

  it('edits an untitled Apple event without rewriting its embedded zone, folded location or other properties', async ({ onTestFinished }) => {
    const { app, calendars, get, files } = fixture();
    onTestFinished(() => app.close());
    const [, family] = await calendars();
    const structured = 'X-APPLE-STRUCTURED-LOCATION;X-ADDRESS="Oak Road\\\\nTown";\r\n X-TITLE=Park:geo:55.1,10.2\r\n';
    const original = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTIMEZONE', 'TZID:Fixture Standard Time',
      'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:+0300', 'TZOFFSETTO:+0300',
      'END:STANDARD', 'END:VTIMEZONE', 'BEGIN:VEVENT', 'UID:apple',
      'DTSTART;TZID="Fixture Standard Time":20260329T120000', 'DTEND;TZID="Fixture Standard Time":20260329T130000',
      'DTSTAMP:20260101T000000Z', 'LAST-MODIFIED:20260101T000000Z', 'DESCRIPTION:Before',
      'LOCATION:Park', structured + 'URL:https://caldav.icloud.com/day', 'X-FIXTURE;FLAG="A":one\\ntwo',
      'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n');
    files.set('apple', original);
    const page = await get(base + window + '&calendarIds=' + family.id);
    const row = page.events.find((item: Json) => item.subject === '(No title)');
    expect(row.start).toBe('2026-03-29T09:00:00.000Z');
    const url = base + '/' + row.id;
    const edit = async (location: string) => {
      const { event } = await get(url + '?calendarId=' + family.id);
      const response = await app.inject({ method: 'PATCH', url, headers: { ...owner, 'if-match': event.etag },
        payload: { subject: event.subject, start: event.start, end: event.end, calendarId: family.id,
          allDay: false, location, description: 'After', transparency: event.transparency } });
      expect(response.statusCode).toBe(204);
    };
    await edit('Park');
    const expected = original.replaceAll('20260101T000000Z', '20261123T071500Z').replace('DESCRIPTION:Before', 'DESCRIPTION:After');
    expect(files.get('apple')).toBe(expected);
    await edit('Beach');
    expect(files.get('apple')).toBe(expected.replace(structured, '').replace('LOCATION:Park', 'LOCATION:Beach'));
  });

  it('keeps good events and identifies only the incomplete calendar when a resource cannot be read', async ({ onTestFinished }) => {
    const { app, calendars, get, files } = fixture();
    onTestFinished(() => app.close());
    const [, family, shared] = await calendars();
    for (const [file, text] of [
      ['invalid', 'broken'], ['unknown', hold('unknown', 'DTSTART;TZID=Unknown/Zone:20260329T080000')],
      ['bad.name', hold('unsupported', 'DTSTART:20260329T120000Z')],
    ] as const) {
      files.set(file, text);
      const result = await get(base + window + '&calendarIds=' + family.id + ',' + shared.id);
      expect(result).toMatchObject({ truncated: true, incompleteCalendarIds: [family.id] });
      expect(result.failedCalendarIds).toBeUndefined();
      expect(result.events.map((row: Json) => row.subject)).toEqual(['daily', 'holiday', 'daily', 'daily']);
      files.delete(file);
    }
  });

  it('refuses both edit and delete on a single event with an alarm or attendee', async ({ onTestFinished }) => {
    const { app, calendars, get, files, writes } = fixture();
    onTestFinished(() => app.close());
    const [, family] = await calendars();
    for (const extra of ['BEGIN:VALARM\nACTION:DISPLAY\nTRIGGER:-PT15M\nEND:VALARM', 'ATTENDEE:urn:uuid:fixture']) {
      files.set('busy', hold('busy', 'DTSTART:20260329T110000Z\nDTEND:20260329T120000Z\n' + extra));
      const page = await get(base + window + '&calendarIds=' + family.id);
      const row = page.events.find((item: Json) => item.subject === 'busy');
      expect(row.readOnly).toBe(true);
      const url = base + '/' + row.id;
      const headers = { ...owner, 'if-match': row.etag };
      expect((await app.inject({ method: 'PATCH', url, headers,
        payload: { calendarId: family.id, subject: 'Moved', start: row.start, end: row.end, allDay: false } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'DELETE', url: url + '?calendarId=' + family.id, headers })).statusCode).toBe(400);
    }
    expect(writes).toEqual([]);
  });

  it('retains the calendar date and named zone on a move across the spring clock change', async ({ onTestFinished }) => {
    const { app, calendars, get, files } = fixture();
    onTestFinished(() => app.close());
    const [, family] = await calendars();
    files.set('lesson', hold('lesson', 'DTSTART;TZID=Europe/Copenhagen:20260328T090000\nDTEND;TZID=Europe/Copenhagen:20260328T100000'));
    for (const [file, allDay, start, end] of [
      ['holiday', true, '2026-03-28', '2026-03-30'],
      ['lesson', false, '2026-03-29T07:00:00.000Z', '2026-03-29T08:00:00.000Z'],
    ] as const) {
      const page = await get(base + window + '&calendarIds=' + family.id);
      const url = base + '/' + page.events.find((item: Json) => item.subject === file).id;
      const read = url + '?calendarId=' + family.id;
      const { event } = await get(read);
      const response = await app.inject({ method: 'PATCH', url, headers: { ...owner, 'if-match': event.etag },
        payload: { subject: 'Moved', calendarId: family.id, start, end, allDay } });
      expect(response.statusCode).toBe(204);
      expect(await get(read)).toMatchObject({ event: { allDay, start, end }, timeZone: 'Europe/Copenhagen' });
    }
    expect(files.get('lesson')).toContain('DTSTART;TZID=Europe/Copenhagen:20260329T090000');
    expect(files.get('holiday')).toContain('DTEND;VALUE=DATE:20260330');
  });

  it('uses conditional writes only on the chosen writable calendar, including a race after the read', async ({ onTestFinished }) => {
    const { app, get, calendars, state, files, google, writes } = fixture();
    onTestFinished(() => app.close());
    const [, family, shared] = await calendars();
    google.calls.length = 0;
    const id = 'a'.repeat(32);
    const details = { subject: 'Swim', allDay: false, start: '2026-03-28T09:00:00+01:00', end: '2026-03-28T10:00:00+01:00', calendarId: family.id };
    const post = (body: Json) => app.inject({ method: 'POST', url: base, headers: owner, payload: { ...details, id, ...body } });
    expect((await post({ calendarId: shared.id })).statusCode).toBe(403);
    expect((await post({ attendees: ['fixture'] })).statusCode).toBe(400);
    expect((await post({ workMirror: true })).statusCode).toBe(400);
    const created = await post({});
    expect(created.statusCode).toBe(201);
    const url = base + '/' + created.json().id;
    const query = url + '?calendarId=' + family.id;
    expect((await get(query)).event).toMatchObject({ start: '2026-03-28T08:00:00.000Z', etag: '"v2"' });
    const patch = { method: 'PATCH' as const, url, headers: { ...owner, 'if-match': '"v2"' }, payload: { ...details, subject: 'Pool' } };
    expect((await app.inject({ ...patch, headers: owner })).statusCode).toBe(400);
    state.race = true;
    expect((await app.inject(patch)).statusCode).toBe(409);
    expect(files.get(id)).toContain('SUMMARY:Swim');
    state.race = false;
    expect((await app.inject(patch)).statusCode).toBe(204);
    expect(files.get(id)).toContain('SUMMARY:Pool');
    const remove = (path: string, tag: string) => app.inject({ method: 'DELETE', url: path, headers: { ...owner, 'if-match': tag } });
    expect((await remove(url, '"v3"')).statusCode).toBe(400);
    expect((await remove(query, '"v2"')).statusCode).toBe(409);
    expect((await remove(query, '"v3"')).statusCode).toBe(204);
    expect(files.has(id)).toBe(false);
    expect(writes).toEqual(['PUT', 'PUT', 'PUT', 'DELETE']);
    expect(google.calls).toEqual([]);
  });

  it('rejects equal all-day bounds in Google and iCloud free-slot checks while keeping valid implicit, cancelled, timed-marker and unrelated-day events', async ({ onTestFinished }) => {
    const { app, files, state, iCloud } = fixture();
    onTestFinished(() => app.close());
    state.stored = pair;
    files.clear();
    const incomplete = { outcome: 'error', result: { error: 'Personal calendar coverage is incomplete. Check Google Calendar and connected calendars again later.' } };

    // Google equal all-day bounds fail closed for both local sub-day and whole-day queries.
    const badGoogle = tools({
      events: [{ id: 'bad', summary: 'Broken', start: { date: '2026-11-23' }, end: { date: '2026-11-23' } }],
    });
    for (const range of [
      { startDateTime: '2026-11-23T09:00:00+01:00', endDateTime: '2026-11-23T17:00:00+01:00', durationMinutes: 60 },
      { startDateTime: '2026-11-23T00:00:00+01:00', endDateTime: '2026-11-24T00:00:00+01:00', durationMinutes: 60 },
    ]) {
      const outcome = await badGoogle.call('calendar_find_free_slots', range);
      expect(outcome).toMatchObject(incomplete);
      expect((outcome.result as Json).slots).toBeUndefined();
    }
    const okGoogle = tools({
      events: [
        { id: 'c', status: 'cancelled', start: { date: '2026-11-23' }, end: { date: '2026-11-23' } },
        { id: 'z', summary: 'Marker', start: { dateTime: '2026-11-23T10:00:00+01:00' }, end: { dateTime: '2026-11-23T10:00:00+01:00' } },
      ],
    });
    expect(await okGoogle.call('calendar_find_free_slots', {
      startDateTime: '2026-11-23T09:00:00+01:00', endDateTime: '2026-11-23T17:00:00+01:00', durationMinutes: 60,
    })).toMatchObject({ outcome: 'ok', result: { truncated: false, slots: [{ start: '2026-11-23T08:00:00.000Z', end: '2026-11-23T16:00:00.000Z' }] } });

    // Real synthetic ICS through ICloudCalendar adapter + calendar_find_free_slots.
    const { call } = tools({ events: [], calendarProviders: [iCloud] });
    files.set('malformed', hold('malformed', 'DTSTART;VALUE=DATE:20261123\nDTEND;VALUE=DATE:20261123'));
    for (const range of [
      { startDateTime: '2026-11-23T09:00:00+01:00', endDateTime: '2026-11-23T17:00:00+01:00', durationMinutes: 60 },
      { startDateTime: '2026-11-23T00:00:00+01:00', endDateTime: '2026-11-24T00:00:00+01:00', durationMinutes: 60 },
    ]) {
      const outcome = await call('calendar_find_free_slots', range);
      expect(outcome).toMatchObject(incomplete);
      expect((outcome.result as Json).slots).toBeUndefined();
    }
    // Unrelated day is not poisoned by malformed event on 2026-11-23.
    expect(await call('calendar_find_free_slots', {
      startDateTime: '2026-11-24T09:00:00+01:00', endDateTime: '2026-11-24T17:00:00+01:00', durationMinutes: 60,
    })).toMatchObject({ outcome: 'ok', result: { truncated: false, slots: [{ start: '2026-11-24T08:00:00.000Z', end: '2026-11-24T16:00:00.000Z' }] } });

    // Recurring malformed all-day fails on covered day without poisoning later unrelated day;
    // a malformed detached exception on an unrelated day does not poison a valid recurring occurrence.
    files.clear();
    files.set('rec-bad', hold('rec-bad', 'DTSTART;VALUE=DATE:20261123\nDTEND;VALUE=DATE:20261123\nRRULE:FREQ=DAILY;COUNT=2'));
    expect(await call('calendar_find_free_slots', {
      startDateTime: '2026-11-23T09:00:00+01:00', endDateTime: '2026-11-23T17:00:00+01:00', durationMinutes: 60,
    })).toMatchObject(incomplete);
    expect(await call('calendar_find_free_slots', {
      startDateTime: '2026-11-25T09:00:00+01:00', endDateTime: '2026-11-25T17:00:00+01:00', durationMinutes: 60,
    })).toMatchObject({ outcome: 'ok', result: { truncated: false, slots: [{ start: '2026-11-25T08:00:00.000Z', end: '2026-11-25T16:00:00.000Z' }] } });

    files.clear();
    files.set('rec-exc', [
      'BEGIN:VCALENDAR', 'VERSION:2.0',
      'BEGIN:VEVENT', 'UID:rec-exc', 'SUMMARY:Standup',
      'DTSTART;TZID=Europe/Copenhagen:20261122T100000', 'DTEND;TZID=Europe/Copenhagen:20261122T110000',
      'RRULE:FREQ=DAILY;COUNT=3', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:rec-exc', 'SUMMARY:Broken past day',
      'RECURRENCE-ID;TZID=Europe/Copenhagen:20261122T100000',
      'DTSTART;VALUE=DATE:20261122', 'DTEND;VALUE=DATE:20261122', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n'));
    expect(await call('calendar_find_free_slots', {
      startDateTime: '2026-11-24T09:00:00+01:00', endDateTime: '2026-11-24T12:00:00+01:00', durationMinutes: 60,
    })).toMatchObject({
      outcome: 'ok',
      result: { truncated: false, slots: [
        { start: '2026-11-24T08:00:00.000Z', end: '2026-11-24T09:00:00.000Z' },
        { start: '2026-11-24T10:00:00.000Z', end: '2026-11-24T11:00:00.000Z' },
      ] },
    });

    // Valid implicit one-day DTEND omission blocks the whole day without failing.
    files.clear();
    files.set('implicit', hold('implicit', 'DTSTART;VALUE=DATE:20261123'));
    expect(await call('calendar_find_free_slots', {
      startDateTime: '2026-11-23T09:00:00+01:00', endDateTime: '2026-11-23T17:00:00+01:00', durationMinutes: 60,
    })).toMatchObject({ outcome: 'ok', result: { truncated: false, slots: [] } });
    expect(await call('calendar_find_free_slots', {
      startDateTime: '2026-11-24T09:00:00+01:00', endDateTime: '2026-11-24T17:00:00+01:00', durationMinutes: 60,
    })).toMatchObject({ outcome: 'ok', result: { truncated: false, slots: [{ start: '2026-11-24T08:00:00.000Z', end: '2026-11-24T16:00:00.000Z' }] } });

    // Cancelled equal all-day and valid zero-length timed marker in ICS stay verified free.
    files.clear();
    files.set('cancelled', hold('cancelled', 'STATUS:CANCELLED\nDTSTART;VALUE=DATE:20261123\nDTEND;VALUE=DATE:20261123'));
    files.set('timed-zero', hold('timed-zero', 'DTSTART:20261123T090000Z\nDTEND:20261123T090000Z'));
    expect(await call('calendar_find_free_slots', {
      startDateTime: '2026-11-23T09:00:00+01:00', endDateTime: '2026-11-23T17:00:00+01:00', durationMinutes: 60,
    })).toMatchObject({ outcome: 'ok', result: { truncated: false, slots: [{ start: '2026-11-23T08:00:00.000Z', end: '2026-11-23T16:00:00.000Z' }] } });
  });

  it('overfetches bounded CalDAV REPORT windows so UTC-evaluated floating DATE events are never missed on short local subranges, adjacent days or DST', async ({ onTestFinished }) => {
    const { app, files, state, reports, iCloud } = fixture(undefined, { filterReportUtc: true });
    onTestFinished(() => app.close());
    state.stored = pair;
    const { call } = tools({ events: [], calendarProviders: [iCloud] });

    // Summer UTC+2: 2026-07-10 00:00-01:30 local is 2026-07-09T22:00Z-23:30Z (previous UTC day).
    files.clear();
    files.set('prev', hold('prev', 'DTSTART;VALUE=DATE:20260709\nDTEND;VALUE=DATE:20260710'));
    files.set('target', hold('target', 'DTSTART;VALUE=DATE:20260710\nDTEND;VALUE=DATE:20260711'));
    files.set('next', hold('next', 'DTSTART;VALUE=DATE:20260711\nDTEND;VALUE=DATE:20260712'));
    reports.length = 0;
    expect(await call('calendar_find_free_slots', {
      startDateTime: '2026-07-10T00:00:00+02:00', endDateTime: '2026-07-10T01:30:00+02:00', durationMinutes: 30,
    })).toMatchObject({ outcome: 'ok', result: { truncated: false, slots: [] } });
    // Bounded overfetch: 26h before 2026-07-09T22:00Z and 26h after 2026-07-09T23:30Z.
    expect(reports.at(-1)).toEqual({ start: '20260708T200000Z', end: '20260711T013000Z' });

    // Removing 2026-07-10 leaves adjacent-day events that overfetch returns, but exact owner-local overlap excludes them.
    files.delete('target');
    expect(await call('calendar_find_free_slots', {
      startDateTime: '2026-07-10T00:00:00+02:00', endDateTime: '2026-07-10T01:30:00+02:00', durationMinutes: 30,
    })).toMatchObject({
      outcome: 'ok',
      result: { truncated: false, slots: [{ start: '2026-07-09T22:00:00.000Z', end: '2026-07-09T23:30:00.000Z' }] },
    });

    // Spring-forward (2026-03-29) and fall-back (2026-10-25) early-morning local subranges.
    for (const [prev, day, next, startDateTime, endDateTime, utcStart, utcEnd] of [
      ['20260328', '20260329', '20260330', '2026-03-29T00:00:00+01:00', '2026-03-29T00:45:00+01:00', '2026-03-28T23:00:00.000Z', '2026-03-28T23:45:00.000Z'],
      ['20261024', '20261025', '20261026', '2026-10-25T00:00:00+02:00', '2026-10-25T01:30:00+02:00', '2026-10-24T22:00:00.000Z', '2026-10-24T23:30:00.000Z'],
    ] as const) {
      files.clear();
      files.set('p', hold('p', `DTSTART;VALUE=DATE:${prev}\nDTEND;VALUE=DATE:${day}`));
      files.set('d', hold('d', `DTSTART;VALUE=DATE:${day}\nDTEND;VALUE=DATE:${next}`));
      files.set('n', hold('n', `DTSTART;VALUE=DATE:${next}`));
      expect(await call('calendar_find_free_slots', { startDateTime, endDateTime, durationMinutes: 30 })).toMatchObject({
        outcome: 'ok', result: { truncated: false, slots: [] },
      });
      files.delete('d');
      expect(await call('calendar_find_free_slots', { startDateTime, endDateTime, durationMinutes: 30 })).toMatchObject({
        outcome: 'ok', result: { truncated: false, slots: [{ start: utcStart, end: utcEnd }] },
      });
    }

    // Cancellation propagates cleanly and exceeding the 2000-event cap fails closed.
    const controller = new AbortController();
    controller.abort(new DOMException('Aborted', 'AbortError'));
    await expect(call(
      'calendar_find_free_slots',
      { startDateTime: '2026-07-10T00:00:00+02:00', endDateTime: '2026-07-10T01:30:00+02:00', durationMinutes: 30 },
      danMessage,
      undefined,
      controller.signal,
    )).rejects.toMatchObject({ name: 'AbortError' });

    files.clear();
    files.set('a', hold('a', 'DTSTART:20260710T000000Z\nDTEND:20260710T000100Z\nRRULE:FREQ=MINUTELY;COUNT=1500'));
    files.set('b', hold('b', 'DTSTART:20260710T000000Z\nDTEND:20260710T000100Z\nRRULE:FREQ=MINUTELY;COUNT=600'));
    expect(await call('calendar_find_free_slots', {
      startDateTime: '2026-07-10T00:00:00+02:00', endDateTime: '2026-07-11T04:00:00+02:00', durationMinutes: 30,
    })).toMatchObject({
      outcome: 'error',
      result: { error: 'Personal calendar coverage is incomplete. Check Google Calendar and connected calendars again later.' },
    });
  });

  it('resolves ambiguous DST fall-back TZID starts to first occurrence across hour and non-hour zones while preserving explicit UTC and write safety', async ({ onTestFinished }) => {
    // Default localDateTimeUtc behavior stays intact; opt-in disambiguation handles 1h, 30m and 45m zones.
    expect(localDateTimeUtc('2026-10-25T02:00:00', 'Europe/Copenhagen')?.toISOString()).toBe('2026-10-25T01:00:00.000Z');
    expect(localDateTimeUtc('2026-10-25T02:00:00', 'Europe/Copenhagen', { disambiguation: 'earlier' })?.toISOString()).toBe('2026-10-25T00:00:00.000Z');
    expect(localDateTimeUtc('2026-10-25T03:00:00', 'Europe/Copenhagen', { disambiguation: 'earlier' })?.toISOString()).toBe('2026-10-25T02:00:00.000Z');
    expect(localDateTimeUtc('2026-04-05T01:30:00', 'Australia/Lord_Howe')?.toISOString()).toBe('2026-04-04T15:00:00.000Z');
    expect(localDateTimeUtc('2026-04-05T01:30:00', 'Australia/Lord_Howe', { disambiguation: 'earlier' })?.toISOString()).toBe('2026-04-04T14:30:00.000Z');
    expect(localDateTimeUtc('2026-04-05T02:00:00', 'Australia/Lord_Howe', { disambiguation: 'earlier' })?.toISOString()).toBe('2026-04-04T15:30:00.000Z');
    expect(localDateTimeUtc('2026-04-05T02:45:00', 'Pacific/Chatham', { disambiguation: 'earlier' })?.toISOString()).toBe('2026-04-04T13:00:00.000Z');

    const { app, files, state, calendars, get, iCloud } = fixture();
    onTestFinished(() => app.close());
    const [, family] = await calendars();
    const { call } = tools({ events: [], calendarProviders: [iCloud] });

    // Copenhagen 2026-10-25 02:00-03:00 TZID event is busy across BOTH 02:00-03:00 hours (00:00Z-02:00Z).
    files.clear();
    files.set('fallback', hold('fallback', 'DTSTART;TZID=Europe/Copenhagen:20261025T020000\nDTEND;TZID=Europe/Copenhagen:20261025T030000'));
    expect(await call('calendar_find_free_slots', {
      startDateTime: '2026-10-25T01:00:00+02:00', endDateTime: '2026-10-25T04:00:00+01:00', durationMinutes: 30,
    })).toMatchObject({
      outcome: 'ok',
      result: { truncated: false, slots: [
        { start: '2026-10-24T23:00:00.000Z', end: '2026-10-25T00:00:00.000Z' },
        { start: '2026-10-25T02:00:00.000Z', end: '2026-10-25T03:00:00.000Z' },
      ] },
    });
    expect(await call('calendar_find_free_slots', {
      startDateTime: '2026-10-25T00:00:00Z', endDateTime: '2026-10-25T01:00:00Z', durationMinutes: 30,
    })).toMatchObject({ outcome: 'ok', result: { truncated: false, slots: [] } });
    expect(await call('calendar_find_free_slots', {
      startDateTime: '2026-10-25T01:00:00Z', endDateTime: '2026-10-25T02:00:00Z', durationMinutes: 30,
    })).toMatchObject({ outcome: 'ok', result: { truncated: false, slots: [] } });

    // Write safety at events.ts:154 rejects writing either ambiguous instant, while non-time edits preserve DTSTART.
    const page = await get(base + '?from=2026-10-24T22:00:00Z&to=2026-10-25T04:00:00Z&calendarIds=' + family.id);
    const row = page.events.find((item: Json) => item.subject === 'fallback');
    expect(row).toMatchObject({ start: '2026-10-25T00:00:00.000Z', end: '2026-10-25T02:00:00.000Z' });
    const eventUrl = base + '/' + row.id;
    const keepEdit = await app.inject({
      method: 'PATCH', url: eventUrl, headers: { ...owner, 'if-match': row.etag },
      payload: { calendarId: family.id, subject: 'fallback', start: row.start, end: row.end, allDay: false, description: 'Notes' },
    });
    expect(keepEdit.statusCode).toBe(204);
    expect(files.get('fallback')).toContain('DTSTART;TZID=Europe/Copenhagen:20261025T020000');

    files.set('unambig', hold('unambig', 'DTSTART;TZID=Europe/Copenhagen:20261025T030000\nDTEND;TZID=Europe/Copenhagen:20261025T040000'));
    const uPage = await get(base + '?from=2026-10-24T22:00:00Z&to=2026-10-25T04:00:00Z&calendarIds=' + family.id);
    const uRow = uPage.events.find((item: Json) => item.subject === 'unambig');
    for (const ambiguousStart of ['2026-10-25T00:00:00Z', '2026-10-25T01:00:00Z']) {
      const res = await app.inject({
        method: 'PATCH', url: base + '/' + uRow.id, headers: { ...owner, 'if-match': uRow.etag },
        payload: { calendarId: family.id, subject: 'unambig', start: ambiguousStart, end: '2026-10-25T02:00:00Z', allDay: false },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'Choose an unambiguous local time.' });
    }

    // Explicit UTC event is preserved verbatim (first hour 00:00Z-01:00Z stays free).
    files.clear();
    files.set('utc-only', hold('utc-only', 'DTSTART:20261025T010000Z\nDTEND:20261025T020000Z'));
    expect(await call('calendar_find_free_slots', {
      startDateTime: '2026-10-25T00:00:00Z', endDateTime: '2026-10-25T02:00:00Z', durationMinutes: 30,
    })).toMatchObject({
      outcome: 'ok',
      result: { truncated: false, slots: [{ start: '2026-10-25T00:00:00.000Z', end: '2026-10-25T01:00:00.000Z' }] },
    });

    // Non-hour 30-minute DST fall-back (Australia/Lord_Howe 2026-04-05 01:30-02:00 -> busy 14:30Z-15:30Z).
    files.clear();
    files.set('lord-howe', hold('lord-howe', 'DTSTART;TZID=Australia/Lord_Howe:20260405T013000\nDTEND;TZID=Australia/Lord_Howe:20260405T020000'));
    state.stored = pair;
    expect(await call('calendar_find_free_slots', {
      startDateTime: '2026-04-04T14:00:00Z', endDateTime: '2026-04-04T16:00:00Z', durationMinutes: 30,
    })).toMatchObject({
      outcome: 'ok',
      result: { truncated: false, slots: [
        { start: '2026-04-04T14:00:00.000Z', end: '2026-04-04T14:30:00.000Z' },
        { start: '2026-04-04T15:30:00.000Z', end: '2026-04-04T16:00:00.000Z' },
      ] },
    });
  });

  // Mondays 17:00 Copenhagen across the 29 March clock change, with one removed and one changed date.
  const at = (name: string, local: string) => `${name};TZID=Europe/Copenhagen:${local}`;
  const swim = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Apple Inc.//iOS 18.0//EN', 'CALSCALE:GREGORIAN',
    'BEGIN:VTIMEZONE', 'TZID:Europe/Copenhagen',
    'BEGIN:DAYLIGHT', 'DTSTART:19810329T020000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0200',
    'END:DAYLIGHT', 'BEGIN:STANDARD', 'DTSTART:19961027T030000', 'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU', 'TZOFFSETFROM:+0200',
    'TZOFFSETTO:+0100', 'END:STANDARD', 'END:VTIMEZONE',
    'BEGIN:VEVENT', 'UID:swim', 'DTSTAMP:20260101T000000Z', at('DTSTART', '20260316T170000'), at('DTEND', '20260316T180000'),
    'RRULE:FREQ=WEEKLY;UNTIL=20260420T150000Z', at('EXDATE', '20260323T170000'), 'SUMMARY:Swim', 'LOCATION:Hall',
    'DESCRIPTION:Show the club card at the ', ' front desk', 'X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:swim', 'DTSTAMP:20260101T000000Z', at('RECURRENCE-ID', '20260413T170000'),
    at('DTSTART', '20260413T180000'), at('DTEND', '20260413T190000'), 'SUMMARY:Swim late', 'LOCATION:Hall', 'END:VEVENT',
    'END:VCALENDAR', '',
  ].join('\r\n');
  const swimDates = ['03-16T16:00 Swim', '03-30T15:00 Swim', '04-06T15:00 Swim', '04-13T16:00 Swim late', '04-20T15:00 Swim'];

  async function open({ app, get, calendars, files }: ReturnType<typeof fixture>) {
    const [, family] = await calendars();
    const list = async (): Promise<Json[]> =>
      (await get(base + '?from=2026-03-14T00:00:00Z&to=2026-04-25T00:00:00Z&calendarIds=' + family.id)).events
        .filter((item: Json) => !['daily', 'holiday'].includes(item.subject as string));
    const detail = (id: string) => get(base + '/' + id + '?calendarId=' + family.id);
    // What an editor does: read the event, change fields, send it back with its ETag. Calling it again is a retry.
    const prepare = async (id: string, changes: Json = {}) => {
      const { event } = await detail(id);
      const payload = { calendarId: family.id, subject: event.subject, start: event.start, end: event.end, allDay: event.allDay, ...changes };
      return (tag: string = event.etag) =>
        app.inject({ method: 'PATCH', url: base + '/' + id, headers: { ...owner, 'if-match': tag }, payload });
    };
    return {
      family, list, detail, prepare,
      save: async (id: string, changes: Json = {}) => (await prepare(id, changes))(),
      row: async (start: string) => (await list()).find((item) => item.start === start) as Record<string, string>,
      dates: async () => (await list()).map((item) => `${(item.start as string).slice(5, 16)} ${String(item.subject)}`),
      added: () => [...files.keys()].filter((name) => !['daily', 'holiday', 'swim', 'trip'].includes(name)),
    };
  }

  it('edits one date of an Apple series and leaves every other date and property as it was', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const others = [fx.files.get('daily'), fx.files.get('holiday')];
    const { dates, row, save, added } = await open(fx);
    expect(await dates()).toEqual(swimDates);
    const target = await row('2026-03-30T15:00:00.000Z');
    expect((await save(target.id!, { recurrence: ['RRULE:FREQ=DAILY'] })).statusCode).toBe(400);
    expect((await save(target.id!, { subject: 'Swim with Sam', start: '2026-03-30T16:00:00Z', end: '2026-03-30T17:00:00Z' })).statusCode).toBe(204);
    expect(await dates()).toEqual(swimDates.with(1, '03-30T16:00 Swim with Sam'));
    // Apple Calendar sees the original bytes plus one changed date.
    const text = fx.files.get('swim')!;
    const block = /BEGIN:VEVENT\r\n(?:(?!BEGIN:VEVENT)[\s\S])*?RECURRENCE-ID;TZID=Europe\/Copenhagen:20260330T170000[\s\S]*?END:VEVENT\r\n/u
      .exec(text)![0];
    expect(text.replace(block, '')).toBe(swim);
    expect(block).toContain('DTSTART;TZID=Europe/Copenhagen:20260330T180000');
    expect(block).toContain('X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC');
    expect(block).not.toMatch(/RRULE|EXDATE/u);

    const changed = await row('2026-04-13T16:00:00.000Z');
    expect((await save(changed.id!, { location: 'Pool' })).statusCode).toBe(204);
    expect((await row('2026-04-13T16:00:00.000Z')).location).toBe('Pool');
    expect(fx.files.get('swim')!.match(/LOCATION:Hall/gu)).toHaveLength(2);
    expect([fx.files.get('daily'), fx.files.get('holiday')]).toEqual(others);
    expect(added()).toEqual([]);
    expect(fx.writes).toEqual(['PUT', 'PUT']);
    expect(writes(fx.google.calls)).toEqual([]);
  });

  it('splits at this and following across the clock change, keeping removed and changed dates', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const { dates, row, detail, prepare, save, added, family } = await open(fx);
    const target = await row('2026-04-06T15:00:00.000Z');
    const send = await prepare(target.id!, { scope: 'following', subject: 'Swim club', start: '2026-04-06T14:00:00Z', end: '2026-04-06T15:00:00Z' });
    const first = await send();
    expect(first.statusCode, first.body).toBe(204);
    expect(await dates()).toEqual([
      '03-16T16:00 Swim', '03-30T15:00 Swim', '04-06T14:00 Swim club', '04-13T16:00 Swim late', '04-20T14:00 Swim club',
    ]);
    const old = fx.files.get('swim')!;
    expect(old).toContain('RRULE:FREQ=WEEKLY;UNTIL=20260406T145959Z');
    expect(old).toContain('EXDATE;TZID=Europe/Copenhagen:20260323T170000');
    expect(old).not.toContain('RECURRENCE-ID');
    expect(added()).toHaveLength(1);
    const next = fx.files.get(added()[0]!)!;
    expect(next).toContain(`UID:${added()[0]}`);
    expect(next).toContain('BEGIN:VTIMEZONE');
    expect(next).toContain('DTSTART;TZID=Europe/Copenhagen:20260406T160000');
    expect(next).toContain('RRULE:FREQ=WEEKLY;UNTIL=20260420T140000Z');
    expect(next).toContain('RECURRENCE-ID;TZID=Europe/Copenhagen:20260413T160000');
    expect(next).toContain('DTSTART;TZID=Europe/Copenhagen:20260413T180000');

    // Both halves still match this exact edit, so the stale retry is confirmed without another write.
    expect((await send()).statusCode).toBe(204);
    expect(fx.writes).toEqual(['PUT', 'PUT']);
    expect(added()).toHaveLength(1);
    expect((await fx.app.inject({ method: 'GET', headers: owner, url: base + '/' + target.id + '?calendarId=' + family.id })).statusCode).toBe(404);
    const moved = await row('2026-04-20T14:00:00.000Z');
    expect(moved).toMatchObject({ editScopes: ['this', 'following', 'series'], recurringEventId: expect.stringContaining(added()[0]!) });
    expect((await detail(moved.recurringEventId!)).event.start).toBe('2026-04-06T14:00:00.000Z');
    expect((await save(moved.id!, { subject: 'Swim final' })).statusCode).toBe(204);
    expect((await dates()).at(-1)).toBe('04-20T14:00 Swim final');
  });

  it('moves the whole series with its removed and changed dates and keeps local time across the clock change', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const { dates, row, detail, save, added } = await open(fx);
    const master = (await row('2026-04-06T15:00:00.000Z')).recurringEventId!;
    const { event } = await detail(master);
    expect(event).toMatchObject({
      start: '2026-03-16T16:00:00.000Z', editScopes: ['series'], canDelete: false, recurrence: ['RRULE:FREQ=WEEKLY;UNTIL=20260420T150000Z'],
    });
    // Another weekday would silently drop the removed and changed dates.
    expect((await save(master, { start: '2026-03-17T16:00:00Z', end: '2026-03-17T17:00:00Z' })).statusCode).toBe(400);
    expect(fx.writes).toEqual([]);
    expect((await save(master, {
      start: '2026-03-16T17:00:00Z', end: '2026-03-16T18:00:00Z', location: 'Pool', recurrence: event.recurrence,
    })).statusCode).toBe(204);
    expect(await dates()).toEqual([
      '03-16T17:00 Swim', '03-30T16:00 Swim', '04-06T16:00 Swim', '04-13T16:00 Swim late', '04-20T16:00 Swim',
    ]);
    expect((await row('2026-04-13T16:00:00.000Z')).location).toBe('Pool');
    expect(fx.files.get('swim')).toContain('EXDATE;TZID=Europe/Copenhagen:20260323T180000');
    expect(fx.files.get('swim')).toContain('RECURRENCE-ID;TZID=Europe/Copenhagen:20260413T180000');
    expect(added()).toEqual([]);
    expect(fx.writes).toEqual(['PUT']);
  });

  it('applies all three scopes to an all-day series with exclusive end dates', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('trip', hold('Trip', 'DTSTART;VALUE=DATE:20260317\nDTEND;VALUE=DATE:20260319\nRRULE:FREQ=WEEKLY;COUNT=4'));
    const { row, list, save, added } = await open(fx);
    const spans = async () => (await list()).map((item) => `${String(item.start).slice(5)} ${String(item.end).slice(5)} ${String(item.subject)}`);
    expect((await save((await row('2026-03-24')).id!, { start: '2026-03-25', end: '2026-03-27' })).statusCode).toBe(204);
    expect((await save((await row('2026-03-31')).id!, { scope: 'following', subject: 'Camp', end: '2026-04-03' })).statusCode).toBe(204);
    expect(await spans()).toEqual(['03-17 03-19 Trip', '03-25 03-27 Trip', '03-31 04-03 Camp', '04-07 04-10 Camp']);
    expect(fx.files.get('trip')).toContain('RRULE:FREQ=WEEKLY;UNTIL=20260330');
    expect(fx.files.get(added()[0]!)).toContain('RRULE:FREQ=WEEKLY;COUNT=2');
    expect((await save((await row('2026-03-31')).recurringEventId!, { subject: 'Summer camp' })).statusCode).toBe(204);
    expect(await spans()).toEqual(['03-17 03-19 Trip', '03-25 03-27 Trip', '03-31 04-03 Summer camp', '04-07 04-10 Summer camp']);
  });

  it('refuses a stale series revision in every scope without writing', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const { row, prepare } = await open(fx);
    const target = await row('2026-04-06T15:00:00.000Z');
    const pending = [
      await prepare(target.id!, { subject: 'Stale' }),
      await prepare(target.id!, { subject: 'Stale', scope: 'following' }),
      await prepare(target.recurringEventId!, { subject: 'Stale' }),
    ];
    const elsewhere = swim.replace('LOCATION:Hall', 'LOCATION:Annex');
    fx.change('swim', elsewhere);
    for (const send of pending) expect((await send()).statusCode).toBe(409);
    expect(fx.writes).toEqual([]);
    expect(fx.files.get('swim')).toBe(elsewhere);
  });

  it('keeps every date after a lost reply, even if another device edits the shortened resource', async ({ onTestFinished }) => {
    for (const field of ['LOCATION:Annex', 'URL:https://example.invalid/updated']) {
      const fx = fixture();
      onTestFinished(() => fx.app.close());
      fx.files.set('swim', swim);
      const page = await open(fx);
      const target = await page.row('2026-04-06T15:00:00.000Z');
      const send = await page.prepare(target.id!, { scope: 'following', subject: 'Swim club' });
      let lost = false;
      fx.state.fault = (method, name) => {
        if (name !== 'swim') return;
        if (method === 'PUT') { lost = true; return 'lost'; }
        if (lost && method === 'GET') {
          lost = false;
          fx.change(name, fx.files.get(name)!.replace('LOCATION:Hall', field));
        }
      };
      expect((await send()).json()).toMatchObject({ code: 'series_partly_changed' });
      expect(fx.files.get('swim')).toContain(field);
      expect(await page.dates()).toEqual(swimDates.with(2, '04-06T15:00 Swim club').with(4, '04-20T15:00 Swim club'));
      expect((await send()).statusCode).toBe(409);
      expect(fx.writes).toEqual(['PUT', 'PUT']);
    }
  });

  it('counts earlier dates only once when an interval edit carries the current master count', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', hold('Swim', 'DTSTART:20260316T150000Z\nDTEND:20260316T160000Z\nRRULE:FREQ=WEEKLY;COUNT=8'));
    const page = await open(fx);
    const date = await page.row('2026-03-30T15:00:00.000Z');
    const result = await page.save(date.id!, { scope: 'following', recurrence: ['RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=8'] });
    expect(result.statusCode).toBe(204);
    expect(fx.files.get(page.added()[0]!)).toContain('RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=6');
    const range = await fx.worker().range(page.family.id, {
      from: new Date('2026-03-15'), to: new Date('2026-07-01'), seriesCapable: true,
    });
    expect(range.events.filter(item => item.subject === 'Swim')).toHaveLength(8);
  });

  it.each(['date', 'series'])('refuses an ordinary %s edit while the replacement create is in flight', async (kind) => {
    const fx = fixture();
    try {
      fx.files.set('swim', swim);
      const page = await open(fx);
      const date = await page.row('2026-04-06T15:00:00.000Z');
      const split = await page.prepare(date.id!, { scope: 'following', subject: 'Club' });
      const edit = await page.prepare(kind === 'date' ? date.id! : date.recurringEventId!, { location: 'Pool' });
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      fx.state.beforeCreate = () => { reached.resolve(); return release.promise; };
      const saving = split().then(result => result.statusCode);
      await reached.promise;
      const competing = await edit().finally(() => release.resolve());
      const status = await saving;
      expect(competing.statusCode).toBe(409);
      expect(status).toBe(204);
      expect(await page.list()).toHaveLength(5);
      expect(fx.writes).toEqual(['PUT', 'PUT']);
    } finally { await fx.app.close(); }
  });

  it('lets an earlier ordinary edit finish and rejects a reordered stale split without creating a copy', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const page = await open(fx);
    const date = await page.row('2026-04-06T15:00:00.000Z');
    const split = await page.prepare(date.id!, { scope: 'following', subject: 'Club' });
    const edit = await page.prepare(date.id!, { location: 'Pool' });
    const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    fx.state.beforeUpdate = () => { reached.resolve(); return release.promise; };
    const saving = edit().then(result => result.statusCode);
    await reached.promise;
    const competing = await split().finally(() => release.resolve());
    expect(await saving).toBe(204);
    expect(competing.statusCode).toBe(409);
    expect((await split()).statusCode).toBe(409);
    expect(page.added()).toHaveLength(0);
    expect(fx.files.get('swim')).toContain('LOCATION:Pool');
    expect(fx.writes).toEqual(['PUT']);
  });

  it.for(['disconnect', 'timeout', 'server error'])(
    'keeps a delayed replacement fenced until provider confirmation after %s', async (failure, { onTestFinished }) => {
      const fx = fixture();
      onTestFinished(() => fx.app.close());
      fx.files.set('swim', swim);
      const page = await open(fx);
      const date = await page.row('2026-04-06T15:00:00.000Z');
      const payload = { calendarId: page.family.id, subject: 'Club', allDay: false, start: date.start!, end: date.end!, scope: 'following' as const };
      const headers = { ...owner, 'if-match': date.etag! };
      const url = base + '/' + date.id;
      const send = () => fx.app.inject({ method: 'PATCH', url, headers, payload });
      const late: Array<() => void> = [];
      fx.state.beforeCreate = async (text, name) => {
        late.push(() => fx.change(name, text));
        if (failure === 'server error') return new Response(null, { status: 500 });
        if (failure === 'timeout') throw new DOMException('timeout', 'TimeoutError');
        throw Error('connection reset after dispatch');
      };
      const first = await send();
      expect(first.statusCode).toBe(503);
      expect(first.json().keepOriginalToken).toBeUndefined();
      fx.state.elapsed += 86400000;
      const retry = await send();
      const resolution = await fx.app.inject({ method: 'POST', url: url + '/keep-original',
        headers: { ...headers, 'x-jarvis-recovery': retry.json().keepOriginalToken ?? '0'.repeat(32) }, payload });
      expect.soft(resolution.statusCode).toBe(409);
      expect.soft(retry.json().keepOriginalToken).toBeUndefined();
      expect.soft(retry.json().code).toBe('series_partly_changed');
      expect.soft(late).toHaveLength(1);
      expect.soft((await page.save(date.id!, { location: 'Pool' })).statusCode).toBe(409);
      expect(fx.files.get('swim')).toBe(swim);
      late[0]!();
      expect(await page.list()).toHaveLength(8);
      await fx.worker().write(page.family.id, date.id!, payload, date.etag, true, true);
      expect((await send()).statusCode).toBe(204);
      expect(await page.list()).toHaveLength(5);
      expect(fx.writes).toEqual(['PUT']);
      expect(page.added()).toHaveLength(1);
    });

  it('checks the fence after persisting dispatch and before sending the replacement', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const page = await open(fx);
    const date = await page.row('2026-04-06T15:00:00.000Z');
    const send = await page.prepare(date.id!, { scope: 'following', subject: 'Club' });
    const pause = Promise.withResolvers<void>(), wake = Promise.withResolvers<void>();
    fx.state.afterReservation = async phase => {
      if (phase !== 'dispatched') return;
      fx.state.afterReservation = undefined;
      pause.resolve();
      await wake.promise;
    };
    const pending = send().then(response => response.statusCode);
    await pause.promise;
    try {
      fx.state.elapsed += 86400000;
      const retry = await send();
      expect(retry.statusCode).toBe(503);
      expect(retry.json()).not.toHaveProperty('keepOriginalToken');
      expect(retry.json().error).toContain('Apple Calendar');
    } finally { wake.resolve(); }
    expect(await pending).toBe(409);
    expect(fx.writes).toEqual([]);
    expect((await page.save(date.id!, { location: 'Pool' })).statusCode).toBe(409);
  });

  it('rejects a stale retry paused before CAS and remembers the owner choice across restarts', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const page = await open(fx);
    const date = await page.row('2026-04-06T15:00:00.000Z');
    const payload = { calendarId: page.family.id, subject: 'Club', allDay: false, start: date.start!, end: date.end!, scope: 'following' as const };
    const attempt = () => fx.worker().write(page.family.id, date.id!, payload, date.etag, true, true);
    const headers = { ...owner, 'if-match': date.etag! };
    const url = base + '/' + date.id;
    const send = () => fx.app.inject({ method: 'PATCH', url, headers, payload });
    const pause = Promise.withResolvers<void>(), wake = Promise.withResolvers<void>();
    fx.state.afterReservation = () => { fx.state.afterReservation = undefined; pause.resolve(); return wake.promise; };
    const original = attempt().catch((error: unknown) => error);
    await pause.promise;
    fx.state.elapsed += 86400000;
    const token = (await send()).json().keepOriginalToken;
    expect(token).toBeTruthy();
    const seen = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    fx.state.beforeCompare = async () => { fx.state.beforeCompare = undefined; seen.resolve(); await release.promise; };
    const stale = attempt().catch((error: unknown) => error);
    await seen.promise;
    try {
      const kept = await fx.app.inject({ method: 'POST', url: url + '/keep-original',
        headers: { ...headers, 'x-jarvis-recovery': token }, payload });
      expect(kept.json()).toEqual({ resolution: 'original_kept' });
    } finally { release.resolve(); wake.resolve(); }
    expect(await original).toMatchObject({ status: 409 });
    expect.soft(await stale).toMatchObject({ status: 409 });
    expect.soft(fx.writes).toEqual([]);
    fx.state.elapsed += 86400000;
    await expect(attempt()).rejects.toMatchObject({ status: 409 });
    expect((await send()).statusCode).toBe(409);
    expect(fx.writes).toEqual([]);
    expect(await page.dates()).toEqual(swimDates);
    expect((await page.save(date.id!, { ...payload, subject: 'New plan' })).statusCode).toBe(204);
    expect(await page.list()).toHaveLength(5);
    expect(fx.writes).toEqual(['PUT', 'PUT']);
  });

  it('fences a worker suspended after reservation and lets the owner keep the unchanged original after a day', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const page = await open(fx);
    const date = await page.row('2026-04-06T15:00:00.000Z');
    const payload = { calendarId: page.family.id, subject: 'Club', allDay: false, start: date.start!, end: date.end!, scope: 'following' };
    const headers = { ...owner, 'if-match': date.etag! };
    const url = base + '/' + date.id;
    const send = () => fx.app.inject({ method: 'PATCH', url, headers, payload });
    const keep = (token: string, version = date.etag!) => fx.app.inject({
      method: 'POST', url: url + '/keep-original', headers: { ...headers, 'if-match': version, 'x-jarvis-recovery': token }, payload,
    });
    const paused = Promise.withResolvers<void>(), wake = Promise.withResolvers<void>();
    fx.state.afterReservation = () => { fx.state.afterReservation = undefined; paused.resolve(); return wake.promise; };
    const stalled = fx.worker().write(page.family.id, date.id!, { ...payload, scope: 'following' }, date.etag, true, true)
      .catch((error: unknown) => error);
    await paused.promise;
    try {
      expect((await send()).statusCode).toBe(409);
      fx.state.elapsed += 86400000;
      const missing = await send();
      expect(missing.statusCode).toBe(503);
      expect(missing.json().code).toBe('series_partly_changed');
      const token = missing.json().keepOriginalToken;
      expect(token).toBeTruthy();
      expect((await page.save(date.id!, { location: 'Pool' })).statusCode).toBe(409);
      expect((await keep(token, '"wrong"')).statusCode).toBe(409);
      expect((await keep('0'.repeat(32))).statusCode).toBe(409);
      expect(fx.writes).toEqual([]);
      const other = await page.detail('icloud_' + page.family.id.slice(7) + '__holiday');
      await fx.worker().write(page.family.id, other.event.id, {
        subject: 'Unrelated', start: other.event.start, end: other.event.end, allDay: true,
      }, other.event.etag, false, true);
      expect(fx.writes).toEqual(['PUT']);
      expect((await keep(token)).json()).toEqual({ resolution: 'original_kept' });
      expect((await keep(token)).statusCode).toBe(409);
      expect(fx.files.get('swim')).toBe(swim);
      expect(page.added()).toHaveLength(0);
    } finally { wake.resolve(); }
    expect(await stalled).toMatchObject({ status: 409 });
    expect(fx.writes).toEqual(['PUT']);
    expect((await page.save(date.id!, { location: 'Pool' })).statusCode).toBe(204);
    expect((await page.dates()).filter(date => date.includes('Swim'))).toHaveLength(5);
    expect(page.added()).toHaveLength(0);
  });

  it('does not let an empty-to-empty CAS race resurrect an edit even after unrelated work', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const page = await open(fx);
    const date = await page.row('2026-04-06T15:00:00.000Z');
    const payload = { calendarId: page.family.id, subject: 'Club', allDay: false, start: date.start!, end: date.end!, scope: 'following' as const };
    const headers = { ...owner, 'if-match': date.etag! };
    const url = base + '/' + date.id;
    const send = () => fx.app.inject({ method: 'PATCH', url, headers, payload });
    const pause = Promise.withResolvers<void>(), wake = Promise.withResolvers<void>();
    fx.state.beforeCompare = async () => { fx.state.beforeCompare = undefined; pause.resolve(); await wake.promise; };
    const stale = fx.worker().write(page.family.id, date.id!, payload, date.etag, true, true).catch((error: unknown) => error);
    await pause.promise;
    try {
      fx.state.afterReservation = async () => { fx.state.afterReservation = undefined; throw Error('SQL reply lost before dispatch'); };
      expect((await send()).statusCode).toBe(503);
      const token = (await send()).json().keepOriginalToken;
      expect(token).toBeTruthy();
      const kept = await fx.app.inject({ method: 'POST', url: url + '/keep-original',
        headers: { ...headers, 'x-jarvis-recovery': token }, payload });
      expect(kept.statusCode).toBe(200);
      const other = 'icloud_' + page.family.id.slice(7) + '__holiday';
      expect((await page.save(other, { subject: 'Day off' })).statusCode).toBe(204);
    } finally { wake.resolve(); }
    expect(await stale).toMatchObject({ status: 409 });
    expect((await send()).statusCode).toBe(409);
    expect(fx.writes).toEqual(['PUT']);
    expect(fx.files.get('swim')).toBe(swim);
    // The owner can submit the same fields against a later original revision.
    fx.change('swim', swim.replace('LOCATION:Hall', 'LOCATION:Annex'));
    expect((await page.save(date.id!, payload)).statusCode).toBe(204);
    expect(fx.writes).toEqual(['PUT', 'PUT', 'PUT']);
  });

  it('never offers recovery after a dispatched split loses its verified replacement', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const page = await open(fx);
    const date = await page.row('2026-04-06T15:00:00.000Z');
    const send = await page.prepare(date.id!, { scope: 'following', subject: 'Club' });
    fx.state.fault = (method, name) => method === 'PUT' && name === 'swim' ? 'refused' : undefined;
    expect((await send()).statusCode).toBe(503);
    fx.state.fault = undefined;
    const copy = page.added()[0]!;
    const saved = fx.files.get(copy)!;
    fx.files.delete(copy);
    fx.state.elapsed += 86400000;
    const missing = await send();
    expect(missing.json().code).toBe('series_partly_changed');
    expect(missing.json()).not.toHaveProperty('keepOriginalToken');
    expect((await page.save(date.id!, { location: 'Pool' })).statusCode).toBe(409);
    expect(fx.writes).toEqual(['PUT']);
    fx.change(copy, saved);
    expect((await send()).statusCode).toBe(204);
    expect(await page.list()).toHaveLength(5);
    expect(fx.writes).toEqual(['PUT', 'PUT']);
  });

  it('rejects a legacy recovery token when dispatch was never recorded', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const page = await open(fx);
    const date = await page.row('2026-04-06T15:00:00.000Z');
    const payload = { calendarId: page.family.id, subject: 'Club', allDay: false, start: date.start!, end: date.end!, scope: 'following' };
    const headers = { ...owner, 'if-match': date.etag! };
    const url = base + '/' + date.id;
    const send = () => fx.app.inject({ method: 'PATCH', url, headers, payload });
    fx.state.afterReservation = async () => { fx.state.afterReservation = undefined; throw Error('interrupted'); };
    expect((await send()).statusCode).toBe(503);
    fx.state.legacyClaim = true;
    const token = (await send()).json().keepOriginalToken;
    expect(token).toBeTruthy();
    fx.state.legacyClaim = false;
    const keep = await fx.app.inject({ method: 'POST', url: url + '/keep-original',
      headers: { ...headers, 'x-jarvis-recovery': token }, payload });
    expect(keep.statusCode).toBe(409);
    expect((await send()).json()).not.toHaveProperty('keepOriginalToken');
    expect((await page.save(date.id!, { location: 'Pool' })).statusCode).toBe(409);
    expect(fx.writes).toEqual([]);
  });

  it.for([401, 403])('preserves an explicit CalDAV authorization refusal (%i)', async (status, { onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const page = await open(fx);
    const date = await page.row('2026-04-06T15:00:00.000Z');
    const send = await page.prepare(date.id!, { scope: 'following', subject: 'Club' });
    fx.state.beforeCreate = async () => new Response(null, { status });
    const denied = await send();
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).not.toHaveProperty('keepOriginalToken');
    expect(fx.writes).toEqual([]);
    fx.state.beforeCreate = undefined;
    fx.state.elapsed += 86400000;
    expect((await send()).statusCode).toBe(204);
    expect(await page.list()).toHaveLength(5);
  });

  it.for(['unchanged', 'original changed', 'replacement reappeared', 'unreadable'])(
    'rechecks both resources before resolving a pre-dispatch interruption (%s)', async (scenario, { onTestFinished }) => {
      const fx = fixture();
      onTestFinished(() => fx.app.close());
      fx.files.set('swim', swim);
      const page = await open(fx);
      // Start from an explicitly saved revision. Keeping the original must
      // retain that prior edit, even if a different client races resolution.
      const earlier = await page.row('2026-03-30T15:00:00.000Z');
      expect((await page.save(earlier.id!, { location: 'Pool' })).statusCode).toBe(204);
      const date = await page.row('2026-04-06T15:00:00.000Z');
      const payload = { calendarId: page.family.id, subject: 'Club', allDay: false, start: date.start!, end: date.end!, scope: 'following' };
      const headers = { ...owner, 'if-match': date.etag! };
      const url = base + '/' + date.id;
      const send = () => fx.app.inject({ method: 'PATCH', url, headers, payload });
      let copy = '';
      fx.state.fault = (method, name) => { if (method === 'GET' && name !== 'swim') copy = name; };
      fx.state.afterReservation = async () => { fx.state.afterReservation = undefined; throw Error('interrupted before dispatch'); };
      expect((await send()).statusCode).toBe(503);
      expect(copy).toBeTruthy();
      fx.state.fault = undefined;
      const saved = swim.replace('SUMMARY:Swim', 'SUMMARY:External');
      fx.state.elapsed += 86400000;
      const missing = await send();
      const token = missing.json().keepOriginalToken;
      expect(token).toMatch(/^[a-f0-9]{32}$/u);
      const resolve = (body = payload, series = '1') => fx.app.inject({
        method: 'POST', url: url + '/keep-original',
        headers: { ...headers, 'x-jarvis-recovery': token, 'x-jarvis-icloud-series': series }, payload: body,
      });
      expect((await resolve(payload, '0')).statusCode).toBe(400);
      expect((await resolve({ ...payload, subject: 'Other' })).statusCode).toBe(409);
      if (scenario === 'original changed') fx.change('swim', swim.replace('LOCATION:Hall', 'LOCATION:Annex'));
      if (scenario === 'replacement reappeared') fx.change(copy, saved);
      if (scenario === 'unreadable') fx.state.fault = (method, name) => method === 'GET' && name === copy ? 'refused' : undefined;
      const before = [...fx.files];
      const result = await resolve();
      expect(result.statusCode).toBe(scenario === 'unchanged' ? 200 : scenario === 'unreadable' ? 503 : 409);
      expect([...fx.files]).toEqual(before);
      expect(fx.writes).toEqual(['PUT']);
      fx.state.fault = undefined;
      const ordinary = await page.save(date.id!, { location: 'Pool' });
      expect(ordinary.statusCode).toBe(scenario === 'unchanged' ? 204 : 409);
    });

  it('protects a pending split against subsequent writes from a restarted worker', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const page = await open(fx);
    const date = await page.row('2026-04-06T15:00:00.000Z');
    const normal = { subject: 'Swim', allDay: false, start: date.start!, end: date.end! };
    const attempt = () => fx.worker().write(page.family.id, date.id!, { ...normal, scope: 'following', subject: 'Club' }, date.etag, true, true);
    let lost = false;
    fx.state.fault = method => {
      if (method === 'PUT') { lost = true; return 'lost'; }
      if (lost) return 'refused';
    };
    await expect(attempt()).rejects.toMatchObject({ status: 503 });
    fx.state.fault = undefined;
    fx.state.elapsed += 86400000;
    const edit = (id: string, version: string) => fx.worker().write(page.family.id, id, { ...normal, location: 'Pool' }, version, false, true);
    await expect(edit(date.id!, date.etag!)).rejects.toMatchObject({ status: 409 });
    const copy = (await page.list()).find(item => item.subject === 'Club') as Record<string, string>;
    await expect(edit(copy.id!, copy.etag!)).rejects.toMatchObject({ status: 409 });
    await attempt();
    expect(await page.list()).toHaveLength(5);
    await edit(copy.id!, copy.etag!);
    expect(fx.writes).toEqual(['PUT', 'PUT', 'PUT']);
  });

  it('verifies the replacement again after shortening and blocks another cut on an unresolved original', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', hold('Swim', 'DTSTART:20260316T150000Z\nDTEND:20260316T160000Z\nRRULE:FREQ=WEEKLY;COUNT=5'));
    const page = await open(fx);
    const date = await page.row('2026-03-30T15:00:00.000Z');
    const send = await page.prepare(date.id!, { scope: 'following', subject: 'Club' });
    fx.state.fault = (method, name) => {
      if (method === 'PUT' && name === 'swim') {
        const file = page.added()[0]!;
        fx.change(file, fx.files.get(file)!.replace('COUNT=3', 'COUNT=1'));
      }
    };
    expect((await send()).json()).toMatchObject({ code: 'series_partly_changed' });
    fx.state.fault = undefined;
    expect(await page.list()).toHaveLength(3);
    const earlier = await page.row('2026-03-23T15:00:00.000Z');
    expect((await page.save(earlier.id!, { scope: 'following', subject: 'Another' })).statusCode).toBe(409);
    expect((await send()).statusCode).toBe(409);
    expect(page.added()).toHaveLength(1);
    expect(fx.files.get(page.added()[0]!)).toContain('COUNT=1');
    expect(fx.writes).toEqual(['PUT', 'PUT']);
  });

  it.each([2, 3])('serializes competing workers when date index %i wins the replacement', async (winner) => {
    const fx = fixture();
    try {
      fx.files.set('swim', swim);
      const page = await open(fx);
      const rows = await page.list();
      const attempt = (index: number) => {
        const row = rows[index] as Record<string, string>;
        return fx.worker().write(page.family.id, row.id!, {
          subject: 'Change ' + index, start: row.start!, end: row.end!, allDay: false, scope: 'following',
        }, row.etag, true, true);
      };
      // Pause the winning worker before creation. Another worker must not create
      // a replacement while the same original is reserved.
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      fx.state.beforeCreate = async text => {
        if (text.includes('SUMMARY:Change ' + winner)) { arrived.resolve(); await release.promise; }
      };
      const loser = 5 - winner;
      const saving = attempt(winner);
      await arrived.promise;
      const failure = await attempt(loser).catch((error: unknown) => error).finally(() => release.resolve());
      await saving;
      expect(page.added()).toHaveLength(1);
      expect(failure).toMatchObject({ status: 409 });
      const writes = fx.writes.length;
      await attempt(winner);
      await expect(attempt(loser)).rejects.toMatchObject({ status: 409 });
      expect(fx.writes).toHaveLength(writes);
      expect(fx.writes).not.toContain('DELETE');
      expect((await page.list()).map(item => item.start)).toEqual(rows.map(item => item.start));
    } finally { await fx.app.close(); }
  });

  it('binds a split to its resource and revision even when two series have the same slots and ETag', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    fx.files.set('trip', swim.replaceAll('UID:swim', 'UID:trip'));
    const page = await open(fx);
    const matches = (await page.list()).filter(item => item.start === '2026-04-06T15:00:00.000Z');
    expect(matches).toHaveLength(2);
    const sends = await Promise.all(matches.map(row => page.prepare(String(row.id), { scope: 'following', subject: 'Club' })));
    for (const send of sends) expect((await send()).statusCode).toBe(204);
    expect(new Set(page.added()).size).toBe(2);
    for (const send of sends) {
      expect((await send()).statusCode).toBe(204);
      expect((await send('"other"')).statusCode).toBe(409);
    }
    // An earlier cut on the shortened original is a new revision with its own replacement.
    const earlier = await page.row('2026-03-30T15:00:00.000Z');
    expect((await page.save(earlier.id!, { scope: 'following', subject: 'Earlier' })).statusCode).toBe(204);
    expect(page.added()).toHaveLength(3);
    expect(await page.list()).toHaveLength(10);
    expect(fx.writes).toEqual(Array<string>(6).fill('PUT'));
  });

  it('resumes a normalized replacement after a lost create acknowledgement and a worker restart', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const page = await open(fx);
    const target = await page.row('2026-04-06T15:00:00.000Z');
    const later = await page.row('2026-04-20T15:00:00.000Z');
    const attempt = () => fx.worker().write(page.family.id, target.id!, {
      subject: 'Swim club', start: target.start!, end: target.end!, allDay: false, scope: 'following',
    }, target.etag, true, true);
    fx.state.normalize = text => text.replace(/^X-JARVIS-SPLIT:.*\r?\n/gmu, '')
      .replace(/^(SUMMARY:[^\r\n]+)\r\n(LOCATION:[^\r\n]+)/gmu, '$2\r\n$1');
    let lost = false;
    fx.state.fault = (method) => {
      if (method === 'PUT') { lost = true; return 'lost'; }
      if (lost) return 'refused';
    };
    await expect(attempt()).rejects.toMatchObject({ status: 503 });
    fx.state.fault = undefined;
    // The original still has its initial ETag. Another cut after a restart cannot
    // acquire a different replacement while the first acknowledgement is uncertain.
    await expect(fx.worker().write(page.family.id, later.id!, {
      subject: 'Another cut', start: later.start!, end: later.end!, allDay: false, scope: 'following',
    }, target.etag, true, true)).rejects.toMatchObject({ status: 409 });
    expect(page.added()).toHaveLength(1);
    expect(fx.files.get('swim')).toBe(swim);
    await attempt();
    await attempt();
    expect(await page.dates()).toEqual(swimDates.with(2, '04-06T15:00 Swim club').with(4, '04-20T15:00 Swim club'));
    expect(fx.writes).toEqual(['PUT', 'PUT']);
  });

  it.each(['first', 'second'])('recovers the %s lost PUT and failed verification on exact retry', async (step) => {
    const fx = fixture();
    try {
      fx.files.set('swim', swim);
      const page = await open(fx);
      const target = await page.row('2026-04-06T15:00:00.000Z');
      const send = await page.prepare(target.id!, { scope: 'following', subject: 'Swim club' });
      let lost = false;
      fx.state.fault = (method, name) => {
        if (lost && method === 'GET') return 'refused';
        if (method === 'PUT' && (name === 'swim') === (step === 'second')) { lost = true; return 'lost'; }
      };
      const result = await send();
      expect(result.statusCode).toBe(503);
      expect(result.json()).toMatchObject({ code: 'series_partly_changed' });
      fx.state.fault = undefined;
      fx.state.elapsed += 60_000;
      expect(await page.dates()).toHaveLength(step === 'first' ? 8 : 5);
      expect((await send()).statusCode).toBe(204);
      expect((await send()).statusCode).toBe(204);
      expect(fx.writes).toEqual(['PUT', 'PUT']);
      expect(await page.dates()).toEqual(swimDates.with(2, '04-06T15:00 Swim club').with(4, '04-20T15:00 Swim club'));
      expect(page.added()).toHaveLength(1);
      const name = page.added()[0]!;
      fx.change(name, fx.files.get(name)!.replace('LOCATION:Hall', 'URL:https://example.invalid/new'));
      expect((await send()).statusCode).toBe(409);
      expect(fx.writes).toEqual(['PUT', 'PUT']);
    } finally { await fx.app.close(); }
  });

  it('keeps a changed replacement and a preexisting copy intact on failure and retry', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const page = await open(fx);
    const target = await page.row('2026-04-06T15:00:00.000Z');
    const send = await page.prepare(target.id!, { scope: 'following', subject: 'Swim club' });
    let original = '';
    fx.state.fault = (method, name) => {
      if (method === 'PUT' && name === 'swim') {
        const copy = page.added()[0]!;
        original = fx.files.get(copy)!;
        fx.change(copy, original.replace('SUMMARY:Swim club', 'SUMMARY:Swim club\r\nURL:https://example.invalid/new'));
        return 'refused';
      }
    };
    expect((await send()).json()).toMatchObject({ code: 'series_partly_changed' });
    fx.state.fault = undefined;
    const name = page.added()[0]!;
    expect(fx.files.get(name)).toContain('URL:https://example.invalid/new');
    expect((await send()).statusCode).toBe(409);
    fx.change(name, original.replace(/^UID:.*$/gmu, 'UID:unrelated'));
    expect((await send()).statusCode).toBe(409);
    expect(fx.files.get('swim')).toBe(swim);
    // The injected 500 happens before the fake accepts the second PUT.
    expect(fx.writes).toEqual(['PUT']);
  });

  it('finishes or reports a split when Apple fails between its two writes', async ({ onTestFinished }) => {
    async function split(fault: (method: string, name: string, fx: ReturnType<typeof fixture>) => 'refused' | 'lost' | undefined) {
      const fx = fixture();
      onTestFinished(() => fx.app.close());
      fx.files.set('swim', swim);
      const page = await open(fx);
      const target = await page.row('2026-04-06T15:00:00.000Z');
      const send = await page.prepare(target.id!, { scope: 'following', subject: 'Swim club' });
      fx.state.fault = (method, name) => fault(method, name, fx);
      const response = await send();
      return { ...fx, ...page, send, response, target };
    }
    const done = swimDates.with(2, '04-06T15:00 Swim club').with(4, '04-20T15:00 Swim club');

    // The two resources cannot be locked together. An ambiguous refusal must never trigger a racing DELETE.
    const undone = await split((method, name) => method === 'PUT' && name === 'swim' ? 'refused' : undefined);
    expect(undone.response.statusCode).toBe(503);
    expect(undone.files.get('swim')).toBe(swim);
    expect(undone.added()).toHaveLength(1);
    expect(undone.response.json()).toMatchObject({ code: 'series_partly_changed' });
    undone.state.fault = undefined;
    expect((await undone.send()).statusCode).toBe(204);
    expect(await undone.dates()).toEqual(done);
    expect(undone.added()).toHaveLength(1);

    // Either reply can be lost after Apple stored the write.
    for (const target of ['swim', 'other']) {
      const lost = await split((method, name) => method === 'PUT' && (name === 'swim') === (target === 'swim') ? 'lost' : undefined);
      expect(lost.response.statusCode).toBe(204);
      expect(await lost.dates()).toEqual(done);
      expect(lost.added()).toHaveLength(1);
    }

    const rejected = await split((method) => method === 'PUT' ? 'refused' : undefined);
    expect(rejected.response.statusCode).toBe(503);
    expect(rejected.files.get('swim')).toBe(swim);
    expect(rejected.added()).toEqual([]);

    // An earlier attempt's replacement cannot be removed by a failed retry.
    const stuck = await split((method, name) => method === 'DELETE' || (method === 'PUT' && name === 'swim') ? 'refused' : undefined);
    expect(stuck.response.statusCode).toBe(503);
    expect(stuck.response.json()).toMatchObject({ code: 'series_partly_changed', error: expect.stringContaining('partly changed') });
    // Every other failure stays unmarked, so clients keep their generic wording for it.
    expect(rejected.response.json()).not.toHaveProperty('code');
    expect(stuck.added()).toHaveLength(1);
    expect((await stuck.send()).json()).toMatchObject({ code: 'series_partly_changed' });
    expect(stuck.writes).not.toContain('DELETE');
    stuck.state.fault = undefined;
    // Different details may not overwrite the copy left behind.
    const different = await stuck.save(stuck.target.id!, { scope: 'following', subject: 'Other' });
    expect(different.statusCode).toBe(409);
    expect(stuck.files.get('swim')).toBe(swim);
    expect((await stuck.send()).statusCode).toBe(204);
    expect(await stuck.dates()).toEqual(done);
    expect(stuck.added()).toHaveLength(1);

    // With the old series unreadable, keep the new one rather than risk losing dates.
    let failed = false;
    const unknown = await split((method, name) => {
      if (name !== 'swim') return undefined;
      if (method === 'PUT') failed = true;
      return failed ? 'refused' : undefined;
    });
    expect(unknown.response.statusCode).toBe(503);
    expect(unknown.added()).toHaveLength(1);

    // Another client changes the series between the two writes.
    const elsewhere = swim.replace('LOCATION:Hall', 'LOCATION:Annex');
    const raced = await split((method, name, fx) => {
      if (method === 'PUT' && name !== 'swim') fx.change('swim', elsewhere);
      return undefined;
    });
    expect(raced.response.json()).toMatchObject({ code: 'series_partly_changed' });
    expect(raced.files.get('swim')).toBe(elsewhere);
    expect(raced.added()).toHaveLength(1);
    expect(raced.writes).not.toContain('DELETE');
    raced.state.fault = undefined;
    const fresh = await raced.prepare(raced.target.id!, { scope: 'following', subject: 'Another cut' });
    expect((await fresh()).statusCode).toBe(409);
    expect(raced.added()).toHaveLength(1);
    expect(raced.files.get('swim')).toBe(elsewhere);

    // A native client removed the replacement after the failed second write.
    // The durable reservation must not be used to recreate it on a later retry.
    const missing = await split((method, name) => method === 'PUT' && name === 'swim' ? 'refused' : undefined);
    missing.state.fault = undefined;
    missing.files.delete(missing.added()[0]!);
    expect((await missing.send()).json()).toMatchObject({ code: 'series_partly_changed' });
    expect(missing.files.get('swim')).toBe(swim);
    expect(missing.writes).toEqual(['PUT']);
  });

  it('keeps legacy clients read-only and rejects PATCH query scope on masters and occurrences', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    fx.files.set('swim', swim);
    const { family, row, detail } = await open(fx);
    const target = await row('2026-04-06T15:00:00.000Z');
    const list = await fx.app.inject({ method: 'GET', headers: legacy, url: base + window + '&calendarIds=' + family.id });
    expect(list.json().events.find((item: Json) => item.subject === 'Swim')).toMatchObject({ readOnly: true });
    for (const id of [target.id!, target.recurringEventId!]) {
      const { event } = await detail(id);
      const url = base + '/' + id;
      const old = await fx.app.inject({ method: 'GET', headers: legacy, url: url + '?calendarId=' + family.id });
      expect(old.json().event.readOnly).toBe(true);
      expect(old.json().event.editScopes).toBeUndefined();
      const payload = { calendarId: family.id, subject: 'Change', start: event.start, end: event.end, allDay: false };
      for (const [headers, suffix] of [[owner, '?scope=following'], [legacy, '']] as const) {
        expect((await fx.app.inject({ method: 'PATCH', url: url + suffix,
          headers: { ...headers, 'if-match': event.etag }, payload })).statusCode).toBe(400);
      }
    }
    expect(fx.writes).toEqual([]);
  });

  it.each(['03', '10'])('refuses gap or fold times in Copenhagen month %s before either write', async (month) => {
    const fx = fixture();
    try {
      const [, family] = await fx.calendars();
      const spring = month === '03';
      const first = spring ? '20260315' : '20261011';
      fx.files.set('weekly', hold('weekly', [at('DTSTART', first + 'T090000'), at('DTEND', first + 'T100000'),
        'RRULE:FREQ=WEEKLY;COUNT=4'].join('\n')));
      const url = base + '?from=2026-' + month + '-10T00:00:00Z&to=2026-' + month + '-31T23:59:59Z&calendarIds=' + family.id;
      const rows = (await fx.get(url)).events.filter((item: Json) => item.subject === 'weekly');
      for (const following of [false, true]) {
        const row = rows[following ? 1 : 0];
        const date = row.start.slice(0, 10);
        const payload = { calendarId: family.id, subject: 'weekly', allDay: false, ...(following ? { scope: 'following' } : {}),
          start: date + (spring ? 'T01:30:00Z' : 'T00:30:00Z'), end: date + (spring ? 'T02:30:00Z' : 'T01:30:00Z') };
        const res = await fx.app.inject({ method: 'PATCH', url: base + '/' + (following ? row.id : row.recurringEventId),
          headers: { ...owner, 'if-match': row.etag }, payload });
        expect(res.statusCode, res.body).toBe(400);
      }
      expect(fx.writes).toEqual([]);
      // The same calendar can move to another ordinary wall time without changing elapsed duration.
      const start = rows[0].start.slice(0, 10);
      const moved = await fx.app.inject({ method: 'PATCH', url: base + '/' + rows[0].recurringEventId,
        headers: { ...owner, 'if-match': rows[0].etag }, payload: {
          calendarId: family.id, subject: 'weekly', allDay: false,
          start: start + (spring ? 'T09:30:00Z' : 'T08:30:00Z'), end: start + (spring ? 'T10:30:00Z' : 'T09:30:00Z'),
        } });
      expect(moved.statusCode).toBe(204);
      const latest = (await fx.get(url)).events.filter((item: Json) => item.subject === 'weekly');
      expect(latest).toHaveLength(3);
      expect(latest[2].start).toBe(spring ? '2026-03-29T08:30:00.000Z' : '2026-10-25T09:30:00.000Z');
      expect(Date.parse(latest[2].end) - Date.parse(latest[2].start)).toBe(3_600_000);
    } finally { await fx.app.close(); }
  });

  it('keeps unsupported series read-only and never widens or narrows a scope', async ({ onTestFinished }) => {
    const fx = fixture();
    onTestFinished(() => fx.app.close());
    const { list, row, save, detail, family } = await open(fx);
    const weekly = 'DTSTART:20260329T110000Z\nDTEND:20260329T120000Z\nRRULE:FREQ=WEEKLY;COUNT=3';
    const nested = `${weekly}\nBEGIN:VALARM\nACTION:DISPLAY\nTRIGGER:-PT15M\nEND:VALARM`;
    const ranged = `${weekly}\nEND:VEVENT\nBEGIN:VEVENT\nUID:odd\nRECURRENCE-ID;RANGE=THISANDFUTURE:20260405T110000Z\n` +
      'DTSTART:20260405T120000Z\nDTEND:20260405T130000Z';
    for (const lines of [nested, ranged, `${weekly}\nATTENDEE:urn:uuid:fixture`, `${weekly}\nRDATE:20260401T110000Z`,
      `${weekly}\nRRULE:FREQ=DAILY;COUNT=2`]) {
      fx.files.set('odd', hold('odd', lines));
      const found = (await list()).find((item) => item.subject === 'odd') as Json;
      expect(found.readOnly).toBe(true);
      expect(found.editScopes).toBeUndefined();
      expect((await save(found.id as string, { subject: 'Changed' })).statusCode).toBe(400);
    }
    fx.files.delete('odd');
    fx.files.set('swim', swim);
    const target = await row('2026-04-06T15:00:00.000Z');
    expect((await save(target.recurringEventId!, { scope: 'following' })).statusCode).toBe(400);
    fx.files.set('once', hold('once', 'DTSTART:20260402T110000Z\nDTEND:20260402T120000Z'));
    const single = await row('2026-04-02T11:00:00.000Z');
    expect(single.editScopes).toBeUndefined();
    expect((await save(single.id!, { scope: 'following' })).statusCode).toBe(400);
    for (const [id, scope] of [[target.id, ''], [target.id, '&scope=following'], [target.recurringEventId, '']]) {
      const { event } = await detail(id!);
      const removed = await fx.app.inject({
        method: 'DELETE', url: `${base}/${id}?calendarId=${family.id}${scope}`, headers: { ...owner, 'if-match': event.etag },
      });
      expect(removed.statusCode).toBe(400);
      expect(removed.json().error).toContain('Apple Calendar');
    }
    const create = await fx.app.inject({ method: 'POST', url: base, headers: owner, payload: {
      id: 'b'.repeat(32), calendarId: family.id, subject: 'Weekly', allDay: false,
      start: '2026-04-02T09:00:00Z', end: '2026-04-02T10:00:00Z', recurrence: ['RRULE:FREQ=WEEKLY'],
    } });
    expect(create.statusCode).toBe(400);
    expect(fx.writes).toEqual([]);
    expect(fx.files.get('swim')).toBe(swim);
  });
});
