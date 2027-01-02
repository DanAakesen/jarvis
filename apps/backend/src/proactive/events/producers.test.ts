import { describe, expect, it, vi } from 'vitest';
import type { GithubWebhookMapping } from '../../github/webhook-mapping.js';
import type { ProactiveSource, SourceFact } from '../types.js';
import { createMemoryEventQueueStore } from './event-queue.js';
import { contentField, EVENT_CONTENT_MAX_BYTES, eventContent } from './content.js';
import { holdingClaims } from './lease-guard.js';
import { groupKey } from './priority/signals.js';
import { alertEvent, clashEvents, factEvent, githubEvent, workerEvent } from './producers.js';
import { createCostSpikeProducer, createSourceChangePoller, detectCostSpike } from './scheduled-producers.js';
import { EVENT_DETAIL_MAX_BYTES, eventClass, type ProactiveEventInput } from './types.js';
import { defaultProactiveSettings } from '../store.js';
import { formatWake } from '../../pi/brain/wake.js';
import { renderDecision } from '../../pi/brain/decision-log.js';
import { normalizeEvent } from './event-queue.js';

const NOW = new Date('2026-11-15T10:00:00.000Z');

describe('Worker producer', () => {
  const base = { id: '1', summary: null, payload: {}, payloadTruncated: false, at: '2026-11-15T09:00:00.000Z', taskId: 'T-7' };

  it('reports the four states the chat already announces, once per task and state', () => {
    const done = workerEvent({ ...base, type: 'state_changed', source: 'backend', payload: { to: 'Done', pullRequestUrl: 'https://github.com/DanAakesen/jarvis/pull/9' } }, NOW)!;
    expect(done).toMatchObject({ source: 'worker', kind: 'task.done', dedupeKey: 'worker:T-7:Done', occurredAt: new Date('2026-11-15T09:00:00.000Z') });
    expect(done.summary).toBe('Task T-7 is done (PR: https://github.com/DanAakesen/jarvis/pull/9).');
    expect(done.detail).toEqual({ taskId: 'T-7', state: 'Done', pullRequestUrl: 'https://github.com/DanAakesen/jarvis/pull/9' });
    expect(workerEvent({ ...base, type: 'state_changed', source: 'backend', payload: { to: 'NeedsAttention' } }, NOW)!.kind).toBe('task.needs_attention');
    expect(workerEvent({ ...base, type: 'pull_request_opened', source: 'backend', payload: { url: 'https://github.com/DanAakesen/jarvis/pull/9' } }, NOW)!.kind).toBe('task.pull_request_opened');
  });

  it('only makes kinds the queue accepts, so no Worker result is dropped at the door', () => {
    for (const to of ['Done', 'NeedsAttention', 'Cancelled']) {
      const event = workerEvent({ ...base, type: 'state_changed', source: 'backend', payload: { to } }, NOW)!;
      expect(() => normalizeEvent(event)).not.toThrow();
    }
    expect(() => normalizeEvent(workerEvent({ ...base, type: 'pull_request_opened', source: 'backend', payload: { url: 'https://github.com/DanAakesen/jarvis/pull/9' } }, NOW)!)).not.toThrow();
  });

  it('leaves progress noise and events from other sources out of the queue', () => {
    expect(workerEvent({ ...base, type: 'state_changed', source: 'backend', payload: { to: 'Running' } }, NOW)).toBeUndefined();
    expect(workerEvent({ ...base, type: 'log', source: 'runner', payload: {} }, NOW)).toBeUndefined();
    expect(workerEvent({ ...base, type: 'state_changed', source: 'runner', payload: { to: 'Done' } }, NOW)).toBeUndefined();
  });
});

describe('GitHub and alert producers', () => {
  const workflow: GithubWebhookMapping = {
    kind: 'workflow_run', repository: 'DanAakesen/jarvis', id: 42, name: 'Deploy', event: 'push', branch: 'main',
    headSha: 'a'.repeat(40), runNumber: 7, pullRequestNumbers: [], status: 'completed', conclusion: 'failure',
    startedAt: null, completedAt: '2026-11-15T09:59:00.000Z', deploymentWorkflow: true,
  };

  it('turns a finished workflow into one stable event per run and conclusion', () => {
    const event = githubEvent(workflow, NOW)!;
    expect(event).toMatchObject({ source: 'github', kind: 'workflow_run.failure', dedupeKey: 'github:workflow_run:DanAakesen/jarvis:42:failure' });
    expect(event.summary).toContain('Deploy');
    expect(event.occurredAt.toISOString()).toBe('2026-11-15T09:59:00.000Z');
    expect(githubEvent({ ...workflow, status: 'in_progress', conclusion: null }, NOW)).toBeUndefined();
  });

  it('sorts events into owner and background class: a failed Deploy and a failed default-branch check are urgent, other GitHub is not', () => {
    const check = {
      kind: 'check_run', repository: 'DanAakesen/jarvis', headSha: 'a'.repeat(40), pullRequestNumbers: [], status: 'completed',
      conclusion: 'failure', id: 5, name: 'CI', branch: 'main', defaultBranch: 'main', completedAt: '2026-11-15T09:59:00.000Z',
    } as const satisfies GithubWebhookMapping;
    expect(eventClass(githubEvent(workflow, NOW)!)).toBe('owner');
    expect(eventClass(githubEvent(check, NOW)!)).toBe('owner');
    expect(eventClass(githubEvent({ ...workflow, name: 'CI', deploymentWorkflow: false }, NOW)!)).toBe('background');
    expect(eventClass(githubEvent({ ...workflow, conclusion: 'success' }, NOW)!)).toBe('background');
    expect(eventClass(githubEvent({ kind: 'deployment_status', repository: 'DanAakesen/jarvis', id: 9, sha: 'b'.repeat(40), environment: 'production', status: 'failure', at: NOW.toISOString() }, NOW)!))
      .toBe('background');
    const input = (source: string, kind: string, detail?: Record<string, unknown>) => ({ source, kind, ...(detail ? { detail } : {}) });
    for (const owned of [
      input('mail', 'message.new'), input('calendar', 'event.created'), input('calendar', 'event.moved'),
      input('calendar', 'event.cancelled'), input('notes', 'vault.changed'), input('notes', 'vault.priority_changed'),
      input('followup', 'commitment.due'), input('reminder', 'reminder.delivery_failed'), input('alert', 'deploy_failed'),
    ]) expect(eventClass(owned), `${owned.source}:${owned.kind}`).toBe('owner');
    for (const background of [
      input('mail', 'message.read'), input('mail', 'message.archived'), input('github', 'push'), input('github', 'release.published'),
      input('weather', 'observation.changed'), input('worker', 'task.done'), input('cost', 'spike.daily'),
      input('x', 'watch.matched'),
      input('x', 'watch.matched', { delivery: 'already_notified' }),
      input('x', 'watch.matched', { delivery: 'inbox_only' }),
    ]) expect(eventClass(background), `${background.source}:${background.kind}`).toBe('background');
  });

  it('marks the failures, alerts and checks an owner-class producer raises as important, so decay never closes them unseen', () => {
    const check = {
      kind: 'check_run', repository: 'DanAakesen/jarvis', headSha: 'a'.repeat(40), pullRequestNumbers: [], status: 'completed',
      conclusion: 'failure', id: 5, name: 'CI', branch: 'main', defaultBranch: 'main', completedAt: '2026-11-15T09:59:00.000Z',
    } as const satisfies GithubWebhookMapping;
    expect(githubEvent(workflow, NOW)!.signals?.importance).toBe('high');
    expect(githubEvent(check, NOW)!.signals?.importance).toBe('high');
    expect(githubEvent({ ...workflow, conclusion: 'success' }, NOW)!.signals?.importance).toBeUndefined();
    expect(githubEvent({ ...workflow, name: 'CI', deploymentWorkflow: false }, NOW)!.signals?.importance).toBeUndefined();
    expect(alertEvent({ type: 'deployment_failure', dedupeKey: 'd:1', title: 'Deploy failed', link: null }, NOW)!.signals?.importance).toBe('high');
  });

  it('groups events of one repository by an opaque key and keeps another repository apart', () => {
    const own = githubEvent(workflow, NOW)!;
    const other = githubEvent({ ...workflow, repository: 'someone/else', id: 43 }, NOW)!;
    expect(own.signals?.group).toBe(groupKey('DanAakesen/jarvis'));
    expect(other.signals?.group).toBe(groupKey('someone/else'));
    expect(own.signals?.group).not.toBe(other.signals?.group);
    expect(JSON.stringify(own.signals)).not.toContain('DanAakesen');
    expect(groupKey('ab', 'c')).not.toBe(groupKey('a', 'bc'));
    expect(groupKey(undefined, null, '')).toBeUndefined();
  });

  it('maps deployment results and ignores pushes, issue labels and a pull request Jarvis recorded itself', () => {
    expect(githubEvent({ kind: 'deployment_status', repository: 'DanAakesen/jarvis', id: 9, sha: 'b'.repeat(40), environment: 'production', status: 'failure', at: NOW.toISOString() }, NOW))
      .toMatchObject({ kind: 'deployment_status.failure' });
    expect(githubEvent({ kind: 'push', repository: 'DanAakesen/jarvis', ref: 'refs/heads/main', sha: 'c'.repeat(40), at: NOW.toISOString(), commits: [], actor: null }, NOW)).toBeUndefined();
    expect(githubEvent({ kind: 'issue_labeled', repository: 'DanAakesen/jarvis', number: 1, label: 'Jarvis' }, NOW)).toBeUndefined();
    expect(githubEvent({
      kind: 'pull_request', repository: 'DanAakesen/jarvis', number: 3, branch: 'jarvis/task-3', headSha: 'd'.repeat(40),
      state: 'open', openedAt: NOW.toISOString(), mergedAt: null,
    }, NOW)).toBeUndefined();
  });

  it('keeps bounded push evidence instead of letting the queue discard the whole detail', () => {
    const changedPaths = (category: string, commit: number) => Array.from({ length: 4 }, (_, index) =>
      `${category}/${commit}/${index}/`.padEnd(80, 'x'));
    const mapping: GithubWebhookMapping = {
      kind: 'push', repository: 'DanAakesen/jarvis', ref: 'refs/heads/main',
      sha: 'f'.repeat(40), before: 'e'.repeat(40), at: NOW.toISOString(), actor: 'dan',
      url: 'https://github.com/DanAakesen/jarvis/compare/before...after',
      commits: Array.from({ length: 3 }, (_, index) => ({
        sha: `${index}`.repeat(40), message: `Commit ${index} `.padEnd(80, 'm'),
        author: 'dan', at: NOW.toISOString(), added: changedPaths('added', index),
        modified: changedPaths('modified', index), removed: changedPaths('removed', index),
      })),
    };
    const input = githubEvent(mapping, NOW)!;
    const normalized = normalizeEvent(input);
    const detail = normalized.detail;
    expect(Buffer.byteLength(JSON.stringify(detail), 'utf8')).toBeLessThanOrEqual(EVENT_DETAIL_MAX_BYTES);
    expect(detail).toMatchObject({
      repository: 'DanAakesen/jarvis', sha: 'ffffffffffff',
      url: 'https://github.com/DanAakesen/jarvis/compare/before...after',
    });
    expect(detail).not.toEqual({ truncated: true });
    expect(detail.commits).toEqual(expect.arrayContaining([
      expect.objectContaining({ sha: '000000000000', added: expect.arrayContaining([expect.stringContaining('added/0/')]) }),
    ]));
  });

  it('withholds credential-marked issue text, comments and commit messages from events and wake text', () => {
    const secret = 'api key: abcdefghijklmnopqrstuvwxyz';
    const inputs = [
      githubEvent({
        kind: 'issue', repository: 'DanAakesen/jarvis', action: 'edited', number: 9, title: secret,
        beforeTitle: 'Old title', body: secret, beforeBody: 'Old body', actor: 'dan', at: NOW.toISOString(),
      }, NOW)!,
      githubEvent({
        kind: 'issue_comment', repository: 'DanAakesen/jarvis', id: 11, number: 9, title: secret,
        pullRequest: false, commenter: 'dan', excerpt: secret, at: NOW.toISOString(),
      }, NOW)!,
      githubEvent({
        kind: 'push', repository: 'DanAakesen/jarvis', ref: 'refs/heads/topic', sha: 'b'.repeat(40),
        at: NOW.toISOString(), actor: 'dan', commits: [{ sha: 'b'.repeat(40), message: secret, author: 'dan', at: NOW.toISOString(),
          added: [], modified: [], removed: [] }],
      }, NOW)!,
    ];
    for (const [index, input] of inputs.entries()) {
      expect(JSON.stringify(input)).not.toContain(secret);
      const event = normalizeEvent(input);
      const decisionLog = renderDecision({
        runId: `secret-test-${index}`, at: NOW, events: [{ id: `event-${index}`, source: event.source, kind: event.kind, summary: event.summary }],
        result: {
          ok: true, text: 'Handled.', usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 1 }, costDkk: 0.01,
          estimated: false, outcome: 'ok', toolResults: [],
          run: { runId: `secret-test-${index}`, sent: [], wrote: [], looked: [] },
        },
      });
      expect(decisionLog).not.toContain(secret);
      const wake = formatWake({
        runId: `secret-test-${index}`, now: NOW, timeZone: 'Europe/Copenhagen',
        events: [{ ...event, id: `event-${index}`, receivedAt: NOW, attempts: 0 }],
      });
      expect(wake).not.toContain(secret);
    }
  });

  it('queues activity alerts but never its own outreach cards', () => {
    expect(alertEvent({ type: 'budget_threshold', dedupeKey: 'budget-80:2026-11', title: 'Monthly Azure budget reached 80%', link: null }, NOW))
      .toMatchObject({ source: 'alert', kind: 'budget_threshold', dedupeKey: 'alert:budget-80:2026-11' });
    expect(alertEvent({ type: 'proactive_outreach', dedupeKey: 'outreach:x', title: 'Hi', link: null }, NOW)).toBeUndefined();
  });
});

it('names what changed on a news poll and carries it into the wake, so the event is not just a label', async () => {
  const settings = defaultProactiveSettings();
  settings.sources.news = true;
  const story = (id: string, text: string): SourceFact => ({
    ref: `news:${id}`, kind: 'headline', label: 'News', text, observedAt: NOW.toISOString(),
  });
  let facts = [story('a', 'Invented harbour reopens (example.test)'), story('b', 'Invented bridge repair (example.test)')];
  const enqueue = vi.fn();
  const poller = createSourceChangePoller({
    sources: [{ id: 'news', label: 'News', async read() { return { source: 'news', state: 'ok', reason: null, facts, observedAt: NOW.toISOString() }; } }],
    sink: { enqueue }, queue: createMemoryEventQueueStore(), now: () => NOW, settings: async () => settings,
    observe: async () => ({ changed: true, baseline: false, admissible: true }),
  });
  await poller.poll();
  facts = [facts[0]!, story('c', 'Invented tram line extended (example.test)')];
  await poller.poll();

  const [first, second] = enqueue.mock.calls.map(([event]) => event as ProactiveEventInput);
  expect(first?.detail?.content).toContain('Invented harbour reopens');
  expect(second?.detail?.content).toBe('Changed items | Invented tram line extended (example.test)');
  const queued = normalizeEvent(second!);
  const wake = formatWake({
    runId: 'news-test', now: NOW, timeZone: 'Europe/Copenhagen',
    events: [{ ...queued, id: 'event-news', receivedAt: NOW, attempts: 0 }],
  });
  expect(wake).toContain('content="Changed items | Invented tram line extended (example.test)"');
  expect(wake).not.toContain('detail={"sourceState":"ok","reason":null,"refCount":2,"content"');
});

it('keeps event content bounded and plain, leaves a credential-like part out, and drops content that is not text', () => {
  const content = eventContent(
    contentField('Subject', 'Invented\u0000 subject\nwith   breaks', 140), `Snippet: ${'é'.repeat(900)}`,
    'Note: password = hunter2-invented',
  )!;
  expect(Buffer.byteLength(content)).toBeLessThanOrEqual(EVENT_CONTENT_MAX_BYTES);
  expect(content).toMatch(/^Subject: Invented subject with breaks \| Snippet: é+…?$/u);
  expect(content).not.toContain('hunter2');
  const base = { source: 'mail', kind: 'message.new', dedupeKey: 'k', summary: 's', occurredAt: NOW };
  expect(normalizeEvent({ ...base, detail: { content: 42, ref: 'r' } }).detail).toEqual({ ref: 'r' });
  expect(Buffer.byteLength(String(normalizeEvent({ ...base, detail: { content: 'x'.repeat(5_000) } }).detail.content)))
    .toBeLessThanOrEqual(EVENT_CONTENT_MAX_BYTES);
});

it('observes weather as calendar context without enqueuing an event, even when the cached forecast is unavailable', async () => {
  const settings = defaultProactiveSettings();
  const weather = vi.fn(async () => ({ source: 'weather' as const, state: 'unavailable' as const,
    reason: 'rate_limited', facts: [], observedAt: NOW.toISOString() }));
  const sink = { enqueue: vi.fn() };
  const observe = vi.fn(async () => ({ changed: true, baseline: false, admissible: true }));
  const poller = createSourceChangePoller({
    sources: [{ id: 'calendar', label: 'Calendar', async read() { return { source: 'calendar',
      state: 'ok', reason: null, facts: [], observedAt: NOW.toISOString() }; } },
      { id: 'weather', label: 'Weather', read: weather }],
    sink, queue: createMemoryEventQueueStore(), now: () => NOW, settings: async () => settings, observe,
  });
  await poller.poll();
  expect(weather).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ calendarFacts: [] }));
  expect(sink.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    source: 'calendar', kind: 'observation.baseline', baseline: true,
  }));
  settings.sources.calendar = false;
  await poller.poll();
  expect(weather).toHaveBeenCalledTimes(1);
});

describe('cost spike detection', () => {
  it('flags a day far above the weekly average', () => {
    const spike = detectCostSpike(40, 14)!;
    expect(spike.todayDkk).toBe(40);
    expect(spike.usualDkk).toBeCloseTo(2, 5);
  });
  it('ignores normal days, small amounts and missing costs', () => {
    expect(detectCostSpike(6, 2)).toBeUndefined();
    expect(detectCostSpike(40, 140)).toBeUndefined();
    expect(detectCostSpike(0, 0)).toBeUndefined();
  });

  it('ignores a low-spend day at every six-hour check after a more expensive week', () => {
    const priorWeek = 25 * 7;
    for (const spend of [0.05, 1.5, 5.5, 7.5]) {
      expect(detectCostSpike(spend, priorWeek)).toBeUndefined();
    }
  });
});

describe('cost spike producer', () => {
  it('queues only a spend event when spend spikes', async () => {
    const sink = { enqueue: vi.fn<(event: ProactiveEventInput) => Promise<void>>(async () => undefined) };
    const usageStore = { totalCostDkk: vi.fn().mockResolvedValueOnce(50).mockResolvedValueOnce(14) };
    await createCostSpikeProducer({ sink, usageStore, now: () => NOW }).fire();
    expect(sink.enqueue.mock.calls.map(([event]) => `${event.source}:${event.kind}`)).toEqual(['cost:spike.daily']);
  });

  it('uses disjoint Copenhagen ledger windows even when the week includes a clock change', async () => {
    const now = new Date('2026-10-26T06:00:00Z');
    const sink = { enqueue: vi.fn<(event: ProactiveEventInput) => Promise<void>>().mockResolvedValue(undefined) };
    const totalCostDkk = vi.fn().mockResolvedValueOnce(8).mockResolvedValueOnce(175);
    await createCostSpikeProducer({ sink, usageStore: { totalCostDkk }, now: () => now }).fire();
    const midnight = new Date('2026-10-25T23:00:00Z');
    expect(totalCostDkk.mock.calls).toEqual([[midnight, now], [new Date('2026-10-18T22:00:00Z'), midnight]]);
    expect(sink.enqueue).not.toHaveBeenCalled();
  });

  it('keeps the first cost crossing after settlement and permits a new one the next day', async () => {
    const queue = createMemoryEventQueueStore();
    let now = NOW;
    let cost = 50;
    const totalCostDkk = async (_from: Date, to: Date) => to === now ? cost : 14;
    const sink = { enqueue: async (event: ProactiveEventInput) => { await queue.enqueue(event, now); } };
    const fire = () => createCostSpikeProducer({ sink, usageStore: { totalCostDkk }, now: () => now }).fire();
    await fire();
    const claims = holdingClaims(queue);
    const initial = await claims.claim(now, 10, 1000);
    expect(initial.filter(event => event.kind === 'spike.daily')).toHaveLength(1);
    await claims.settle(initial.map(event => ({ id: event.id, outcome: 'silence' })), now);
    now = new Date(NOW.getTime() + 6 * 3_600_000);
    cost = 60;
    await Promise.all([fire(), fire()]);
    expect(await queue.claim(now, 10, 1000)).toEqual([]);
    now = new Date('2026-11-15T23:30:00Z');
    await fire();
    expect((await queue.claim(now, 10, 1000)).filter(event => event.kind === 'spike.daily')).toHaveLength(1);
  });
});

describe('mail and calendar change poller', () => {
  const fact = (text: string, extra: Partial<SourceFact> = {}): SourceFact => ({
    ref: 'x', kind: 'mail', label: 'Mail', text, observedAt: NOW.toISOString(), ...extra,
  });
  const source = (id: 'mail' | 'calendar', facts: () => SourceFact[]): ProactiveSource => ({
    id, label: id, async read() { return { source: id, state: 'ok', reason: null, observedAt: NOW.toISOString(), facts: facts() }; },
  });

  it('baselines a source seen for the first time, then queues only new facts', async () => {
    const queue = createMemoryEventQueueStore();
    const sink = { enqueue: vi.fn(async (event: ProactiveEventInput) => { await queue.enqueue(event, NOW); }) };
    let facts = [fact('From Anna: Invoice'), fact('From Bo: Lunch?')];
    const poller = createSourceChangePoller({
      sources: [source('mail', () => facts)], sink, queue, now: () => NOW,
      settings: async () => defaultProactiveSettings(),
    });
    await poller.poll();
    expect(sink.enqueue.mock.calls.every(([event]) => event.baseline === true)).toBe(true);
    expect(await queue.hasWork(NOW)).toBe(false);
    sink.enqueue.mockClear();
    await poller.poll();
    expect(sink.enqueue).not.toHaveBeenCalled();
    facts = [...facts, fact('From Cy: Contract deadline Friday')];
    await poller.poll();
    expect(sink.enqueue).toHaveBeenCalledTimes(1);
    expect(sink.enqueue.mock.calls[0]![0]).toMatchObject({ source: 'mail', kind: 'message.new' });
    expect(sink.enqueue.mock.calls[0]![0].baseline).not.toBe(true);
    expect(await queue.hasWork(NOW)).toBe(true);
  });

  it('queues the first new calendar event after a restart from an empty calendar', async () => {
    const queue = createMemoryEventQueueStore();
    const sink = { enqueue: vi.fn(async (event: ProactiveEventInput) => { await queue.enqueue(event, NOW); }) };
    let facts: SourceFact[] = [];
    const start = () => createSourceChangePoller({
      sources: [source('calendar', () => facts)], sink, queue, now: () => NOW,
      settings: async () => defaultProactiveSettings(),
    });
    await start().poll();
    expect(await queue.hasWork(NOW)).toBe(false);
    facts = [fact('Planning', { kind: 'event', label: 'Calendar' })];
    await start().poll();
    expect(await queue.claim(NOW, 10, 1000)).toEqual([
      expect.objectContaining({ source: 'calendar', kind: 'event.new_or_changed', summary: 'Calendar: Planning' }),
    ]);
  });

  it('treats a moved calendar entry as a new event and does not baseline a known source', async () => {
    const queue = createMemoryEventQueueStore();
    await queue.enqueue({ source: 'calendar', kind: 'event.new_or_changed', dedupeKey: 'old', summary: 's', occurredAt: NOW }, NOW);
    const sink = { enqueue: vi.fn(async (event: ProactiveEventInput) => { await queue.enqueue(event, NOW); }) };
    let start = '2026-11-16T09:00:00.000Z';
    const poller = createSourceChangePoller({
      sources: [source('calendar', () => [fact('Planning', { kind: 'event', startsAt: start, endsAt: '2026-11-16T10:00:00.000Z' })])],
      sink, queue, now: () => NOW,
      settings: async () => defaultProactiveSettings(),
    });
    await poller.poll();
    start = '2026-11-17T09:00:00.000Z';
    await poller.poll();
    expect(sink.enqueue).toHaveBeenCalledTimes(2);
    expect(sink.enqueue.mock.calls[1]![0].dedupeKey).not.toBe(sink.enqueue.mock.calls[0]![0].dedupeKey);
    expect(sink.enqueue.mock.calls[1]![0].detail).toMatchObject({ startsAt: '2026-11-17T09:00:00.000Z' });
    expect(factEvent('calendar', fact('x'), NOW).occurredAt).toEqual(NOW);
  });

  it('names an all-day span by the days it covers and keeps the provider instants', () => {
    // Facts hold Copenhagen midnights with an exclusive end; this span crosses the March clock change.
    const span = { kind: 'event' as const, allDay: true, startsAt: '2027-03-26T23:00:00.000Z', endsAt: '2027-03-28T22:00:00.000Z' };
    const event = factEvent('calendar', fact('Offsite', span), NOW);
    expect(event.detail.content).toBe('Calendar entry: Offsite | All day: 2027-03-27 through 2027-03-28 (last day included)');
    expect(event.detail).toMatchObject({ startsAt: span.startsAt, endsAt: span.endsAt, allDay: true });
    expect(factEvent('calendar', fact('Holiday', { ...span, endsAt: '2027-03-27T23:00:00.000Z' }), NOW).detail.content)
      .toBe('Calendar entry: Holiday | All day: 2027-03-27');
  });

  it('tells the scorer when the subject is and that the owner is concerned, never the content or the source name', () => {
    const planning = fact('Planning', { kind: 'event', startsAt: '2026-11-16T09:00:00.000Z', endsAt: '2026-11-16T10:00:00.000Z' });
    expect(factEvent('calendar', planning, NOW).signals)
      .toEqual({ ownerDirect: true, subjectAt: new Date('2026-11-16T09:00:00.000Z') });
    expect(factEvent('mail', fact('From Anna: Invoice'), NOW).signals).toEqual({ ownerDirect: true });
  });

  it('keeps a provider identity stable when list position changes', () => {
    const first = fact('Planning', {
      ref: 'cal:1',
      identity: 'calendar-event:42',
      kind: 'event',
      startsAt: '2026-11-16T09:00:00.000Z',
    });
    const movedPosition = { ...first, ref: 'cal:7' };
    expect(factEvent('calendar', first, NOW).dedupeKey)
      .toBe(factEvent('calendar', movedPosition, NOW).dedupeKey);
    expect(factEvent('calendar', first, NOW).identity).toBe('calendar:calendar-event:42');
  });

  it('skips an unavailable source without throwing', async () => {
    const queue = createMemoryEventQueueStore();
    const sink = { enqueue: vi.fn() };
    const unavailable: ProactiveSource = { id: 'mail', label: 'Mail', async read() { throw new Error('down'); } };
    const poller = createSourceChangePoller({
      sources: [unavailable], sink, queue, now: () => NOW,
      settings: async () => defaultProactiveSettings(),
    });
    await expect(poller.poll()).resolves.toBeUndefined();
    expect(sink.enqueue).not.toHaveBeenCalled();
  });

  it('reports a failed situation observation with only the source and numeric SQL code', async () => {
    const queue = createMemoryEventQueueStore();
    const sink = { enqueue: vi.fn() };
    const logger = { warn: vi.fn() };
    const failure = Object.assign(new Error('private database detail'), { number: 547 });
    const poller = createSourceChangePoller({
      sources: [source('calendar', () => [])], sink, queue, now: () => NOW,
      settings: async () => defaultProactiveSettings(),
      observe: async () => { throw failure; }, logger,
    });
    await poller.poll();
    expect(logger.warn).toHaveBeenCalledWith({
      reason: 'source_observe_failed', source: 'calendar', stage: 'observe', sqlNumber: 547,
    }, 'proactive.event_producer');
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('private database detail');
  });

  it('drops a late direct source result before giving the writer a fresh deadline', async () => {
    const observe = vi.fn();
    const sink = { enqueue: vi.fn() };
    const logger = { warn: vi.fn() };
    const poller = createSourceChangePoller({
      sources: [source('mail', () => [fact('Late')])], sink, queue: createMemoryEventQueueStore(), now: () => NOW,
      directPoll: async () => true, settings: async () => defaultProactiveSettings(), observe, logger,
    });
    const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort());
    try { await poller.poll(); } finally { clock.mockRestore(); }
    expect(observe).not.toHaveBeenCalled();
    expect(sink.enqueue).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith({ reason: 'source_read_timeout', source: 'mail' }, 'proactive.event_source');
  });

  it('reads in parallel on direct but serializes observations with fresh deadlines and survives a writer failure', async () => {
    const calls: string[] = [];
    const signals = new Set<AbortSignal>();
    const logger = { warn: vi.fn() };
    const sources = (['mail', 'calendar'] as const).map(id => ({
      ...source(id, () => []),
      async read({ signal }: Parameters<ProactiveSource['read']>[0]) {
        calls.push('read ' + id);
        signals.add(signal);
        return { source: id, state: 'ok' as const, reason: null, observedAt: NOW.toISOString(), facts: [] };
      },
    }));
    const sink = { enqueue: vi.fn() };
    const poller = createSourceChangePoller({
      sources, sink, queue: createMemoryEventQueueStore(), now: () => NOW, logger,
      directPoll: async () => true, settings: async () => defaultProactiveSettings(),
      observe: async (id, _result, signal, readAt) => {
        calls.push('start ' + id);
        expect(signals.has(signal)).toBe(false);
        expect(readAt).toEqual(NOW);
        await Promise.resolve();
        calls.push('finish ' + id);
        if (id === 'mail') throw Object.assign(new Error('private detail'), { code: 'conflict' });
        return { changed: true, baseline: true, admissible: true };
      },
    });
    await poller.poll();
    expect(calls).toEqual(['read mail', 'read calendar', 'start mail', 'finish mail', 'start calendar', 'finish calendar']);
    expect(sink.enqueue).toHaveBeenCalledWith(expect.objectContaining({ source: 'calendar', baseline: true }));
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ reason: 'source_observe_failed', sourceState: 'ok', failure: 'conflict' }),
      'proactive.event_producer');
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('private detail');
  });

  it('does not read a source that Proactive policy disabled', async () => {
    const queue = createMemoryEventQueueStore();
    const sink = { enqueue: vi.fn() };
    const read = vi.fn(async () => ({ source: 'mail' as const, state: 'ok' as const, reason: null, observedAt: NOW.toISOString(), facts: [fact('x')] }));
    const settings = defaultProactiveSettings();
    settings.sources.mail = false;
    const poller = createSourceChangePoller({
      sources: [{ id: 'mail', label: 'Mail', read }], sink, queue, now: () => NOW,
      settings: async () => settings,
    });
    await poller.poll();
    expect(read).not.toHaveBeenCalled();
    expect(sink.enqueue).not.toHaveBeenCalled();
  });

  it('reoffers an invalidated fact when its disabled source is enabled again', async () => {
    const queue = createMemoryEventQueueStore();
    await queue.enqueue({
      source: 'mail',
      kind: 'message.new',
      identity: 'mail:history',
      material: { subject: 'old' },
      dedupeKey: 'mail:history',
      summary: 'Older mail',
      occurredAt: NOW,
    }, NOW);
    const sink = {
      enqueue: vi.fn(async (event: ProactiveEventInput) => queue.enqueue(event, NOW)),
    };
    const settings = defaultProactiveSettings();
    const mail = source('mail', () => [fact('Re-enable me', { ref: 'mail:again', identity: 'gmail:again' })]);
    const poller = createSourceChangePoller({
      sources: [mail],
      sink,
      queue,
      now: () => NOW,
      settings: async () => settings,
    });
    await poller.poll();
    const claims = holdingClaims(queue);
    const target = (await claims.claim(NOW, 2, 60_000))
      .find(({ identity }) => identity === 'mail:gmail:again');
    expect(target).toBeDefined();
    await claims.settle([{ id: target!.id, outcome: 'source disabled', reopenable: true }], NOW);
    settings.sources.mail = false;
    await poller.poll();
    settings.sources.mail = true;
    await poller.poll();
    expect(sink.enqueue).toHaveBeenCalledTimes(2);
    const reopened = await queue.claim(NOW, 10, 60_000);
    expect(reopened).toMatchObject([{ source: 'mail' }]);
    expect(reopened[0]?.id).not.toBe(target!.id);
  });

  it('does not enqueue provider facts rejected by the persisted source observation epoch', async () => {
    const queue = createMemoryEventQueueStore();
    const sink = { enqueue: vi.fn() };
    const mail = source('mail', () => [fact('Old but still listed', {
      ref: 'mail:old',
      identity: 'gmail:old',
    })]);
    const poller = createSourceChangePoller({
      sources: [mail],
      sink,
      queue,
      now: () => NOW,
      settings: async () => defaultProactiveSettings(),
      observe: async () => ({ changed: false, baseline: false, admissible: false }),
    });
    await poller.poll();
    expect(sink.enqueue).not.toHaveBeenCalled();
  });
});

describe('calendar clash events', () => {
  const entry = (id: string, startsAt: string, endsAt: string, extra: Partial<SourceFact> = {}): SourceFact => ({
    ref: `cal:${id}`, identity: `calendar-event:${id}`, kind: 'event', label: 'Calendar', text: `Meeting ${id}`,
    observedAt: NOW.toISOString(), startsAt, endsAt, allDay: false, ...extra,
  });
  const planning = entry('a', '2026-11-16T09:00:00.000Z', '2026-11-16T10:00:00.000Z');
  const dentist = entry('b', '2026-11-16T09:30:00.000Z', '2026-11-16T10:30:00.000Z');
  const movedDentist = entry('b', '2026-11-16T09:15:00.000Z', '2026-11-16T10:30:00.000Z');
  const calendar = (facts: () => SourceFact[]): ProactiveSource => ({
    id: 'calendar', label: 'Calendar',
    async read() { return { source: 'calendar', state: 'ok', reason: null, observedAt: NOW.toISOString(), facts: facts() }; },
  });

  it('makes one event per overlapping pair, whichever order the calendar lists them in', () => {
    const clashes = clashEvents([planning, dentist], NOW);
    expect(clashes).toHaveLength(1);
    expect(clashes[0]).toMatchObject({ source: 'calendar', kind: 'calendar.clash', occurredAt: NOW });
    expect(clashes[0]!.dedupeKey).toMatch(/^calendar:clash:[0-9a-f]{40}$/u);
    expect(clashes[0]!.detail).toMatchObject({ startsAt: '2026-11-16T09:30:00.000Z', endsAt: '2026-11-16T10:00:00.000Z' });
    expect(clashes[0]!.summary).toBe('Calendar clash from 2026-11-16 10:30 to 2026-11-16 11:00: "Meeting a" overlaps "Meeting b"');
    // The key does not depend on the listing order, and the summary names the earlier entry first.
    const reversed = clashEvents([dentist, planning], NOW)[0]!;
    expect(reversed).toMatchObject({ dedupeKey: clashes[0]!.dedupeKey, identity: clashes[0]!.identity, summary: clashes[0]!.summary });
    expect(() => normalizeEvent(clashes[0]!)).not.toThrow();
  });

  it('ignores entries that only touch, all-day entries and the same entry listed twice', () => {
    const next = entry('c', '2026-11-16T10:00:00.000Z', '2026-11-16T11:00:00.000Z');
    const allDay = entry('d', '2026-11-16T00:00:00.000Z', '2026-11-17T00:00:00.000Z', { allDay: true });
    expect(clashEvents([planning, next, allDay, planning], NOW)).toEqual([]);
  });

  it('pairs every overlap among three entries and keys a moved entry by its identity and its new times', () => {
    const third = entry('c', '2026-11-16T09:45:00.000Z', '2026-11-16T10:15:00.000Z');
    expect(clashEvents([planning, dentist, third], NOW)).toHaveLength(3);
    const [before] = clashEvents([planning, dentist], NOW);
    const [after] = clashEvents([planning, movedDentist], NOW);
    expect(after!.identity).toBe(before!.identity);
    expect(after!.dedupeKey).not.toBe(before!.dedupeKey);
  });

  it('queues a clash once, replaces it when an entry moves and ignores it again after a restart', async () => {
    const queue = createMemoryEventQueueStore();
    // The calendar has events already, so this is not a first poll.
    await queue.enqueue({ source: 'calendar', kind: 'event.new_or_changed', dedupeKey: 'old', summary: 's', occurredAt: NOW }, NOW);
    const inserted: boolean[] = [];
    const sink = {
      enqueue: vi.fn(async (event: ProactiveEventInput) => { inserted.push((await queue.enqueue(event, NOW)).inserted); }),
    };
    let facts = [planning, dentist];
    const newPoller = () => createSourceChangePoller({
      sources: [calendar(() => facts)], sink, queue, now: () => NOW, settings: async () => defaultProactiveSettings(),
    });
    const clashes = () => sink.enqueue.mock.calls.filter(([event]) => event.kind === 'calendar.clash');

    const poller = newPoller();
    await poller.poll();
    await poller.poll();
    expect(clashes()).toHaveLength(1);
    facts = [planning, movedDentist];
    await poller.poll();
    expect(clashes()).toHaveLength(2);
    const claimed = (await queue.claim(NOW, 50, 60_000)).filter(({ kind }) => kind === 'calendar.clash');
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.detail).toMatchObject({ startsAt: '2026-11-16T09:15:00.000Z' });

    // A restarted backend forgets what it polled; the queue remembers every fact and clash.
    inserted.length = 0;
    await newPoller().poll();
    expect(inserted.length).toBeGreaterThan(0);
    expect(inserted.every((value) => !value)).toBe(true);
  });

  it('records a clash already on a calendar seen for the first time as baseline, not news', async () => {
    const queue = createMemoryEventQueueStore();
    const sink = { enqueue: vi.fn(async (event: ProactiveEventInput) => { await queue.enqueue(event, NOW); }) };
    const poller = createSourceChangePoller({
      sources: [calendar(() => [planning, dentist])], sink, queue, now: () => NOW, settings: async () => defaultProactiveSettings(),
    });
    await poller.poll();
    expect(sink.enqueue.mock.calls.some(([event]) => event.kind === 'calendar.clash')).toBe(true);
    expect(sink.enqueue.mock.calls.every(([event]) => event.baseline === true)).toBe(true);
    expect(await queue.hasWork(NOW)).toBe(false);
  });

  it('does not read the calendar, or find a clash, while its source is switched off', async () => {
    const queue = createMemoryEventQueueStore();
    const sink = { enqueue: vi.fn() };
    const read = vi.fn(async () => ({
      source: 'calendar' as const, state: 'ok' as const, reason: null, observedAt: NOW.toISOString(), facts: [planning, dentist],
    }));
    const settings = defaultProactiveSettings();
    settings.sources.calendar = false;
    const poller = createSourceChangePoller({
      sources: [{ id: 'calendar', label: 'Calendar', read }], sink, queue, now: () => NOW, settings: async () => settings,
    });
    await poller.poll();
    expect(read).not.toHaveBeenCalled();
    expect(sink.enqueue).not.toHaveBeenCalled();
  });
});

describe('event identity and scheduling', () => {
  it('deduplicates by stable identity plus material and does not claim a future event early', async () => {
    const queue = createMemoryEventQueueStore();
    const dueAt = new Date(NOW.getTime() + 60_000);
    const first = await queue.enqueue({
      source: 'calendar',
      kind: 'event.new_or_changed',
      identity: 'calendar-event:42',
      material: { title: 'Plan', startsAt: dueAt.toISOString() },
      dedupeKey: 'calendar:42:v1',
      summary: 'Plan',
      occurredAt: dueAt,
      notBeforeAt: dueAt,
    }, NOW);
    expect(await queue.hasWork(NOW)).toBe(false);
    expect(await queue.enqueue({
      source: 'calendar',
      kind: 'event.new_or_changed',
      identity: 'calendar-event:42',
      material: { title: 'Plan', startsAt: dueAt.toISOString() },
      dedupeKey: 'calendar:42:v1',
      summary: 'Plan with different prose',
      occurredAt: dueAt,
      notBeforeAt: dueAt,
    }, NOW)).toEqual({ id: first.id, inserted: false });
    expect(await queue.enqueue({
      source: 'calendar',
      kind: 'event.new_or_changed',
      identity: 'calendar-event:42',
      material: { title: 'Plan', startsAt: new Date(dueAt.getTime() + 60_000).toISOString() },
      dedupeKey: 'calendar:42:v2',
      summary: 'Plan moved',
      occurredAt: dueAt,
      notBeforeAt: dueAt,
    }, NOW)).toMatchObject({ inserted: true });
    const claimed = await queue.claim(dueAt, 10, 60_000);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({ identity: 'calendar-event:42', summary: 'Plan moved' });
  });

  it('cancels an active follow-up without deleting its evidence', async () => {
    const queue = createMemoryEventQueueStore();
    const input = {
      source: 'followup', kind: 'commitment.due', identity: 'pi-followup:one',
      material: { text: 'Do the thing', dueAt: NOW.toISOString() },
      dedupeKey: 'followup:one:v1', summary: 'Do the thing', occurredAt: NOW, notBeforeAt: NOW,
    } as const;
    const first = await queue.enqueue(input, NOW);
    expect(await queue.cancel('pi-followup:one', NOW, 'follow-up cancelled by Dan')).toBe(true);
    expect(await queue.hasWork(NOW)).toBe(false);
    const reopened = await queue.enqueue(input, new Date(NOW.getTime() + 1_000));
    expect(reopened).toMatchObject({ inserted: true });
    expect(reopened.id).not.toBe(first.id);
    expect(await queue.hasWork(new Date(NOW.getTime() + 1_000))).toBe(true);
  });

  it('reopens explicit invalidations with a new generation but keeps delivered material deduped', async () => {
    const queue = createMemoryEventQueueStore();
    const deliveredInput = {
      source: 'mail', kind: 'message.new', identity: 'mail:delivered',
      material: { subject: 'Same mail' }, dedupeKey: 'mail:delivered:v1',
      summary: 'Mail', occurredAt: NOW,
    } as const;
    const delivered = await queue.enqueue(deliveredInput, NOW);
    const claims = holdingClaims(queue);
    await claims.claim(NOW, 1, 60_000);
    await claims.settle([{ id: delivered.id, outcome: 'delivered' }], NOW);
    expect(await queue.enqueue(deliveredInput, new Date(NOW.getTime() + 1)))
      .toEqual({ id: delivered.id, inserted: false });

    const invalidatedInput = {
      ...deliveredInput,
      identity: 'mail:invalidated',
      dedupeKey: 'mail:invalidated:v1',
    };
    const invalidated = await queue.enqueue(invalidatedInput, NOW);
    await claims.claim(NOW, 1, 60_000);
    await claims.settle([{
      id: invalidated.id,
      outcome: 'source disabled',
      reopenable: true,
    }], NOW);
    const reopened = await queue.enqueue(invalidatedInput, new Date(NOW.getTime() + 1));
    expect(reopened).toMatchObject({ inserted: true });
    expect(reopened.id).not.toBe(invalidated.id);
  });

  it('queues an actual material reversion after an intermediate update', async () => {
    const queue = createMemoryEventQueueStore();
    const a = {
      source: 'calendar', kind: 'event.new_or_changed', identity: 'calendar-event:revert',
      material: { startsAt: 'A' }, dedupeKey: 'calendar:revert:a',
      summary: 'Original time', occurredAt: NOW, notBeforeAt: NOW,
    } as const;
    const b = {
      ...a, material: { startsAt: 'B' }, dedupeKey: 'calendar:revert:b',
      summary: 'New time',
    };
    const first = await queue.enqueue(a, NOW);
    await queue.enqueue(b, new Date(NOW.getTime() + 1));
    const reverted = await queue.enqueue(a, new Date(NOW.getTime() + 2));
    expect(reverted).toMatchObject({ inserted: true });
    expect(reverted.id).not.toBe(first.id);
    expect(await queue.claim(NOW, 10, 60_000)).toMatchObject([
      { id: reverted.id, summary: 'Original time' },
    ]);
  });

  it('tracks each material generation when updates share one dedupe key', async () => {
    const queue = createMemoryEventQueueStore();
    const original = {
      source: 'calendar',
      kind: 'event.new_or_changed',
      identity: 'calendar-event:shared-key',
      material: { startsAt: 'A' },
      dedupeKey: 'calendar:shared-key',
      summary: 'Original',
      occurredAt: NOW,
      notBeforeAt: NOW,
    } as const;
    const changed = { ...original, material: { startsAt: 'B' }, summary: 'Changed' };
    await queue.enqueue(original, NOW);
    const second = await queue.enqueue(changed, new Date(NOW.getTime() + 1));
    const reverted = await queue.enqueue(original, new Date(NOW.getTime() + 2));
    const returned = await queue.enqueue(changed, new Date(NOW.getTime() + 3));
    expect(returned.inserted).toBe(true);
    expect(returned.id).not.toBe(second.id);
    expect(reverted.id).not.toBe(returned.id);
  });

  it('queues a material reversion after the intermediate version was already processed', async () => {
    const queue = createMemoryEventQueueStore();
    const original = {
      source: 'calendar', kind: 'event.new_or_changed', identity: 'calendar-event:processed-revert',
      material: { startsAt: 'A' }, dedupeKey: 'calendar:processed-revert:a',
      summary: 'Original time', occurredAt: NOW, notBeforeAt: NOW,
    } as const;
    const changed = {
      ...original, material: { startsAt: 'B' }, dedupeKey: 'calendar:processed-revert:b',
      summary: 'New time',
    };
    const first = await queue.enqueue(original, NOW);
    const updated = await queue.enqueue(changed, new Date(NOW.getTime() + 1));
    const claims = holdingClaims(queue);
    const claimed = await claims.claim(NOW, 10, 60_000);
    expect(claimed).toMatchObject([{ id: updated.id }]);
    await claims.settle([{ id: updated.id, outcome: 'delivered' }], new Date(NOW.getTime() + 2));
    const reopened = await queue.enqueue(original, new Date(NOW.getTime() + 3));
    expect(reopened).toMatchObject({ inserted: true });
    expect(reopened.id).not.toBe(first.id);
    expect(await queue.claim(new Date(NOW.getTime() + 3), 10, 60_000))
      .toMatchObject([{ id: reopened.id, summary: 'Original time' }]);
  });
});
