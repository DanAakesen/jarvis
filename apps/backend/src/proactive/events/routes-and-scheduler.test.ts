import { proactiveSettingsFromRow } from '../../database/proactive-store.js';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createProactiveScheduler } from '../scheduler.js';
import { registerProactiveRoutes, type ProactiveRouteOptions } from '../routes.js';
import { registerItemRoutes } from '../item-routes.js';
import { createMemoryProactiveStore } from '../store.js';
import { resolveCopenhagenLocalInstant } from '../time.js';
import { createMemoryEventQueueStore } from './event-queue.js';
import { wakeFacts, wakeLogEntry } from '../wake-log.js';
import { createMemoryOutreachStore } from './outreach-store.js';
import { outreachRevision } from '../feedback.js';
import { createEventPath } from './wiring.js';
import type { PiSituationService } from '../../pi/situation.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-11-15T02:00:00.000Z');

async function build(caller: string | null = OWNER, xStatus?: ProactiveRouteOptions['xStatus']) {
  const app = Fastify();
  app.decorateRequest('principal', null);
  app.addHook('onRequest', async (request) => {
    (request as unknown as { principal: unknown }).principal = caller ? { objectId: caller } : null;
  });
  const store = createMemoryProactiveStore(OWNER);
  const outreach = createMemoryOutreachStore(undefined, store.items);
  registerItemRoutes(app as never, { ownerObjectId: OWNER, items: store.items, outreach: () => outreach });
  registerProactiveRoutes(app as never, {
    store, ownerObjectId: OWNER, todoWritesEnabled: false, alertsEnabled: true, pushEnabled: true,
    databaseAvailable: false, now: () => NOW, outreach,
    ...(xStatus ? { xStatus } : {}),
  });
  await app.ready();
  const item = await store.items.upsertFinding({
    dedupeKey: 'outreach:b:0', title: 'Deploy failed', body: 'Main is red', category: 'status', suggestionScope: 'unknown',
    urgency: 'normal', dueAt: null, evidence: [], runId: null,
  });
  const record = await outreach.create({
    decision: { eventIds: ['e'], tier: 'medium', title: 'Deploy failed', body: 'Main is red', why: 'w', category: 'status' },
    batchId: 'b', itemId: item.id,
  }, NOW);
  return { app, store, outreach, item, record };
}

it('round trips feed importance through legacy writes, revision conflicts and SQL row reload', async () => {
  const { app } = await build();
  const url = '/proactive/settings';
  const save = (payload: Record<string, unknown>) => app.inject({ method: 'PATCH', url, payload });
  try {
    const initial = (await app.inject({ method: 'GET', url })).json();
    expect(initial.newsFeedItems).toEqual(initial.newsFeeds.map((url: string) => ({ url, priority: 'normal' })));
    const a = 'https://example.test/one';
    const b = 'https://example.test/two';
    const newsFeedItems = [{ url: a, priority: 'critical' }, { url: b, priority: 'high' }];
    const expectedRevision = initial.revision;
    for (const payload of [{ newsFeedItems }, { newsFeeds: [], newsFeedItems, expectedRevision },
      { newsFeedItems: [newsFeedItems[0], { url: a + '#other', priority: 'high' }], expectedRevision },
      { newsFeedItems: [{ url: a, priority: 'urgent' }], expectedRevision },
      { newsFeedItems: [{ url: 'https://127.0.0.1/rss', priority: 'critical' }], expectedRevision }]) {
      expect((await save(payload)).statusCode).toBe(400);
    }
    const saved = (await save({ newsFeedItems, expectedRevision })).json();
    expect(saved).toMatchObject({ newsFeedItems, newsFeeds: [a, b], sources: initial.sources, categories: initial.categories });
    const updated = (await save({ newsFeedItems: [newsFeedItems[0], { url: b, priority: 'normal' }],
      expectedRevision: saved.revision })).json();
    expect(updated.revision).not.toBe(saved.revision);
    expect((await save({ newsFeedItems, expectedRevision: saved.revision })).statusCode).toBe(409);
    const legacy = (await save({ newsFeeds: [b, a.replace('example', 'EXAMPLE'), a + '?new'] })).json();
    expect(legacy.newsFeedItems.map((item: { priority: string }) => item.priority)).toEqual(['normal', 'critical', 'normal']);
    const row = { paused: false, monthly_budget_dkk: 50, background_turns_per_day: 10, sources_json: '{}',
      categories_json: null, suggestion_scope: null, brain_instructions: null, news_feeds_json: JSON.stringify(newsFeedItems) };
    expect(proactiveSettingsFromRow(row)).toMatchObject({ newsFeeds: [a, b], newsFeedItems });
    expect(proactiveSettingsFromRow({ ...row, news_feeds_json: JSON.stringify([b]) }).newsFeeds).toEqual([b]);
  } finally { await app.close(); }
});

it('can start and run the brain when follow-up reconciliation temporarily fails', async () => {
  const start = vi.fn(async () => {});
  const tick = vi.fn(async () => {});
  const synchronizeFollowUps = vi.fn()
    .mockRejectedValueOnce(new Error('Temporary source failure'))
    .mockResolvedValueOnce({ changed: true });
  const wake = vi.fn();
  const events = createEventPath({
    enabled: false, ownerObjectId: OWNER, store: createMemoryProactiveStore(OWNER), sources: [], now: () => NOW,
    brain: () => ({ start, tick, wake }),
    situation: { attachEvents: vi.fn(), synchronizeFollowUps } as unknown as PiSituationService,
  })!;
  try {
    await events.start();
    expect(start).toHaveBeenCalledOnce();
    await events.tick(new AbortController().signal);
    await events.tick(new AbortController().signal);
    expect(tick).toHaveBeenCalledTimes(2);
    expect(synchronizeFollowUps).toHaveBeenCalledTimes(2);
    expect(wake).toHaveBeenCalledOnce();
  } finally { await events.stop(); }
});

describe('finding dismissal', () => {
  it('archives the selected item by ID and filters history before applying the page limit', async () => {
    const { app, store, item } = await build();
    try {
      for (let i = 0; i < 55; i++) {
        await store.items.upsertFinding({ dedupeKey: String(i), title: 'Separate item', body: 'Body',
          category: 'status', urgency: 'normal', dueAt: null, evidence: [], runId: null });
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await app.inject({ method: 'POST', url: '/proactive/items/' + item.id + '/feedback', payload: { action: 'dismiss' } });
        expect(result.json()).toMatchObject({ id: item.id, state: 'dismissed' });
      }
      const open = await app.inject({ method: 'GET', url: '/proactive/items?state=open&limit=100' });
      expect(open.json().items).toHaveLength(55);
      expect(open.json().items).not.toContainEqual(expect.objectContaining({ id: item.id }));
      const earlier = await app.inject({ method: 'GET', url: '/proactive/items?state=earlier&limit=1' });
      expect(earlier.json().items).toMatchObject([{ id: item.id, state: 'dismissed' }]);
    } finally { await app.close(); }
  });

  it('resolves a tomorrow snooze preset on the server to next-day 07:00 Copenhagen time', async () => {
    const { app, item } = await build();
    try {
      // NOW is 2026-11-15T02:00:00Z (03:00 CET, before 05:00); finding snooze still targets the next day at 07:00 CET.
      const preset = await app.inject({
        method: 'POST', url: '/proactive/items/' + item.id + '/feedback',
        payload: { action: 'snooze', preset: 'tomorrow' },
      });
      expect(preset.statusCode).toBe(200);
      expect(preset.json()).toMatchObject({ id: item.id, state: 'snoozed', snoozedUntil: '2026-11-16T06:00:00.000Z' });
      const explicit = await app.inject({
        method: 'POST', url: '/proactive/items/' + item.id + '/feedback',
        payload: { action: 'snooze', snoozeUntil: '2026-11-16T08:00:00.000Z' },
      });
      expect(explicit.statusCode).toBe(200);
      expect(explicit.json()).toMatchObject({ id: item.id, state: 'snoozed', snoozedUntil: '2026-11-16T08:00:00.000Z' });
      for (const payload of [
        { action: 'snooze' },
        { action: 'snooze', preset: 'next_week' },
        { action: 'snooze', preset: 'tomorrow', snoozeUntil: '2026-11-16T06:00:00.000Z' },
        { action: 'dismiss', preset: 'tomorrow' },
      ]) {
        const rejected = await app.inject({ method: 'POST', url: '/proactive/items/' + item.id + '/feedback', payload });
        expect(rejected.statusCode).toBe(400);
      }
    } finally { await app.close(); }
  });
});

describe('X source status', () => {
  it('uses the live stream status and honours the source switch', async () => {
    type Status = ReturnType<NonNullable<ProactiveRouteOptions['xStatus']>>;
    let live: Status = { state: 'ok', reason: null, observedAt: NOW.toISOString() };
    const { app, store } = await build(OWNER, () => live);
    await store.settings.patch({ sources: { x: true } });
    async function readX() {
      const result = await app.inject({ method: 'GET', url: '/proactive/status' });
      expect(result.statusCode).toBe(200);
      return result.json().sources.find((entry: { id: string }) => entry.id === 'x');
    }
    try {
      expect(await readX()).toMatchObject({ ...live, enabled: true });
      live = { ...live, state: 'unavailable', reason: 'rate_limited' };
      expect(await readX()).toMatchObject({ ...live, enabled: true });
      await store.settings.patch({ sources: { x: false } });
      expect(await readX()).toMatchObject({ enabled: false, state: 'disabled', reason: null });
    } finally { await app.close(); }
  });
});

describe('owner wake log', () => {
  it('reads a bounded private page including a reflection without any Inbox or Chat delivery', async () => {
    const url = '/proactive/wakes';
    for (const [caller, expected] of [[null, 401], ['99999999-9999-4999-8999-999999999999', 403]] as const) {
      const { app } = await build(caller);
      try { expect((await app.inject({ url })).statusCode).toBe(expected); } finally { await app.close(); }
    }
    const { app, store } = await build();
    const read = vi.spyOn(store, 'recentWakes');
    try {
      await store.spend.record({ runId: OWNER, month: '2026-11', inputTokens: 0, outputTokens: 0, estimatedDkk: 0,
        createdAt: NOW, wake: { trigger: 'reflection', ok: true, profile: true } });
      for (const query of ['?limit=0', '?limit=51', '?limit=2&limit=1', '?owner=other']) {
        expect((await app.inject({ url: url + query })).statusCode).toBe(400);
      }
      expect(read).not.toHaveBeenCalled();
      const page = await app.inject({ url });
      expect(page.headers['cache-control']).toBe('private, no-store');
      expect(page.json().wakes).toMatchObject([{ at: NOW.toISOString(), trigger: 'reflection', outcomes: [{ code: 'profile' }], messages: [] }]);
      expect(read).toHaveBeenCalledWith(20);
      read.mockRejectedValueOnce(new Error('private data'));
      const failed = await app.inject({ url: url + '?limit=50' });
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toEqual({ error: 'wake_log_unavailable' });
      expect(read).toHaveBeenLastCalledWith(50);
    } finally { await app.close(); }
  });

  it('only credits confirmed writes and keeps untrusted strings out of facts and outcome lines', () => {
    const row = { id: OWNER, at: NOW, eventCount: 1, source: 'private source', scheduled: false,
      turnOutcome: 'ok', result: 'action', facts: null, messages: [], actions: [], events: [] };
    expect(wakeLogEntry(row)).toMatchObject({ trigger: 'event', outcomes: [{ code: 'unknown' }] });
    expect(wakeLogEntry({ ...row, running: true, result: 'silence' }).outcomes.map(item => item.code)).toEqual(['running']);
    expect(wakeLogEntry({ ...row, result: 'silence' }).outcomes[0]?.code).toBe('quiet');
    const facts = wakeFacts('mail', true, { runId: OWNER, wrote: [], looked: [],
      sent: [{ messageId: '4', needs: 'unsure', text: 'private question', title: 'private title' }] }, 1);
    const wake = wakeLogEntry({ ...row, facts, actions: [
      { tool: 'calendar_create_event', certainty: 'unconfirmed' }, { tool: 'private', certainty: 'reported' },
      { tool: 'vault_task_create', certainty: 'failed' }, { tool: 'vault_task_create', certainty: 'confirmed' },
    ], events: ['background_outreach:quiet:unchanged', 'digest chose silence:private', 'review exhausted',
      'action unfinished:owner notified'].map(outcome => ({ outcome })) });
    expect(wake.outcomes).toMatchObject([{ code: 'unverified', count: 2 }, { code: 'write_failed' }, { code: 'task' },
      { code: 'quiet', reason: 'unchanged' }, { code: 'exhausted' }, { code: 'unfinished' }, { code: 'asked' }]);
    expect(JSON.stringify({ facts, wake })).not.toContain('private');
    // The server's notice about an X post it could not read in time (#2226) never shows as an unknown outcome.
    expect(wakeLogEntry({ ...row, events: ['unread:text_unavailable:owner_notified', 'unread:text_unavailable:owner_already_notified',
      'unread:text_unavailable:notice_failed', 'x unread notice pending', 'unread:text_unavailable'].map(outcome => ({ outcome })) })
      .outcomes.map(item => item.code)).toEqual(['unread_told', 'unread_told_before', 'unread_notice_failed', 'notice_pending', 'unread']);
  });
});

describe('run history of a held outreach', () => {
  it('serves the hold reason without the refusal code, which clients that predate it would not parse', async () => {
    const { app, store } = await build();
    try {
      const claim = (await store.runs.claim({ trigger: 'manual', slot: null, now: NOW }))!;
      await store.runs.finish(claim.run.id, claim.generation, 'done', 'background_outreach:held:missing_evidence:no_match', 0, NOW);
      expect(await store.runs.latest()).toMatchObject({ reason: 'background_outreach:held:missing_evidence:no_match' });
      const status = await app.inject({ method: 'GET', url: '/proactive/status' });
      expect(status.json().lastRun).toMatchObject({ reason: 'background_outreach:held:missing_evidence' });
      const runs = await app.inject({ method: 'GET', url: '/proactive/runs' });
      expect(runs.json().runs).toMatchObject([{ reason: 'background_outreach:held:missing_evidence' }]);
    } finally { await app.close(); }
  });
});

describe('outreach thumbs', () => {
  it('persists and undoes fewer-like-this feedback independently of dismissing or rating the finding', async () => {
    const { app, store, item } = await build();
    for (const action of ['fewer', 'fewer', 'undo_fewer']) {
      const reply = await app.inject({ method: 'POST', url: '/proactive/items/' + item.id + '/feedback', payload: { action } });
      expect(reply.statusCode).toBe(200);
      expect(await store.items.get(item.id)).toMatchObject({ fewerLikeThis: action === 'fewer', state: 'new', feedback: null });
    }
    await app.close();
  });

  it('stores a thumbs rating with a note and mirrors it onto the finding', async () => {
    const { app, store, outreach, item, record } = await build();
    const response = await app.inject({ method: 'POST', url: `/proactive/outreach/${record.id}/feedback`, payload: { rating: 'down', note: 'too noisy' } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.json()).toMatchObject({ rating: 'down', ratingNote: 'too noisy' });
    expect(typeof response.json().ratedAt).toBe('string');
    const firstRatedAt = response.json().ratedAt;
    const duplicate = await app.inject({ method: 'POST', url: `/proactive/outreach/${record.id}/feedback`, payload: { rating: 'down', note: 'too noisy' } });
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json().ratedAt).toBe(firstRatedAt);
    expect((await outreach.get(record.id))?.rating).toBe('down');
    expect((await store.items.get(item.id, false))?.feedback).toBe('wrong');
    await app.close();
  });

  it('keeps the outreach rating in step when the finding is rated on the Proactive page', async () => {
    const { app, outreach, item, record } = await build();
    const response = await app.inject({ method: 'POST', url: `/proactive/items/${item.id}/feedback`, payload: { action: 'useful' } });
    expect(response.statusCode).toBe(200);
    expect((await outreach.get(record.id))?.rating).toBe('up');
    await app.close();
  });

  describe('linked finding and outreach stay in step', () => {
    const rateOutreach = (app: Awaited<ReturnType<typeof build>>['app'], id: string, payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: `/proactive/outreach/${id}/feedback`, payload });
    const rateItem = (app: Awaited<ReturnType<typeof build>>['app'], id: string, action: string, extra: Record<string, unknown> = {}) =>
      app.inject({ method: 'POST', url: `/proactive/items/${id}/feedback`, payload: { action, ...extra } });

    it('saves neither side when the finding write fails, and an identical retry then succeeds', async () => {
      const { app, store, outreach, item, record } = await build();
      vi.spyOn(store.items, 'applyFeedback').mockRejectedValueOnce(new Error('database unavailable'));
      const failed = await rateOutreach(app, record.id, { rating: 'down', note: 'noisy' });
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toEqual({ error: 'feedback_write_unavailable' });
      expect(await outreach.get(record.id)).toMatchObject({ rating: null, ratingNote: null, ratedAt: null });
      expect((await store.items.get(item.id))?.feedback).toBeNull();
      const retry = await rateOutreach(app, record.id, { rating: 'down', note: 'noisy' });
      expect(retry.statusCode).toBe(200);
      expect(await outreach.get(record.id)).toMatchObject({ rating: 'down', ratingNote: 'noisy' });
      expect((await store.items.get(item.id))?.feedback).toBe('wrong');
      await app.close();
    });

    it('repairs a legacy finding that disagrees with the rating, toward the outreach, and keeps its state', async () => {
      const { app, store, outreach, item, record } = await build();
      await store.items.applyFeedback(item.id, 'dismiss');
      await rateOutreach(app, record.id, { rating: 'up', note: 'kept' });
      await store.items.applyFeedback(item.id, 'wrong');
      expect((await store.items.get(item.id))?.feedback).toBe('wrong');
      expect((await rateOutreach(app, record.id, { rating: 'up', note: 'kept' })).statusCode).toBe(200);
      expect(await store.items.get(item.id)).toMatchObject({ feedback: 'useful', state: 'dismissed' });
      expect(await outreach.get(record.id)).toMatchObject({ rating: 'up', ratingNote: 'kept' });
      await app.close();
    });

    it('saves neither side when the finding-first write fails, and an identical retry then succeeds', async () => {
      const { app, store, outreach, item, record } = await build();
      vi.spyOn(store.items, 'applyFeedback').mockRejectedValueOnce(new Error('database unavailable'));
      const failed = await rateItem(app, item.id, 'useful');
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toEqual({ error: 'feedback_write_unavailable' });
      expect((await outreach.get(record.id))?.rating).toBeNull();
      expect((await store.items.get(item.id))?.feedback).toBeNull();
      expect((await rateItem(app, item.id, 'useful')).statusCode).toBe(200);
      expect((await outreach.get(record.id))?.rating).toBe('up');
      expect((await store.items.get(item.id))?.feedback).toBe('useful');
      await app.close();
    });

    it('keeps a same-rating note and the finding\'s unrelated state when the finding is rated again', async () => {
      const { app, store, outreach, item, record } = await build();
      await rateOutreach(app, record.id, { rating: 'up', note: 'keep me' });
      await store.items.applyFeedback(item.id, 'fewer');
      await store.items.applyFeedback(item.id, 'dismiss');
      expect((await rateItem(app, item.id, 'useful')).statusCode).toBe(200);
      expect(await outreach.get(record.id)).toMatchObject({ rating: 'up', ratingNote: 'keep me' });
      expect(await store.items.get(item.id)).toMatchObject({ feedback: 'useful', state: 'dismissed', fewerLikeThis: true });
      await app.close();
    });

    it('drops the opposite rating\'s note and stamps a changed finding vote, but leaves an identical one alone', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-11-15T03:00:00.000Z'));
        const { app, outreach, item, record } = await build();
        await rateOutreach(app, record.id, { rating: 'down', note: 'too noisy' });
        vi.setSystemTime(new Date('2026-11-15T04:00:00.000Z'));
        expect((await rateItem(app, item.id, 'wrong')).statusCode).toBe(200);
        expect(await outreach.get(record.id)).toMatchObject({ rating: 'down', ratingNote: 'too noisy', ratedAt: '2026-11-15T03:00:00.000Z' });
        vi.setSystemTime(new Date('2026-11-15T05:00:00.000Z'));
        expect((await rateItem(app, item.id, 'useful')).statusCode).toBe(200);
        expect(await outreach.get(record.id)).toMatchObject({ rating: 'up', ratingNote: null, ratedAt: '2026-11-15T05:00:00.000Z' });
        await app.close();
      } finally { vi.useRealTimers(); }
    });

    it('applies explicit note edits and clears, and a new note on the same rating is a change', async () => {
      const { app, outreach, record } = await build();
      await rateOutreach(app, record.id, { rating: 'up', note: 'first' });
      expect((await rateOutreach(app, record.id, { rating: 'up', note: 'second' })).json()).toMatchObject({ rating: 'up', ratingNote: 'second' });
      expect((await rateOutreach(app, record.id, { rating: 'up' })).json()).toMatchObject({ rating: 'up', ratingNote: null });
      expect((await outreach.get(record.id))?.ratingNote).toBeNull();
      await app.close();
    });

    it('keeps the vote time through a note added, edited or cleared, and restamps only a real switch', async () => {
      let clock = new Date('2026-11-15T03:00:00.000Z');
      const store = createMemoryOutreachStore(() => clock);
      const decision = { eventIds: ['e1'], tier: 'medium' as const, title: 'Deploy failed', body: 'Main is red.', why: 'blocks', category: 'status' as const };
      const created = await store.create({ decision, batchId: randomUUID(), itemId: randomUUID() }, clock);
      const at = (hour: number) => { clock = new Date(`2026-11-15T0${hour}:00:00.000Z`); };
      expect(await store.rate(created.id, 'up', null)).toMatchObject({ rating: 'up', ratingNote: null, ratedAt: '2026-11-15T03:00:00.000Z' });
      at(4);
      expect(await store.rate(created.id, 'up', 'first')).toMatchObject({ ratingNote: 'first', ratedAt: '2026-11-15T03:00:00.000Z' });
      at(5);
      expect(await store.rate(created.id, 'up', 'second')).toMatchObject({ ratingNote: 'second', ratedAt: '2026-11-15T03:00:00.000Z' });
      at(6);
      expect(await store.rate(created.id, 'up', null)).toMatchObject({ ratingNote: null, ratedAt: '2026-11-15T03:00:00.000Z' });
      at(7);
      expect(await store.rate(created.id, 'down', 'noisy')).toMatchObject({ rating: 'down', ratingNote: 'noisy', ratedAt: '2026-11-15T07:00:00.000Z' });
      at(8);
      expect(await store.rate(created.id, 'down', 'noisier')).toMatchObject({ ratingNote: 'noisier', ratedAt: '2026-11-15T07:00:00.000Z' });
      expect(await store.rateByItem(created.itemId!, 'down')).toBe(true);
      expect(await store.get(created.id)).toMatchObject({ ratingNote: 'noisier', ratedAt: '2026-11-15T07:00:00.000Z' });
      at(9);
      expect(await store.rate(created.id, 'up', 'noisier')).toMatchObject({ rating: 'up', ratedAt: '2026-11-15T09:00:00.000Z' });
    });

    it('lets a vote on an older outreach row stay on that row and leave the finding with the newest one', async () => {
      const applyFeedback = vi.fn(async () => undefined);
      const store = createMemoryOutreachStore(undefined, { applyFeedback } as never);
      const decision = { eventIds: ['e1'], tier: 'medium' as const, title: 'Deploy failed', body: 'Main is red.', why: 'blocks', category: 'status' as const };
      const itemId = randomUUID();
      const older = await store.create({ decision, batchId: randomUUID(), itemId }, new Date('2026-11-15T03:00:00.000Z'));
      const newest = await store.create({ decision, batchId: randomUUID(), itemId }, new Date('2026-11-15T04:00:00.000Z'));
      await store.rate(newest.id, 'down', 'newer note');
      applyFeedback.mockClear();
      expect(await store.rate(older.id, 'up', 'older note')).toMatchObject({ rating: 'up', ratingNote: 'older note' });
      expect(applyFeedback).not.toHaveBeenCalled();
      expect(await store.get(newest.id)).toMatchObject({ rating: 'down', ratingNote: 'newer note' });
      await store.rate(newest.id, 'up', null);
      expect(applyFeedback).toHaveBeenCalledExactlyOnceWith(itemId, 'useful');
    });

    const heldApply = (store: Awaited<ReturnType<typeof build>>['store'], action: string) => {
      const real = store.items.applyFeedback.bind(store.items);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let held = false;
      vi.spyOn(store.items, 'applyFeedback').mockImplementation(async (...args) => {
        if (args[1] === action && !held) { held = true; await gate; }
        return real(...args);
      });
      return { release, isHeld: () => held };
    };

    it('ends on one value when the Outreach thumb is in flight and the finding is rated from the other device', async () => {
      const { app, store, outreach, item, record } = await build();
      const hold = heldApply(store, 'useful');
      const first = rateOutreach(app, record.id, { rating: 'up' });
      await vi.waitFor(() => expect(hold.isHeld()).toBe(true));
      const second = rateItem(app, item.id, 'wrong');
      hold.release();
      expect([(await first).statusCode, (await second).statusCode]).toEqual([200, 200]);
      expect((await outreach.get(record.id))?.rating).toBe('down');
      expect((await store.items.get(item.id))?.feedback).toBe('wrong');
      await app.close();
    });

    it('ends on one value when the finding thumb is in flight and the Outreach thumb arrives from the other device', async () => {
      const { app, store, outreach, item, record } = await build();
      const hold = heldApply(store, 'wrong');
      const first = rateItem(app, item.id, 'wrong');
      await vi.waitFor(() => expect(hold.isHeld()).toBe(true));
      const second = rateOutreach(app, record.id, { rating: 'up', note: 'actually fine' });
      hold.release();
      expect([(await first).statusCode, (await second).statusCode]).toEqual([200, 200]);
      expect(await outreach.get(record.id)).toMatchObject({ rating: 'up', ratingNote: 'actually fine' });
      expect((await store.items.get(item.id))?.feedback).toBe('useful');
      await app.close();
    });

    describe('conditional writes with a revision', () => {
      it('shows a revision, rejects a stale one with the current vote and keeps the other device\'s note', async () => {
        const { app, store, outreach, item, record } = await build();
        const listed = (await app.inject({ method: 'GET', url: '/proactive/outreach?limit=5' })).json().outreach[0];
        expect(listed.revision).toMatch(/^[0-9a-f]{64}$/u);
        const phone = await rateOutreach(app, record.id, { rating: 'up', note: 'phone note', expectedRevision: listed.revision });
        expect(phone.statusCode).toBe(200);
        const stale = await rateOutreach(app, record.id, { rating: 'down', note: 'desktop note', expectedRevision: listed.revision });
        expect(stale.statusCode).toBe(409);
        expect(stale.json()).toMatchObject({ error: 'outreach_rating_changed', current: { rating: 'up', ratingNote: 'phone note', revision: phone.json().revision } });
        expect(await outreach.get(record.id)).toMatchObject({ rating: 'up', ratingNote: 'phone note' });
        expect((await store.items.get(item.id))?.feedback).toBe('useful');
        const fresh = await rateOutreach(app, record.id, { rating: 'down', note: 'desktop note', expectedRevision: phone.json().revision });
        expect(fresh.statusCode).toBe(200);
        expect((await store.items.get(item.id))?.feedback).toBe('wrong');
        await app.close();
      });

      it('accepts a retry of a vote that already landed, even with the old revision', async () => {
        const { app, record } = await build();
        const { revision } = (await app.inject({ method: 'GET', url: '/proactive/outreach?limit=5' })).json().outreach[0];
        const first = await rateOutreach(app, record.id, { rating: 'down', note: 'noisy', expectedRevision: revision });
        const retry = await rateOutreach(app, record.id, { rating: 'down', note: 'noisy', expectedRevision: revision });
        expect(retry.statusCode).toBe(200);
        expect(retry.json().ratedAt).toBe(first.json().ratedAt);
        await app.close();
      });

      it('rejects a vote that changed while the conditional write was waiting', async () => {
        const { app, store, outreach, item, record } = await build();
        const { revision } = (await app.inject({ method: 'GET', url: '/proactive/outreach?limit=5' })).json().outreach[0];
        const hold = heldApply(store, 'wrong');
        const winner = rateItem(app, item.id, 'wrong');
        await vi.waitFor(() => expect(hold.isHeld()).toBe(true));
        const loser = rateOutreach(app, record.id, { rating: 'up', note: 'stale', expectedRevision: revision });
        hold.release();
        expect((await winner).statusCode).toBe(200);
        const rejected = await loser;
        expect(rejected.statusCode).toBe(409);
        expect(await outreach.get(record.id)).toMatchObject({ rating: 'down', ratingNote: null });
        expect((await store.items.get(item.id))?.feedback).toBe('wrong');
        await app.close();
      });

      it('rejects a malformed revision and answers 404 for an unknown outreach', async () => {
        const { app, record } = await build();
        expect((await rateOutreach(app, record.id, { rating: 'up', expectedRevision: 'nope' })).statusCode).toBe(400);
        expect((await rateOutreach(app, randomUUID(), { rating: 'up', expectedRevision: 'a'.repeat(64) })).statusCode).toBe(404);
        await app.close();
      });

      it('round-trips the advertised token both ways: each response\'s revision is accepted by the other route, and a used token goes stale', async () => {
        const { app, store, outreach, item, record } = await build();
        const listed = async () => (await app.inject({ method: 'GET', url: '/proactive/outreach?limit=5' })).json().outreach[0].revision as string;
        const first = await listed();
        const byItem = await rateItem(app, item.id, 'wrong', { expectedRevision: first });
        expect(byItem.statusCode).toBe(200);
        expect(byItem.json().outreachRevision).toBe(await listed());
        const byOutreach = await rateOutreach(app, record.id, { rating: 'up', note: 'actually fine', expectedRevision: byItem.json().outreachRevision });
        expect(byOutreach.statusCode).toBe(200);
        expect(byOutreach.json().revision).toBe(await listed());
        const backToItem = await rateItem(app, item.id, 'wrong', { expectedRevision: byOutreach.json().revision });
        expect(backToItem.statusCode).toBe(200);
        expect(backToItem.json().outreachRevision).toBe(await listed());
        // Tokens already used are stale in both directions and change nothing.
        const staleOutreach = await rateOutreach(app, record.id, { rating: 'up', note: 'late', expectedRevision: byOutreach.json().revision });
        expect(staleOutreach.statusCode).toBe(409);
        expect(staleOutreach.json().current.revision).toBe(backToItem.json().outreachRevision);
        const staleItem = await rateItem(app, item.id, 'useful', { expectedRevision: first });
        expect(staleItem.statusCode).toBe(409);
        expect(staleItem.json().current.revision).toBe(backToItem.json().outreachRevision);
        expect(await outreach.get(record.id)).toMatchObject({ rating: 'down', ratingNote: null });
        expect((await store.items.get(item.id))?.feedback).toBe('wrong');
        await app.close();
      });

      it('tells a linked finding, a finding without an outreach and an unreadable lookup apart on the item read, with one lookup', async () => {
        const { app, store, outreach, item, record } = await build();
        const decision = { eventIds: ['e'], tier: 'medium' as const, title: 'Deploy failed', body: 'Main is red', why: 'w', category: 'status' as const };
        const getByItem = vi.spyOn(outreach, 'getByItem');
        const read = async (id: string) => app.inject({ method: 'GET', url: `/proactive/items/${id}` });
        const linked = await read(item.id);
        expect(linked.statusCode).toBe(200);
        expect(linked.headers['cache-control']).toBe('private, no-store');
        expect(linked.json()).toMatchObject({ id: item.id, outreachRevision: outreachRevision(record) });
        expect(getByItem).toHaveBeenCalledTimes(1);
        // The newest of several linked rows is the one that is advertised.
        const newest = await outreach.create({ decision, batchId: 'c', itemId: item.id }, new Date(NOW.getTime() + 60_000));
        await outreach.rate(newest.id, 'down', 'newer');
        expect((await read(item.id)).json().outreachRevision).toBe(outreachRevision({ rating: 'down', ratingNote: 'newer' }));
        const loose = await store.items.upsertFinding({
          dedupeKey: 'plain:1', title: 'Plain', body: 'No notification', category: 'status', suggestionScope: 'unknown',
          urgency: 'normal', dueAt: null, evidence: [], runId: null,
        });
        const unlinked = (await read(loose.id)).json();
        expect(unlinked.outreachRevision).toBeNull();
        expect(Object.hasOwn(unlinked, 'outreachRevision')).toBe(true);
        const missing = await read(randomUUID());
        expect(missing.statusCode).toBe(404);
        expect(missing.headers['cache-control']).toBe('private, no-store');
        getByItem.mockRejectedValueOnce(new Error('database unavailable'));
        const unknown = await read(item.id);
        expect(unknown.statusCode).toBe(200);
        expect(unknown.json()).toMatchObject({ id: item.id, outreachRevisionUnavailable: true });
        expect(Object.hasOwn(unknown.json(), 'outreachRevision')).toBe(false);
        await app.close();
      });

      it('accepts expectedRevision null for a confirmed absence and refuses it once a link exists, even when the link appears mid-write', async () => {
        const { app, store, outreach, item, record } = await build();
        const loose = await store.items.upsertFinding({
          dedupeKey: 'plain:2', title: 'Plain', body: 'No notification', category: 'status', suggestionScope: 'unknown',
          urgency: 'normal', dueAt: null, evidence: [], runId: null,
        });
        const unlinkedVote = await rateItem(app, loose.id, 'wrong', { expectedRevision: null });
        expect(unlinkedVote.statusCode).toBe(200);
        expect(unlinkedVote.json()).toMatchObject({ id: loose.id, feedback: 'wrong', outreachRevision: null });
        expect((await store.items.get(loose.id))?.feedback).toBe('wrong');
        for (const bad of [{ action: 'seen', expectedRevision: null }, { action: 'wrong', expectedRevision: 'nope' }, { action: 'wrong', expectedRevision: 7 }]) {
          expect((await app.inject({ method: 'POST', url: `/proactive/items/${loose.id}/feedback`, payload: bad })).statusCode).toBe(400);
        }
        // A link that existed all along is a conflict for "no link", unless it already holds the requested rating.
        await outreach.rate(record.id, 'up', 'phone note');
        const refused = await rateItem(app, item.id, 'wrong', { expectedRevision: null });
        expect(refused.statusCode).toBe(409);
        expect(refused.json()).toMatchObject({ error: 'outreach_rating_changed', current: { rating: 'up', ratingNote: 'phone note' } });
        expect(await outreach.get(record.id)).toMatchObject({ rating: 'up', ratingNote: 'phone note' });
        expect((await store.items.get(item.id))?.feedback).toBe('useful');
        // The route saw no link, then one appeared before the write: the store refuses it and nothing is overwritten.
        const real = outreach.getByItem.bind(outreach);
        const lookup = vi.spyOn(outreach, 'getByItem').mockResolvedValueOnce(undefined).mockImplementation(real);
        const raced = await rateItem(app, item.id, 'wrong', { expectedRevision: null });
        expect(raced.statusCode).toBe(409);
        expect(raced.json().current).toMatchObject({ rating: 'up', ratingNote: 'phone note' });
        expect(await outreach.get(record.id)).toMatchObject({ rating: 'up', ratingNote: 'phone note' });
        expect((await store.items.get(item.id))?.feedback).toBe('useful');
        // A string revision for a link that is no longer there never becomes a finding-only write: 409 without `current`.
        const token = outreachRevision({ rating: 'up', ratingNote: 'phone note' });
        lookup.mockResolvedValueOnce(undefined);
        const vanished = await rateItem(app, item.id, 'wrong', { expectedRevision: token });
        expect(vanished.statusCode).toBe(409);
        expect(vanished.json()).toEqual({ error: 'outreach_rating_changed' });
        expect((await store.items.get(item.id))?.feedback).toBe('useful');
        await app.close();
      });

      it('rejects a stale finding thumb with the current vote, and keeps the other device\'s note', async () => {
        const { app, store, outreach, item, record } = await build();
        const { revision } = (await app.inject({ method: 'GET', url: '/proactive/outreach?limit=5' })).json().outreach[0];
        const phone = await rateOutreach(app, record.id, { rating: 'down', note: 'phone note', expectedRevision: revision });
        const stale = await rateItem(app, item.id, 'useful', { expectedRevision: revision });
        expect(stale.statusCode).toBe(409);
        expect(stale.json()).toMatchObject({ error: 'outreach_rating_changed', current: { rating: 'down', ratingNote: 'phone note', revision: phone.json().revision } });
        expect(await outreach.get(record.id)).toMatchObject({ rating: 'down', ratingNote: 'phone note' });
        expect((await store.items.get(item.id))?.feedback).toBe('wrong');
        const fresh = await rateItem(app, item.id, 'useful', { expectedRevision: phone.json().revision });
        expect(fresh.statusCode).toBe(200);
        expect(await outreach.get(record.id)).toMatchObject({ rating: 'up', ratingNote: null });
        expect(fresh.json().outreachRevision).toBe((await app.inject({ method: 'GET', url: '/proactive/outreach?limit=5' })).json().outreach[0].revision);
        await app.close();
      });

      it('accepts a finding thumb that matches the vote already saved, with its note, even on an old revision', async () => {
        const { app, store, outreach, item, record } = await build();
        const { revision } = (await app.inject({ method: 'GET', url: '/proactive/outreach?limit=5' })).json().outreach[0];
        await rateOutreach(app, record.id, { rating: 'up', note: 'keep me', expectedRevision: revision });
        await store.items.applyFeedback(item.id, 'wrong');
        const retry = await rateItem(app, item.id, 'useful', { expectedRevision: revision });
        expect(retry.statusCode).toBe(200);
        expect(await outreach.get(record.id)).toMatchObject({ rating: 'up', ratingNote: 'keep me' });
        expect((await store.items.get(item.id))?.feedback).toBe('useful');
        await app.close();
      });

      it('rejects a finding thumb whose vote changed while it was waiting, and saves nothing for it', async () => {
        const { app, store, outreach, item, record } = await build();
        const { revision } = (await app.inject({ method: 'GET', url: '/proactive/outreach?limit=5' })).json().outreach[0];
        const hold = heldApply(store, 'wrong');
        const winner = rateOutreach(app, record.id, { rating: 'down', note: 'noisy' });
        await vi.waitFor(() => expect(hold.isHeld()).toBe(true));
        const loser = rateItem(app, item.id, 'useful', { expectedRevision: revision });
        hold.release();
        expect((await winner).statusCode).toBe(200);
        const rejected = await loser;
        expect(rejected.statusCode).toBe(409);
        expect(rejected.json().current).toMatchObject({ rating: 'down', ratingNote: 'noisy' });
        expect(await outreach.get(record.id)).toMatchObject({ rating: 'down', ratingNote: 'noisy' });
        expect((await store.items.get(item.id))?.feedback).toBe('wrong');
        await app.close();
      });

      it('answers a failed conditional finding thumb with the new 503 and saves neither side', async () => {
        const { app, store, outreach, item, record } = await build();
        const { revision } = (await app.inject({ method: 'GET', url: '/proactive/outreach?limit=5' })).json().outreach[0];
        vi.spyOn(store.items, 'applyFeedback').mockRejectedValueOnce(new Error('database unavailable'));
        const failed = await rateItem(app, item.id, 'wrong', { expectedRevision: revision });
        expect(failed.statusCode).toBe(503);
        expect(failed.json()).toEqual({ error: 'feedback_write_unavailable' });
        expect((await outreach.get(record.id))?.rating).toBeNull();
        expect((await store.items.get(item.id))?.feedback).toBeNull();
        expect((await rateItem(app, item.id, 'wrong', { expectedRevision: revision })).statusCode).toBe(200);
        await app.close();
      });

      it('rejects a revision on any action but a thumb, and never lets a revision for a missing link become a finding-only write', async () => {
        const { app, store, item } = await build();
        expect((await rateItem(app, item.id, 'dismiss', { expectedRevision: 'a'.repeat(64) })).statusCode).toBe(400);
        expect((await rateItem(app, item.id, 'useful', { expectedRevision: 'nope' })).statusCode).toBe(400);
        const alone = await store.items.upsertFinding({
          dedupeKey: 'alone', title: 'Alone', body: 'b', category: 'status', suggestionScope: 'unknown',
          urgency: 'normal', dueAt: null, evidence: [], runId: null,
        });
        const refused = await rateItem(app, alone.id, 'useful', { expectedRevision: 'a'.repeat(64) });
        expect(refused.statusCode).toBe(409);
        expect(refused.json()).toEqual({ error: 'outreach_rating_changed' });
        expect((await store.items.get(alone.id))?.feedback).toBeNull();
        await app.close();
      });

      it('does not write a finding the owner\'s settings hide, and leaves its outreach unchanged', async () => {
        const { app, store, outreach, item, record } = await build();
        await store.settings.patch({ categories: { status: false } });
        expect((await rateItem(app, item.id, 'useful')).statusCode).toBe(404);
        expect((await outreach.get(record.id))?.rating).toBeNull();
        await app.close();
      });
    });

    it('leaves unlinked outreach, a missing finding and the separate Inbox alone', async () => {
      const { app, store, outreach, item, record } = await build();
      const inbox = await store.items.upsertFinding({
        dedupeKey: 'inbox:nudge:2026-11-15', title: 'Reply to Sam', body: 'Waiting', category: 'status', suggestionScope: 'unknown',
        urgency: 'normal', dueAt: null, evidence: [], runId: null,
      });
      const unlinked = await outreach.create({
        decision: { eventIds: ['u'], tier: 'low', title: 'Digest', body: 'b', why: 'w', category: 'status' }, batchId: 'u', itemId: null,
      }, NOW);
      const orphan = await outreach.create({
        decision: { eventIds: ['o'], tier: 'low', title: 'Gone', body: 'b', why: 'w', category: 'status' }, batchId: 'o',
        itemId: '33333333-3333-4333-8333-333333333333',
      }, NOW);
      expect((await rateOutreach(app, unlinked.id, { rating: 'up' })).statusCode).toBe(200);
      expect((await rateOutreach(app, orphan.id, { rating: 'down' })).statusCode).toBe(200);
      expect((await rateItem(app, inbox.id, 'wrong')).statusCode).toBe(200);
      expect(await store.items.get(inbox.id)).toMatchObject({ feedback: 'wrong' });
      expect((await outreach.get(record.id))?.rating).toBeNull();
      expect((await outreach.get(unlinked.id))?.rating).toBe('up');
      expect((await store.items.get(item.id))?.feedback).toBeNull();
      await app.close();
    });
  });

  it('lists recent outreach for the owner', async () => {
    const { app, record } = await build();
    const response = await app.inject({ method: 'GET', url: '/proactive/outreach?limit=5' });
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.json().outreach).toMatchObject([{ id: record.id, tier: 'medium', rating: null, ratedAt: null }]);
    await app.close();
  });

  it.each([
    ['an invalid rating', { rating: 'maybe' }, 400],
    ['an unknown field', { rating: 'up', extra: 1 }, 400],
    ['a control character in the note', { rating: 'up', note: 'a\nb' }, 400],
  ])('rejects %s', async (_label, payload, status) => {
    const { app, record } = await build();
    expect((await app.inject({ method: 'POST', url: `/proactive/outreach/${record.id}/feedback`, payload })).statusCode).toBe(status);
    await app.close();
  });

  it('answers 404 for an unknown outreach and 403 for anyone but the owner', async () => {
    const { app, record } = await build();
    expect((await app.inject({ method: 'POST', url: '/proactive/outreach/22222222-2222-4222-8222-222222222222/feedback', payload: { rating: 'up' } })).statusCode).toBe(404);
    await app.close();
    const stranger = await build('99999999-9999-4999-8999-999999999999');
    expect((await stranger.app.inject({ method: 'POST', url: `/proactive/outreach/${record.id}/feedback`, payload: { rating: 'up' } })).statusCode).toBe(403);
    expect((await stranger.app.inject({ method: 'GET', url: '/proactive/outreach' })).statusCode).toBe(403);
    await stranger.app.close();
  });
});

describe('proactive PI policy', () => {
  it('returns the default procedure and preserves owner edits across unrelated and stale saves', async () => {
    const { app } = await build();
    try {
      const url = '/proactive/settings';
      const initial = (await app.inject({ method: 'GET', url })).json();
      expect(initial.brainInstructions.trim()).toContain('About me profile and priorities');
      expect(initial.brainInstructions.length).toBeLessThanOrEqual(16_000);
      expect(initial.revision).toMatch(/^[a-f0-9]{64}$/u);
      expect(initial).not.toHaveProperty('eventPriority');
      const brainInstructions = 'Read my upcoming appointments.\nNotify me about new clashes.';
      const save = (payload: Record<string, unknown>) => app.inject({ method: 'PATCH', url, payload });
      expect((await save({ brainInstructions })).statusCode).toBe(400);
      for (const invalid of ['  ', 'x'.repeat(16_001)]) {
        expect((await save({ brainInstructions: invalid, expectedRevision: initial.revision })).statusCode).toBe(400);
      }
      const saved = await save({ brainInstructions, expectedRevision: initial.revision });
      expect(saved.statusCode).toBe(200);
      expect(saved.json().revision).not.toBe(initial.revision);
      expect(saved.json()).toMatchObject({ brainInstructions, guidance: '', sources: initial.sources, categories: initial.categories });
      expect(saved.json()).not.toHaveProperty('eventPriority');
      const mixed = await save({ brainInstructions: 'Do not apply this edit.', expectedRevision: saved.json().revision,
        eventPriority: { text: 'LEGACY_ONLY', expectedVersion: 1 } });
      expect(mixed.statusCode).toBe(400);
      const unrelated = await save({ monthlyBudgetDkk: 80, expectedRevision: saved.json().revision });
      expect(unrelated.statusCode).toBe(200);
      expect(unrelated.json()).toMatchObject({ monthlyBudgetDkk: 80, brainInstructions });
      expect(unrelated.json()).not.toHaveProperty('eventPriority');
      expect((await save({ brainInstructions: 'stale edit', expectedRevision: initial.revision })).statusCode).toBe(409);
      expect((await save({ guidance: 'Retired field' })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url })).json().brainInstructions).toBe(brainInstructions);
    } finally {
      await app.close();
    }
  });

  it('keeps the combined allowance in 1-30, exposes monthlyBudgetMaxDkk=1000, and accepts integer 0..1000 budgets', async () => {
    const { app, store } = await build();
    const current = (await app.inject({ method: 'GET', url: '/proactive/settings' })).json();
    expect(current.backgroundTurnsPerDay).toBe(12);
    expect(current.monthlyBudgetDkk).toBe(100);
    expect(current.monthlyBudgetMaxDkk).toBe(1000);
    const status = (await app.inject({ method: 'GET', url: '/proactive/status' })).json();
    expect(status.quietNow).toBe(false);
    const tooMany = await app.inject({
      method: 'PATCH', url: '/proactive/settings',
      payload: { backgroundTurnsPerDay: 31, expectedRevision: current.revision },
    });
    expect(tooMany.statusCode).toBe(400);
    for (const invalid of [-1, 1001, 10.5]) {
      const rejected = await app.inject({
        method: 'PATCH', url: '/proactive/settings',
        payload: { monthlyBudgetDkk: invalid, expectedRevision: current.revision },
      });
      expect(rejected.statusCode).toBe(400);
    }
    const readOnlyCap = await app.inject({
      method: 'PATCH', url: '/proactive/settings',
      payload: { monthlyBudgetMaxDkk: 500, expectedRevision: current.revision },
    });
    expect(readOnlyCap.statusCode).toBe(400);
    const saved = await app.inject({
      method: 'PATCH', url: '/proactive/settings',
      payload: { backgroundTurnsPerDay: 30, monthlyBudgetDkk: 250, expectedRevision: current.revision },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ backgroundTurnsPerDay: 30, monthlyBudgetDkk: 250, monthlyBudgetMaxDkk: 1000 });
    const atCeiling = await app.inject({
      method: 'PATCH', url: '/proactive/settings',
      payload: { monthlyBudgetDkk: 1000, expectedRevision: saved.json().revision },
    });
    expect(atCeiling.statusCode).toBe(200);
    expect(atCeiling.json()).toMatchObject({ monthlyBudgetDkk: 1000, monthlyBudgetMaxDkk: 1000 });
    const atZero = await app.inject({
      method: 'PATCH', url: '/proactive/settings',
      payload: { monthlyBudgetDkk: 0, expectedRevision: atCeiling.json().revision },
    });
    expect(atZero.statusCode).toBe(200);
    expect(atZero.json()).toMatchObject({ monthlyBudgetDkk: 0, monthlyBudgetMaxDkk: 1000 });
    const reloaded = await app.inject({ method: 'GET', url: '/proactive/settings' });
    expect(reloaded.json()).toMatchObject({ backgroundTurnsPerDay: 30, monthlyBudgetDkk: 0, monthlyBudgetMaxDkk: 1000 });
    // A value above the maximum that is already stored (the database allows 40) is read as 30, revision included.
    await store.settings.patch({ backgroundTurnsPerDay: 40 });
    const clamped = (await app.inject({ method: 'GET', url: '/proactive/settings' })).json();
    expect(clamped.backgroundTurnsPerDay).toBe(30);
    expect(clamped.revision).toBe(atZero.json().revision);
    await app.close();
  });

  it('wakes an active consumer when the combined allowance changes', async () => {
    const store = createMemoryProactiveStore(OWNER);
    const changed = vi.fn();
    store.settings.subscribePreferencesChanged(changed);
    await store.settings.patch({ backgroundTurnsPerDay: 5 });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('validates and persists proactive briefing and digest schedule, updates status nextSlotAt/nextDigestAt, and handles DST safely', async () => {
    const { app } = await build();
    try {
      const initial = await app.inject({ method: 'GET', url: '/proactive/settings' });
      expect(initial.headers['cache-control']).toBe('private, no-store');
      expect(initial.json().schedule).toEqual({
        timeZone: 'Europe/Copenhagen',
        briefingTimes: { morning: '07:00', evening: '18:00' },
        digestTimes: ['10:00', '14:00', '20:00'],
      });

      const invalidPayloads = [
        { schedule: {} },
        { schedule: { timeZone: 'America/New_York', briefingTimes: { morning: '07:00', evening: '18:00' } } },
        { schedule: { briefingTimes: { morning: '18:00', evening: '07:00' } } },
        { schedule: { briefingTimes: { morning: '08:00', evening: '08:00' } } },
        { schedule: { digestTimes: [] } },
        { schedule: { digestTimes: ['14:00', '10:00'] } },
        { schedule: { digestTimes: ['08:00', '10:00', '12:00', '14:00', '16:00', '18:00', '20:00'] } },
      ];
      for (const payload of invalidPayloads) {
        const rejected = await app.inject({
          method: 'PATCH', url: '/proactive/settings',
          payload: { ...payload, expectedRevision: initial.json().revision },
        });
        expect(rejected.statusCode).toBe(400);
      }
      const unguarded = await app.inject({
        method: 'PATCH', url: '/proactive/settings',
        payload: { schedule: { digestTimes: ['09:30', '16:30'] } },
      });
      expect(unguarded.statusCode).toBe(400);

      const morningUpdated = await app.inject({
        method: 'PATCH', url: '/proactive/settings',
        payload: {
          schedule: { briefingTimes: { morning: '08:30', evening: '19:15' } },
          expectedRevision: initial.json().revision,
        },
      });
      expect(morningUpdated.statusCode).toBe(200);
      expect(morningUpdated.json().schedule).toEqual({
        timeZone: 'Europe/Copenhagen',
        briefingTimes: { morning: '08:30', evening: '19:15' },
        digestTimes: ['10:00', '14:00', '20:00'],
      });

      const stale = await app.inject({
        method: 'PATCH', url: '/proactive/settings',
        payload: {
          schedule: { digestTimes: ['09:30', '16:30'] },
          expectedRevision: initial.json().revision,
        },
      });
      expect(stale.statusCode).toBe(409);

      const digestUpdated = await app.inject({
        method: 'PATCH', url: '/proactive/settings',
        payload: {
          schedule: { digestTimes: ['09:30', '16:30'] },
          expectedRevision: morningUpdated.json().revision,
        },
      });
      expect(digestUpdated.statusCode).toBe(200);
      expect(digestUpdated.json().schedule).toEqual({
        timeZone: 'Europe/Copenhagen',
        briefingTimes: { morning: '08:30', evening: '19:15' },
        digestTimes: ['09:30', '16:30'],
      });

      const status = await app.inject({ method: 'GET', url: '/proactive/status' });
      expect(status.headers['cache-control']).toBe('private, no-store');
      expect(status.json()).toMatchObject({
        quietNow: false,
        schedule: {
          timeZone: 'Europe/Copenhagen',
          briefingTimes: { morning: '08:30', evening: '19:15' },
          digestTimes: ['09:30', '16:30'],
        },
        // NOW is 2026-11-15T01:00:00Z (02:00 CET): next briefing is 08:30 CET (07:30Z), next digest is 09:30 CET (08:30Z).
        nextSlotAt: '2026-11-15T07:30:00.000Z',
        nextDigestAt: '2026-11-15T08:30:00.000Z',
      });

      // DST spring-forward non-existent local time (2026-03-29 02:30 in Copenhagen) advances cleanly to 03:00 CEST (01:00Z).
      const springGap = resolveCopenhagenLocalInstant('2026-03-29', '02:30');
      expect(Number.isNaN(springGap.getTime())).toBe(false);
      expect(springGap.toISOString()).toBe('2026-03-29T01:00:00.000Z');
      // DST fall-back ambiguous local time (2026-10-25 02:30 in Copenhagen) picks the earlier instant deterministically (00:30Z).
      const fallOverlap = resolveCopenhagenLocalInstant('2026-10-25', '02:30');
      expect(Number.isNaN(fallOverlap.getTime())).toBe(false);
      expect(fallOverlap.toISOString()).toBe('2026-10-25T00:30:00.000Z');
    } finally {
      await app.close();
    }
  });

  it('deduplicates same-day morning sweeps and digest windows when schedule times change mid-day', async () => {
    const store = createMemoryProactiveStore(OWNER);
    // Morning already ran under default 07:00 key.
    await store.runs.claim({ trigger: 'scheduled', slot: '2026-11-15T07:00', now: new Date('2026-11-15T06:00:00.000Z') });
    // Owner shifts morning time to 08:30; at 08:35 Copenhagen (07:35Z) it must NOT claim a duplicate morning run.
    await store.settings.patch({ schedule: { briefingTimes: { morning: '08:30', evening: '18:00' } } });
    const run = vi.fn(async () => undefined);
    const scheduler = createProactiveScheduler({ store, now: () => new Date('2026-11-15T07:35:00.000Z'), run });
    await scheduler.tick();
    expect(run).not.toHaveBeenCalled();
    await scheduler.stop();

    // Digest window alias deduplication: T10:00 reserved blocks #d1 on the same day.
    const queue = createMemoryEventQueueStore();
    const dayStart = new Date('2026-11-14T23:00:00.000Z');
    const first = await queue.reserveBatch({
      batchId: 'batch-1',
      sampleTime: () => ({ at: new Date('2026-11-15T09:00:00.000Z'), dayStart, quiet: false }),
      eventCount: 1,
      activationType: 'scheduled',
      allowQuiet: true,
      minimumGapMs: 0,
      expectedPolicyRevision: 'rev-1',
      worstCaseDkk: 0,
      digestWindow: '2026-11-15T10:00',
      fallbackAllowed: 10,
    });
    expect(first.allowed).toBe(true);
    const second = await queue.reserveBatch({
      batchId: 'batch-2',
      sampleTime: () => ({ at: new Date('2026-11-15T09:30:00.000Z'), dayStart, quiet: false }),
      eventCount: 1,
      activationType: 'scheduled',
      allowQuiet: true,
      minimumGapMs: 0,
      expectedPolicyRevision: 'rev-1',
      worstCaseDkk: 0,
      digestWindow: '2026-11-15#d1',
      fallbackAllowed: 10,
    });
    expect(second.allowed).toBe(false);
    expect(second.reason).toBe('digest_reserved');
  });
});

describe('scheduler event tick', () => {
  it('runs the event pipeline on every tick overnight without adding extra scheduled slots beyond 07:00 and 18:00', async () => {
    const store = createMemoryProactiveStore(OWNER);
    // Yesterday's 18:00 slot already completed; overnight ticks do not create new scheduled wakes.
    await store.runs.claim({ trigger: 'scheduled', slot: '2026-11-14T18:00', now: new Date('2026-11-14T17:00:00.000Z') });
    const run = vi.fn(async () => undefined);
    const onTick = vi.fn(async () => undefined);
    const scheduler = createProactiveScheduler({ store, now: () => NOW, run, onTick });
    await scheduler.tick();
    await scheduler.tick();
    expect(onTick).toHaveBeenCalledTimes(2);
    expect(run).not.toHaveBeenCalled();
    await scheduler.stop();
  });

  it('still respects explicit pause while allowing overnight scheduled recovery when unpaused', async () => {
    const pausedStore = createMemoryProactiveStore(OWNER);
    await pausedStore.settings.patch({ paused: true });
    const pausedRun = vi.fn(async () => undefined);
    const pausedScheduler = createProactiveScheduler({ store: pausedStore, now: () => NOW, run: pausedRun });
    await pausedScheduler.tick();
    expect(pausedRun).not.toHaveBeenCalled();
    expect(await pausedStore.runs.latest()).toMatchObject({ slot: '2026-11-14T18:00', status: 'skipped', reason: 'paused' });
    await pausedScheduler.stop();

    const activeStore = createMemoryProactiveStore(OWNER);
    const activeRun = vi.fn(async () => undefined);
    const activeScheduler = createProactiveScheduler({ store: activeStore, now: () => NOW, run: activeRun });
    await activeScheduler.tick();
    await vi.waitFor(() => expect(activeRun).toHaveBeenCalledTimes(1));
    expect(await activeStore.runs.latest()).toMatchObject({ slot: '2026-11-14T18:00', status: 'running' });
    await activeScheduler.stop();
  });

  it('still starts the 07:00 check when it is due', async () => {
    const store = createMemoryProactiveStore(OWNER);
    const run = vi.fn(async () => undefined);
    const onTick = vi.fn(async () => undefined);
    const scheduler = createProactiveScheduler({ store, now: () => new Date('2026-11-15T06:00:30.000Z'), run, onTick });
    await scheduler.tick();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(onTick).toHaveBeenCalledTimes(1);
    await scheduler.stop();
  });

  it('leaves a temporarily spaced 07:00 slot unclaimed so the normal scheduler tick can recover it', async () => {
    const store = createMemoryProactiveStore(OWNER);
    let defer = true;
    const run = vi.fn(async () => undefined);
    const scheduler = createProactiveScheduler({
      store,
      now: () => new Date('2026-11-15T06:00:30.000Z'),
      deferSlot: async (slot) => { expect(slot).toBe('2026-11-15T07:00'); return defer; },
      run,
    });
    await scheduler.tick();
    expect(await store.runs.latest()).toBeNull();
    expect(run).not.toHaveBeenCalled();

    defer = false;
    await scheduler.tick();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(await store.runs.latest()).toMatchObject({ slot: '2026-11-15T07:00', status: 'running' });
    await scheduler.stop();
  });

  it('survives a failing event pipeline and says where it failed and what was thrown', async () => {
    const store = createMemoryProactiveStore(OWNER);
    const warn = vi.fn();
    class RequestError extends Error {}
    const scheduler = createProactiveScheduler({
      store, now: () => NOW, run: vi.fn(), onTick: async () => { throw new RequestError('private message'); }, logger: { warn },
    });
    await expect(scheduler.tick()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith({ reason: 'internal_error', stage: 'event_tick', errorClass: 'RequestError' }, 'proactive.failed');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    await scheduler.stop();
  });

  it('validates and exposes independent dailyOutreachLimit and dailyXWatchChecksLimit (0..24) on /proactive/settings and /proactive/status', async () => {
    const app = Fastify();
    app.decorateRequest('principal', null);
    app.addHook('onRequest', async (request) => {
      (request as unknown as { principal: unknown }).principal = { objectId: OWNER };
    });
    const store = createMemoryProactiveStore(OWNER);
    let outreachUsed = 3;
    let xChecksUsed = 2;
    registerProactiveRoutes(app as never, {
      store,
      ownerObjectId: OWNER,
      todoWritesEnabled: false,
      alertsEnabled: true,
      pushEnabled: true,
      databaseAvailable: false,
      now: () => NOW,
      outreachSentToday: async () => outreachUsed,
      background: {
        read: async () => ({
          enabled: true,
          slots: {
            used: 4,
            allowed: 20,
            remaining: 16,
            xWatchPromptUsed: xChecksUsed,
            xWatchPromptAllowed: (await store.settings.read()).dailyXWatchChecksLimit,
            lastAt: null,
            lastActivationType: null,
            nextAllowedAt: null,
            quiet: false,
            day: null,
            queue: { pending: 0, leased: 0, retrying: 0 },
          },
        }),
      } as never,
    });
    await app.ready();
    try {
      const initial = await app.inject({ method: 'GET', url: '/proactive/settings' });
      expect(initial.statusCode).toBe(200);
      expect(initial.headers['cache-control']).toBe('private, no-store');
      expect(initial.json()).toMatchObject({
        dailyOutreachLimit: 8,
        dailyXWatchChecksLimit: 6,
        dailyLimitBounds: {
          resetTimeZone: 'Europe/Copenhagen',
          dailyOutreachLimit: { minimum: 0, maximum: 24, defaultValue: 8 },
          dailyXWatchChecksLimit: { minimum: 0, maximum: 24, defaultValue: 6 },
        },
      });

      const expectedBounds = {
        resetTimeZone: 'Europe/Copenhagen',
        dailyOutreachLimit: { minimum: 0, maximum: 24, defaultValue: 8 },
        dailyXWatchChecksLimit: { minimum: 0, maximum: 24, defaultValue: 6 },
      };
      const status = await app.inject({ method: 'GET', url: '/proactive/status' });
      expect(status.statusCode).toBe(200);
      expect(status.json().dailyLimits).toEqual({
        resetTimeZone: 'Europe/Copenhagen',
        resetAt: '2026-11-15T23:00:00.000Z',
        bounds: expectedBounds,
        outreach: { used: 3, limit: 8, remaining: 5, disabledByLimit: false },
        xWatchChecks: { used: 2, limit: 6, remaining: 4, disabledByLimit: false },
      });

      // Invalid bounds and non-integers are rejected.
      for (const bad of [
        { dailyOutreachLimit: -1 },
        { dailyOutreachLimit: 25 },
        { dailyOutreachLimit: 4.5 },
        { dailyXWatchChecksLimit: -1 },
        { dailyXWatchChecksLimit: 25 },
        { dailyXWatchChecksLimit: '6' },
      ]) {
        const rejected = await app.inject({
          method: 'PATCH',
          url: '/proactive/settings',
          payload: { ...bad, expectedRevision: initial.json().revision },
        });
        expect(rejected.statusCode).toBe(400);
      }

      // Setting dailyOutreachLimit=0 and dailyXWatchChecksLimit=12 updates independently and bumps revision.
      const patched = await app.inject({
        method: 'PATCH',
        url: '/proactive/settings',
        payload: {
          dailyOutreachLimit: 0,
          dailyXWatchChecksLimit: 12,
          expectedRevision: initial.json().revision,
        },
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toMatchObject({ dailyOutreachLimit: 0, dailyXWatchChecksLimit: 12 });
      expect(patched.json().revision).not.toBe(initial.json().revision);

      // Stale revision fails with 409.
      const stale = await app.inject({
        method: 'PATCH',
        url: '/proactive/settings',
        payload: { dailyOutreachLimit: 4, expectedRevision: initial.json().revision },
      });
      expect(stale.statusCode).toBe(409);

      // Status reports disabledByLimit=true for outreach=0 while X checks remain enabled independently.
      const statusAfter = await app.inject({ method: 'GET', url: '/proactive/status' });
      expect(statusAfter.json().dailyLimits).toEqual({
        resetTimeZone: 'Europe/Copenhagen',
        resetAt: '2026-11-15T23:00:00.000Z',
        bounds: expectedBounds,
        outreach: { used: 3, limit: 0, remaining: 0, disabledByLimit: true },
        xWatchChecks: { used: 2, limit: 12, remaining: 10, disabledByLimit: false },
      });

      // Verify setting dailyXWatchChecksLimit=0 disables only X checks.
      outreachUsed = 1;
      xChecksUsed = 0;
      const flipped = await app.inject({
        method: 'PATCH',
        url: '/proactive/settings',
        payload: {
          dailyOutreachLimit: 24,
          dailyXWatchChecksLimit: 0,
          expectedRevision: patched.json().revision,
        },
      });
      expect(flipped.statusCode).toBe(200);
      const statusFlipped = await app.inject({ method: 'GET', url: '/proactive/status' });
      expect(statusFlipped.json().dailyLimits).toEqual({
        resetTimeZone: 'Europe/Copenhagen',
        resetAt: '2026-11-15T23:00:00.000Z',
        bounds: expectedBounds,
        outreach: { used: 1, limit: 24, remaining: 23, disabledByLimit: false },
        xWatchChecks: { used: 0, limit: 0, remaining: 0, disabledByLimit: true },
      });
    } finally {
      await app.close();
    }
  });

  it('serves dedicated versioned GET/PATCH /proactive/limits with revision checks, bounds, usage preservation, and strict installed /proactive/settings compatibility', async () => {
    const app = Fastify();
    app.decorateRequest('principal', null);
    app.addHook('onRequest', async (request) => {
      (request as unknown as { principal: unknown }).principal = { objectId: OWNER };
    });
    const store = createMemoryProactiveStore(OWNER);
    let outreachUsed = 4;
    let xChecksUsed = 2;
    registerProactiveRoutes(app as never, {
      store,
      ownerObjectId: OWNER,
      todoWritesEnabled: false,
      alertsEnabled: true,
      pushEnabled: true,
      databaseAvailable: false,
      now: () => NOW,
      outreachSentToday: async () => outreachUsed,
      background: {
        read: async () => ({
          enabled: true,
          slots: {
            used: 4,
            allowed: 20,
            remaining: 16,
            xWatchPromptUsed: xChecksUsed,
            xWatchPromptAllowed: (await store.settings.read()).dailyXWatchChecksLimit,
            lastAt: null,
            lastActivationType: null,
            nextAllowedAt: null,
            quiet: false,
            day: null,
            queue: { pending: 0, leased: 0, retrying: 0 },
          },
        }),
      } as never,
    });
    await app.ready();
    try {
      // Existing installed Windows client strict shape on /proactive/settings remains valid.
      const legacySettings = await app.inject({ method: 'GET', url: '/proactive/settings' });
      expect(legacySettings.statusCode).toBe(200);
      const s = legacySettings.json();
      expect(Boolean(s?.revision && Array.isArray(s.sources) && Array.isArray(s.categories) && Array.isArray(s.newsFeeds))).toBe(true);

      // Legacy PATCH /proactive/settings modifying daily limits MUST require expectedRevision (400 when omitted).
      const missingRevLegacy = await app.inject({
        method: 'PATCH',
        url: '/proactive/settings',
        payload: { dailyOutreachLimit: 5 },
      });
      expect(missingRevLegacy.statusCode).toBe(400);

      // Dedicated versioned GET /proactive/limits returns defaults 8 & 6, bounds, usage, and Copenhagen resetAt.
      const initial = await app.inject({ method: 'GET', url: '/proactive/limits' });
      expect(initial.statusCode).toBe(200);
      expect(initial.headers['cache-control']).toBe('private, no-store');
      const initialBody = initial.json();
      expect(initialBody).toEqual({
        version: 1,
        revision: expect.stringMatching(/^[0-9a-f]{64}$/u),
        dailyOutreachLimit: 8,
        dailyXWatchChecksLimit: 6,
        bounds: {
          resetTimeZone: 'Europe/Copenhagen',
          dailyOutreachLimit: { minimum: 0, maximum: 24, defaultValue: 8 },
          dailyXWatchChecksLimit: { minimum: 0, maximum: 24, defaultValue: 6 },
        },
        resetTimeZone: 'Europe/Copenhagen',
        resetAt: '2026-11-15T23:00:00.000Z',
        usage: {
          outreach: { used: 4, limit: 8, remaining: 4, disabledByLimit: false },
          xWatchChecks: { used: 2, limit: 6, remaining: 4, disabledByLimit: false },
        },
      });

      // Missing expectedRevision returns 400; stale expectedRevision returns 409 with current limits snapshot.
      const missingRev = await app.inject({
        method: 'PATCH',
        url: '/proactive/limits',
        payload: { dailyOutreachLimit: 0 },
      });
      expect(missingRev.statusCode).toBe(400);

      const staleRev = await app.inject({
        method: 'PATCH',
        url: '/proactive/limits',
        payload: { dailyOutreachLimit: 0, expectedRevision: '0'.repeat(64) },
      });
      expect(staleRev.statusCode).toBe(409);
      expect(staleRev.json().current.revision).toBe(initialBody.revision);

      // Rejects out-of-range, non-integer, and unknown fields with 400.
      for (const badPayload of [
        { dailyOutreachLimit: -1, expectedRevision: initialBody.revision },
        { dailyOutreachLimit: 25, expectedRevision: initialBody.revision },
        { dailyXWatchChecksLimit: 2.5, expectedRevision: initialBody.revision },
        { dailyOutreachLimit: 5, extraField: true, expectedRevision: initialBody.revision },
      ]) {
        const res = await app.inject({ method: 'PATCH', url: '/proactive/limits', payload: badPayload });
        expect(res.statusCode).toBe(400);
      }

      // Disabling only ordinary outreach (0) preserves existing usage (4) and keeps X checks (6) active.
      const disabledOutreach = await app.inject({
        method: 'PATCH',
        url: '/proactive/limits',
        payload: { dailyOutreachLimit: 0, expectedRevision: initialBody.revision },
      });
      expect(disabledOutreach.statusCode).toBe(200);
      const disabledBody = disabledOutreach.json();
      expect(disabledBody.revision).not.toBe(initialBody.revision);
      expect(disabledBody.dailyOutreachLimit).toBe(0);
      expect(disabledBody.dailyXWatchChecksLimit).toBe(6);
      expect(disabledBody.usage).toEqual({
        outreach: { used: 4, limit: 0, remaining: 0, disabledByLimit: true },
        xWatchChecks: { used: 2, limit: 6, remaining: 4, disabledByLimit: false },
      });

      // Re-raising outreach limit still preserves today's accumulated usage (4), while 0 disables only X checks.
      const raised = await app.inject({
        method: 'PATCH',
        url: '/proactive/limits',
        payload: { dailyOutreachLimit: 10, dailyXWatchChecksLimit: 0, expectedRevision: disabledBody.revision },
      });
      expect(raised.statusCode).toBe(200);
      expect(raised.json().usage).toEqual({
        outreach: { used: 4, limit: 10, remaining: 6, disabledByLimit: false },
        xWatchChecks: { used: 2, limit: 0, remaining: 0, disabledByLimit: true },
      });
      outreachUsed = 5;
      xChecksUsed = 2;
      const readback = await app.inject({ method: 'GET', url: '/proactive/limits' });
      expect(readback.statusCode).toBe(200);
      expect(readback.json().usage.outreach).toEqual({ used: 5, limit: 10, remaining: 5, disabledByLimit: false });
      expect(readback.json().usage.xWatchChecks).toEqual({ used: 2, limit: 0, remaining: 0, disabledByLimit: true });
    } finally {
      await app.close();
    }
  });
});

describe('scheduler failures: where they happen, what was thrown, and what still runs', () => {
  const SLOT_TIME = new Date('2026-11-15T06:00:30.000Z');
  class RequestError extends Error {}
  const setup = (run?: () => Promise<void>) => {
    const store = createMemoryProactiveStore(OWNER);
    const warn = vi.fn();
    const onTick = vi.fn(async () => undefined);
    const scheduler = createProactiveScheduler({ store, now: () => SLOT_TIME, ...(run ? { run } : {}), onTick, logger: { warn } });
    return { store, warn, onTick, scheduler };
  };

  it('records a run that throws as failed and logs it with its class, where it used to leave no line at all', async () => {
    const { store, warn, scheduler } = setup(async () => { throw new TypeError('private message'); });
    await scheduler.tick();
    await vi.waitFor(async () => expect(await store.runs.latest()).toMatchObject({ status: 'failed', reason: 'internal_error' }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith({ reason: 'internal_error', stage: 'run', errorClass: 'TypeError' }, 'proactive.failed');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    await scheduler.stop();
  });

  it('logs a failure that could not be recorded either as its own stage', async () => {
    const { store, warn, scheduler } = setup(async () => { throw new TypeError('private message'); });
    store.runs.finish = async () => { throw new RequestError('private message'); };
    await scheduler.tick();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
    expect(warn.mock.calls.map(([fields]) => fields)).toEqual([
      { reason: 'internal_error', stage: 'run', errorClass: 'TypeError' },
      { reason: 'internal_error', stage: 'run_finish', errorClass: 'RequestError' },
    ]);
    await scheduler.stop();
  });

  it('does not log a run that was cancelled by quiet hours or a restart as a failure', async () => {
    const { warn, scheduler, store } = setup(async () => { await new Promise((_resolve, reject) => setTimeout(() => reject(new Error('aborted')), 20)); });
    await scheduler.tick();
    await scheduler.stop();
    expect(warn).not.toHaveBeenCalled();
    expect(await store.runs.latest()).toMatchObject({ status: 'cancelled', reason: 'interrupted_by_restart' });
  });

  it('claims the slot again on the next tick when the claim failed, so one database hiccup does not cost the day\'s sweep', async () => {
    const run = vi.fn(async () => undefined);
    const { store, warn, scheduler } = setup(run);
    const claim = store.runs.claim.bind(store.runs);
    let failures = 1;
    store.runs.claim = async (input) => {
      if (failures-- > 0) throw new RequestError('private message');
      return claim(input);
    };
    await scheduler.tick();
    expect(warn).toHaveBeenCalledWith({ reason: 'internal_error', stage: 'slot', errorClass: 'RequestError' }, 'proactive.failed');
    expect(run).not.toHaveBeenCalled();
    await scheduler.tick();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await scheduler.tick();
    await scheduler.tick();
    expect(run).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    await scheduler.stop();
  });

  it('logs an unreadable setting as a slot failure and still gives the event tick its turn', async () => {
    const { store, warn, onTick, scheduler } = setup(vi.fn(async () => undefined));
    store.settings.read = async () => { throw new RequestError('private message'); };
    await expect(scheduler.tick()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith({ reason: 'internal_error', stage: 'slot', errorClass: 'RequestError' }, 'proactive.failed');
    expect(onTick).toHaveBeenCalledTimes(1);
    await scheduler.stop();
  });

  it('keeps ticking after a failed startup write instead of staying stopped for the life of the process, and says so', async () => {
    const { store, warn, onTick, scheduler } = setup(vi.fn(async () => undefined));
    store.runs.markInterruptedOnStartup = async () => { throw new RequestError('private message'); };
    await scheduler.start();
    expect(warn).toHaveBeenCalledWith({ reason: 'internal_error', stage: 'startup', errorClass: 'RequestError' }, 'proactive.failed');
    expect(onTick).toHaveBeenCalledTimes(1);
    await scheduler.tick();
    expect(onTick).toHaveBeenCalledTimes(2);
    await scheduler.stop();
  });

  it('claims no slot when nothing is there to run it, and still ticks the events', async () => {
    const { store, onTick, scheduler } = setup();
    await scheduler.tick();
    expect(onTick).toHaveBeenCalledTimes(1);
    expect(await store.runs.latest()).toBeNull();
    await scheduler.stop();
  });
});

describe('two processes on one store: a restart never takes a run another revision still holds', () => {
  type Run = NonNullable<Parameters<typeof createProactiveScheduler>[0]['run']>;
  const SLOT_TIME = new Date('2026-11-15T06:00:30.000Z');
  const minutes = (count: number) => new Date(SLOT_TIME.getTime() + count * 60_000);

  it('leaves a valid lease alone at startup, keeps the slot open while it is held and claims it afterwards', async () => {
    let now = SLOT_TIME;
    const store = createMemoryProactiveStore(OWNER, () => now);
    const held = (await store.runs.claim({ trigger: 'manual', slot: null, now }))!;
    const run = vi.fn<Run>(async () => undefined);
    const scheduler = createProactiveScheduler({ store, now: () => now, run, logger: { warn: vi.fn() } });
    await scheduler.start();
    expect(await store.runs.latest()).toMatchObject({ id: held.run.id, status: 'running' });
    expect(run).not.toHaveBeenCalled();
    now = minutes(1);
    await scheduler.tick();
    expect(run).not.toHaveBeenCalled();
    expect(await store.runs.finish(held.run.id, held.generation, 'done', null, 0, now)).toBe(true);
    now = minutes(2);
    await scheduler.tick();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(run.mock.calls[0]![0]).toMatchObject({ run: { trigger: 'scheduled', status: 'running' } });
    await scheduler.stop();
  });

  it('takes over an abandoned lease once it expires, and the old holder can no longer finish it', async () => {
    let now = SLOT_TIME;
    const store = createMemoryProactiveStore(OWNER, () => now);
    const orphan = (await store.runs.claim({ trigger: 'manual', slot: null, now }))!;
    const run = vi.fn<Run>(async () => undefined);
    const scheduler = createProactiveScheduler({ store, now: () => now, run, logger: { warn: vi.fn() } });
    await scheduler.start();
    expect(run).not.toHaveBeenCalled();
    now = minutes(11);
    await scheduler.tick();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(run.mock.calls[0]![0]).toMatchObject({ run: { trigger: 'catchup' } });
    expect((await store.runs.list(5)).find(entry => entry.id === orphan.run.id))
      .toMatchObject({ status: 'failed', reason: 'lease_lost' });
    expect(await store.runs.finish(orphan.run.id, orphan.generation, 'done', null, 0, now)).toBe(false);
    await scheduler.stop();
  });

  it('runs a slot whose claim was refused by a run that finished before anyone looked, and leaves a settled one alone', async () => {
    const store = createMemoryProactiveStore(OWNER, () => SLOT_TIME);
    const held = (await store.runs.claim({ trigger: 'manual', slot: null, now: SLOT_TIME }))!;
    const claim = store.runs.claim.bind(store.runs);
    let busy = true;
    const claims = vi.fn(async (input: Parameters<typeof claim>[0]) => {
      const taken = await claim(input);
      if (busy) {
        busy = false;
        await store.runs.finish(held.run.id, held.generation, 'done', null, 0, SLOT_TIME);
      }
      return taken;
    });
    store.runs.claim = claims;
    const run = vi.fn<Run>(async (taken) => {
      await store.runs.finish(taken.run.id, taken.generation, 'done', null, 0, SLOT_TIME);
    });
    const scheduler = () => createProactiveScheduler({ store, now: () => SLOT_TIME, run, logger: { warn: vi.fn() } });
    const first = scheduler();
    await first.tick();
    expect(run).not.toHaveBeenCalled();
    await first.tick();
    await vi.waitFor(async () => expect(await store.runs.list(5))
      .toContainEqual(expect.objectContaining({ slot: '2026-11-15T07:00', status: 'done' })));
    await first.stop();

    const restarted = scheduler();
    claims.mockClear();
    await restarted.tick();
    await restarted.tick();
    expect(claims).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    await restarted.stop();
  });

  it('fails only expired leases at startup', async () => {
    const store = createMemoryProactiveStore(OWNER);
    const claim = (await store.runs.claim({ trigger: 'manual', slot: null, now: SLOT_TIME }))!;
    expect(await store.runs.markInterruptedOnStartup(minutes(9))).toBe(0);
    expect(await store.runs.markInterruptedOnStartup(minutes(10))).toBe(1);
    expect(await store.runs.latest()).toMatchObject({ id: claim.run.id, status: 'failed', reason: 'interrupted_by_restart' });
  });

  it('renews a live run lease but never revives an expired one', async () => {
    const store = createMemoryProactiveStore(OWNER);
    const claim = (await store.runs.claim({ trigger: 'manual', slot: null, now: SLOT_TIME }))!;
    expect(await store.runs.heartbeat(claim.run.id, claim.generation, minutes(9))).toBe(true);
    expect(await store.runs.heartbeat(claim.run.id, claim.generation, minutes(19))).toBe(false);
    expect(await store.runs.running(minutes(19))).toBeNull();
    // Too late to be done: the row says why instead.
    expect(await store.runs.finish(claim.run.id, claim.generation, 'done', null, 0, minutes(19))).toBe(false);
    expect(await store.runs.latest()).toMatchObject({ status: 'failed', reason: 'claim_lost' });
  });

  it('frees a slot reclaimed as abandoned only for the holder that did nothing', async () => {
    const store = createMemoryProactiveStore(OWNER);
    const first = (await store.runs.claim({ trigger: 'scheduled', slot: '2026-11-15T07:00', now: SLOT_TIME }))!;
    expect(await store.runs.markInterruptedOnStartup(minutes(10))).toBe(1);
    const release = (freeReclaimed?: boolean) =>
      store.runs.finish(first.run.id, first.generation, 'skipped', 'route_blocked', 0, minutes(11), freeReclaimed);
    // A late plain release changes nothing.
    expect(await release()).toBe(false);
    expect(await store.runs.claim({ trigger: 'catchup', slot: '2026-11-15T07:00', now: minutes(11) })).toBeNull();
    expect(await release(true)).toBe(true);
    expect(await store.runs.claim({ trigger: 'catchup', slot: '2026-11-15T07:00', now: minutes(12) }))
      .toMatchObject({ run: { id: first.run.id, status: 'running' } });
    // Once the slot is claimed again, the old holder can free nothing.
    expect(await release(true)).toBe(false);
  });
});

describe('a manual check that fails', () => {
  async function manual(options: { run: () => Promise<void>; breakFinish?: boolean; canRun?: () => Promise<boolean> }) {
    const app = Fastify();
    app.decorateRequest('principal', null);
    app.addHook('onRequest', async (request) => { (request as unknown as { principal: unknown }).principal = { objectId: OWNER }; });
    const store = createMemoryProactiveStore(OWNER);
    if (options.breakFinish) store.runs.finish = async () => { throw new Error('private message'); };
    const warn = vi.spyOn(app.log, 'warn');
    registerProactiveRoutes(app as never, {
      store, ownerObjectId: OWNER, todoWritesEnabled: false, alertsEnabled: true, pushEnabled: true,
      databaseAvailable: false, now: () => NOW, run: options.run,
      ...(options.canRun ? { canRun: options.canRun } : {}),
    });
    await app.ready();
    return { app, store, warn };
  }

  it('is recorded as failed and logged with its stage and class', async () => {
    const { app, store, warn } = await manual({ run: async () => { throw new TypeError('private message'); } });
    expect((await app.inject({ method: 'POST', url: '/proactive/runs' })).statusCode).toBe(202);
    await vi.waitFor(async () => expect(await store.runs.latest()).toMatchObject({ status: 'failed', reason: 'internal_error' }));
    expect(warn).toHaveBeenCalledWith({ reason: 'internal_error', stage: 'manual_run', errorClass: 'TypeError' }, 'proactive.failed');
    await app.close();
  });

  it('logs a failure that could not be recorded as its own stage', async () => {
    const { app, warn } = await manual({ run: async () => { throw new TypeError('private message'); }, breakFinish: true });
    expect((await app.inject({ method: 'POST', url: '/proactive/runs' })).statusCode).toBe(202);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith({ reason: 'internal_error', stage: 'manual_run_finish', errorClass: 'Error' }, 'proactive.failed'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    await app.close();
  });

  it('is refused before it claims a run while the route blocks new work', async () => {
    const run = vi.fn(async () => {});
    const { app, store } = await manual({ run, canRun: async () => false });
    const response = await app.inject({ method: 'POST', url: '/proactive/runs' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'not_available' });
    expect(await store.runs.list(1)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    await app.close();
  });
});
