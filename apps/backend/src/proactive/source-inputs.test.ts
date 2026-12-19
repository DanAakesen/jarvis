import { expect, it, vi } from 'vitest';
import { defaultTiboResetWatch, type PrioritizedXWatch } from '@jarvis/contracts';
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
  'Reset landing page is looking great.',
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
  const article = (title: string) => '<item><title>' + title + '</title><description>Summary for PI</description><pubDate>' +
    now.toUTCString() + '</pubDate></item>';
  let fresh = false;
  const source = createNewsSource({ fetchFeed: async url => '<rss><channel>' + article('Old headline') +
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
