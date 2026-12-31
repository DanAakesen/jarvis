import { describe, expect, it, vi } from 'vitest';
import { readLooseEnds, readWakeSources } from './wake-sources.js';
import { createXStreamSource, searchRecentX } from '../../proactive/sources/x.js';
import { defaultProactiveSettings } from '../../proactive/store.js';
import { contextOnlyReason } from '../../proactive/events/types.js';
import { createTodosSource } from '../../proactive/sources/todos.js';
import type { SourceContext } from '../../proactive/types.js';
import { GoogleApiError, type GoogleApiClient } from '../../google/api-client.js';
import { comingUpMailQueries, dateForms, shortDateForms } from './coming-up.js';
import { copenhagenDateStart } from '../../proactive/time.js';
import { calendarTravelCheck, mailCalendarCheck } from './wake.js';
import { travelLegIds } from '../../google/tools.js';

function context(): SourceContext {
  const settings = defaultProactiveSettings();
  settings.sources.x = true;
  return { now: new Date('2026-11-27T09:00Z'), settings, signal: AbortSignal.timeout(5_000), admittedWake: true };
}
function file(path: string, content: string) { return { path, sha: 'a'.repeat(40), content }; }

describe('sources on an admitted review', () => {
  it('uses one recent-search page outside watch rules and meters only IDs, even when X offers another page', async () => {
    const ctx = context();
    const record = vi.fn(async () => {});
    const fetcher = vi.fn(async (url: URL | RequestInfo) => {
      const request = new URL(String(url));
      expect(request.searchParams.get('query')).toBe('new public standard');
      expect(request.searchParams.get('max_results')).toBe('10');
      return Response.json({ meta: { result_count: 1, next_token: 'another-page' },
        data: [{ id: '765', text: 'A new public standard was published.', created_at: ctx.now.toISOString() }] });
    });
    const result = await searchRecentX('new public standard', 'fixture', ctx, fetcher, record);
    expect(result.facts[0]?.ref).toBe('x:post:765');
    expect(record.mock.calls).toEqual([[['765'], ctx.now]]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const denied = await searchRecentX('new public standard', 'fixture', ctx, async () => new Response(null, { status: 402 }), record);
    expect(denied).toMatchObject({ state: 'unavailable', reason: 'credits_exhausted' });
    expect(record).toHaveBeenCalledTimes(1);
  });
  it('reports the X stream state, reads the current priorities without searching X and drops legacy post copies', async () => {
    const ctx = context();
    let live: { state: 'ok' | 'unavailable' | 'not_run'; reason: string | null; observedAt: string | null } | undefined;
    const source = createXStreamSource(() => live);
    // The poller's X row reports the stream's own state and never calls X.
    expect(await source.read(ctx)).toMatchObject({ state: 'unavailable', reason: 'no_provider', facts: [] });
    live = { state: 'unavailable', reason: 'daily_cap_reached', observedAt: ctx.now.toISOString() };
    expect(await source.read(ctx)).toMatchObject({ state: 'unavailable', reason: 'daily_cap_reached' });
    live = { state: 'ok', reason: null, observedAt: '2026-11-27T08:00:00.000Z' };
    expect(await source.read(ctx)).toMatchObject({ state: 'ok', observedAt: '2026-11-27T08:00:00.000Z', facts: [] });
    expect(await source.read({ ...ctx, settings: { ...ctx.settings, sources: { ...ctx.settings.sources, x: false } } })).toMatchObject({ reason: 'disabled' });
    const read = vi.spyOn(source, 'read');
    let revision = 'old';
    const vault = { read: async (path: string) => file(path, 'Other priority. '.repeat(160) + revision) };
    expect((await readWakeSources([source], ctx, vault)).join(' ')).toContain('old');
    revision = 'Mobile handoffs';
    expect((await readWakeSources([source], ctx, vault)).join(' ')).toContain(revision);
    expect(read).not.toHaveBeenCalled();
    const path = 'Inbox/2026-12-03 X post 123.md';
    const inbox = { rows: async () => [{ path, itemId: '23', sha: null, lastNudgedAt: null, lastNudgeItemId: null,
      lastFeedback: null, lastFeedbackAt: null, createdAt: ctx.now }] };
    expect(await readLooseEnds(inbox, ctx.signal)).toEqual([]);
  });
  it('keeps existing Inbox follow-up scoped to returned Inbox items', async () => {
    const ctx = context();
    const inbox = { rows: async () => [{ path: 'Inbox/Follow-up.md', itemId: '23', sha: null, lastNudgedAt: null,
      lastNudgeItemId: null, lastFeedback: null, lastFeedbackAt: null, createdAt: ctx.now }] };
    const sections = await readLooseEnds(inbox, ctx.signal);
    expect(sections[0]).toContain('Open Loose Ends');
    expect(sections[1]).toContain('only for one of these returned Inbox items');
    expect(sections[1]).not.toContain('Vault Tasks');
    expect(await readLooseEnds(inbox, ctx.signal, true)).toEqual([sections[0]]);
  });
  it('provides task guidance with empty Inbox when Todos are enabled, but omits it when Todos are disabled', async () => {
    const ctx = context();
    const emptyTasks = { id: 'todos', label: 'Todo list', read: async () => ({ source: 'todos' as const,
      state: 'ok' as const, reason: null, observedAt: ctx.now.toISOString(), facts: [] }) };
    const inbox = { rows: async () => [] };
    const taskGuidance = 'check Vault Tasks and point to the matching existing task';
    expect(await readLooseEnds(inbox, ctx.signal)).toEqual([]);
    expect((await readWakeSources([emptyTasks], ctx)).join(' ')).toContain(taskGuidance);
    ctx.settings.sources.todos = false;
    expect((await readWakeSources([emptyTasks], ctx)).join(' ')).not.toContain(taskGuidance);
  });
  it('includes active-vault tasks and current priorities only when their switches allow it', async () => {
    const ctx = context();
    expect(await readWakeSources([], ctx)).toContain('Current vault priorities unavailable.');
    const path = 'General/Workshop.md';
    const vault = { tree: async () => [{ path, sha: 'a'.repeat(40), size: 90 }],
      read: vi.fn(async (name: string) => name === 'p0.md' ? file(name, 'Workshop on Tuesday') : file(path, '- [ ] Print slides')) };
    const tasks = createTodosSource(vault, true);
    const result = (await readWakeSources([tasks], ctx, vault)).join(' ');
    expect(result).toContain('Workshop on Tuesday');
    expect(result).toContain('Print slides');
    expect(result).toContain('check Vault Tasks and point to the matching existing task');
    ctx.settings.sources.notes = false;
    expect((await readWakeSources([tasks], ctx, vault)).join(' ')).not.toContain('Workshop on Tuesday');
    ctx.settings.sources.todos = false;
    expect(await readWakeSources([tasks], ctx, vault)).toEqual([]);
    for (const source of ['notes', 'todos', 'x']) expect(contextOnlyReason({ source, kind: 'observation.changed' })).toBeTruthy();
    expect(contextOnlyReason({ source: 'notes', kind: 'vault.changed' })).toBeUndefined();
    expect(contextOnlyReason({ source: 'github', kind: 'issues.opened' })).toBeUndefined();
    expect(contextOnlyReason({ source: 'alert', kind: 'deployment_failure' })).toBe('github_context_only');
    expect(contextOnlyReason({ source: 'reminder', kind: 'reminder.delivery_failed' })).toBeUndefined();
  });

  it('includes bounded calendar and task samples when their source switches are enabled', async () => {
    const ctx = context();
    ctx.settings.sources.calendar = true;
    ctx.settings.sources.factory = true;
    const source = (id: 'calendar' | 'factory', label: string, text: string) => ({
      id, label,
      read: vi.fn(async () => ({ state: 'ok' as const, source: id, reason: null, observedAt: ctx.now.toISOString(),
        facts: Array.from({ length: 10 }, (_, n) => ({
          ref: `${id}:${n}`, kind: id === 'calendar' ? 'event' as const : 'factory' as const,
          label: `${text} ${n}`, text: `${text} ${n}`, observedAt: ctx.now.toISOString(),
          ...(id === 'calendar' ? {
            startsAt: '2026-11-27T10:00:00.000Z', endsAt: '2026-11-27T11:00:00.000Z', allDay: false,
          } : {}),
        })) })),
    });
    const calendar = source('calendar', 'Calendar', 'Meeting');
    const tasks = source('factory', 'Tasks', 'Task');
    const result = await readWakeSources([calendar, tasks], ctx);
    expect(result.join(' ')).toContain('Meeting 5');
    expect(result.join(' ')).toContain('Task 5');
    expect(result.join(' ')).not.toContain('Meeting 6');
    expect(result.join(' ')).not.toContain('Task 6');
    expect(result.join(' ')).toContain('"startsAt":"2026-11-27T10:00:00.000Z","endsAt":"2026-11-27T11:00:00.000Z","allDay":false');
  });

  it('carries the whole-days calendar with PI\'s travel marked, and the mail that mentions those days, however old, in every wake', async () => {
    // Forms with the year or the month's name, a Danish-only month, an English ordinal with "of", and a range by proximity.
    expect(dateForms('2026-05-10')).toEqual(expect.arrayContaining(['2026-05-10', '10.5.2026', '10.05.26', '5/10/2026', '10 maj', 'may 10', '10th of may']));
    expect(shortDateForms('2026-05-10')).toEqual(['10.5', '10/5', '10.05', '10/05']);
    const october = comingUpMailQueries('2026-10-03');
    expect(october.named.slice(1).map((query) => query.split(' -category')[0])).toEqual(
      ['3 AROUND 3 oktober', '3 AROUND 3 october', '3 AROUND 3 okt', '3 AROUND 3 oct']);
    expect(october.named[0]).toMatch(/^\{"2026-10-03" .*"3 oktober" .*"3rd of oct"\} -category:promotions -category:social newer_than:1y before:\d+$/u);
    expect(october.short).toMatch(/^\{"3\.10" "3\/10" "03\.10" "03\/10"\} /u);

    // 09:00Z on 27 November is 10:00 in Copenhagen: the days are 27, 28 and 29 November.
    const days = ['2026-11-27', '2026-11-28', '2026-11-29'];
    const lists: string[] = [];
    const found: Record<string, { id: string; threadId: string }[]> = {
      'named 2026-11-27': [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't2' }],
      'named 2026-11-28': [{ id: 'm3', threadId: 't1' }],
      // A range such as "28-30 Nov" is found only by proximity.
      'near 2026-11-28': [{ id: 'm4', threadId: 't3' }],
      'named 2026-11-29': [{ id: 'm5', threadId: 't4' }],
      'short 2026-11-27': [{ id: 'm7', threadId: 't6' }],
      'short 2026-11-29': [{ id: 'm6', threadId: 't5' }],
    };
    const message = (id: string) => {
      if (id === 'm7') throw new GoogleApiError('not-found', 404);
      return {
        id, internalDate: String(Date.UTC(2026, 9, 30)), snippet: id === 'm5' ? 'Your one-time password is 123456' : `Invented stay ${id} &amp; check-in from 15:00`,
        payload: { headers: [{ name: 'From', value: 'Invented Stays <stays@example.test>' }, { name: 'Subject', value: `Confirmation ${id}` }] },
      };
    };
    const google = (failMail = false, emptyCalendar = false): GoogleApiClient => ({
      async request(api, path) {
        if (api === 'calendar') {
          if (path.startsWith('/users/me/calendarList?')) return { items: [{ id: 'fixture.owner@gmail.com', primary: true, accessRole: 'owner' }] };
          if (emptyCalendar) return { items: [] };
          // An all-day stay is free by default in Google Calendar; it must still count. It is one instance of a series, and it ends
          // after these days, so its leg back (PI's block, its id derived from the instance) is found by a second read.
          const legs = travelLegIds('e1', '2026-11-29');
          if (new URL(path, 'https://calendar.test').searchParams.get('timeMin') === '2026-11-29T23:00:00.000Z') {
            return { items: [{ id: legs.back, summary: 'Travel home (estimate)', start: { dateTime: '2026-12-02T09:00:00Z' }, end: { dateTime: '2026-12-02T11:00:00Z' } }] };
          }
          return { items: [
            { id: 'e1', summary: 'Invented stay', location: 'Invented Town', transparency: 'transparent', originalStartTime: { date: '2026-11-29' },
              start: { date: '2026-11-29' }, end: { date: '2026-12-02' } },
            { id: 'e2', summary: 'Invented invitation', location: 'Invented Town', attendees: [{ self: true, responseStatus: 'needsAction' }, { email: 'host@example.test' }],
              start: { dateTime: '2026-11-29T16:00:00Z' }, end: { dateTime: '2026-11-29T17:00:00Z' } },
            { id: legs.there, summary: 'Travel to Invented Town (estimate)', start: { dateTime: '2026-11-29T12:00:00Z' }, end: { dateTime: '2026-11-29T14:00:00Z' } },
          ] };
        }
        if (failMail) throw new GoogleApiError('forbidden', 403);
        const url = new URL(path, 'https://gmail.test');
        if (url.pathname !== '/users/me/messages') return message(url.pathname.split('/').at(-1)!);
        const q = url.searchParams.get('q')!;
        lists.push(q);
        const key = days.find((day) => q.includes(`before:${Math.floor(copenhagenDateStart(day).getTime() / 1_000)}`))!;
        const kind = q.includes(' AROUND ') ? 'near' : q.startsWith(`{"${key}"`) ? 'named' : 'short';
        return { messages: found[`${kind} ${key}`] ?? [] };
      },
    });
    const ctx = context();
    const [section] = await readWakeSources([], ctx, undefined, undefined, google());
    // Per day one phrase search and one proximity search per month name (november, nov), then the short forms to fill.
    expect(lists).toHaveLength(12);
    const [calendar, travel, mail, check] = section!.split('\n');
    expect(calendar).toMatch(/^Calendar for 2026-11-27, 2026-11-28, 2026-11-29 \(whole days, source data; travel: PI's legs/u);
    expect(JSON.parse(/: (\[.*\])/u.exec(calendar!)![1]!)).toMatchObject([
      { ref: 'calendar-event:e1', text: 'Invented stay | Invented Town', free: true, travel: 'there and back' }, { travelBlock: true },
      { ref: 'calendar-event:e2', response: 'needsAction' },
    ]);
    expect(travel).toBe(calendarTravelCheck);
    const rows = JSON.parse(/: (\[.*\])/u.exec(mail!)![1]!) as { threadId: string; mentions: string; snippet: string; from: string; matchedBy?: string }[];
    // In turn from each day, named forms first and the short ones after; one row per thread; t4 carries a credential, t6 was deleted.
    expect(rows.map(({ threadId, mentions, matchedBy }) => [threadId, mentions, matchedBy ?? 'named'])).toEqual([
      ['t1', '2026-11-27', 'named'], ['t2', '2026-11-27', 'named'], ['t3', '2026-11-28', 'named'], ['t5', '2026-11-29', 'short numeric date'],
    ]);
    expect(rows[0]).toMatchObject({ from: 'Invented Stays', snippet: 'Invented stay m1 & check-in from 15:00' });
    expect(mail).toContain('1 matching message could not be read. 1 matching message is left out because it carries a credential marker.');
    expect(check).toBe(mailCalendarCheck);
    // A Home look reads the same calendar and mail and is given no instruction to change anything.
    expect((await readWakeSources([], { ...ctx, readOnly: true }, undefined, undefined, google()))[0]!.split('\n'))
      .toEqual([calendar, mail]);

    // A calendar with no entries still gets the travel check when the mail comparison may add one.
    expect((await readWakeSources([], ctx, undefined, undefined, google(false, true)))[0]!.split('\n')).toEqual(
      [expect.stringContaining('no events.'), calendarTravelCheck, expect.stringContaining('Coming up in mail'), mailCalendarCheck]);

    // A failed search says so and asks for no comparison; without the calendar the comparison is said to be impossible.
    expect((await readWakeSources([], ctx, undefined, undefined, google(true)))[0])
      .toContain('Coming up in mail is unavailable (not_authorised); this wake cannot compare mail with the calendar.');
    ctx.settings.sources.calendar = false;
    const noCalendar = (await readWakeSources([], ctx, undefined, undefined, google())).join('\n');
    expect(noCalendar).toContain('The comparison with the calendar could not be made (the Calendar source is off)');
    expect(noCalendar).not.toContain(mailCalendarCheck);
    // With the mail switch off as well, Gmail is not asked at all.
    ctx.settings.sources.mail = false;
    lists.length = 0;
    expect((await readWakeSources([], ctx, undefined, undefined, google())).join(' ')).not.toContain('Coming up in mail');
    expect(lists).toHaveLength(0);
  });

  it('merges copies by UID and original slot, preserving a free drive and the next occurrence', async () => {
    const google: GoogleApiClient = {
      async request(api, path) {
        if (api === 'gmail') return { messages: [] };
        if (path.startsWith('/users/me/calendarList?')) return { items: [
          { id: 'fixture.owner@gmail.com', primary: true, accessRole: 'owner' },
          { id: 'other@group.calendar.google.com', dataOwner: 'fixture.owner@gmail.com', accessRole: 'owner' },
        ] };
        const visit = { id: 'one', iCalUID: 'weekly', summary: 'Visit', originalStartTime: { date: '2026-11-27' },
          start: { date: '2026-11-27' }, end: { date: '2026-11-28' } };
        return { items: path.includes('/primary/') ? [visit] : [
          { ...visit, id: 'copy' },
          { ...visit, id: 'two', originalStartTime: visit.end, start: visit.end, end: { date: '2026-11-29' } },
          { id: 'drive', summary: 'Drive Origin → Destination', transparency: 'transparent',
            start: { dateTime: '2026-11-27T09:00:00Z' }, end: { dateTime: '2026-11-27T10:00:00Z' } },
        ] };
      },
    };
    const section = (await readWakeSources([], context(), undefined, undefined, google))[0]!;
    expect(section.match(/"text":"Visit"/gu)).toHaveLength(2);
    expect(section).toMatch(/Drive Origin → Destination.*"free":true/u);
    expect(section).not.toContain('_copy');
  });

  it('lists the mail since the previous look for a scheduled look only, bounded, and says when Gmail cannot be read (#2412)', async () => {
    const asked: string[] = [];
    const google = (fail?: 'list' | 'reads'): GoogleApiClient => ({
      async request(api, path) {
        if (api === 'calendar') return { items: path.startsWith('/users/me/calendarList?') ? [{ id: 'fixture.owner@gmail.com', primary: true, accessRole: 'owner' }] : [] };
        const url = new URL(path, 'https://gmail.test');
        const q = url.searchParams.get('q') ?? '';
        if (url.pathname === '/users/me/messages' && !q.includes('after:')) return { messages: [] };
        if (url.pathname === '/users/me/messages') {
          asked.push(q);
          if (fail === 'list') throw new GoogleApiError('forbidden', 403);
          return { messages: [{ id: 'q1' }, { id: 'q2' }], nextPageToken: 'more' };
        }
        if (fail === 'reads') throw new GoogleApiError('unavailable', 503);
        const id = url.pathname.split('/').at(-1)!;
        return { id, internalDate: String(Date.UTC(2026, 10, 27, 6)), snippet: 'never shown',
          payload: { headers: [{ name: 'From', value: 'Invented Shop <news@example.test>' }, { name: 'Subject', value: id === 'q2' ? 'Your one-time password is 123456' : 'Invented offer' }] } };
      },
    });
    const ctx = { ...context(), mailSince: new Date('2026-11-26T17:00Z') };
    const section = (await readWakeSources([], ctx, undefined, undefined, google())).join('\n').split('\n').find(line => line.startsWith('Mail since the previous look'))!;
    expect(asked).toEqual([`in:inbox -category:promotions -category:social after:${Date.parse('2026-11-26T17:00Z') / 1_000}`]);
    expect(JSON.parse(/: (\[.*?\])/u.exec(section)![1]!)).toEqual([{ from: 'Invented Shop', subject: 'Invented offer', arrived: '2026-11-27T06:00:00.000Z' }]);
    expect(section).toContain('More arrived than the 20 shown. 1 message is left out because it carries a credential marker.');
    expect(section).not.toContain('never shown');
    // A failed list or failed reads are said, not hidden; without mailSince (an event wake) or with Mail off, Gmail is not asked.
    expect((await readWakeSources([], ctx, undefined, undefined, google('list'))).join('\n')).toContain('Mail since the previous look is unavailable (not_authorised)');
    expect((await readWakeSources([], ctx, undefined, undefined, google('reads'))).join('\n')).toContain('Mail since the previous look is unavailable (read_failed)');
    asked.length = 0;
    await readWakeSources([], context(), undefined, undefined, google());
    ctx.settings.sources.mail = false;
    await readWakeSources([], ctx, undefined, undefined, google());
    expect(asked).toEqual([]);
  });

  it('surfaces bounded matching open tasks beyond the 6-item sample from the same todos read and records todos evidence (#2584)', async () => {
    const ctx: SourceContext = {
      ...context(),
      wakeEventTexts: ['Municipal parking permit invoice arrived for North Harbor zone'],
    };
    const read = vi.fn(async () => ({
      source: 'todos' as const,
      state: 'ok' as const,
      reason: null,
      observedAt: ctx.now.toISOString(),
      facts: [
        ...Array.from({ length: 7 }, (_, i) => ({
          ref: `todo:sample-${i}`,
          kind: 'todo' as const,
          label: `Routine task ${i}`,
          text: `Routine household errand ${i}`,
          observedAt: ctx.now.toISOString(),
        })),
        {
          ref: 'todo:match-permit',
          identity: 'task:permit',
          kind: 'todo' as const,
          label: 'Renew municipal parking permit',
          text: 'Renew municipal parking permit before Friday',
          dueAt: '2026-12-04T00:00:00.000Z',
          observedAt: ctx.now.toISOString(),
        },
        {
          ref: 'todo:match-harbor',
          kind: 'todo' as const,
          label: 'Check North Harbor locker key',
          text: 'Return North Harbor locker key',
          observedAt: ctx.now.toISOString(),
        },
        {
          ref: 'todo:secret-permit',
          kind: 'todo' as const,
          label: 'Permit secret',
          text: 'Parking permit password=secret-token',
          observedAt: ctx.now.toISOString(),
        },
      ],
    }));
    const recorded: unknown[] = [];
    const sections = await readWakeSources([{ id: 'todos', label: 'Todo list', read }], ctx, undefined, (ev) => recorded.push(ev));
    const joined = sections.join('\n');
    expect(read).toHaveBeenCalledTimes(1);
    expect(joined).toContain('Relevant open Vault tasks beyond sample for current events');
    expect(joined).toContain('Renew municipal parking permit before Friday');
    expect(joined).toContain('Return North Harbor locker key');
    expect(joined).not.toContain('Routine household errand 6');
    expect(joined).not.toContain('secret-token');
    expect(recorded).toContainEqual(expect.objectContaining({
      source: 'todos',
      ref: 'todo:match-permit',
      identity: 'task:permit',
      origin: 'direct',
    }));
  });

  it('fairly represents later EN/DA p0.md sections in background wake review, bounds length, strips secrets, and rotates overflow by hour', async () => {
    const longEarlySection = Array.from({ length: 28 }, (_, i) =>
      `- Early platform milestone ${i + 1}: coordinate infrastructure rollout, telemetry checks, and deployment verification steps.`,
    ).join('\n');
    const p0Markdown = [
      '# Platform Work',
      longEarlySection,
      '## Privat & Økonomi',
      '- Tjek realkreditlån rentetilpasning før fristen',
      '- Compare home insurance renewal offer',
      '## Sundhed',
      '- Bestil tid til lægetjek i næste uge',
      '## Credentials',
      '- Vault password=UltraSecretValue123',
      '- Bank kodeord: Hemmelig999',
      ...Array.from({ length: 16 }, (_, i) =>
        `## Senere Område ${i + 1}\n- Følg op på senere prioritet ${i + 1} med tidsplan, ansvar og næste skridt før deadline.`,
      ),
    ].join('\n');
    expect(p0Markdown.length).toBeGreaterThan(5_000);

    const readP0At = async (isoTime: string) => {
      const ctx = {
        now: new Date(isoTime),
        admittedWake: true,
        signal: new AbortController().signal,
        settings: {
          paused: false,
          sources: { notes: true, calendar: false, mail: false, todos: false, factory: false, location: false },
        },
      };
      const vault = {
        read: vi.fn(async (path: string) => path === 'p0.md' ? { content: p0Markdown, sha: 'sha-p0-long' } : undefined),
      };
      const sections = await readWakeSources([], ctx as never, vault);
      return sections.join('\n');
    };

    const hour0 = await readP0At('2026-12-01T08:00:00.000Z');
    const hour1 = await readP0At('2026-12-01T09:00:00.000Z');
    const hour2 = await readP0At('2026-12-01T10:00:00.000Z');
    const combined = `${hour0}\n${hour1}\n${hour2}`;

    expect(hour0).toContain('Current priorities from vault p0.md @ sha-p0-long');
    expect(combined).toContain('Privat & Økonomi');
    expect(combined).toContain('realkreditlån');
    expect(combined).toContain('Sundhed');
    expect(combined).toContain('Senere Område');
    expect(combined).not.toContain('UltraSecretValue123');
    // Bounded per wake (never recites the entire note) and overflow rotates across hours.
    expect(hour0.length).toBeLessThan(p0Markdown.length);
    expect(hour1).not.toBe(hour0);
  });
});
