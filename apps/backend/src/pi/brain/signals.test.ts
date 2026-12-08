import { afterEach, describe, expect, it, vi } from 'vitest';
import type { XWatchlist } from '@jarvis/contracts';
import { createXFindingDelivery } from '../../proactive/x-watch-delivery.js';
import { createInboxStore } from '../../inbox/store.js';
import { buildApp } from '../../app.js';
import { createPiAuth } from '../../auth/pi-credential.js';
import { loadConfig } from '../../config.js';
import { coreModule } from '../../core/index.js';
import { mapGithubWebhook } from '../../github/webhook-mapping.js';
import { WEBHOOK_FIXTURE_NOW as NOW, queuedWebhooks } from '../../github/webhook.testkit.js';
import { createMemoryEventQueueStore, normalizeEvent } from '../../proactive/events/event-queue.js';
import { clashEvents, githubEvent, reminderFailureEvent } from '../../proactive/events/producers.js';
import type { ProactiveEventInput } from '../../proactive/events/types.js';
import { createMemoryProactiveStore } from '../../proactive/store.js';
import { createLiveXContext } from '../../proactive/x-live-context.js';
import type { FindingCategory, SourceFact, SourceId } from '../../proactive/types.js';
import { createPiArea } from '../area.js';
import { createPiRoutes } from '../routes.js';
import type { PiSituationService } from '../situation.js';
import { createMemoryPiStore } from '../store.js';
import { createPiTurnRegistry } from '../turns.js';
import { memoryConversations, memoryVault, scriptedGateway, type ScriptedWake } from './brain.testkit.js';
import { createBrainComms } from './comms.js';
import { createDecisionLog } from './decision-log.js';
import { createBrain } from './runner.js';
import { createBrainTools } from './tools.js';
import { readWakeSources } from './wake-sources.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const owner = config.auth.ownerObjectId;
const secret = 'A'.repeat(43);
const bearer = (value: string) => `${['Bear', 'er'].join('')} ${value}`;
const signal = () => new AbortController().signal;
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

const githubSignal = (name: keyof typeof queuedWebhooks) => {
  const { event, payload } = queuedWebhooks[name]!;
  return githubEvent(mapGithubWebhook(event, payload)!, NOW)!;
};
const timed = (id: string, startsAt: string, endsAt: string): SourceFact => ({
  ref: `cal:${id}`, identity: `calendar-event:${id}`, kind: 'event', label: 'Calendar', text: `Planning ${id}`,
  observedAt: NOW.toISOString(), startsAt, endsAt, allDay: false,
});
const clash = clashEvents([
  timed('a', '2026-11-21T13:00:00.000Z', '2026-11-21T14:00:00.000Z'),
  timed('b', '2026-11-21T13:30:00.000Z', '2026-11-21T14:30:00.000Z'),
], NOW)[0]!;
const failedReminder = reminderFailureEvent({
  scheduleId: '5a1d6a34-0000-4000-8000-000000000001', occurrenceAt: new Date('2026-11-21T11:00:00.000Z'),
  title: 'Send the final draft', reason: 'provider_rejected', providerOutcome: 'provider_rejected',
  attempts: 1, recipients: 1, accepted: 0,
}, NOW);

const emptySituation = (): Awaited<ReturnType<PiSituationService['read']>> => ({
  state: null, revision: 1, hash: 'a'.repeat(64), policyRevision: 'b'.repeat(64), staleSources: [], missingSources: [],
  disabledSources: [], freshSources: [], asOf: null, updatedAt: null, lastActivation: null,
});

/** The real brain loop and the real `message_dan` behind the real `/pi/mcp` door, with a scripted stand-in for the model. */
function setup(decide: (wake: ScriptedWake, tell: (arguments_: Record<string, unknown>) => Promise<{ outcome: string; result: Record<string, unknown> }>) => Promise<void> = async () => {}, priority?: string,
  liveXContext?: ReturnType<typeof createLiveXContext>, xWatchlist?: XWatchlist) {
  const queue = createMemoryEventQueueStore();
  const piStore = createMemoryPiStore(() => NOW);
  const proactive = createMemoryProactiveStore(owner);
  const vault = memoryVault();
  const conversations = memoryConversations();
  const pushes: unknown[] = [];
  const registry = createPiTurnRegistry();
  const auth = createPiAuth(config.auth.tenantId, secret);
  const comms = createBrainComms({
    conversations: conversations.store, ownerObjectId: owner, push: (message) => pushes.push(message), announce: () => {}, now: () => NOW,
  });
  const readSituation = vi.fn(async () => emptySituation());
  const situation = { read: readSituation } as never;
  const app = buildApp(config, undefined, {
    modules: [coreModule, {
      id: 'pi',
      tools: createBrainTools({ registry, comms, proactive, situation, deliverXFinding: createXFindingDelivery(createInboxStore({ vault }), undefined, undefined, liveXContext?.textUnavailable), area: createPiArea({ vault }), now: () => NOW }),
      registerRoutes: createPiRoutes({ gateway: { stream: async function* () {} } as never, registry, auth, monthlyCapDkk: 250, bridges: [] }),
    }],
    auth: async () => { throw new Error('rejected'); },
    toolCallStore: { record: async () => {} },
    piAuth: auth,
  });
  apps.push(app);
  let id = 0;
  async function tool(name: string, args: Record<string, unknown>) {
    id += 1;
    const response = await app.inject({
      method: 'POST', url: '/pi/mcp', remoteAddress: '10.0.0.9',
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18', authorization: bearer(`jp.${secret}`),
      },
      payload: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
    });
    const line = response.body.split('\n').find((candidate) => candidate.startsWith('data:'))!;
    return JSON.parse(JSON.parse(line.slice(5)).result.content[0].text as string) as { outcome: string; result: Record<string, unknown> };
  }
  const gateway = scriptedGateway(async (wake) => {
    // The grant carries the very run the brain loop built for this wake, evidence included.
    const grant = registry.open({ ownerObjectId: owner, sessionId: '', messageId: '', brain: wake.run, signal: signal() });
    await tool('find_tools', { turn: grant.turn, query: 'message dan' });
    await decide(wake, (arguments_) => tool('call_tool', { turn: grant.turn, name: 'message_dan', arguments: arguments_ }));
    return { text: 'Handled.' };
  });
  const brain = createBrain({
    queue, gateway, proactive, piStore, comms, decisionLog: createDecisionLog({ area: createPiArea({ vault }) }), owner,
    ...(liveXContext ? { takeLiveSourceContext: liveXContext.take } : {}),
    ...(xWatchlist ? { readXWatchlist: async () => xWatchlist } : {}),
    ...(priority ? { readWakeSources: (context, recordPriority) => readWakeSources([], context, {
      read: async path => ({ path, sha: 'b'.repeat(40), content: priority }),
    }, recordPriority) } : {}),
    timeZone: 'Europe/Copenhagen', now: () => NOW,
  });
  const ready = piStore.writeBrainSwitch(owner, true, NOW, signal());
  const tick = async () => { await ready; return brain.tick(signal()); };
  // What the queue's entrance does after an insert: tell the loop there is work.
  const offer = async (event: ProactiveEventInput) => { await queue.enqueue(event, NOW); brain.wake(); };
  return { queue, proactive, conversations, pushes, gateway, vault, tick, offer, readSituation };
}

/** What a model can read off a wake: the event's ID, both printed instants, its summary and the detail. Nothing else. */
function printedEvent(body: string, kind: string) {
  const line = body.split('\n').find((candidate) => candidate.includes(`:${kind} |`));
  const match = /^- (\S+) \| \S+ \| observed (\S+) \| verified (\S+) \([^)]*\) \| (.*)$/u.exec(line ?? '');
  if (!match) throw new Error(`The wake does not print a ${kind} event:\n${body}`);
  const [, id, observed, verified, rest] = match;
  return { line: line!, id: id!, observed: observed!, verified: verified!, summary: rest!.split(' detail=')[0]!.slice(0, 160) };
}

describe('a wake about each new signal can tell Dan through the real message_dan', () => {
  const signals: ReadonlyArray<readonly [string, ProactiveEventInput, SourceId, FindingCategory]> = [
    ['calendar.clash', clash, 'calendar', 'clash'],
    // A failed reminder rests on the task behind it, so its evidence is Todos.
    ['reminder.delivery_failed', failedReminder, 'todos', 'todo'],
  ];

  it.each(Object.keys(queuedWebhooks) as Array<keyof typeof queuedWebhooks>)('reviews queued GitHub activity promptly: %s', async (name) => {
    const t = setup(async wake => {
      expect(wake.run.evidence).toContainEqual(expect.objectContaining({ source: 'factory' }));
      expect(wake.body).toContain(githubSignal(name).summary);
    });
    const event = githubSignal(name);
    await t.offer(event);
    expect(await t.tick()).toMatchObject({ outcome: 'done', claimed: 1 });
    expect(t.gateway.wakes).toHaveLength(1);
    expect(t.gateway.wakes[0]?.body).toContain('Activation: type=event source=github.');
    expect(t.gateway.wakes[0]?.run.evidence).toContainEqual(expect.objectContaining({ source: 'factory' }));
    expect(t.pushes).toHaveLength(0);
  });

  it.each(signals)('%s', async (kind, input, source, category) => {
    const outcomes: Array<{ outcome: string; result: Record<string, unknown> }> = [];
    const t = setup(async (wake, tell) => {
      const printed = printedEvent(wake.body, kind);
      outcomes.push(await tell({
        text: `Dan, ${kind} needs a look.`,
        category,
        suggestionScope: 'unknown',
        evidenceSources: [source],
        evidence: [{
          source, ref: printed.id, identity: null, label: printed.summary,
          observedAt: printed.observed, verifiedAt: printed.verified,
        }],
      }));
    });
    await t.offer(input);
    expect(await t.tick()).toMatchObject({ outcome: 'done', claimed: 1 });
    expect(outcomes, JSON.stringify(outcomes)).toMatchObject([{ outcome: 'ok' }]);
    expect(t.pushes).toHaveLength(1);
    const normalized = normalizeEvent(input);
    expect([...t.conversations.proactiveReceipts.values()][0]?.evidence).toMatchObject([{
      source, identity: normalized.identity, label: normalized.summary, origin: 'event',
    }]);
  });

  it('prints the source a failed reminder rests on, so the model is told and does not have to guess', async () => {
    const t = setup();
    await t.offer(failedReminder);
    await t.tick();
    expect(printedEvent(t.gateway.wakes[0]!.body, 'reminder.delivery_failed').line).toContain('detail={"evidenceSources":["todos"]');
  });

  it.each(['inbox_only', 'already_notified'])('checks a watched post against the current priority and honors %s', async delivery => {
    const outcomes: string[] = [];
    const t = setup(async (wake, tell) => {
      const eventIds = [printedEvent(wake.body, 'watch.matched').id];
      const message = { category: 'news', suggestionScope: 'personal', text: 'Desktop handoffs are available. Mobile support remains unverified.', eventIds };
      outcomes.push((await tell({ ...message, evidenceSources: ['x'] })).outcome);
      const tuple = JSON.parse(wake.body.split('Priority evidence for message_dan: ')[1]!.split('\n')[0]!);
      outcomes.push((await tell({ ...message, evidenceSources: ['x', 'notes'], evidence: [tuple] })).outcome);
    }, 'Shortlist a tool with both desktop and mobile handoffs.');
    await t.proactive.settings.patch({ sources: { x: true } });
    const post = { source: 'x', kind: 'watch.matched', dedupeKey: 'post:100', summary: 'Desktop handoffs released',
      detail: { delivery, watchIds: ['p1', 't2'] }, occurredAt: NOW };
    await t.offer(post);
    expect(await t.tick()).toMatchObject({ outcome: 'done' });
    expect(outcomes).toEqual(['refused', delivery === 'inbox_only' ? 'refused' : 'ok']);
    expect(t.readSituation).not.toHaveBeenCalled();
    await t.offer(post);
    await t.tick();
    expect(t.gateway.wakes).toHaveLength(1);
    expect(t.pushes).toHaveLength(delivery === 'inbox_only' ? 0 : 1);
  });

  it('creates no Inbox item or push when an ordinary watched post has no useful finding', async () => {
    const t = setup(async () => {});
    await t.proactive.settings.patch({ sources: { x: true } });
    await t.offer({ source: 'x', kind: 'watch.matched', dedupeKey: 'post:101', summary: 'Watch match',
      detail: { postId: '101', delivery: 'push' }, occurredAt: NOW });
    expect(await t.tick()).toMatchObject({ outcome: 'done' });
    expect(t.gateway.wakes).toHaveLength(1);
    expect([...t.vault.files.keys()].filter(path => path.startsWith('Inbox/'))).toEqual([]);
    expect(t.pushes).toEqual([]);
  });

  it('lets PI review an irrelevant provider candidate without creating an immediate Inbox item or push', async () => {
    const liveXContext = createLiveXContext();
    const xWatchlist: XWatchlist = { watches: [{ id: 'dot', handle: null,
      interest: 'Voice calls in Dot stay connected when the app is in the background', enabled: true, delivery: 'push' }] };
    const t = setup(async wake => {
      expect(printedEvent(wake.body, 'watch.matched').line)
        .not.toContain('Dot voice calls were mentioned in a cafe audio menu; the post only announces winter hours.');
      expect(wake.body).toContain('Dot voice calls were mentioned in a cafe audio menu; the post only announces winter hours.');
      expect(wake.body).toContain('Voice calls in Dot stay connected when the app is in the background');
      expect(wake.body).toContain('do not call search_x to retrieve it again');
    }, undefined, liveXContext, xWatchlist);
    await t.proactive.settings.patch({ sources: { x: true } });
    liveXContext.offer('102', 'Dot voice calls were mentioned in a cafe audio menu; the post only announces winter hours.');
    await t.offer({ source: 'x', kind: 'watch.matched', dedupeKey: 'x:watched-post:102', summary: 'X post candidate',
      detail: { postId: '102', url: 'https://x.com/i/web/status/102', watchIds: ['dot'], delivery: 'push', semanticReviewCandidate: true },
      occurredAt: NOW });
    expect(await t.tick()).toMatchObject({ outcome: 'done', claimed: 1 });
    expect([...t.vault.files.keys()].filter(path => path.startsWith('Inbox/'))).toEqual([]);
    expect(t.pushes).toEqual([]);
  });

  it.each(['inbox', 'push'] as const)('keeps the existing %s delivery choice after a positive semantic review', async delivery => {
    const liveXContext = createLiveXContext();
    const xWatchlist: XWatchlist = { watches: [{ id: 'dot', handle: null,
      interest: 'Voice calls in Dot stay connected when the app is in the background', enabled: true, delivery }] };
    const t = setup(async (wake, tell) => {
      const eventId = printedEvent(wake.body, 'watch.matched').id;
      expect((await tell({ title: 'The app keeps the call connected', text: 'The background handoff works as expected.',
        category: 'news', suggestionScope: 'personal', evidenceSources: ['x'], eventIds: [eventId] })).outcome).toBe('ok');
    }, undefined, liveXContext, xWatchlist);
    await t.proactive.settings.patch({ sources: { x: true } });
    liveXContext.offer('103', 'Voice calls in Dot now stay connected when you switch apps.');
    await t.offer({ source: 'x', kind: 'watch.matched', dedupeKey: 'x:watched-post:103', summary: 'Post candidate for an X watch',
      detail: { postId: '103', url: 'https://x.com/i/web/status/103', watchIds: ['dot'], delivery, semanticReviewCandidate: true },
      occurredAt: NOW });
    expect(await t.tick()).toMatchObject({ outcome: 'done', claimed: 1 });
    expect([...t.vault.files.keys()].filter(path => path.startsWith('Inbox/'))).toHaveLength(1);
    expect(t.pushes).toHaveLength(delivery === 'push' ? 1 : 0);
  });

  it('refuses a finding for a semantic candidate when its transient text is gone', async () => {
    const liveXContext = createLiveXContext();
    const xWatchlist: XWatchlist = { watches: [{ id: 'dot', handle: null,
      interest: 'Voice calls in Dot stay connected when the app is in the background', enabled: true, delivery: 'push' }] };
    let outcome: string | undefined;
    const t = setup(async (wake, tell) => {
      expect(wake.body).toContain('leave this candidate quiet');
      const eventId = printedEvent(wake.body, 'watch.matched').id;
      outcome = (await tell({ title: 'The app keeps the call connected', text: 'The background handoff works as expected.',
        category: 'news', suggestionScope: 'personal', evidenceSources: ['x'], eventIds: [eventId] })).outcome;
    }, undefined, liveXContext, xWatchlist);
    await t.proactive.settings.patch({ sources: { x: true } });
    await t.offer({ source: 'x', kind: 'watch.matched', dedupeKey: 'x:watched-post:104', summary: 'Post candidate for an X watch',
      detail: { postId: '104', url: 'https://x.com/i/web/status/104', watchIds: ['dot'], delivery: 'push', semanticReviewCandidate: true },
      occurredAt: NOW });
    expect(await t.tick()).toMatchObject({ outcome: 'done', claimed: 1 });
    expect(outcome).toBe('refused');
    expect([...t.vault.files.keys()].filter(path => path.startsWith('Inbox/'))).toEqual([]);
    expect(t.pushes).toEqual([]);
  });

  it.each(['push', 'inbox'])('delivers the finding and source link under the %s policy', async delivery => {
    const t = setup(async (wake, tell) => {
      const id = printedEvent(wake.body, 'watch.matched').id;
      expect((await tell({ category: 'news', suggestionScope: 'personal', text: 'Your desktop handoff test can proceed.',
        title: 'Desktop handoffs available', evidenceSources: ['x'], eventIds: [id] })).outcome).toBe('ok');
    });
    await t.proactive.settings.patch({ sources: { x: true } });
    const post = { source: 'x', kind: 'watch.matched', dedupeKey: 'post:100', summary: 'Watch match',
      detail: { postId: '100', delivery }, occurredAt: NOW };
    await t.offer(post);
    expect(await t.tick()).toMatchObject({ outcome: 'done' });
    const cards = [...t.vault.files].filter(([path]) => path.startsWith('Inbox/'));
    expect(cards).toHaveLength(1);
    expect(cards[0]![1]).toContain('Your desktop handoff test can proceed.');
    expect(cards[0]![1]).toContain('https://x.com/i/web/status/100');
    await t.offer(post);
    await t.tick();
    expect(t.gateway.wakes).toHaveLength(1);
    expect(t.pushes).toHaveLength(delivery === 'push' ? 1 : 0);
  });

  it('joins a changed venue, calendar and location into one evidenced chat delivery and ignores replay', async () => {
    const records: ProactiveEventInput[] = [
      { source: 'mail', kind: 'message.new', dedupeKey: 'mail-17', summary: 'Organizer moved workshop to Hall B',
        detail: { threadId: 'thread-17' }, occurredAt: NOW },
      { source: 'calendar', kind: 'event.updated', dedupeKey: 'cal-21', summary: 'Workshop still lists Hall A',
        detail: { calendarId: 'primary', eventId: 'workshop', location: 'Hall A' }, occurredAt: NOW },
      { source: 'location', kind: 'observation.changed', dedupeKey: 'loc-4', summary: 'Near Hall A',
        detail: { city: 'Hall A district' }, occurredAt: NOW },
    ];
    const t = setup(async (wake, tell) => {
      const eventIds = records.map(record => printedEvent(wake.body, record.kind).id);
      const message = {
        title: 'Workshop venue changed', text: 'The organizer moved the workshop to Hall B. Your calendar still says Hall A, near your last reported location.',
        category: 'prep', suggestionScope: 'work', evidenceSources: ['mail', 'calendar', 'location'],
      };
      expect((await tell({ ...message, eventIds: [eventIds[0], eventIds[1], 'unrelated-record'] })).outcome).toBe('refused');
      expect((await tell({ ...message, eventIds })).outcome).toBe('ok');
    });
    for (const record of records) await t.offer(record);
    expect(await t.tick()).toMatchObject({ outcome: 'done', claimed: 3 });
    const receipts = [...t.conversations.proactiveReceipts.values()];
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.evidence.map(item => item.source).sort()).toEqual(['calendar', 'location', 'mail']);
    const log = [...t.vault.files].find(([path]) => path.startsWith('PI/Log/'))?.[1];
    expect(log).toContain(`Chat message ${receipts[0]!.messageId} cites:`);
    for (const item of receipts[0]!.evidence) expect(log).toContain(item.ref);
    for (const record of records) await t.offer(record);
    await t.tick();
    expect(t.gateway.wakes).toHaveLength(1);
    expect(t.pushes).toHaveLength(1);
  });
});

describe('a failed reminder follows the Todos switch', () => {
  it('is settled as source disabled when Todos goes off after it was queued, and a later offer is a new event', async () => {
    const t = setup();
    await t.offer(failedReminder);
    await t.proactive.settings.patch({ sources: { todos: false } });
    expect(await t.tick()).toMatchObject({ outcome: 'filtered', claimed: 1 });
    expect(t.gateway.wakes).toEqual([]);
    expect(t.pushes).toEqual([]);

    await t.proactive.settings.patch({ sources: { todos: true } });
    expect(await t.queue.enqueue(failedReminder, NOW)).toMatchObject({ inserted: true });
  });
});
