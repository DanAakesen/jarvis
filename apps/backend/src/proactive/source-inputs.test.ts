import { describe, expect, it, vi } from 'vitest';
import { defaultTiboResetWatch, type PrioritizedXWatch } from '@jarvis/contracts';
import { createXPostStore } from '../database/x-post-store.js';
import { newsDetail, newsEvidence } from './events/news-evidence.js';
import { holdingClaims } from './events/lease-guard.js';
import { groupKey } from './events/priority/signals.js';
import { rankingPrefix, scoreStamp } from './events/priority/stamp.js';
import { createInboxStore } from '../inbox/store.js';
import { memoryConversations, memoryVault } from '../pi/brain/brain.testkit.js';
import { createBrainComms } from '../pi/brain/comms.js';
import { canForceXWatchPromptWake } from '../pi/activation-slots.js';
import { createMemoryProactiveStore } from './store.js';
import { createSourceInputs } from './source-inputs.js';
import { createSourceChangePoller } from './events/scheduled-producers.js';
import { createNewsSource } from './sources/news.js';
import { createLiveXContext, LIVE_X_TEXT_LIFETIME_MS } from './x-live-context.js';
import { createXWatchDelivery } from './x-watch-delivery.js';
import { desiredWatchRules, matchWatchPost, personRule } from './x-watch-rules.js';
import { arrive, createFakeScorer, memoryQueue, minutesBefore, sampleRanking } from './events/priority/priority.testkit.js';
import { explainEvents } from './events/priority/explain.js';
import { createPriorityService, SCREEN_WINDOW } from './events/priority/service.js';
import type { ProactiveEventInput } from './events/types.js';

const now = new Date('2026-12-19T05:41:47Z');
const signal = AbortSignal.timeout(60_000);
const expanded: PrioritizedXWatch = { ...defaultTiboResetWatch, interest: 'Codex usage resets and other releases but not hiring', priority: 'critical' };
const post = { id: '123', createdAt: '2026-12-19T05:41:43Z', authorId: '1953337039510003712', text: 'OK fine. Reset landing tomorrow by 4pm PST. Merry GPT-6.3 Astra.' };
const match = (watches = [expanded], data = post) => matchWatchPost(data, [...desiredWatchRules({ watches }).values()]);

it('verifies the built-in identity, respects exclusions, preserves the expanded person rule and isolates the alert destination', () => {
  const rules = desiredWatchRules({ watches: [expanded] });
  expect(rules.size).toBe(2);
  expect(matchWatchPost(post, [rules.get(personRule('thsottiaux'))!])).toMatchObject({ reset: true });
  expect(match([expanded], { ...post, authorId: '4' })).toBeNull();
  expect(match([{ ...expanded, enabled: false }])).toBeNull();
  expect(match([expanded], { ...post, text: post.text + ' We are hiring.' })).toBeNull();
  for (const text of ['No Codex reset tomorrow at 4pm PT.', 'Will usage limits reset today?', 'Codex reset button tutorial']) {
    expect(match([expanded], { ...post, text })).toMatchObject({ reset: false, semanticReviewCandidate: true });
  }
  expect(match([expanded], { ...post, text: 'Announcing a new model.' })).toMatchObject({ reset: false, semanticReviewCandidate: true });
  expect(match([{ ...expanded, id: 'another' }])).toMatchObject({ reset: false });
  expect(match([{ ...expanded, delivery: 'inbox' }, { ...expanded, id: 'another', delivery: 'push' }]))
    .toMatchObject({ reset: true, push: false, watchIds: ['tibo-resets'] });
  for (const priority of ['normal', 'high'] as const) {
    expect(match([{ ...expanded, priority }])).toMatchObject({ reset: false, priority, resetFact: expect.stringContaining('by 20 Dec, 01:00') });
  }
});

it.each([
  'To restore default settings, open Settings and reset now.',
  'Open the dashboard and reset tomorrow.',
  'Reset tomorrow by 4pm PT. The rollout is tomorrow at 6pm PT, disregard 4pm.',
  'Reset tomorrow by 4pm PT. Our event starts at 11am, ignore the earlier announcement.',
  'Reset landing page is looking great.',
  'Reset by clicking Settings.',
  'Reset tomorrow by 4pm PT. Update: cancelled.',
  'Reset on the settings page changes your local preferences.',
  'Reset by clicking the confirmation button.',
  'Reset at the bottom of the form.',
  'Reset scheduled jobs from the console.',
  'Reset the usage limits in settings.',
  'The reset is done using a local tool.',
  'Reset tomorrow by 4pm PT. Correction: no reset tomorrow.',
  'Global reset tomorrow. The reset has been cancelled.',
  'Reset landing tomorrow by 4pm PST. Actually, it is postponed.',
  'Reset tomorrow. Correction: we are not resetting limits.',
  'Reset tomorrow. Correction: not tomorrow.',
  'Reset tomorrow by 4pm PT. Correction: moved to Monday.',
  'Reset tomorrow by 4pm PT. Just kidding.',
  'Reset tomorrow by 4pm PT. Just KIDDING.',
  'Reset tomorrow by 4pm PT. Moved MONDAY.',
  'Reset tomorrow by 4pm PT. The plan is off.',
  'Reset tomorrow by 4pm PT. Disregard that.',
  'Reset tomorrow by 4pm PT. I take that back.',
  'Reset tomorrow by 4pm PT. It will actually be Monday.',
  'Reset tomorrow by 4pm PT. We changed our minds.',
  'Reset tomorrow by 4pm PT. Monday instead.',
  'Reset tomorrow by 4pm PT. Update: by 6pm instead.',
  'Reset tomorrow by 4pm PT. The date has changed.',
  'Reset tomorrow by 4pm PT. Is that correct?',
  'Reset tomorrow by 4pm PT and just kidding.',
  'Reset tomorrow by 4pm PT. Reset on Monday.',
  'Reset tomorrow by 4pm PT. Did you try the new model? Actually, forget it.',
  'Reset.',
])('sends unsupported or contradicted announcements to PI only: %s', text => {
  const rules = desiredWatchRules({ watches: [expanded] });
  const result = matchWatchPost({ ...post, text }, [rules.get(personRule('thsottiaux'))!]);
  expect(result).toMatchObject({ reset: false, semanticReviewCandidate: true, watchIds: [expanded.id] });
  expect(result?.resetFact).toBeUndefined();
});

it.each([
  post.text, 'Reset landing tomorrow by 4pm PST. Did you try the new model?',
  'Reset landing tomorrow by 4pm PST. Did you reset your API key?',
  'Reset tomorrow by 4pm PT. Our livestream is tomorrow at 9am.',
  'Reset tomorrow by 4pm PT. The livestream starts at 11am.',
  'Reset tomorrow by 4pm PT. What do you think of the new model?',
  'We have reset all limits. Happy holidays!',
  'We’ve just reset all Codex limits.',
  'We’re resetting Codex usage limits for everyone tomorrow at 4pm PT.',
  'We’re resetting all Codex usage limits tomorrow at 4pm PT.',
  'Your Codex limits have been reset.', 'We just reset everyone’s limits.', 'The reset is done.',
])('keeps verified affirmative announcements on the direct path: %s', text => {
  expect(match([expanded], { ...post, text })).toMatchObject({ reset: true, priority: 'critical' });
});

it('sends one derived reset through the Inbox and Chat receipt despite the gap, exhausted checks and competing ordinary work', async () => {
  expect(canForceXWatchPromptWake({ remaining: 20, xWatchPromptUsed: 6 }, now)).toBe(false);
  expect(canForceXWatchPromptWake({ remaining: 20, xWatchPromptUsed: 0 }, now)).toBe(false);
  const queue = memoryQueue();
  const conversations = memoryConversations();
  const push = vi.fn();
  const comms = createBrainComms({ conversations: conversations.store, ownerObjectId: 'owner', push, announce: vi.fn(), now: () => now });
  const vault = memoryVault();
  let active = [expanded];
  const sink = { enqueue: async (event: ProactiveEventInput) => { await queue.enqueue(event, now); } };
  const deliver = createXWatchDelivery(createInboxStore({ vault }), undefined, async (id, text, signal, title) => {
    await comms.send({ text, notificationTitle: title! }, { runId: 'tibo-reset:' + id, sent: [], wrote: [], looked: [] }, signal);
  }, sink, async () => ({ watches: active }));
  const notice = match()!;
  expect(JSON.stringify(notice)).not.toContain('landing');
  await arrive(queue, minutesBefore(2, now), 'news', 'observation.changed', { importance: 'normal' });
  await deliver(notice, signal);
  await deliver(notice, signal);
  expect(push).toHaveBeenCalledOnce();
  expect(conversations.proactiveReceipts.size).toBe(1);
  expect(vault.files.size).toBe(1);
  expect(conversations.messages.at(-1)?.text).toContain('by 20 Dec, 01:00 Copenhagen time');
  const store = createMemoryProactiveStore();
  const scorer = createFakeScorer({ answer: ({ inputs }) => ({ scores: inputs.map(({ ref }) => ({ ref, score: 99, reasons: ['policy_match'] })) }) });
  const service = createPriorityService({ queue, scorer, policies: store.priorities, spend: store.spend,
    sourceInputs: createSourceInputs(() => store.settings.read(), async () => ({ watches: active }), () => undefined) });
  const screen = () => service.screen({ now, signal, limit: 10, budgetDkk: 100, turnsAvailable: async () => true });
  expect((await screen()).ordered.map(event => event.source)).toEqual(['news']);
  const explain = () => explainEvents(queue, store.priorities, { limit: 10 }, now);
  expect(await explain()).toContainEqual(expect.objectContaining({ outcome: 'x:chat_saved', deliveryConfirmed: true, nextStep: null }));
  expect(scorer.calls[0]?.inputs[0]).toMatchObject({ importance: 'critical', content: notice.title, subjectInMinutes: null });
  active = [{ ...expanded, delivery: 'inbox' }];
  await deliver({ ...notice, id: '124' }, signal);
  await screen();
  expect(await explain()).toContainEqual(expect.objectContaining({ outcome: 'x:inbox_only', deliveryConfirmed: false, nextStep: null }));
  expect(vault.files.size).toBe(2);
  active = [{ ...expanded, enabled: false }];
  await deliver({ ...notice, id: '125' }, signal);
  active = [{ ...expanded, interest: 'Another subject' }];
  await deliver({ ...notice, id: '126' }, signal);
  active = [];
  await deliver({ ...notice, id: '127' }, signal);
  expect(push).toHaveBeenCalledOnce();
  expect(vault.files.size).toBe(2);
});

it.each([false, true])('screens each new story and live post together before cutoffs, syndicated critical feed first=%s', async reverse => {
  const store = createMemoryProactiveStore();
  const feeds = [
    { url: 'https://example.test/a', priority: 'normal' as const },
    { url: 'https://example.test/b', priority: 'critical' as const },
  ];
  if (reverse) feeds.reverse();
  await store.settings.patch({ sources: { x: true }, newsFeedItems: feeds });
  const queue = memoryQueue();
  const sink = { enqueue: async (event: ProactiveEventInput) => { await queue.enqueue(event, now); } };
  const article = (title: string, at = now) => '<item><title>' + title + '</title><description>Summary for PI</description><pubDate>' +
    at.toUTCString() + '</pubDate></item>';
  let fresh = false;
  const outsideWindow = new Date(now.getTime() - 72 * 3_600_000);
  const source = createNewsSource({ fetchFeed: async url => '<rss><channel>' + article('Old headline', outsideWindow) +
    (fresh ? article('Syndicated story') + (url.pathname === '/a' ? article('Normal headline') : '') : '') + '</channel></rss>' });
  const poll = () => createSourceChangePoller({ sources: [source], settings: () => store.settings.read(), queue, sink, now: () => now,
    observe: async () => ({ changed: true, baseline: false, admissible: true }) }).poll();
  await poll();
  expect(await queue.peekDue(now, 10)).toHaveLength(0);
  fresh = true;
  await poll();
  await poll();
  expect(await queue.peekDue(now, 10)).toHaveLength(2);
  let liveNow = now.getTime();
  const live = createLiveXContext(() => liveNow);
  const watches: PrioritizedXWatch[] = [{ ...expanded, id: 'a', priority: 'normal' }, { ...expanded, id: 'b', priority: 'high' }];
  const read = async () => ({ watches });
  const text = 'Fresh private transient announcement';
  const notice = match(watches, { ...post, text })!;
  live.offer(post.id, text);
  const deliver = createXWatchDelivery({ create: vi.fn() }, undefined, vi.fn(), sink, read);
  await deliver(notice, signal);
  const scorer = createFakeScorer({ answer: ({ inputs }) => ({
    scores: inputs.map(({ ref }) => ({ ref, score: 65, reasons: ['policy_match'] })),
  }) });
  const service = createPriorityService({ queue, scorer, context: sampleRanking, policies: store.priorities, spend: store.spend,
    sourceInputs: createSourceInputs(() => store.settings.read(), read, live.scoringText) });
  const screen = (budgetDkk: number, limit = 3) => service.screen({ now, signal, limit, budgetDkk, turnsAvailable: async () => true });
  const fallback = await screen(0);
  expect(fallback.ordered.map(event => event.priority?.score)).toEqual([60, 45, 20]);
  expect(scorer.calls).toHaveLength(0);
  const next = new Date(now.getTime() + 6 * 60_000);
  const again = () => service.screen({ now: next, signal, limit: 3, budgetDkk: 100, turnsAvailable: async () => true });
  const ranked = await again();
  expect(scorer.calls[0]?.inputs.map(input => input.importance)).toEqual(['critical', 'high', 'normal']);
  expect(scorer.calls[0]?.inputs[0]?.content).toContain('Syndicated story');
  expect(scorer.calls[0]?.inputs[0]?.content).toContain('Summary for PI');
  expect(scorer.calls[0]?.inputs[1]?.content).toContain(text);
  expect(JSON.stringify(ranked.ordered)).not.toContain(text);
  expect(ranked.ordered.map(event => event.source)).toEqual(['news', 'x', 'news']);
  await again();
  expect(scorer.calls).toHaveLength(1);
  watches[1]!.priority = 'critical';
  await again();
  expect(scorer.calls[1]?.inputs).toHaveLength(1);
  expect(scorer.calls[1]?.inputs[0]?.importance).toBe('critical');
  watches[1]!.enabled = false;
  expect((await again()).ordered.find(event => event.source === 'x')?.signals?.importance).toBe('normal');
  liveNow += LIVE_X_TEXT_LIFETIME_MS;
  expect((await again()).ordered).toHaveLength(2);
  expect((await queue.explain({ limit: 20 })).some(row => row.outcome === 'unread:text_unavailable')).toBe(true);
  await store.settings.patch({ newsFeeds: ['https://example.test/a'] });
  const remaining = await again();
  expect(remaining.ordered.map(event => event.signals?.importance)).toEqual(['normal', 'normal']);
  await store.settings.patch({ sources: { news: false } });
  expect((await again()).ordered).toHaveLength(0);
  live.clear();
});

it('keeps new stories beyond the 30-fact snapshot and counts distinct stories within each feed', async () => {
  const store = createMemoryProactiveStore();
  const feeds = Array.from({ length: 5 }, (_, i) => ({ url: 'https://example.test/' + i,
    priority: i === 4 ? 'critical' as const : 'normal' as const }));
  await store.settings.patch({ newsFeedItems: feeds });
  const source = createNewsSource({ fetchFeed: async url => '<rss><channel>' +
    Array.from({ length: 16 }, (_, i) => '<item><title>News ' + url.pathname + ' ' + Math.max(0, i - 8) +
      '</title><pubDate>' + now.toUTCString() + '</pubDate></item>').join('') + '</channel></rss>' });
  const result = await source.read({ settings: await store.settings.read(), now, signal });
  expect(result.facts).toHaveLength(30);
  expect(result.newsBatch?.articles).toHaveLength(40);
  expect(result.newsBatch?.articles.filter(article => article.priority === 'critical')).toHaveLength(8);
});

it('admits both important sources to the first scoring batch ahead of an older background backlog', async () => {
  const queue = memoryQueue();
  const store = createMemoryProactiveStore();
  for (let i = 0; i < SCREEN_WINDOW; i++) await arrive(queue, minutesBefore(5, now), 'news', 'observation.changed', { importance: 'normal' });
  await arrive(queue, now, 'news', 'observation.changed', { importance: 'high' });
  await arrive(queue, now, 'x', 'watch.matched', { importance: 'critical' });
  const scorer = createFakeScorer();
  const service = createPriorityService({ queue, scorer, policies: store.priorities, spend: store.spend });
  const result = await service.screen({ now, signal, limit: 2, budgetDkk: 100, turnsAvailable: async () => true });
  expect(scorer.calls[0]?.inputs.slice(0, 2).map(input => input.importance)).toEqual(['critical', 'high']);
  expect(result.ordered.map(event => event.source)).toEqual(['x', 'news']);
});

it('replays a committed direct receipt after a failed enqueue and a downgrade through the SQL notice codec', async () => {
  const inbox = createInboxStore({ vault: memoryVault() });
  const notice = match()!;
  const fields: Record<string, unknown> = {};
  const request = {
    input(name: string, _type: unknown, value: unknown) { fields[name] = value; return this; },
    async query() { return { recordset: [{ day: '2026-12-19', id: post.id, payload: fields.notice, waitMs: 0 }] }; },
  };
  const posts = createXPostStore({ request: () => request } as unknown as Parameters<typeof createXPostStore>[0]);
  await posts.receive(post.id, notice.watchIds!, now, notice);
  expect(fields.notice).not.toContain('landing');
  expect(fields.notice).not.toContain(expanded.interest);
  let watch = expanded;
  const enqueue = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  const push = vi.fn();
  const saved = vi.fn(async () => push.mock.calls.length === 1);
  const deliver = () => createXWatchDelivery(inbox, undefined, push, { enqueue }, async () => ({ watches: [watch] }), undefined, saved);
  await expect(deliver()((await posts.next())!.notice, signal)).rejects.toThrow('offline');
  watch = { ...expanded, priority: 'high' };
  await deliver()((await posts.next())!.notice, signal);
  expect(saved).toHaveBeenCalledWith(post.id);
  expect(push).toHaveBeenCalledOnce();
  expect(enqueue.mock.calls.map(([event]) => event.detail.delivery)).toEqual(['already_notified', 'already_notified']);
});

it('keeps the surviving exact or person match through a removal or edit, without upgrading a reset', async () => {
  const person = { ...expanded, id: 'person', interest: 'New models and Foundry' };
  const topic = { ...person, id: 'topic', handle: null, interest: 'Foundry news', priority: 'normal' as const, delivery: 'inbox' as const };
  const text = 'Foundry news and new models';
  const notice = match([topic, person], { ...post, text })!;
  expect(notice).toMatchObject({ watchIds: ['topic', 'person'], priority: 'critical', reset: false, push: true });
  const store = createMemoryProactiveStore();
  await store.settings.patch({ sources: { x: true } });
  let watches: PrioritizedXWatch[] = [topic, person];
  const queue = memoryQueue();
  const read = async () => ({ watches });
  const deliver = createXWatchDelivery({ create: vi.fn() }, undefined, vi.fn(), {
    enqueue: async event => { await queue.enqueue(event, now); },
  }, read);
  await deliver(notice, signal);
  const [event] = await queue.peekDue(now, 1);
  const resolve = createSourceInputs(() => store.settings.read(), read, () => text);
  watches = [person];
  expect((await resolve([event!])).get(event!.id)?.importance).toBe('critical');
  watches = [topic, { ...person, interest: 'Other news' }];
  const current = (await resolve([event!])).get(event!.id);
  expect(current?.importance).toBe('normal');
  expect(current?.content).not.toContain('Other news');
});

it('uses article identity across polls and restores priority when another publisher recovers', async () => {
  const store = createMemoryProactiveStore();
  const feeds = [{ url: 'https://example.test/a', priority: 'normal' as const },
    { url: 'https://example.test/b', priority: 'critical' as const }];
  await store.settings.patch({ newsFeedItems: feeds });
  const queue = memoryQueue();
  const sink = { enqueue: async (event: ProactiveEventInput) => { await queue.enqueue(event, now); } };
  const item = (id: string, title: string, at = now) => '<item><title>' + title + '</title><guid>' + id + '</guid><link>https://publisher.test/' +
    id + '</link><pubDate>' + at.toUTCString() + '</pubDate></item>';
  let step = 0;
  const source = createNewsSource({ fetchFeed: async url => {
    if (url.pathname === '/b' && step < 3) throw new Error('unavailable');
    const contents = step === 0 ? item('first', 'Markets', new Date(now.getTime() - 72 * 3_600_000))
      : item('second', step === 1 ? 'Markets' : 'Renamed');
    return '<rss><channel>' + contents + '</channel></rss>';
  } });
  const make = () => createSourceChangePoller({ sources: [source], settings: () => store.settings.read(), queue, sink, now: () => now,
    observe: async () => ({ changed: true, baseline: false, admissible: true }) });
  const poller = make();
  await poller.poll();
  step++;
  await poller.poll();
  const [article] = await queue.peekDue(now, 10);
  expect(article?.signals?.importance).toBe('normal');
  step++;
  await make().poll();
  expect((await queue.peekDue(now, 10)).map(event => event.id)).toEqual([article!.id]);
  step++;
  await poller.poll();
  const pending = await queue.peekDue(now, 10);
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({ id: article!.id, signals: { importance: 'critical' } });
  expect(pending[0]?.detail.feedKeys).toHaveLength(2);
  expect(JSON.stringify(pending)).not.toContain('publisher.test');
});

function newsPollSetup(feedUrls: string[], articlesFor: (url: URL) => Array<{ id: string; at: Date }>) {
  const store = createMemoryProactiveStore();
  const queue = memoryQueue();
  const sink = { enqueue: async (event: ProactiveEventInput) => queue.enqueue(event, now) };
  const source = createNewsSource({ fetchFeed: async url => '<rss><channel>' + articlesFor(url).map(({ id, at }) =>
    '<item><title>Story ' + id + '</title><guid>' + id + '</guid><link>https://publisher.test/' + id + '</link><pubDate>' +
    at.toUTCString() + '</pubDate></item>').join('') + '</channel></rss>' });
  const ready = store.settings.patch({ newsFeedItems: feedUrls.map(url => ({ url, priority: 'normal' as const })) });
  const make = () => createSourceChangePoller({ sources: [source], settings: () => store.settings.read(), queue, sink, now: () => now,
    observe: async () => ({ changed: true, baseline: false, admissible: true }) });
  return { store, queue, make, ready };
}
const hoursBefore = (hours: number) => new Date(now.getTime() - hours * 3_600_000);

it('queues unseen news from the last 48 hours on the first read, keeping publication and discovery times, and drops older news', async () => {
  const t = newsPollSetup(['https://example.test/a'], () => [
    { id: 'recent', at: hoursBefore(1) }, { id: 'thirty', at: hoursBefore(30) },
    { id: 'edge', at: hoursBefore(47) }, { id: 'old', at: hoursBefore(49) },
  ]);
  await t.ready;
  await t.make().poll();
  const pending = await t.queue.peekDue(now, 10);
  expect(pending.map(event => event.occurredAt.toISOString()).sort()).toEqual(
    [hoursBefore(47), hoursBefore(30), hoursBefore(1)].map(at => at.toISOString()).sort());
  expect(pending.every(event => event.receivedAt.getTime() === now.getTime() && event.source === 'news')).toBe(true);
  expect(JSON.stringify(pending)).not.toContain('Story old');
  expect((await t.queue.explain({ limit: 10 })).some(row => row.outcome === 'baseline')).toBe(false);
});

it('queues a story once across repeated polls, a restart and a second feed, and never revives a reviewed one', async () => {
  const feeds = ['https://example.test/a', 'https://example.test/b'];
  const t = newsPollSetup(feeds, () => [{ id: 'same', at: hoursBefore(30) }]);
  await t.ready;
  const poller = t.make();
  await poller.poll();
  await poller.poll();
  await t.make().poll();
  const [only, ...rest] = await t.queue.peekDue(now, 10);
  expect(rest).toEqual([]);
  expect(only?.detail.feedKeys).toHaveLength(2);

  const claims = holdingClaims(t.queue);
  await claims.claimIds(now, [only!.id], 1000);
  await claims.settle([{ id: only!.id, outcome: 'done' }], now);
  await t.make().poll();
  await poller.poll();
  expect(await t.queue.peekDue(now, 10)).toEqual([]);
});

it('recovers a story that was closed as stale after a restart while it is still inside the window, and does so once', async () => {
  const t = newsPollSetup(['https://example.test/a'], () => [{ id: 'late', at: hoursBefore(30) }]);
  await t.ready;
  await t.make().poll();
  const [row] = await t.queue.peekDue(now, 10);
  const claims = holdingClaims(t.queue);
  await claims.claimIds(now, [row!.id], 1000);
  await claims.settle([{ id: row!.id, outcome: 'stale', reopenable: true }], now);
  expect(await t.queue.peekDue(now, 10)).toEqual([]);
  const restarted = t.make();
  await restarted.poll();
  await restarted.poll();
  const pending = await t.queue.peekDue(now, 10);
  expect(pending).toHaveLength(1);
  expect(pending[0]?.occurredAt).toEqual(hoursBefore(30));
});

it('feeds at most twelve unseen articles per poll, newest first, and the rest on later polls', async () => {
  const feeds = ['a', 'b', 'c'].map(name => 'https://example.test/' + name);
  const t = newsPollSetup(feeds, url => Array.from({ length: 8 }, (_, index) => ({ id: url.pathname.slice(1) + index, at: hoursBefore(1 + index) })));
  await t.ready;
  const poller = t.make();
  const counts: number[] = [];
  for (let poll = 0; poll < 4; poll++) {
    await poller.poll();
    counts.push((await t.queue.peekDue(now, 100)).length);
  }
  expect(counts).toEqual([12, 24, 24, 24]);
  const first = newsPollSetup(feeds, url => Array.from({ length: 8 }, (_, index) => ({ id: url.pathname.slice(1) + index, at: hoursBefore(1 + index) })));
  await first.ready;
  await first.make().poll();
  const hours = (await first.queue.peekDue(now, 100)).map(event => (now.getTime() - event.occurredAt.getTime()) / 3_600_000);
  expect(Math.max(...hours)).toBeLessThanOrEqual(4);
});

it('does not let already queued stories use up the per-poll cap after a restart', async () => {
  const feeds = ['a', 'b', 'c'].map(name => 'https://example.test/' + name);
  const t = newsPollSetup(feeds, url => Array.from({ length: 8 }, (_, index) => ({ id: url.pathname.slice(1) + index, at: hoursBefore(1 + index) })));
  await t.ready;
  await t.make().poll();
  expect(await t.queue.peekDue(now, 100)).toHaveLength(12);
  // The restarted poller has no memory of them: the newest twelve are offered again and refused as duplicates.
  await t.make().poll();
  expect(await t.queue.peekDue(now, 100)).toHaveLength(24);
});

describe('the same announcement on X and in an RSS feed', () => {
  const watch = { ...expanded, id: 'person', interest: 'Product announcements', priority: 'high' as const, delivery: 'push' as const };
  const headline = 'Widget 1.2 is available today';
  // Delivers the X post (twice, as a retry would) and polls the same announcement from two feeds twice, then screens both.
  async function announce(options: { liveText: boolean; text?: string; delivered?: PrioritizedXWatch }) {
    const store = createMemoryProactiveStore();
    const feeds = ['a', 'b'].map(name => ({ url: 'https://example.test/' + name, priority: 'normal' as const }));
    await store.settings.patch({ sources: { x: true, news: true }, newsFeedItems: feeds });
    const queue = memoryQueue();
    const sink = { enqueue: async (event: ProactiveEventInput) => { await queue.enqueue(event, now); } };
    const live = createLiveXContext(() => now.getTime());
    if (options.liveText) live.offer(post.id, headline);
    const watches = { watches: [options.delivered ?? watch] };
    const deliver = createXWatchDelivery(createInboxStore({ vault: memoryVault() }), undefined, vi.fn(), sink, async () => watches);
    const notice = match([options.delivered ?? watch], { ...post, text: options.text ?? headline })!;
    await deliver(notice, signal);
    await deliver(notice, signal);
    const source = createNewsSource({ fetchFeed: async () => '<rss><channel><item><title>' + headline + '</title><link>https://publisher.test/widget</link><pubDate>' +
      hoursBefore(2).toUTCString() + '</pubDate></item></channel></rss>' });
    const poller = createSourceChangePoller({ sources: [source], settings: () => store.settings.read(), queue, sink, now: () => now,
      observe: async () => ({ changed: true, baseline: false, admissible: true }) });
    await poller.poll();
    await poller.poll();
    const pending = await queue.peekDue(now, 10);
    const scorer = createFakeScorer({ answer: ({ inputs }) => ({
      scores: inputs.map(({ ref, importance }) => ({ ref, score: importance === 'high' ? 90 : 60, reasons: ['policy_match'] })),
    }) });
    const result = await createPriorityService({ queue, scorer, policies: store.priorities, spend: store.spend,
      sourceInputs: createSourceInputs(() => store.settings.read(), async () => watches, live.scoringText) })
      .screen({ now, signal, limit: 10, budgetDkk: 100, turnsAvailable: async () => true });
    live.clear();
    return { pending, scorer, ordered: result.ordered, explain: await queue.explain({ limit: 20 }) };
  }

  it('is two rows, each deduplicated only within its own source, and both are scored and ordered together when the X text is held', async () => {
    const { pending, scorer, ordered } = await announce({ liveText: true });
    expect(pending.map(event => event.source).sort()).toEqual(['news', 'x']);
    expect(pending.find(event => event.source === 'news')?.detail.feedKeys).toHaveLength(2);
    expect(pending.every(event => !event.collapsedCount)).toBe(true);
    expect(scorer.calls).toHaveLength(1);
    const inputs = scorer.calls[0]!.inputs;
    expect(inputs.map(input => input.importance).sort()).toEqual(['high', 'normal']);
    expect(inputs.every(input => input.content?.includes(headline))).toBe(true);
    expect(ordered.map(event => event.source)).toEqual(['x', 'news']);
    expect(ordered.map(event => event.priority?.score)).toEqual([90, 60]);
    expect(JSON.stringify(ordered.find(event => event.source === 'x'))).not.toContain(headline);
  });

  it('screens only the article when the X text is no longer held, and records the post as unread without guessing from its URL', async () => {
    const { scorer, ordered, explain } = await announce({ liveText: false });
    expect(scorer.calls[0]?.inputs).toHaveLength(1);
    expect(ordered.map(event => event.source)).toEqual(['news']);
    expect(explain.find(row => row.source === 'x')?.outcome).toBe('unread:text_unavailable');
    expect(explain.find(row => row.source === 'news')?.outcome).toBeNull();
  });

  it.each([
    ['push', 'x:chat_saved'],
    ['inbox', 'x:inbox_only'],
  ] as const)('keeps a verified reset echo (%s) as a receipt that never competes with the article', async (delivery, outcome) => {
    const { scorer, ordered, explain } = await announce({ liveText: false, text: post.text, delivered: { ...expanded, delivery } });
    expect(ordered.map(event => event.source)).toEqual(['news']);
    expect(explain.find(row => row.source === 'x')?.outcome).toBe(outcome);
    expect(scorer.calls[0]?.inputs.some(input => input.importance === 'critical')).toBe(true);
  });
});

it('fits ten escaped excerpts and the score marker within a queue row, with verifiable attribution', () => {
  const entries = Array.from({ length: 10 }, (_, i) => ({
    key: groupKey('feed', i)!, content: 'Feed ' + i + ' ' + '"🚀'.repeat(78),
  }));
  const detail = { ...newsDetail(entries), scoreSource: '0'.repeat(32) };
  expect(Buffer.byteLength(JSON.stringify(detail))).toBeLessThanOrEqual(4096);
  expect(newsEvidence(detail).map(({ content }) => content.slice(0, 6))).toEqual(entries.map(entry => entry.content.slice(0, 6)));
  detail.feedEvidence.reverse();
  expect(newsEvidence(detail)).toEqual([]);
});

it('rebuilds the same story from its remaining supplier before polling, after recovery and on correction', async () => {
  const store = createMemoryProactiveStore();
  const feeds = ['remove', 'keep'].map(host => ({ url: 'https://' + host + '.test/rss', priority: 'critical' as const }));
  await store.settings.patch({ newsFeedItems: feeds });
  const queue = memoryQueue();
  let title = '';
  let correction = '';
  const source = createNewsSource({ fetchFeed: async url => '<rss><channel>' + (title ? '<item><title>' +
    url.hostname + ' ' + title + (url.hostname === 'keep.test' ? correction : '') + '</title><link>https://publisher.test/shared</link><description>From ' + url.hostname +
    '</description><pubDate>' + now.toUTCString() + '</pubDate></item>' : '') + '</channel></rss>' });
  const poller = createSourceChangePoller({ sources: [source], settings: () => store.settings.read(), queue,
    sink: { enqueue: async event => { await queue.enqueue(event, now); } }, now: () => now,
    observe: async () => ({ changed: true, baseline: false, admissible: true }) });
  await poller.poll();
  title = 'exclusive commentary';
  await poller.poll();
  const scorer = createFakeScorer({ answer: ({ inputs }) => ({ scores: inputs.map(({ ref }) => ({ ref, score: 85, reasons: ['policy_match'] })) }) });
  const screen = () => createPriorityService({ queue, scorer, policies: store.priorities, spend: store.spend,
    sourceInputs: createSourceInputs(() => store.settings.read(), async () => ({ watches: [] }), () => undefined) })
    .screen({ now, signal, limit: 1, budgetDkk: 100, turnsAvailable: async () => true });
  const original = await screen();
  expect(scorer.calls[0]?.inputs[0]?.content).toContain('remove.test exclusive commentary');
  correction = ' revised';
  await poller.poll();
  await screen();
  expect(scorer.calls).toHaveLength(1);
  await store.settings.patch({ newsFeedItems: [feeds[1]!] });
  const current = await screen();
  expect(current.ordered[0]?.id).toBe(original.ordered[0]?.id);
  expect(JSON.stringify(current.ordered)).not.toContain('remove.test');
  expect(scorer.calls[1]?.inputs[0]).toMatchObject({ importance: 'critical', content: expect.stringContaining('From keep.test') });
  expect(JSON.stringify(await queue.sourceReferences(now))).not.toContain('commentary');
  await poller.poll();
  await screen();
  expect(scorer.calls).toHaveLength(2);
  title = 'corrected';
  await poller.poll();
  await screen();
  expect(scorer.calls[2]?.inputs[0]?.content).toContain('keep.test corrected');
  expect(JSON.stringify(scorer.calls.slice(1))).not.toContain('remove.test');
  expect(await queue.peekDue(now, 10)).toHaveLength(1);
});

it.each([0, SCREEN_WINDOW])('invalidates an equal-priority removed interest before windowing, backlog=%i', async backlog => {
  const store = createMemoryProactiveStore();
  await store.settings.patch({ sources: { x: true } });
  const queue = memoryQueue();
  const watches = ['Foundry', 'GitHub'].map(interest => ({ ...expanded, id: interest.toLowerCase(), interest, priority: 'high' as const }));
  const read = async () => ({ watches });
  const text = 'Transient status';
  const notice = match(watches, { ...post, text })!;
  await createXWatchDelivery({ create: vi.fn() }, undefined, vi.fn(), {
    enqueue: async event => { await queue.enqueue(event, now); },
  }, read)(notice, signal);
  const scorer = createFakeScorer({ answer: ({ inputs }) => ({
    scores: inputs.map(({ ref, content }) => ({ ref, score: content?.includes('Foundry') ? 95 : 25, reasons: ['policy_match'] })),
  }) });
  const screen = () => createPriorityService({ queue, scorer, policies: store.priorities, spend: store.spend,
    sourceInputs: createSourceInputs(() => store.settings.read(), read, () => text) })
    .screen({ now, signal, limit: 1, budgetDkk: 100, turnsAvailable: async () => true });
  expect((await screen()).ordered[0]?.priority?.score).toBe(95);
  await screen();
  expect(scorer.calls).toHaveLength(1);
  const ids = [];
  for (let i = 0; i < backlog; i++) ids.push(await arrive(queue, minutesBefore(1, now), 'github', 'push.commits'));
  const priority = { score: 100, policyVersion: 1, method: 'model' as const, reasons: ['policy_match' as const], scoredAt: now };
  await queue.recordScores(ids.map(id => ({ id, priority: { ...priority, contextHash: scoreStamp(rankingPrefix({ text: '' }), priority) } })));
  watches.shift();
  const result = await screen();
  expect(scorer.calls).toHaveLength(2);
  expect(scorer.calls[1]?.inputs).toMatchObject([{ importance: 'high', content: 'Watch: GitHub | Transient status' }]);
  if (!backlog) expect(result.ordered[0]?.priority?.score).toBe(25);
  expect(JSON.stringify(await queue.sourceReferences(now))).not.toMatch(/Foundry|GitHub|Transient status/);
});

it('invalidates an edited feed outside a full window before the scorer cutoff', async () => {
  const queue = memoryQueue();
  const store = createMemoryProactiveStore();
  const url = 'https://publisher.test/feed';
  await store.settings.patch({ newsFeedItems: [{ url, priority: 'critical' }] });
  const pending = await queue.enqueue({ source: 'news', kind: 'observation.changed', dedupeKey: 'specific-story',
    signals: { importance: 'normal' }, detail: { feedKeys: [groupKey('news-feed', url)], content: 'Promoted article' },
    summary: 'News', occurredAt: now }, now);
  const ids = [pending.id];
  for (let i = 0; i < SCREEN_WINDOW; i++) ids.push(await arrive(queue, minutesBefore(1, now), 'github', 'push.commits'));
  await queue.recordScores(ids.map((id, i) => {
    const priority = { score: i ? 55 : 25, policyVersion: 1, method: 'model' as const, reasons: ['policy_match' as const], scoredAt: now };
    return { id, priority: { ...priority, contextHash: scoreStamp(rankingPrefix({ text: '' }), priority) } };
  }));
  const scorer = createFakeScorer();
  const service = createPriorityService({ queue, scorer, policies: store.priorities, spend: store.spend,
    sourceInputs: createSourceInputs(() => store.settings.read(), async () => ({ watches: [] }), () => undefined) });
  await service.screen({ now, signal, limit: 1, budgetDkk: 100, turnsAvailable: async () => true });
  expect(scorer.calls.flatMap(call => call.inputs)).toMatchObject([{ importance: 'critical', content: 'Promoted article' }]);
});

it.each([
  ['2026-11-16T05:35:00Z', 'wake'], ['2026-11-16T10:00:00Z', 'wait'],
])('explains the same bounded X opportunity as the plan at %s', async (iso, expected) => {
  const queue = memoryQueue();
  const store = createMemoryProactiveStore();
  const time = new Date(iso);
  const { id } = await queue.enqueue({ source: 'x', kind: 'watch.matched', dedupeKey: 'test',
    detail: { delivery: 'inbox' }, signals: { importance: 'normal' }, summary: 'X', occurredAt: time }, time);
  const service = createPriorityService({ queue, scorer: createFakeScorer(), policies: store.priorities, spend: store.spend });
  const result = await service.screen({ now: time, signal, limit: 1, budgetDkk: 100, turnsAvailable: async () => true,
    allowXWatchPromptWake: true });
  const [explanation] = await explainEvents(queue, store.priorities, { limit: 1 }, time, undefined,
    async () => ({ text: '', related: () => [] }), async () => true);
  expect(result.decisions.get(id)?.decision).toBe(expected);
  expect(explanation?.nextStep).toBe(expected);
  expect(explanation?.waitUntil).toBe(result.nextForcedAt?.toISOString() ?? null);
});

it('settles removed held sources ahead of scoring and defers unverifiable watches', async () => {
  const queue = memoryQueue();
  const store = createMemoryProactiveStore();
  await store.settings.patch({ sources: { x: true, news: true } });
  const news = await queue.enqueue({ source: 'news', kind: 'observation.changed', dedupeKey: 'deleted-feed',
    detail: { feedKeys: ['removed'], content: 'private feed' }, summary: 'News', occurredAt: now }, now);
  const x = await queue.enqueue({ source: 'x', kind: 'watch.matched', dedupeKey: 'post', summary: 'X', occurredAt: now,
    detail: { watchIds: ['disconnected'], postId: '4', delivery: 'push' } }, now);
  await queue.retryLater([news.id, x.id], now, undefined, 'review pending');
  const scorer = createFakeScorer();
  const service = createPriorityService({ queue, scorer, policies: store.priorities, spend: store.spend,
    sourceInputs: createSourceInputs(() => store.settings.read(), async () => { throw new Error('unavailable'); }, () => 'raw') });
  const result = await service.screen({ now, signal, limit: 3, budgetDkk: 100, turnsAvailable: async () => true });
  expect(result).toMatchObject({ ordered: [], deferred: 1 });
  expect(scorer.calls).toHaveLength(0);
  expect(await queue.explain({ eventId: news.id, limit: 1 })).toMatchObject([{ outcome: 'source disabled' }]);
  expect(await queue.explain({ eventId: x.id, limit: 1 })).toMatchObject([{ processedAt: null }]);
});
