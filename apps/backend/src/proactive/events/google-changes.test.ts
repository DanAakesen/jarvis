import { describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import type { GoogleChangePosition, GoogleChangeSnapshot, GoogleChangeStore } from '../../database/google-change-store.js';
import { createGoogleModule } from '../../google/tools.js';
import { createGoogleApiClient, GoogleApiError } from '../../google/api-client.js';
import { createGoogleTokenProvider } from '../../google/oauth.js';
import { createGoogleChanges } from './google-changes.js';
import { groupKey } from './priority/signals.js';
import { isOwnerEvent, type ProactiveEventInput } from './types.js';
import type { SettingsStore } from '../../core/settings.js';
import { mirrorEmailHash, WORK_MIRROR_EMAIL_KEY, WORK_MIRROR_PRIVATE_KEY } from '../../google/calendar-mirror.js';
import { workDeclinedRule } from '../../pi/brain/wake.js';

const primary = { id: 'fixture.owner@gmail.com', primary: true, accessRole: 'owner' };
function fixture(get: (path: URL) => Record<string, unknown> | Promise<Record<string, unknown>>, calendars: Record<string, unknown>[] = [primary]) {
  const positions = new Map<string, { revision: number; position: GoogleChangePosition }>();
  const items = new Map<string, Map<string, GoogleChangeSnapshot>>();
  const store: GoogleChangeStore = {
    async read(key) { return positions.get(key) ?? { revision: 0, position: { baseline: true } }; },
    async items(key, ids) { return new Map([...items.get(key) ?? []].filter(([id]) => ids.includes(id))); },
    async commit(key, revision, position, changes, reset) {
      if ((positions.get(key)?.revision ?? 0) !== revision) return false;
      const state = reset ? new Map<string, GoogleChangeSnapshot>() : items.get(key) ?? new Map<string, GoogleChangeSnapshot>();
      for (const [id, snapshot] of changes) { if (snapshot) state.set(id, snapshot); else state.delete(id); }
      items.set(key, state);
      positions.set(key, { revision: revision + 1, position });
      return true;
    },
  };
  const events: ProactiveEventInput[] = [];
  const enqueue = vi.fn(async (e: ProactiveEventInput) => { events.push(e); });
  const warn = vi.fn();
  const google = { async openReadSession() { return { cacheKey: 'fixture', grantKey: 'fixture-grant', get: async (path: string) =>
    path.startsWith('/users/me/calendarList?') ? { items: calendars } : get(new URL(path, 'https://example.test')) }; },
    request: async (_api: string, path: string) => get(new URL(path, 'https://example.test')) };
  const options = { store, google, sink: { enqueue }, now: () => new Date('2026-12-07T12:00Z'), warn };
  return { positions, items, events, warn, enqueue, google, poll: (source: 'mail' | 'calendar') =>
    createGoogleChanges(options)(source, 'initial', new AbortController().signal) };
}
describe('Google proactive synchronization', () => {
  it('keeps separate checkpoints, coalesces a copied change and qualifies secondary IDs', async () => {
    const f = fixture(path => {
      const secondary = !path.pathname.includes('/primary/');
      const cursor = secondary ? 'other' : 'main';
      const sync = path.searchParams.get('syncToken');
      if (sync) expect(sync).toBe(cursor);
      return { nextSyncToken: cursor, items: sync ? [
        { id: cursor, iCalUID: 'copied', etag: cursor, summary: 'Shared appointment' },
        ...(secondary ? [{ id: 'same', etag: 'v1', summary: 'Visit' }] : []),
      ] : [] };
    }, [primary, { id: 'fixture@group.calendar.google.com', dataOwner: 'fixture.owner@gmail.com', accessRole: 'reader' }]);
    await f.poll('calendar');
    await f.poll('calendar');
    expect(f.positions.size).toBe(2);
    expect(f.events.map(e => e.detail?.eventId)).toEqual(['main', expect.stringMatching(/^pc_.*_same$/u)]);
  });

  it('pins primary sync to the same grant across token expiry and isolates a reconnected account', async () => {
    let ms = 0;
    let grant = 'first-account-fixture';
    const tokens = createGoogleTokenProvider({ getCredentials: async () => ({ clientId: 'client', clientSecret: 'test', refreshToken: grant }),
      now: () => ms, onInvalidGrant: async () => {}, fetch: async () => Response.json({ access_token: `test-${ms}`, expires_in: 3600 }) });
    const client = createGoogleApiClient({ tokens });
    const session = () => client.openReadSession!('calendar', new AbortController().signal);
    const first = await session();
    ms += 3_600_000;
    const refreshed = await session();
    expect(first.grantKey).toMatch(/^[a-f0-9]{64}$/u);
    expect(refreshed.grantKey).toBe(first.grantKey);
    expect(refreshed.cacheKey).not.toBe(first.cacheKey);
    grant = 'second-account-fixture'; ms += 3_600_000;
    expect((await session()).grantKey).not.toBe(first.grantKey);
  });
  it('silently baselines the inbox; history sees read arrivals, read changes and archiving across restarts', async () => {
    const msg = { id: 'm', threadId: 't' };
    const old = { id: 'old', threadId: 'old-thread' };
    let profileHistory = '99';
    const f = fixture(path => {
      if (path.pathname.endsWith('/profile')) return { emailAddress: 'a@example.test', historyId: profileHistory };
      if (path.pathname.endsWith('/messages')) return { messages: [old] };
      if (path.pathname.endsWith('/history')) {
        expect(path.searchParams.get('startHistoryId')).toBe('99');
        return { historyId: '103', history: [
          { id: '100', messagesAdded: [{ message: msg }] },
          { id: '101', labelsRemoved: [{ message: old, labelIds: ['UNREAD'] }] },
          { id: '102', labelsRemoved: [{ message: { id: 'old' }, labelIds: ['INBOX'] }] },
        ] };
      }
      return { labelIds: path.pathname.endsWith('/m') ? ['INBOX', 'CATEGORY_PROMOTIONS'] : [],
        payload: { headers: [{ name: 'Subject', value: 'Your verification code is 123456' }] } };
    });
    await f.poll('mail');
    expect(f.events).toHaveLength(0);
    profileHistory = '103';
    await f.poll('mail');
    await f.poll('mail');
    expect(f.events.map(e => e.kind)).toEqual(['message.new', 'message.read', 'message.archived']);
    // Only the arrival may wake PI; reading and archiving are Dan's own actions coming back as evidence.
    expect(f.events.map(e => e.baseline === true)).toEqual([false, true, true]);
    expect(f.events[0]?.detail).toMatchObject({ messageId: 'm', threadId: 't' });
    expect(f.events[2]?.detail).toMatchObject({ messageId: 'old', threadId: 'old-thread' });
    expect(JSON.stringify([...f.events, ...[...f.items.values()].map(m => [...m.values()])])).not.toContain('123456');
  });
  it('summarises an arrived message from its own headers and snippet, and marks bulk mail by what the message declares, never by who sent it', async () => {
    const mails: Record<string, { labels: string[]; headers: [string, string][]; snippet: string }> = {
      person: { labels: ['INBOX'], headers: [['From', 'Ada Example <ada@example.test>'], ['Subject', 'Dinner on Friday?']], snippet: 'Are you free at 7 &amp; can you book?' },
      list: { labels: ['INBOX'], headers: [['From', 'Shop <news@example.test>'], ['Subject', 'Sample sale'], ['List-Unsubscribe', '<https://example.test/u>']], snippet: 'Up to half off' },
      auto: { labels: ['INBOX'], headers: [['From', 'Robot <robot@example.test>'], ['Subject', 'Build finished'], ['Auto-Submitted', 'auto-generated']], snippet: 'All green' },
    };
    let profileHistory = '1';
    const f = fixture(path => {
      if (path.pathname.endsWith('/profile')) return { emailAddress: 'a@example.test', historyId: profileHistory };
      if (path.pathname.endsWith('/messages')) return { messages: [] };
      if (path.pathname.endsWith('/history')) {
        return { historyId: '9', history: Object.keys(mails).map((id, index) => ({ id: String(index + 2), messagesAdded: [{ message: { id, threadId: `t-${id}` } }] })) };
      }
      const mail = mails[path.pathname.split('/').pop()!]!;
      expect(path.searchParams.getAll('metadataHeaders')).toEqual(expect.arrayContaining(['From', 'Subject', 'List-Unsubscribe', 'Auto-Submitted']));
      return { labelIds: mail.labels, snippet: mail.snippet, payload: { headers: mail.headers.map(([name, value]) => ({ name, value })) } };
    });
    await f.poll('mail');
    profileHistory = '9';
    await f.poll('mail');

    const [person, list, auto] = f.events;
    expect(person?.signals?.ownerDirect).toBe(true);
    expect(list?.signals?.ownerDirect).toBe(false);
    expect(auto?.signals?.ownerDirect).toBe(false);
    expect(person?.detail?.content).toBe('From: Ada Example <ada@example.test> | Subject: Dinner on Friday? | Snippet: Are you free at 7 & can you book?');
    expect(Buffer.byteLength(String(list?.detail?.content))).toBeLessThanOrEqual(400);
    expect(person?.signals).not.toHaveProperty('importance');
  });
  it('preserves the history cursor on failure, resumes paginated history, and rebaselines an expired account cursor', async () => {
    let account = 'one@example.test';
    const requested: string[] = [];
    let fail = true;
    let profileHistory = '10';
    const f = fixture(path => {
      if (path.pathname.endsWith('/profile')) return { emailAddress: account, historyId: profileHistory };
      if (path.pathname.endsWith('/messages')) return {};
      if (path.pathname.endsWith('/history')) {
        const page = path.searchParams.get('pageToken') ?? 'first';
        requested.push(page);
        if (path.searchParams.get('startHistoryId') === '12') throw new GoogleApiError('not-found', 404);
        if (page === 'first') return { nextPageToken: 'two', historyId: '12' };
        if (fail) { fail = false; throw new GoogleApiError('throttled', 429); }
        return { historyId: '12' };
      }
      throw new Error('unexpected GET');
    });
    await f.poll('mail');
    profileHistory = '14';
    await expect(f.poll('mail')).rejects.toMatchObject({ statusCode: 429 });
    await f.poll('mail'); await f.poll('mail');
    expect(requested).toEqual(['first', 'two', 'two', 'first']);
    expect(f.warn).toHaveBeenCalledWith('mail', 'cursor_expired');
    account = 'another@example.test';
    await f.poll('mail');
    expect(f.positions.size).toBe(2);
    expect(f.events).toHaveLength(0);
  });

  it('replays a partially enqueued page with the same keys, retaining a fast archive and excluding sent-only mail', async () => {
    let historyId = '20';
    const inbox = { id: 'm', threadId: 't' };
    const sent = { id: 'sent', threadId: 's' };
    const f = fixture(path => {
      if (path.pathname.endsWith('/profile')) return { emailAddress: 'a@example.test', historyId };
      if (path.pathname.endsWith('/messages')) return {};
      if (path.pathname.endsWith('/history')) return { historyId, history: [
        { id: '21', messagesAdded: [{ message: inbox }, { message: sent }] },
        { id: '22', labelsRemoved: [{ message: inbox, labelIds: ['INBOX'] }] },
      ] };
      return { labelIds: path.pathname.endsWith('/sent') ? ['SENT'] : [], payload: { headers: [] } };
    });
    await f.poll('mail');
    historyId = '22';
    f.enqueue.mockImplementationOnce(async event => { f.events.push(event); }).mockRejectedValueOnce(new Error('queue unavailable'));
    await expect(f.poll('mail')).rejects.toThrow('queue unavailable');
    await f.poll('mail');
    expect(f.events.map(e => e.kind)).toEqual(['message.new', 'message.new', 'message.archived']);
    expect(f.events[0]!.dedupeKey).toBe(f.events[1]!.dedupeKey);
    expect(f.events.every(e => e.detail?.messageId === 'm')).toBe(true);
    expect(f.events.filter(e => e.kind === 'message.new').every(e => e.signals?.ownerDirect === true)).toBe(true);
    expect(f.events.filter(e => e.kind === 'message.new').every(e => e.signals?.group === groupKey('t'))).toBe(true);
  });

  it('reads primary calendar changes, including future moves and sparse cancellations', async () => {
    let invalid = false;
    const requested: string[] = [];
    const f = fixture(path => {
      requested.push(path.pathname);
      expect(path.pathname).toBe('/calendars/primary/events');
      expect(path.searchParams.has('timeMin')).toBe(false);
      expect(path.searchParams.get('singleEvents')).toBe('false');
      const original = { id: 'event-1', summary: 'Offsite', start: { date: '2027-07-14' }, end: { date: '2027-07-15' } };
      const sync = path.searchParams.get('syncToken');
      if (!sync) return { items: [original], nextSyncToken: 'baseline' };
      if (invalid) throw new GoogleApiError('rejected', 410);
      return sync === 'baseline' ? { nextSyncToken: 'moved', items: [{ ...original, etag: 'move', start: { date: '2027-09-10' }, end: { date: '2027-09-11' } }] }
        : { nextSyncToken: 'deleted', items: [{ id: original.id, status: 'cancelled' }] };
    });
    await f.poll('calendar');
    expect(f.events).toHaveLength(0);
    await f.poll('calendar');
    await f.poll('calendar');
    invalid = true;
    await f.poll('calendar');
    expect(f.warn).toHaveBeenCalledWith('calendar', 'cursor_expired');
    expect(new Set(requested)).toEqual(new Set(['/calendars/primary/events']));
    expect(f.events.map(e => e.kind)).toEqual(['event.moved', 'event.cancelled']);
    expect(f.events[0]?.detail).toMatchObject({ eventId: 'event-1', previousStart: '2027-07-14', start: '2027-09-10' });
    expect(f.events[0]?.signals).toEqual({ ownerDirect: true, subjectAt: new Date('2027-09-10') });
    expect(f.events[1]?.detail).toMatchObject({ title: 'Offsite', start: '2027-09-10' });
    // Google's end date is the day after the entry, so screening reads the covered day and the detail keeps the provider value.
    expect(f.events[0]?.detail).toMatchObject({ end: '2027-09-11', content: expect.stringContaining('All day: 2027-09-10 |') });
    expect(f.events[0]?.detail.content).not.toMatch(/Ends:/u);
  });

  it.each([
    ['title', { summary: 'Planning review' }],
    ['description', { description: 'Agenda: budget' }],
    ['meeting link', { hangoutLink: 'https://meet.example.test/new' }],
    ['conference entry point', { conferenceData: { entryPoints: [{ uri: 'https://zoom.example.test/j/1' }] } }],
    ['attendee response', { attendees: [{ email: 'Lea@Example.test', responseStatus: 'declined' }, { email: 'me@example.test', responseStatus: 'accepted', self: true }] }],
  ])('wakes for a changed %s and keeps a refresh with none of them changed as evidence', async (_label, change) => {
    const original = { id: 'event-1', summary: 'Planning', location: 'Room', description: 'Agenda', hangoutLink: 'https://meet.example.test/old',
      attendees: [{ email: 'lea@example.test', responseStatus: 'needsAction' }, { email: 'me@example.test', responseStatus: 'needsAction', self: true }],
      start: { dateTime: '2027-07-14T09:00:00Z' }, end: { dateTime: '2027-07-14T10:00:00Z' } };
    const f = fixture(path => {
      expect(path.searchParams.get('fields')).toMatch(/description.*hangoutLink.*conferenceData\(entryPoints\(uri\)\),attendees,/u);
      const sync = path.searchParams.get('syncToken');
      if (!sync) return { items: [original], nextSyncToken: 'baseline' };
      // Dan's own answer and the order of the attendees are not changes.
      if (sync === 'baseline') return { nextSyncToken: 'refresh', items: [{ ...original, etag: 'refresh', attendees: [
        { email: 'me@example.test', responseStatus: 'accepted', self: true }, { email: 'LEA@example.test', responseStatus: 'needsAction' }] }] };
      return { nextSyncToken: 'changed', items: [{ ...original, ...change, etag: 'changed' }] };
    });
    for (let poll = 0; poll < 3; poll += 1) await f.poll('calendar');
    expect(f.events.map(e => [e.kind, e.baseline === true])).toEqual([['event.updated', true], ['event.updated', false]]);
    expect(JSON.stringify(f.events)).not.toMatch(/Agenda|fingerprint|meet\.example/u);
  });

  it('treats a snapshot stored before the fingerprint existed as unchanged and records the fingerprint', async () => {
    const original = { id: 'event-1', summary: 'Planning', start: { dateTime: '2027-07-14T09:00:00Z' }, end: { dateTime: '2027-07-14T10:00:00Z' } };
    const f = fixture(path => {
      const sync = path.searchParams.get('syncToken');
      if (!sync) return { items: [original], nextSyncToken: 'baseline' };
      if (sync === 'baseline') return { nextSyncToken: 'first', items: [{ ...original, etag: 'first', description: 'Agenda' }] };
      return { nextSyncToken: 'second', items: [{ ...original, etag: 'second', description: 'New agenda' }] };
    });
    await f.poll('calendar');
    const [snapshots] = [...f.items.values()];
    const { fingerprint, ...legacy } = snapshots!.get('event-1')!;
    expect(fingerprint).toMatch(/^[a-f0-9]{32}$/u);
    snapshots!.set('event-1', legacy);
    await f.poll('calendar');
    await f.poll('calendar');
    expect(f.events.map(e => [e.kind, e.baseline === true])).toEqual([['event.updated', true], ['event.updated', false]]);
  });

  it('resumes a primary calendar page after a temporary outage and emits the change once', async () => {
    let failed = false;
    const f = fixture(path => {
      expect(path.pathname).toBe('/calendars/primary/events');
      if (!path.searchParams.has('syncToken')) return { nextSyncToken: 'one' };
      if (!path.searchParams.has('pageToken')) return { nextPageToken: 'page-two' };
      if (!failed) { failed = true; throw new GoogleApiError('unavailable', 503); }
      return { nextSyncToken: 'two', items: [{ id: 'm', summary: 'Meeting', etag: 'r' }] };
    });
    await f.poll('calendar');
    await expect(f.poll('calendar')).rejects.toMatchObject({ statusCode: 503 });
    await f.poll('calendar');
    expect(f.events).toHaveLength(1);
    expect(f.events[0]).toMatchObject({ kind: 'event.created', detail: { eventId: 'm' } });
  });

  it('opens the exact calendar event and all successive pages of a Gmail thread', async () => {
    const requested: string[] = [];
    const f = fixture(path => {
      requested.push(path.pathname);
      if (path.pathname === '/calendars/primary/events/abc') return { id: 'abc', status: 'cancelled' };
      if (path.pathname === '/users/me/threads/t') return { id: 't', messages: [{ id: 'a' }, { id: 'b' }] };
      return { snippet: 'preview', internalDate: '1750000000000', payload: { headers: [], mimeType: 'text/plain',
        body: { data: Buffer.from(path.pathname.endsWith('/a') ? 'a'.repeat(2500) + 'first message conclusion' : 'actual second message').toString('base64url') } } };
    });
    const tools = createGoogleModule(f.google, { timeZone: 'Europe/Copenhagen' }).tools;
    const call = (name: string, args: Record<string, unknown>) => tools.find(tool => tool.name === name)!.execute(args, {} as FastifyRequest, new AbortController().signal);
    expect(await call('calendar_list_events', { eventId: 'abc' })).toMatchObject({ event: { id: 'abc', status: 'cancelled' } });
    expect(await call('mail_search', { threadId: 't', maxResults: 1 })).toMatchObject({ nextOffset: 1, messages: [{ id: 'a', nextBodyOffset: 2500 }] });
    expect(await call('mail_search', { threadId: 't', bodyOffset: 2500 })).toMatchObject({ nextOffset: 1, messages: [{ body: 'first message conclusion', nextBodyOffset: null }] });
    expect(await call('mail_search', { threadId: 't', offset: 1, maxResults: 1 })).toMatchObject({ nextOffset: null, messages: [{ id: 'b', body: 'actual second message' }] });
    expect(requested).toContain('/users/me/messages/b');
  });

  it('keeps the healthy messages of a Gmail thread readable beside one that cannot be read', async () => {
    const f = fixture(path => {
      if (path.pathname === '/users/me/threads/t') return { id: 't', messages: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] };
      if (path.pathname.endsWith('/attachments/x')) throw new GoogleApiError('not-found', 404);
      if (path.pathname.endsWith('/b')) throw new GoogleApiError('rejected', 413, 'too-large');
      const part = (body: Record<string, unknown>, headers: { name: string; value: string }[] = []) =>
        ({ internalDate: '1750000000000', payload: { headers, mimeType: 'text/plain', body } });
      return path.pathname.endsWith('/c') ? part({ attachmentId: 'x', size: 10 })
        : part({ data: Buffer.from('Kære Dan, kan du svare?', 'latin1').toString('base64url') }, [{ name: 'Content-Type', value: 'text/plain; charset=ISO-8859-1' }]);
    });
    const tools = createGoogleModule(f.google, { timeZone: 'Europe/Copenhagen' }).tools;
    const result = await tools.find(tool => tool.name === 'mail_search')!.execute({ threadId: 't', maxResults: 3 }, {} as FastifyRequest, new AbortController().signal);
    expect(result).toMatchObject({ truncated: false, messages: [
      { id: 'a', body: 'Kære Dan, kan du svare?', contentWarnings: [] },
      { id: 'b', body: '', contentWarnings: ['This message is too large to read.'] },
      { id: 'c', bodySource: 'unavailable' },
    ] });
    expect((result as { messages: { contentWarnings: string[] }[] }).messages[2]!.contentWarnings)
      .toContain('Text-body retrieval exceeds the supported size or request limit.');
  });

  it('mirrors eligible upcoming events on calendar sync, stays silent on add/accept/tentative, and wakes once on work decline', async () => {
    const mirrorEmail = 'work@example.com';
    let retiring: string[] = [];
    const settingsStore: SettingsStore = {
      readInternal: async () => JSON.stringify({ pendingEmails: retiring }),
      read: async () => ({
        [WORK_MIRROR_EMAIL_KEY]: JSON.stringify(mirrorEmail),
        [WORK_MIRROR_PRIVATE_KEY]: 'true',
      }),
      write: async () => {},
    };
    const patches: { path: string; body: unknown }[] = [];
    const guestWithDetails = {
      email: 'colleague@example.com', displayName: 'Colleague', optional: true, comment: 'Remote', additionalGuests: 1,
    };
    const baseEvent = {
      id: 'dentist', summary: 'Dentist', organizer: { self: true }, attendees: [guestWithDetails],
      start: { dateTime: '2026-12-08T09:00:00Z' }, end: { dateTime: '2026-12-08T10:00:00Z' },
    };
    const freeEvent = {
      id: 'free-note', summary: 'Free', organizer: { self: true }, transparency: 'transparent',
      start: { dateTime: '2026-12-08T11:00:00Z' }, end: { dateTime: '2026-12-08T12:00:00Z' },
    };
    const oooEvent = {
      id: 'ooo', summary: 'Out of office', organizer: { self: true }, eventType: 'outOfOffice',
      start: { dateTime: '2026-12-08T13:00:00Z' }, end: { dateTime: '2026-12-08T14:00:00Z' },
    };
    const optedOutEvent = {
      id: 'opted-out', summary: 'Private', organizer: { self: true },
      extendedProperties: { private: { jarvisWorkMirror: 'off' } },
      start: { dateTime: '2026-12-08T14:00:00Z' }, end: { dateTime: '2026-12-08T14:30:00Z' },
    };
    const racedEvent = {
      id: 'raced', summary: 'Raced', organizer: { self: true }, etag: 'r1',
      start: { dateTime: '2026-12-08T15:00:00Z' }, end: { dateTime: '2026-12-08T16:00:00Z' },
    };
    const syncResponses: Record<string, unknown>[] = [
      { nextSyncToken: 't0', items: [] },
      { nextSyncToken: 't1', items: [{ ...baseEvent, etag: 'v1' }, { ...freeEvent, etag: 'f1' }, { ...oooEvent, etag: 'o1' }, { ...optedOutEvent, etag: 'oo1' }, racedEvent] },
      // Echo after sync added mirror (needsAction): silent, no second PATCH.
      { nextSyncToken: 't2', items: [{ ...baseEvent, etag: 'v2', visibility: 'private', attendees: [guestWithDetails, { email: mirrorEmail, responseStatus: 'needsAction' }] }] },
      // Work calendar accepts, then tentative: both completely silent (zero events enqueued).
      { nextSyncToken: 't3', items: [{ ...baseEvent, etag: 'v3', visibility: 'private', attendees: [guestWithDetails, { email: mirrorEmail, responseStatus: 'accepted' }] }] },
      { nextSyncToken: 't4', items: [{ ...baseEvent, etag: 'v4', visibility: 'private', attendees: [guestWithDetails, { email: mirrorEmail, responseStatus: 'tentative' }] }] },
      // Work calendar declines: one owner-class event.work_declined, no work email in summary or detail.
      { nextSyncToken: 't5', items: [{ ...baseEvent, etag: 'v5', visibility: 'private', attendees: [guestWithDetails, { email: mirrorEmail, responseStatus: 'declined' }] }] },
      // Repeated sync while still declined: does not re-emit event.work_declined.
      { nextSyncToken: 't6', items: [{ ...baseEvent, etag: 'v6', visibility: 'private', attendees: [guestWithDetails, { email: mirrorEmail, responseStatus: 'declined' }] }] },
      // An older event had the attendee and has no provenance marker. The owner removes it in Google.
      { nextSyncToken: 'removed', items: [{ ...baseEvent, etag: 'removed', attendees: [guestWithDetails] }] },
      // Opt-out of previously mirrored event (mirror attendee removed + jarvisWorkMirror=off): sync must not re-mirror it.
      { nextSyncToken: 't7', items: [{ ...baseEvent, etag: 'v7', visibility: 'private', attendees: [guestWithDetails], extendedProperties: { private: { jarvisWorkMirror: 'off' } } }] },
    ];
    let step = 0;
    let syncFields = '';
    const positions = new Map<string, { revision: number; position: GoogleChangePosition }>();
    const items = new Map<string, Map<string, GoogleChangeSnapshot>>();
    const store: GoogleChangeStore = {
      async read(key) { return positions.get(key) ?? { revision: 0, position: { baseline: true } }; },
      async items(key, ids) { return new Map([...items.get(key) ?? []].filter(([id]) => ids.includes(id))); },
      async commit(key, revision, position, changes, reset) {
        if ((positions.get(key)?.revision ?? 0) !== revision) return false;
        const state = reset ? new Map<string, GoogleChangeSnapshot>() : items.get(key) ?? new Map<string, GoogleChangeSnapshot>();
        for (const [id, snapshot] of changes) { if (snapshot) state.set(id, snapshot); else state.delete(id); }
        items.set(key, state);
        positions.set(key, { revision: revision + 1, position });
        return true;
      },
    };
    const events: ProactiveEventInput[] = [];
    const warn = vi.fn();
    const google = {
      async openReadSession() {
        return {
          cacheKey: 'fixture',
          grantKey: 'fixture-grant',
          get: async (path: string) => {
            if (path.startsWith('/users/me/calendarList?')) throw new GoogleApiError('forbidden', 403);
            syncFields = new URL('https://g.test' + path).searchParams.get('fields') ?? '';
            return syncResponses[step++]!;
          },
        };
      },
      request: async (_api: string, path: string, init?: { method?: string; body?: unknown }) => {
        if (init?.method === 'PATCH' && path.includes('/raced')) throw new GoogleApiError('rejected', 412);
        if (init?.method === 'PATCH') patches.push({ path, body: init.body });
        return {};
      },
    };
    const poll = createGoogleChanges({
      google, store, sink: { enqueue: async (e) => { events.push(e); } },
      now: () => new Date('2026-12-07T12:00Z'), warn, settingsStore, timeZone: 'Europe/Copenhagen',
    });

    await poll('calendar', 'initial', new AbortController().signal); // baseline
    await poll('calendar', 'initial', new AbortController().signal); // new events -> mirrors dentist (preserving guest details), skips free/OOO, ignores 412 race
    expect(syncFields).toContain(',attendees,');
    expect(syncFields).toContain(',eventType,');
    expect(syncFields).toContain('extendedProperties(private)');
    expect(patches).toEqual([{
      path: '/calendars/primary/events/dentist?sendUpdates=all',
      body: { attendees: [guestWithDetails, { email: mirrorEmail }], visibility: 'private',
        extendedProperties: { private: { jarvisWorkMirror: 'added:' + mirrorEmailHash(mirrorEmail) } } },
    }]);
    expect(warn).not.toHaveBeenCalledWith('calendar', 'work_mirror_failed');
    events.length = 0;

    // Mirror add echo, accept, tentative: zero queue entries, zero extra patches.
    await poll('calendar', 'initial', new AbortController().signal);
    await poll('calendar', 'initial', new AbortController().signal);
    await poll('calendar', 'initial', new AbortController().signal);
    expect(events).toHaveLength(0);
    expect(patches).toHaveLength(1);

    // Work calendar decline -> one owner-class event.work_declined without leaking work email.
    await poll('calendar', 'initial', new AbortController().signal);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ source: 'calendar', kind: 'event.work_declined' });
    expect(isOwnerEvent({ source: events[0]!.source, kind: events[0]!.kind })).toBe(true);
    expect(JSON.stringify(events[0])).not.toContain(mirrorEmail);
    expect(workDeclinedRule).toContain('Work calendar declined');
    expect(workDeclinedRule).toContain('never move it yourself');

    // Repeated sync while still declined does not emit another work_declined event.
    events.length = 0;
    await poll('calendar', 'initial', new AbortController().signal);
    expect(events.filter((e) => e.kind === 'event.work_declined')).toHaveLength(0);

    // A manual removal becomes a private opt-out without changing guests or notifying them.
    await poll('calendar', 'initial', new AbortController().signal);
    expect(patches[1]).toEqual({ path: '/calendars/primary/events/dentist?sendUpdates=none',
      body: { extendedProperties: { private: { jarvisWorkMirror: 'off' } } } });
    await poll('calendar', 'initial', new AbortController().signal);
    expect(patches).toHaveLength(2);

    // Prior snapshots still show a guest when Free or a quick off/on removes the invitation.
    const invite = { email: mirrorEmail };
    const seen = { ...baseEvent, etag: 'seen', attendees: [invite] };
    const cleared = { ...baseEvent, attendees: [], extendedProperties: { private: { jarvisWorkMirror: 'cleared' } } };
    const sync = async (...items: unknown[]) => {
      syncResponses.push({ nextSyncToken: 'next-' + step, items });
      await poll('calendar', 'initial', new AbortController().signal);
    };
    await sync(seen, { ...seen, id: 'toggle' });
    await sync({ ...baseEvent, etag: 'free', transparency: 'transparent', attendees: [] },
      { ...cleared, id: 'toggle', etag: 'cleaned' });
    expect(patches.slice(2)).toEqual([expect.objectContaining({ path: '/calendars/primary/events/toggle?sendUpdates=all' })]);
    await sync({ ...cleared, etag: 'busy', transparency: 'opaque' });
    expect(patches[3]?.body).toMatchObject({ attendees: [invite] });

    // A hand-add after Free leaves the cleared mark. Seeing that guest again makes a later removal an opt-out.
    await sync({ ...cleared, etag: 'free-again', transparency: 'transparent' });
    await sync({ ...cleared, etag: 'manual', attendees: [invite] });
    await sync({ ...cleared, etag: 'manual-removal' });
    expect(patches.slice(4)).toEqual([{ path: '/calendars/primary/events/dentist?sendUpdates=none',
      body: { extendedProperties: { private: { jarvisWorkMirror: 'off' } } } }]);

    // The old proof blocks adding the new address only until cleanup finishes.
    const other = 'retiring@example.test';
    const swap = { ...baseEvent, id: 'swap', etag: 'pending', attendees: [{ email: other }],
      extendedProperties: { private: { jarvisWorkMirror: 'added:' + mirrorEmailHash(other) } } };
    retiring = [other];
    await sync(swap);
    expect(patches).toHaveLength(5);
    retiring = [];
    await sync({ ...swap, etag: 'later' });
    expect(patches[5]?.body).toMatchObject({ attendees: [{ email: other }, invite] });
  });
});
