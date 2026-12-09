import { describe, expect, it, vi } from 'vitest';
import { readLooseEnds, readWakeSources } from './wake-sources.js';
import { createXSource, searchRecentX } from '../../proactive/sources/x.js';
import { defaultProactiveSettings } from '../../proactive/store.js';
import { contextOnlyReason } from '../../proactive/events/types.js';
import { createTodosSource } from '../../proactive/sources/todos.js';
import type { SourceContext } from '../../proactive/types.js';
import { GoogleApiError, type GoogleApiClient } from '../../google/api-client.js';
import { comingUpMailQuery, dateForms } from './coming-up.js';
import { mailCalendarCheck } from './wake.js';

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
  it('reads the current priorities without searching X or resurfacing legacy post copies', async () => {
    const ctx = context();
    const source = createXSource('test-token', { read: async path => file(path, 'query: handoffs') },
      vi.fn(() => { throw Error('unexpected network request'); }));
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

  it('sends only the explicit search, shares concurrent reads and never searches on polling or when disabled', async () => {
    const query = '(from:Example OR "product news") -is:retweet';
    const vault = { read: async (path: string) => file(path, 'Private unrelated text\nquery: ' + query) };
    const fetcher = vi.fn(async (url: URL | RequestInfo) => {
      expect(String(url)).toContain('https://api.x.com/2/tweets/search/recent?');
      return Response.json({
        meta: { result_count: 1 }, data: [{ id: '123', text: 'A release', created_at: '2026-11-26T10:00Z' }],
      });
    });
    const source = createXSource('test-token', vault, fetcher);
    const ctx = context();
    expect((await source.read({ ...ctx, admittedWake: false })).facts).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
    const [one, two] = await Promise.all([source.read(ctx), source.read(ctx)]);
    expect(one.facts[0]?.ref).toBe('x:post:123');
    expect(two).toEqual(one);
    expect((await source.read({ ...ctx, admittedWake: false })).facts).toEqual(one.facts);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((fetcher.mock.calls[0]![0] as URL).searchParams.get('query')).toBe(query);
    ctx.settings.sources.x = false;
    expect((await source.read(ctx)).facts).toEqual([]);
    expect(await readWakeSources([source], { ...ctx, admittedWake: false })).toEqual([]);
  });

  it('returns the provider failure and reuses it during the cooldown', async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 429 }));
    const source = createXSource('test-token', { read: async path => file(path, 'query: football') }, fetcher);
    const ctx = context();
    for (let i = 0; i < 2; i++) expect((await source.read(ctx)).reason).toBe('rate_limited');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('carries the whole-days calendar and the mail that mentions those days, however old, in every wake', async () => {
    // 09:00Z on 27 November is 10:00 in Copenhagen: the days are 27, 28 and 29 November.
    expect(dateForms('2026-11-28')).toEqual(expect.arrayContaining([
      '2026-11-28', '28.11.2026', '28/11/2026', '28.11.26', '28/11', '11/28/2026', '28 november', 'nov 28', '28th november', 'november 28th',
    ]));
    expect(comingUpMailQuery('2026-11-28')).toMatch(/^\{"2026-11-28" .*"nov 28th"\} -category:promotions -category:social before:1795820400$/u);
    const lists: string[] = [];
    const byDay: Record<string, { id: string; threadId: string }[]> = {
      '2026-11-27': [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't2' }],
      '2026-11-28': [{ id: 'm3', threadId: 't1' }, { id: 'm4', threadId: 't3' }],
      '2026-11-29': [{ id: 'm5', threadId: 't4' }],
    };
    const message = (id: string) => ({
      id, internalDate: String(Date.UTC(2026, 9, 30)), snippet: id === 'm5' ? 'Your one-time password is 123456' : `Invented stay ${id} &amp; check-in from 15:00`,
      payload: { headers: [{ name: 'From', value: 'Invented Stays <stays@example.test>' }, { name: 'Subject', value: `Confirmation ${id}` }] },
    });
    const google = (failMail = false): GoogleApiClient => ({
      async request(api, path) {
        if (api === 'calendar') return { items: [{ id: 'e1', summary: 'Invented dentist', start: { dateTime: '2026-11-29T08:00:00Z' }, end: { dateTime: '2026-11-29T09:00:00Z' } }] };
        if (failMail) throw new GoogleApiError('forbidden', 403);
        const url = new URL(path, 'https://gmail.test');
        if (url.pathname === '/users/me/messages') {
          const q = url.searchParams.get('q')!;
          lists.push(q);
          return { messages: byDay[Object.keys(byDay).find((key) => q.includes(`"${key}"`))!] };
        }
        return message(url.pathname.split('/').at(-1)!);
      },
    });
    const ctx = context();
    const sections = await readWakeSources([], ctx, undefined, undefined, google());
    expect(lists).toHaveLength(3);
    expect(sections[0]).toMatch(/^Calendar for 2026-11-27, 2026-11-28, 2026-11-29 \(whole days, source data\): .*Invented dentist/u);
    const mail = sections[1]!;
    const rows = JSON.parse(/: (\[.*\])$/mu.exec(mail)![1]!) as { threadId: string; mentions: string; snippet: string; from: string }[];
    // In turn from each day, one row per thread; the row whose text carries a credential (t4) is left out.
    expect(rows.map(({ threadId, mentions }) => [threadId, mentions])).toEqual([['t1', '2026-11-27'], ['t2', '2026-11-27'], ['t3', '2026-11-28']]);
    expect(rows[0]).toMatchObject({ from: 'Invented Stays', snippet: 'Invented stay m1 & check-in from 15:00' });
    expect(mail.endsWith(mailCalendarCheck)).toBe(true);
    // A failed search says so; with the mail switch off Gmail is not asked at all.
    expect((await readWakeSources([], ctx, undefined, undefined, google(true)))[1])
      .toBe('Coming up in mail is unavailable (not_authorised); this wake cannot compare mail with the calendar.');
    ctx.settings.sources.mail = false;
    lists.length = 0;
    expect((await readWakeSources([], ctx, undefined, undefined, google())).join(' ')).not.toContain('Coming up in mail');
    expect(lists).toHaveLength(0);
  });
});
