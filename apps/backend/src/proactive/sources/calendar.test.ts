import { expect, it } from 'vitest';
import { ToolFailure } from '../../core/tool-registry.js';
import { createGoogleApiClient, GoogleApiError, type GoogleApiClient } from '../../google/api-client.js';
import { createFakeGoogle, type FakeEvent } from '../../pi/conformance/groups/google-fake.testkit.js';
import { googleSeed, NOW, OWNER, TIME_ZONE } from '../../pi/conformance/groups/google-seed.testkit.js';
import { defaultProactiveSettings } from '../store.js';
import { createCalendarSource } from './calendar.js';
import { calendarDiscovery, discoverCalendars, personalRange } from './calendar-reader.js';
import { createTravelSource } from './travel.js';

const context = () => ({ now: NOW, signal: AbortSignal.timeout(5_000), settings: defaultProactiveSettings() });
const hour = 3_600_000;

function event(id: string, summary: string, start: number, end: number): FakeEvent {
  const time = (offset: number) => ({ dateTime: new Date(NOW.getTime() + offset * hour).toISOString() });
  return { id, summary, start: time(start), end: time(end), status: 'confirmed' };
}

it('reads the busy agenda and later trips in two requests without losing a trip at the 48-hour boundary', async () => {
  const seed = googleSeed();
  seed.events = [
    ...Array.from({ length: 50 }, (_, i) => event('meeting-' + i, 'Meeting', i / 2, i / 2 + 0.5)),
    event('already-started', 'Train', 47, 49),
    event('departure', 'Flight', 48, 50),
    { ...event('drive', 'Drive to terminal', 51, 52), transparency: 'transparent' },
    event('outside-week', 'Flight', 168, 170),
  ];
  const google = createFakeGoogle({ seed, down: new Set(), now: () => NOW, timeZone: TIME_ZONE, owner: OWNER });
  const agenda = await createCalendarSource(google.client).read(context());
  const travelSource = createTravelSource(google.client);
  const travel = await travelSource.read(context());
  expect(agenda.facts).toHaveLength(40);
  expect.soft(google.requests().filter(call => call.endsWith('/calendars/primary/events'))).toHaveLength(2);
  expect(travel.facts.map(fact => fact.ref)).toEqual(['travel-event:departure', 'travel-event:drive']);
  const nextPoll = await travelSource.read({ ...context(), now: new Date(NOW.getTime() + hour / 4) });
  expect(nextPoll.facts.map(fact => fact.ref)).toEqual(['travel-event:drive', 'travel-event:outside-week']);
  google.assertServed();
});

it('finishes a short page with the same query and authorization, and keeps the last meeting after cancelled records', async () => {
  let token = 'first';
  const calls: { auth: string | null; query: Record<string, string> }[] = [];
  const google = createGoogleApiClient({ tokens: { getToken: async () => token }, fetch: async (input, options) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/calendarList')) return Response.json({ items: [{ id: 'fixture.owner@gmail.com', primary: true, accessRole: 'owner' }] });
    calls.push({ auth: new Headers(options?.headers).get('Authorization'), query: Object.fromEntries(url.searchParams) });
    if (url.searchParams.get('pageToken')) return Response.json({ items: [
      event('b', 'B', 2, 3),
      ...Array.from({ length: 48 }, (_, i) => ({ ...event('cancelled-' + i, '', 2, 3), status: 'cancelled' })),
      event('outside-limit', 'Outside limit', 3, 4),
    ] });
    token = 'second';
    return Response.json({ items: [event('a', 'A', 0, 1)], nextPageToken: 'second-page' });
  } });
  const source = createCalendarSource(google);
  expect((await source.read(context())).facts.map(fact => fact.ref)).toEqual(['calendar-event:a', 'calendar-event:b', 'calendar-event:outside-limit']);
  const [first, second] = calls.splice(0);
  expect(first).toMatchObject({ auth: 'Bearer first', query: { maxResults: '100' } });
  expect(first?.query).not.toHaveProperty('pageToken');
  expect(second).toEqual({ auth: 'Bearer first', query: { ...first?.query, pageToken: 'second-page' } });
  await source.read(context());
  expect(calls[0]?.auth).toBe('Bearer second');
});

it('excludes the owner work mirror address from attendeeCount while keeping real guests counted', async () => {
  const mirrorEmail = 'work@example.com';
  const seed = googleSeed();
  seed.events = [
    { ...event('solo', 'Dentist', 1, 2), attendees: [{ email: mirrorEmail, responseStatus: 'accepted' }] },
    { ...event('with-guest', 'Lunch', 3, 4), attendees: [{ email: mirrorEmail, responseStatus: 'accepted' }, { email: 'colleague@example.com', responseStatus: 'accepted' }] },
  ];
  const google = createFakeGoogle({ seed, down: new Set(), now: () => NOW, timeZone: TIME_ZONE, owner: OWNER });
  const settingsStore = { read: async () => ({ 'calendar.work_mirror_email': JSON.stringify(mirrorEmail) }), write: async () => {} };
  const result = await createCalendarSource(google.client, settingsStore).read(context());
  expect(result.facts.map((fact) => fact.ref)).toEqual(['calendar-event:solo', 'calendar-event:with-guest']);
  expect(result.facts[0]?.text).not.toContain('attendees');
  expect(result.facts[1]?.text).toContain('1 attendees');
});

it('tracks coverage completeness across cached discovery and range reads and refuses partial coverage in strict mode', async () => {
  const signal = AbortSignal.timeout(5_000);
  const window = { from: NOW, to: new Date(NOW.getTime() + 8 * hour) };
  let providerState: 'not_connected' | 'unavailable' | 'connected' = 'not_connected';
  let staleSecondary = false;
  const google: GoogleApiClient = {
    calendarProviders: [{
      bestEffort: true,
      discover: async () => providerState === 'connected'
        ? { state: 'connected', calendars: () => [{ key: 'icloud:home', exact: async () => undefined, range: async () => ({ events: [], incomplete: false, truncated: false }) }] }
        : { state: providerState },
    }],
    async request(_api, path) {
      if (path.startsWith('/users/me/calendarList')) {
        return { items: [
          { id: 'fixture.owner@gmail.com', primary: true, accessRole: 'owner' },
          { id: 'family@group.calendar.google.com', dataOwner: 'fixture.owner@gmail.com', accessRole: 'reader' },
        ] };
      }
      if (staleSecondary && path.includes('family%40')) throw new GoogleApiError('forbidden', 403);
      return { items: [] };
    },
  };

  await calendarDiscovery.run({}, async () => {
    const clean = await discoverCalendars(google, signal, [], undefined, { strict: true });
    expect(clean.complete).toBe(true);
    expect((await personalRange(google, clean, window, undefined, { strict: true })).complete).toBe(true);

    staleSecondary = true;
    expect((await personalRange(google, clean, window)).complete).toBe(false);
    await expect(personalRange(google, clean, window, undefined, { strict: true })).rejects.toBeInstanceOf(ToolFailure);
    staleSecondary = false;

    providerState = 'unavailable';
    const degraded = await discoverCalendars(google, signal, []);
    expect(degraded.complete).toBe(false);
    await expect(discoverCalendars(google, signal, [], undefined, { strict: true })).rejects.toBeInstanceOf(ToolFailure);
    await expect(personalRange(google, degraded, window, undefined, { strict: true })).rejects.toBeInstanceOf(ToolFailure);
  });
});

it('treats equal all-day bounds as incomplete while keeping zero-length timed markers complete', async () => {
  const signal = AbortSignal.timeout(5_000);
  const window = { from: NOW, to: new Date(NOW.getTime() + 8 * hour) };
  let items: Record<string, unknown>[] = [];
  const google: GoogleApiClient = {
    async request(_api, path) {
      if (path.startsWith('/users/me/calendarList')) {
        return { items: [{ id: 'fixture.owner@gmail.com', primary: true, accessRole: 'owner' }] };
      }
      return { items };
    },
  };
  await calendarDiscovery.run({}, async () => {
    const discovered = await discoverCalendars(google, signal, [], undefined, { strict: true });
    items = [{ id: 'marker', summary: 'Ping', start: { dateTime: '2026-11-23T09:00:00+01:00' }, end: { dateTime: '2026-11-23T09:00:00+01:00' } }];
    expect((await personalRange(google, discovered, window, undefined, { strict: true }))).toMatchObject({ events: [], complete: true });

    items = [{ id: 'bad-day', summary: 'Broken', start: { date: '2026-11-23' }, end: { date: '2026-11-23' } }];
    expect(await personalRange(google, discovered, window)).toMatchObject({ events: [], complete: false });
    await expect(personalRange(google, discovered, window, undefined, { strict: true })).rejects.toBeInstanceOf(ToolFailure);
  });
});
