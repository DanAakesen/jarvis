import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadDatabaseConfig } from './config.js';
import { createDailyWeatherStore } from './pi-daily-weather.js';
import { createProactiveEventStore } from './proactive-event-store.js';
import { createGoogleChangeStore } from './google-change-store.js';
import { createProactiveOutreachStore } from './proactive-outreach-store.js';
import { createProactiveStore } from './proactive-store.js';
import { createNowCardChannel, createPushChannel } from '../proactive/events/channels.js';
import { createSourceInputs } from '../proactive/source-inputs.js';
import { watchRevision } from '../proactive/x-watch-rules.js';
import { newsDetail } from '../proactive/events/news-evidence.js';
import { createFakeScorer } from '../proactive/events/priority/priority.testkit.js';
import { groupKey } from '../proactive/events/priority/signals.js';
import { createPriorityService, SCREEN_WINDOW } from '../proactive/events/priority/service.js';
import { rankingPrefix, scoreStamp } from '../proactive/events/priority/stamp.js';
import { createEventPipeline } from '../proactive/events/pipeline.js';
import { createMemoryProactiveStore } from '../proactive/store.js';

const configuration = loadDatabaseConfig();
if (!configuration || process.env.NODE_ENV !== 'test' || configuration.server !== '127.0.0.1') {
  throw new Error('Database integration tests require an isolated loopback SQL Server test configuration');
}
const database = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
const administrator = new sql.ConnectionPool({ ...configuration, database: 'master' });
const pool = new sql.ConnectionPool({ ...configuration, database });
const owner = randomUUID();
const now = new Date('2026-11-15T10:00:00.000Z');
const outreachStore = (ownerId: string) => createProactiveOutreachStore(pool, ownerId, createProactiveStore(pool, ownerId).settings.read);

beforeAll(async () => {
  await administrator.connect();
  await administrator.request().batch(`CREATE DATABASE [${database}];`);
  await pool.connect();
  await pool.request().batch(`CREATE TABLE dbo.proactive_source_status
    (owner_object_id uniqueidentifier, source_id nvarchar(16), observed_at datetime2(7));`);
  await pool.request().input('owner', sql.UniqueIdentifier, owner).query(
    "INSERT dbo.proactive_source_status VALUES (@owner, 'weather', SYSUTCDATETIME())");
  await pool.request().batch(await readFile(new URL('../../../../db/migrations/0106_pi_daily_weather.sql', import.meta.url), 'utf8'));
  await pool.request().batch(await readFile(new URL('../../../../db/migrations/0080_proactive_events.sql', import.meta.url), 'utf8'));
  await pool.request().batch(await readFile(new URL('../../../../db/migrations/0124_google_change_cursors.sql', import.meta.url), 'utf8'));
  await pool.request().batch(`ALTER TABLE dbo.proactive_event_batches ADD
    activation_type varchar(10) NOT NULL DEFAULT 'event',
    satisfied_slot nvarchar(16) NULL;
    ALTER TABLE dbo.proactive_events ADD
      identity_key nvarchar(200) NULL,
      material_hash char(64) NULL,
      not_before_at datetime2(7) NULL,
      notice_wake_id uniqueidentifier NULL,
      reopenable bit NOT NULL DEFAULT 0;`);
  await pool.request().batch(`CREATE UNIQUE INDEX UX_proactive_events_owner_active_identity_test
      ON dbo.proactive_events (owner_object_id, identity_key)
      WHERE identity_key IS NOT NULL AND processed_at IS NULL;`);
  // 0131 adds a spend kind to the ledger from 0055, which this suite does not build. The stub only lets it apply.
  await pool.request().batch('CREATE TABLE dbo.proactive_spend (id uniqueidentifier NOT NULL PRIMARY KEY);');
  await pool.request().batch(await readFile(new URL('../../../../db/migrations/0131_pi_event_priority.sql', import.meta.url), 'utf8'));
  await pool.request().batch(await readFile(new URL('../../../../db/migrations/0134_pi_event_wake_score.sql', import.meta.url), 'utf8'));
  await pool.request().batch(await readFile(new URL('../../../../db/migrations/0139_priority_context.sql', import.meta.url), 'utf8'));
  await pool.request().batch(await readFile(new URL('../../../../db/migrations/0147_outreach_message_link.sql', import.meta.url), 'utf8'));
});
it('admits one forecast per owner and local day across independent concurrent claimants', async () => {
  const clients = Array.from({ length: 6 }, () => createDailyWeatherStore(pool, owner));
  const seeded = await pool.request().query("SELECT event_ref FROM dbo.pi_daily_weather WHERE event_ref = 'legacy-weather-observation'");
  expect(seeded.recordset).toHaveLength(1);
  const won = await Promise.all(clients.map(client => client.claim('2043-11-27', 'calendar-event:trip')));
  expect(won.filter(Boolean)).toHaveLength(1);
  const forecast = { source: 'weather', state: 'ok', reason: null, observedAt: now.toISOString(), facts: [] } as const;
  await clients[0]!.save('2043-11-27', { ...forecast, facts: [] });
  expect(await clients[1]!.read('2043-11-27')).toEqual({ eventRef: 'calendar-event:trip', result: forecast });
  expect(await clients[2]!.claim('2043-11-28', 'calendar-event:trip')).toBe(true);
});

it('commits Google checkpoints and item snapshots together across replicas and isolates owners', async () => {
  const first = createGoogleChangeStore(pool, owner);
  const replica = createGoogleChangeStore(pool, owner);
  const other = createGoogleChangeStore(pool, randomUUID());
  const stream = 'f'.repeat(64);
  const item = 'møde@example.test';
  const next = { baseline: false, token: 'sync-1' };
  const work = new Map([[item, { title: 'Meeting' }]]);
  const saves = await Promise.all([first, replica].map(client => client.commit(stream, 0, next, work)));
  expect(saves.filter(Boolean)).toHaveLength(1);
  expect(await replica.read(stream)).toEqual({ revision: 1, position: next });
  expect((await replica.items(stream, [item])).get(item)).toEqual({ title: 'Meeting' });
  expect(await replica.commit(stream, 0, { baseline: true }, new Map(), true)).toBe(false);
  expect((await first.items(stream, [item])).size).toBe(1);
  expect((await other.items(stream, [item])).size).toBe(0);
  expect((await other.read(stream)).revision).toBe(0);
  expect(await first.commit(stream, 1, { baseline: true }, new Map(), true)).toBe(true);
  expect((await replica.items(stream, [item])).size).toBe(0);
});

afterAll(async () => {
  await pool.close();
  if (administrator.connected) {
    await administrator.request().batch(`IF DB_ID(N'${database}') IS NOT NULL BEGIN
      ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
      DROP DATABASE [${database}]; END;`);
  }
  await administrator.close();
});

const event = (key: string, extra: Record<string, unknown> = {}) => ({
  source: 'github', kind: 'workflow_run.failure', dedupeKey: key, summary: 'Deploy failed',
  detail: { repository: 'DanAakesen/jarvis', ...extra }, occurredAt: now,
});

describe('proactive event queue on SQL Server', () => {
  const queue = createProactiveEventStore(pool, owner);

  it('merges pending news support, invalidates the score and exposes only IDs for priority refresh', async () => {
    const isolated = createProactiveEventStore(pool, randomUUID());
    const story = { source: 'news', kind: 'observation.changed', dedupeKey: 'news:article:one', material: 'one',
      summary: 'Article', occurredAt: now, detail: { content: 'Synthetic headline', feedKeys: ['a'] },
      signals: { importance: 'normal' as const } };
    const { id } = await isolated.enqueue(story, now);
    const priority = { score: 25, reasons: ['policy_match'], policyVersion: 1, method: 'model', scoredAt: now } as const;
    const contextHash = scoreStamp(rankingPrefix({ text: '' }), priority);
    await isolated.recordScores([{ id, priority: { ...priority, contextHash } }]);
    expect(await isolated.enqueue({ ...story, detail: { ...story.detail, feedKeys: ['b'] },
      signals: { importance: 'critical' } }, now)).toMatchObject({ id, inserted: false, updated: true });
    const references = await isolated.sourceReferences(now);
    expect(references).toMatchObject([{ id, signals: { importance: 'critical' }, detail: { feedKeys: ['b', 'a'] } }]);
    expect(JSON.stringify(references)).not.toContain('Synthetic headline');
    await isolated.invalidateImportance([{ id, importance: 'high' }]);
    const [row] = await isolated.explain({ eventId: id, limit: 1 });
    expect(row?.importance).toBe('high');
    expect(row?.priority?.contextHash).toBeUndefined();
  });

  it('rescans changed evidence at equal importance before SQL TOP, without selecting content for the backlog', async () => {
    const ownerId = randomUUID();
    const isolated = createProactiveEventStore(pool, ownerId);
    const store = createMemoryProactiveStore();
    const feeds = ['first', 'second'].map(host => ({ url: 'https://' + host + '.test/rss', priority: 'high' as const }));
    await store.settings.patch({ sources: { x: true }, newsFeedItems: feeds });
    const watches = ['Foundry', 'GitHub'].map(interest => ({ id: interest.toLowerCase(), handle: 'sample', interest,
      priority: 'high' as const, delivery: 'inbox' as const, enabled: true }));
    await isolated.enqueue({ ...event('watch'), source: 'x', kind: 'watch.matched', detail: { postId: '44', delivery: 'inbox',
      watchIds: watches.map(watch => watch.id), watchRevision: watchRevision(watches) } }, now);
    await isolated.enqueue({ ...event('story'), source: 'news', kind: 'observation.changed',
      detail: newsDetail(feeds.map(({ url }, i) => ({ key: groupKey('news-feed', url)!, content: 'Headline ' + i }))) }, now);
    const scorer = createFakeScorer();
    const screen = () => createPriorityService({ queue: isolated, policies: store.priorities, spend: store.spend, scorer,
      sourceInputs: createSourceInputs(() => store.settings.read(), async () => ({ watches }), () => 'Transient text') })
      .screen({ now, limit: 2, budgetDkk: 100, signal: AbortSignal.timeout(10_000), turnsAvailable: async () => true });
    await screen();
    const references = await isolated.sourceReferences(now);
    expect(references).toHaveLength(2);
    for (const row of references) expect(row.detail.scoreSource).toMatch(/^[a-f0-9]{32}$/u);
    expect(JSON.stringify(references)).not.toMatch(/Foundry|GitHub|Headline|Transient text/);
    const ids = Array.from({ length: SCREEN_WINDOW }, () => randomUUID());
    await pool.request().input('owner', sql.UniqueIdentifier, ownerId).input('now', sql.DateTime2, now)
      .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(ids))
      .query(`INSERT dbo.proactive_events (id, owner_object_id, source, kind, dedupe_key, summary, detail_json, occurred_at, received_at)
        SELECT CONVERT(uniqueidentifier, value), @owner, 'github', 'push.commits', value, 'Change', '{}', @now, @now FROM OPENJSON(@ids);`);
    const priority = { score: 100, reasons: ['policy_match'], policyVersion: 1, method: 'model', scoredAt: now } as const;
    const contextHash = scoreStamp(rankingPrefix({ text: '' }), priority);
    await isolated.recordScores(ids.map(id => ({ id, priority: { ...priority, contextHash } })));
    await screen();
    expect(scorer.calls).toHaveLength(1);
    watches.shift();
    await store.settings.patch({ newsFeedItems: [feeds[1]!] });
    await screen();
    expect(scorer.calls[1]?.inputs.map(input => input.content).sort()).toEqual(['Headline 1', 'Watch: GitHub | Transient text']);
  });

  it('projects score stamps and validates the whole stamp before applying the SQL row limit', async () => {
    const isolated = createProactiveEventStore(pool, randomUUID());
    const first = await isolated.enqueue(event('first'), now);
    const second = await isolated.enqueue(event('second'), new Date(now.getTime() + 1));
    const at = new Date(now.getTime() + 123);
    const prefix = rankingPrefix({ text: 'Example' });
    const priority = { score: 80, reasons: ['policy_match', 'owner_direct'], policyVersion: 1, method: 'model', scoredAt: at } as const;
    const low = { ...priority, score: 25 };
    const contextHash = scoreStamp(prefix, priority);
    await isolated.recordScores([
      { id: first.id, priority: { ...low, contextHash: scoreStamp(prefix, low) } },
      { id: second.id, priority: { ...priority, contextHash } },
    ]);
    const firstInWindow = async () => (await isolated.peekWindow(at, 1, { targetMinutes: 120, halfLifeMinutes: 360 }, prefix))[0]!.id;
    expect(await firstInWindow()).toBe(second.id);
    expect((await isolated.explain({ eventId: second.id, limit: 1 }))[0]?.priority).toEqual({ ...priority, contextHash });
    // The old writer leaves priority_context untouched. Its new low score must enter the window as unscored.
    await pool.request().input('id', sql.UniqueIdentifier, first.id)
      .query('UPDATE dbo.proactive_events SET priority_score = 1 WHERE id = @id');
    expect(await firstInWindow()).toBe(first.id);
  });

  it('can read pending context before admission and defers a held turn without spending a retry', async () => {
    const isolated = createProactiveEventStore(pool, randomUUID());
    const { id } = await isolated.enqueue(event('deferred-change'), now);
    expect(await isolated.peekDue(now, 1)).toMatchObject([{ id, attempts: 0 }]);
    expect(await isolated.claim(now, 1, 60_000)).toMatchObject([{ id, attempts: 1 }]);
    expect(await isolated.peekDue(now, 1)).toEqual([]);
    const later = new Date(now.getTime() + 2 * 86_400_000);
    await isolated.retryLater([id], later, 'deferred');
    expect(await isolated.peekDue(now, 1)).toEqual([]);
    expect(await isolated.peekDue(later, 1)).toMatchObject([{ id, attempts: 0 }]);
    expect(await isolated.claim(later, 1, 60_000)).toMatchObject([{ id, attempts: 1 }]);
  });

  it('stores an event once per dedupe key, also under concurrent producers', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => queue.enqueue(event('same'), now)));
    expect(results.filter(({ inserted }) => inserted)).toHaveLength(1);
    expect(new Set(results.map(({ id }) => id)).size).toBe(1);
  });

  it('keeps one owner\'s events away from another owner', async () => {
    await queue.enqueue(event('mine'), now);
    const other = createProactiveEventStore(pool, randomUUID());
    expect(await other.hasWork(now)).toBe(false);
    expect(await other.claim(now, 10, 60_000)).toEqual([]);
  });

  it('keeps one daily cost crossing after settlement across replicas and changing estimates', async () => {
    const costOwner = randomUUID();
    const first = createProactiveEventStore(pool, costOwner);
    const cost = { source: 'cost', kind: 'spike.daily', dedupeKey: 'cost:spike:2026-11-15',
      summary: 'Spend crossed threshold', detail: { todayDkk: 50 }, occurredAt: now };
    const original = await first.enqueue(cost, now);
    expect(original.inserted).toBe(true);
    await first.claim(now, 1, 60_000);
    await first.settle([{ id: original.id, outcome: 'silence' }], now);
    const later = new Date(now.getTime() + 6 * 3_600_000);
    const results = await Promise.all([60, 65].map(todayDkk =>
      createProactiveEventStore(pool, costOwner).enqueue({ ...cost, detail: { todayDkk }, occurredAt: later }, later)));
    expect(results).toEqual(Array(2).fill({ id: original.id, inserted: false }));
    expect(await first.claim(later, 10, 60_000)).toEqual([]);
  });

  it('leases claimed events, lets two workers claim disjoint events, and releases them on retry', async () => {
    await pool.request().query('DELETE dbo.proactive_events');
    for (let index = 0; index < 4; index += 1) await queue.enqueue(event(`lease-${index}`), new Date(now.getTime() + index));
    const [first, second] = await Promise.all([queue.claim(now, 2, 60_000), queue.claim(now, 2, 60_000)]);
    const ids = [...first!, ...second!].map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(4);
    expect(first![0]).toMatchObject({ source: 'github', kind: 'workflow_run.failure', attempts: 1, detail: { repository: 'DanAakesen/jarvis' } });
    expect(await queue.claim(now, 10, 60_000)).toEqual([]);
    const retryAt = new Date(now.getTime() + 300_000);
    await queue.retryLater([ids[0]!], retryAt);
    expect(await queue.nextDueAt()).not.toBeNull();
    expect(await queue.claim(now, 10, 60_000)).toEqual([]);
    const later = await queue.claim(new Date(retryAt.getTime() + 1), 10, 60_000);
    expect(later.find(({ id }) => id === ids[0])).toMatchObject({ attempts: 2 });
  });

  it('claims owner-class events before background ones, each in arrival order, and peeks in the same order', async () => {
    await pool.request().query('DELETE dbo.proactive_events');
    const at = (ms: number) => new Date(now.getTime() + ms);
    const queued = (key: string, source: string, kind: string, ms: number, detail: Record<string, unknown> = {}) =>
      queue.enqueue({ ...event(key, detail), source, kind }, at(ms));
    await queued('order-read', 'mail', 'message.read', 1);
    await queued('order-push-1', 'github', 'push', 2);
    await queued('order-push-2', 'github', 'push', 3);
    // A failed run that is not a Deploy is background; one flagged as the Deploy workflow is owner class.
    await queued('order-ci', 'github', 'workflow_run.failure', 4);
    await queued('order-deploy', 'github', 'workflow_run.failure', 5, { deployment: true });
    await queued('order-mail', 'mail', 'message.new', 6);
    await queued('order-note', 'notes', 'vault.priority_changed', 7);
    const due = at(100);
    const keys = (events: Array<{ dedupeKey: string }>) => events.map(({ dedupeKey }) => dedupeKey);
    const ownerClass = ['order-deploy', 'order-mail', 'order-note'];
    const backgroundClass = ['order-read', 'order-push-1', 'order-push-2', 'order-ci'];
    expect(keys(await queue.peekDue(due, 10))).toEqual([...ownerClass, ...backgroundClass]);
    expect(keys(await queue.claim(due, 4, 60_000))).toEqual([...ownerClass, 'order-read']);
    expect(keys(await queue.claim(due, 10, 60_000))).toEqual(backgroundClass.slice(1));
    // A refused background-only wake looks for the next owner-class retry, so that one is reported apart from the background events.
    await pool.request().query('DELETE dbo.proactive_events');
    await queued('next-push', 'github', 'push', 1000);
    expect(await queue.nextDueAt('owner')).toBeNull();
    await queued('next-mail', 'mail', 'message.new', 5000);
    expect(await queue.nextDueAt()).toEqual(at(1000));
    expect(await queue.nextDueAt('owner')).toEqual(at(5000));
    // Events already due are left out, so what waits now cannot hide what is due later.
    expect(await queue.nextDueAt(undefined, at(1000))).toEqual(at(5000));
    expect(await queue.nextDueAt(undefined, at(5000))).toBeNull();
  });

  it('settles events with a free-text outcome and counts model batches and escalations', async () => {
    await pool.request().query('DELETE dbo.proactive_events');
    const a = await queue.enqueue(event('settle-a'), now);
    const b = await queue.enqueue({ ...event('settle-b'), source: 'mail', kind: 'message.new' }, now);
    const batch = randomUUID();
    await queue.claim(now, 10, 60_000);
    await queue.startBatch(batch, now, 1, { activationType: 'scheduled' });
    await queue.startBatch(randomUUID(), new Date(now.getTime() + 1), 1, { activationType: 'event' });
    await queue.settle([{ id: a.id, outcome: 'outreach x (medium)', batchId: batch }, { id: b.id, outcome: 'rule: stale' }], now);
    expect(await queue.hasWork(new Date(now.getTime() + 3_600_000))).toBe(false);
    const since = new Date(now.getTime() - 60_000);
    // A call that settled nothing still counts.
    expect(await queue.modelBatchesSince(since)).toBe(2);
    await expect(queue.lastBatch()).resolves.toMatchObject({ activationType: 'event' });
    expect(await queue.escalatedSince('github', since)).toBe(1);
    expect(await queue.escalatedSince('mail', since)).toBe(0);
    expect(await queue.hasSource('mail')).toBe(true);
    expect(await queue.hasSource('calendar')).toBe(false);
    const { recordset } = await pool.request().query('SELECT outcome FROM dbo.proactive_events WHERE outcome IS NOT NULL ORDER BY outcome');
    expect(recordset.map((row) => row.outcome)).toEqual(['outreach x (medium)', 'rule: stale']);
  });

  it('reads only bounded background outreach receipts from settled SQL events', async () => {
    await pool.request().query('DELETE dbo.proactive_events');
    const held = await queue.enqueue(event('outreach-held'), now);
    await queue.settle([{ id: held.id, outcome: 'background_outreach:held:missing_evidence', batchId: randomUUID() }], now);
    expect(await queue.lastOutreach()).toEqual({
      at: now, outcome: 'held', reason: 'The source evidence could not be verified.',
    });
    const later = new Date(now.getTime() + 1);
    const quiet = await queue.enqueue({ ...event('outreach-quiet'), occurredAt: later }, later);
    await queue.settle([{ id: quiet.id, outcome: 'background_outreach:quiet', batchId: randomUUID() }], later);
    expect(await queue.lastOutreach()).toEqual({ at: later, outcome: 'quiet' });
  });

  it('records baseline events as seen and purges old processed events', async () => {
    await pool.request().query('DELETE dbo.proactive_events');
    await queue.enqueue({ ...event('baseline'), baseline: true }, now);
    expect(await queue.hasWork(now)).toBe(false);
    expect(await queue.enqueue(event('baseline'), now)).toMatchObject({ inserted: false });
    expect(await queue.purge(new Date(now.getTime() - 1))).toBe(0);
    expect(await queue.purge(new Date(now.getTime() + 1))).toBe(1);
    expect(await queue.enqueue(event('baseline'), now)).toMatchObject({ inserted: true });
  });

  it('updates one active identity only for material change and holds future work until not_before_at', async () => {
    await pool.request().query('DELETE dbo.proactive_events');
    const dueAt = new Date(now.getTime() + 60_000);
    const first = await queue.enqueue({
      ...event('identity-v1'),
      identity: 'calendar-event:stable',
      material: { startsAt: dueAt.toISOString() },
      notBeforeAt: dueAt,
    }, now);
    expect(await queue.hasWork(now)).toBe(false);
    expect(await queue.enqueue({
      ...event('identity-v1'),
      identity: 'calendar-event:stable',
      material: { startsAt: dueAt.toISOString() },
      notBeforeAt: dueAt,
    }, now)).toMatchObject({ id: first.id, inserted: false });
    const changedInput = {
      ...event('identity-v2', { startsAt: new Date(dueAt.getTime() + 60_000).toISOString() }),
      identity: 'calendar-event:stable',
      material: { startsAt: new Date(dueAt.getTime() + 60_000).toISOString() },
      notBeforeAt: dueAt,
    };
    const changed = await queue.enqueue(changedInput, now);
    expect(changed.inserted).toBe(true);
    const claimed = await queue.claim(dueAt, 10, 60_000);
    expect(claimed.map(({ id }) => id)).toEqual([changed.id]);
    expect(await queue.cancel('calendar-event:stable', dueAt, 'follow-up cancelled in test')).toBe(true);
    expect(await queue.hasWork(new Date(dueAt.getTime() + 1))).toBe(false);
    const reopened = await queue.enqueue(changedInput, new Date(dueAt.getTime() + 1_000));
    expect(reopened).toMatchObject({ inserted: true });
    expect(reopened.id).not.toBe(changed.id);
    await queue.settle([{ id: changed.id, outcome: 'late result from old worker' }], new Date(dueAt.getTime() + 1_100));
    await queue.retryLater([changed.id], new Date(dueAt.getTime() + 60_000));
    expect(await queue.claim(dueAt, 10, 60_000)).toMatchObject([{ id: reopened.id }]);
  });

  it('reactivates an earlier material version after the newer version has settled', async () => {
    await pool.request().query('DELETE dbo.proactive_events');
    const original = {
      ...event('reactivate-a'),
      identity: 'calendar-event:reactivate',
      material: { startsAt: 'A' },
      notBeforeAt: now,
    };
    const changed = {
      ...event('reactivate-b'),
      identity: 'calendar-event:reactivate',
      material: { startsAt: 'B' },
      notBeforeAt: now,
    };
    const first = await queue.enqueue(original, now);
    const changedRow = await queue.enqueue(changed, now);
    const changedClaim = await queue.claim(now, 10, 60_000);
    expect(changedClaim).toMatchObject([{ id: changedRow.id }]);
    await queue.settle([{ id: changedRow.id, outcome: 'brain wake delivered' }], now);
    const reopened = await queue.enqueue(original, new Date(now.getTime() + 1_000));
    expect(reopened).toMatchObject({ inserted: true });
    expect(reopened.id).not.toBe(first.id);
    expect(await queue.claim(now, 10, 60_000)).toMatchObject([{ id: reopened.id }]);
  });

  it('selects reopenable material generations independently of a reused dedupe key', async () => {
    await pool.request().query('DELETE dbo.proactive_events');
    const original = {
      ...event('shared-material-key'),
      identity: 'calendar-event:shared-material',
      material: { startsAt: 'A' },
      notBeforeAt: now,
    };
    const changed = { ...original, material: { startsAt: 'B' }, summary: 'Moved' };
    await queue.enqueue(original, now);
    const changedRow = await queue.enqueue(changed, new Date(now.getTime() + 1));
    const revertedRow = await queue.enqueue(original, new Date(now.getTime() + 2));
    const returnedRow = await queue.enqueue(changed, new Date(now.getTime() + 3));
    expect(returnedRow).toMatchObject({ inserted: true });
    expect(returnedRow.id).not.toBe(changedRow.id);
    expect(returnedRow.id).not.toBe(revertedRow.id);
    expect(await queue.claim(now, 10, 60_000)).toMatchObject([{ id: returnedRow.id }]);
  });

  it('computes the first due instant across the whole owner queue before truncating', async () => {
    await pool.request().query('DELETE dbo.proactive_events');
    const future = new Date(now.getTime() + 2 * 60 * 60_000);
    for (let index = 0; index < 205; index += 1) {
      await queue.enqueue({
        ...event(`order-${index}`),
        notBeforeAt: future,
      }, new Date(now.getTime() + index));
    }
    const earlier = new Date(now.getTime() + 1_000);
    await queue.enqueue({ ...event('order-due') }, earlier);
    expect(await queue.nextDueAt()).toEqual(earlier);
  });
});

describe('event pipeline on SQL Server', () => {
  it('runs an event from the queue to a pushed outreach, a Now card and a rating', async () => {
    await pool.request().query('DELETE dbo.proactive_events; DELETE dbo.proactive_outreach;');
    const queue = createProactiveEventStore(pool, owner);
    const outreach = outreachStore(owner);
    const pushes: unknown[] = [];
    const cards: unknown[] = [];
    const pipeline = createEventPipeline({
      queue, outreach, store: createMemoryProactiveStore(owner), now: () => now, contextSources: [],
      reasoner: {
        worstCaseDkk: () => 0.35,
        async reason(input) {
          return {
            decisions: [{ eventIds: [input.events[0]!.id], tier: 'high', title: 'Deploy failed', body: 'Main is red.', why: 'blocks work', category: 'status' }],
            quiet: input.events.slice(1).map((entry) => ({ eventId: entry.id, why: 'duplicate' })),
            usage: { model: 'gpt-6.1-terra', inputTokens: 5_000, outputTokens: 500 },
          };
        },
      },
      channels: [
        createNowCardChannel({ async record(alert) { cards.push(alert); return true; } }),
        createPushChannel(async (request) => { pushes.push(request); return { status: 'sent', reason: null, attempted: 1, accepted: 1, statusCode: 201 }; }),
      ],
    });
    const calendarEvent = (key: string, occurredAt: Date, detail: Record<string, unknown> = {}) => ({
      source: 'calendar', kind: 'calendar.clash', dedupeKey: key, summary: 'Calendar event changed', detail, occurredAt,
    });
    await queue.enqueue(calendarEvent('e2e-1', new Date(now.getTime() - 60_000)), now);
    await queue.enqueue(calendarEvent('e2e-2', now, { endsAt: new Date(now.getTime() - 1_000).toISOString() }), now);
    await queue.enqueue(calendarEvent('e2e-3', new Date(now.getTime() - 30_000)), now);
    pipeline.wake();
    const result = await pipeline.tick(new AbortController().signal);
    expect(result).toMatchObject({ outcome: 'done', claimed: 3, dropped: 1, outreach: 1 });
    expect(pushes).toHaveLength(1);
    expect(cards).toHaveLength(0);
    const [row] = await outreach.recent(5, new Date(0));
    expect(row).toMatchObject({ tier: 'high', rating: null, delivery: [{ channel: 'push', status: 'sent' }] });
    expect(row?.pushedAt).not.toBeNull();
    const { recordset } = await pool.request().query('SELECT outcome FROM dbo.proactive_events ORDER BY outcome');
    expect(recordset.map((entry) => String(entry.outcome).split(' ')[0])).toEqual(['outreach', 'quiet:', 'rule:']);
    expect(await queue.hasWork(new Date(now.getTime() + 86_400_000))).toBe(false);
  });
});

describe('proactive outreach ledger on SQL Server', () => {
  const outreach = outreachStore(owner);
  const itemId = randomUUID();
  const decision = {
    eventIds: ['e1'], tier: 'medium' as const, title: 'Deploy failed', body: 'Main is red.', why: 'blocks work',
    category: 'status' as const,
  };

  it('creates, delivers, rates and reads back an outreach, including from the linked item', async () => {
    await pool.request().query('DELETE dbo.proactive_outreach');
    const created = await outreach.create({ decision, batchId: randomUUID(), itemId }, now);
    expect(created).toMatchObject({ tier: 'medium', rating: null, itemId, eventIds: ['e1'], delivery: [] });
    await outreach.recordDelivery(created.id, [{ channel: 'push', status: 'sent', reason: null }], now);
    expect(await outreach.pushesSince(new Date(now.getTime() - 1_000))).toBe(1);
    expect((await outreach.rate(created.id, 'down', 'too noisy'))).toMatchObject({ rating: 'down', ratingNote: 'too noisy' });
    expect(await outreach.rateByItem(itemId, 'up')).toBe(true);
    expect(await outreach.rateByItem(randomUUID(), 'up')).toBe(false);
    const [row] = await outreach.recent(5, new Date(now.getTime() - 1_000));
    expect(row).toMatchObject({ id: created.id, rating: 'up', delivery: [{ channel: 'push', status: 'sent' }] });
    expect(await outreachStore(randomUUID()).get(created.id)).toBeUndefined();
  });

  it('keeps the note and time of an identical linked vote, and drops the note of the opposite one', async () => {
    await pool.request().query('DELETE dbo.proactive_outreach');
    const linked = randomUUID();
    const created = await outreach.create({ decision, batchId: randomUUID(), itemId: linked }, now);
    const rated = await outreach.rate(created.id, 'down', 'too noisy');
    await pool.request().input('id', sql.UniqueIdentifier, created.id)
      .query(`UPDATE dbo.proactive_outreach SET rated_at = '2026-11-14T08:00:00' WHERE id = @id;`);
    expect(await outreach.rateByItem(linked, 'down')).toBe(true);
    expect(await outreach.getByItem(linked)).toMatchObject({
      id: created.id, rating: 'down', ratingNote: 'too noisy', ratedAt: '2026-11-14T08:00:00.000Z',
    });
    expect(await outreach.rateByItem(linked, 'up')).toBe(true);
    const flipped = await outreach.getByItem(linked);
    expect(flipped).toMatchObject({ rating: 'up', ratingNote: null });
    expect(flipped?.ratedAt).not.toBe(rated?.ratedAt);
    expect(Date.parse(flipped!.ratedAt!)).toBeGreaterThan(Date.parse('2026-11-14T08:00:00.000Z'));
    expect(await outreach.getByItem(randomUUID())).toBeUndefined();
    expect(await outreachStore(randomUUID()).getByItem(linked)).toBeUndefined();
    expect(await outreachStore(randomUUID()).rateByItem(linked, 'down')).toBe(false);
    expect(await outreach.getByItem(linked)).toMatchObject({ rating: 'up' });
  });

  it('writes the linked finding with the vote in one transaction, and a stale conditional vote changes nothing', async () => {
    await pool.request().query('DELETE dbo.proactive_outreach');
    const items = createProactiveStore(pool, owner).items;
    const finding = await items.upsertFinding({
      dedupeKey: `outreach:atomic:${randomUUID()}`, title: 'Deploy failed', body: 'Main is red', category: 'status',
      suggestionScope: 'unknown', urgency: 'normal', dueAt: null, evidence: [], runId: null,
    });
    await items.applyFeedback(finding.id, 'dismiss');
    const created = await outreach.create({ decision, batchId: randomUUID(), itemId: finding.id }, now);
    const first = await outreach.rate(created.id, 'down', 'noisy', { rating: null, note: null });
    expect(first).toMatchObject({ rating: 'down', ratingNote: 'noisy' });
    expect(await items.get(finding.id, false)).toMatchObject({ feedback: 'wrong', state: 'dismissed' });
    await expect(outreach.rate(created.id, 'up', 'stale', { rating: null, note: null })).rejects.toThrow('outreach_rating_changed');
    expect(await outreach.get(created.id)).toMatchObject({ rating: 'down', ratingNote: 'noisy', ratedAt: first?.ratedAt });
    expect((await items.get(finding.id, false))?.feedback).toBe('wrong');
    expect(await outreach.rate(created.id, 'down', 'noisy', { rating: 'down', note: 'noisy' })).toMatchObject({ ratedAt: first?.ratedAt });
    expect(await outreach.rateByItem(finding.id, 'up')).toBe(true);
    expect(await items.get(finding.id, false)).toMatchObject({ feedback: 'useful', state: 'dismissed' });
    expect(await outreach.rate(randomUUID(), 'up', null, { rating: null, note: null })).toBeUndefined();
  });

  it('keeps the outreach and the finding on one value under simultaneous votes from either side', async () => {
    await pool.request().query('DELETE dbo.proactive_outreach');
    const items = createProactiveStore(pool, owner).items;
    const finding = await items.upsertFinding({
      dedupeKey: `outreach:race:${randomUUID()}`, title: 'Deploy failed', body: 'Main is red', category: 'status',
      suggestionScope: 'unknown', urgency: 'normal', dueAt: null, evidence: [], runId: null,
    });
    const created = await outreach.create({ decision, batchId: randomUUID(), itemId: finding.id }, now);
    for (let round = 0; round < 5; round += 1) {
      await Promise.allSettled([
        outreach.rate(created.id, 'down', `desktop ${round}`),
        outreach.rateByItem(finding.id, 'up'),
        outreach.rate(created.id, 'up', `phone ${round}`),
        outreach.rateByItem(finding.id, 'down'),
      ]);
      const settled = await outreach.get(created.id);
      expect((await items.get(finding.id, false))?.feedback).toBe(settled?.rating === 'up' ? 'useful' : 'wrong');
    }
  });

  it('rejects a stale finding-side vote against the newest linked outreach and changes neither side', async () => {
    await pool.request().query('DELETE dbo.proactive_outreach');
    const items = createProactiveStore(pool, owner).items;
    const finding = await items.upsertFinding({
      dedupeKey: `outreach:cas:${randomUUID()}`, title: 'Deploy failed', body: 'Main is red', category: 'status',
      suggestionScope: 'unknown', urgency: 'normal', dueAt: null, evidence: [], runId: null,
    });
    const older = await outreach.create({ decision, batchId: randomUUID(), itemId: finding.id }, new Date(now.getTime() - 60_000));
    const newest = await outreach.create({ decision, batchId: randomUUID(), itemId: finding.id }, now);
    await outreach.rate(newest.id, 'down', 'phone note');
    await expect(outreach.rateByItem(finding.id, 'up', { rating: null, note: null })).rejects.toThrow('outreach_rating_changed');
    expect(await outreach.get(newest.id)).toMatchObject({ rating: 'down', ratingNote: 'phone note' });
    expect((await items.get(finding.id, false))?.feedback).toBe('wrong');
    expect(await outreach.rateByItem(finding.id, 'down', { rating: 'down', note: 'phone note' })).toBe(true);
    expect(await outreach.get(newest.id)).toMatchObject({ rating: 'down', ratingNote: 'phone note' });
    expect(await outreach.rateByItem(finding.id, 'up', { rating: 'down', note: 'phone note' })).toBe(true);
    expect(await outreach.get(older.id)).toMatchObject({ rating: 'up' });
    expect(await outreach.get(newest.id)).toMatchObject({ rating: 'up', ratingNote: null });
    expect((await items.get(finding.id, false))?.feedback).toBe('useful');
  });

  it('does not write a finding the owner\'s settings hide, but still saves the outreach vote', async () => {
    await pool.request().query('DELETE dbo.proactive_outreach');
    const store = createProactiveStore(pool, owner);
    const finding = await store.items.upsertFinding({
      dedupeKey: `outreach:hidden:${randomUUID()}`, title: 'Deploy failed', body: 'Main is red', category: 'status',
      suggestionScope: 'unknown', urgency: 'normal', dueAt: null, evidence: [], runId: null,
    });
    const created = await outreach.create({ decision, batchId: randomUUID(), itemId: finding.id }, now);
    const before = await store.settings.read();
    try {
      await store.settings.patch({ categories: { status: false } });
      expect(await outreach.rateByItem(finding.id, 'down')).toBe(true);
      expect(await outreach.get(created.id)).toMatchObject({ rating: 'down' });
    } finally {
      await store.settings.patch({ categories: { status: before.categories.status } });
    }
    expect((await store.items.get(finding.id, false))?.feedback).toBeNull();
  });

  it('rejects a tier outside low, medium and high', async () => {
    await expect(outreach.create({ decision: { ...decision, tier: 'urgent' as never }, batchId: randomUUID(), itemId: null }, now)).rejects.toThrow();
  });

  it('keeps rows written before 0147 readable, and rolls 0147 back to the old shape without cutting a stored message (#2611)', async () => {
    await pool.request().query('DELETE dbo.proactive_outreach');
    const insert = (id: string, body: string, withMessage: boolean) => pool.request()
      .input('id', sql.UniqueIdentifier, id).input('owner', sql.UniqueIdentifier, owner)
      .input('body', sql.NVarChar(1500), body).input('batch', sql.UniqueIdentifier, randomUUID())
      .query(`INSERT dbo.proactive_outreach (id, owner_object_id, tier, title, body, why, category, event_ids_json, batch_id${withMessage ? ', message_id' : ''})
        VALUES (@id, @owner, N'low', N'Synthetic', @body, N'why', N'status', N'[]', @batch${withMessage ? ', 4242' : ''});`);
    const oldId = randomUUID();
    const wideId = randomUUID();
    const wide = 'W'.repeat(1500);
    // A row from before the link (the old writer names no message_id) and a whole 1500 character message with its link.
    await insert(oldId, 'Old row.', false);
    await insert(wideId, wide, true);
    expect(await outreach.get(oldId)).toMatchObject({ body: 'Old row.', messageId: null });
    expect(await outreach.get(wideId)).toMatchObject({ body: wide, messageId: '4242' });

    const down = await readFile(new URL('../../../../db/migrations/down/0147_outreach_message_link.sql', import.meta.url), 'utf8');
    await pool.request().batch(down);
    const shape = async () => (await pool.request().query<{ link: number; wide: number; indexes: number }>(`SELECT
      (SELECT COUNT(*) FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.proactive_outreach') AND name = N'message_id') AS link,
      (SELECT max_length FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.proactive_outreach') AND name = N'body') AS wide,
      (SELECT COUNT(*) FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.proactive_outreach') AND name = N'IX_proactive_outreach_message') AS indexes;`)).recordset[0];
    // The link and its index are gone; the wider body stays so an older revision never cuts or fails on a stored message.
    expect(await shape()).toEqual({ link: 0, wide: 3000, indexes: 0 });
    const body = (id: string) => pool.request().input('id', sql.UniqueIdentifier, id)
      .query<{ body: string }>('SELECT body FROM dbo.proactive_outreach WHERE id = @id;').then(({ recordset }) => recordset[0]?.body);
    expect(await body(wideId)).toBe(wide);
    await pool.request().input('id', sql.UniqueIdentifier, randomUUID()).input('owner', sql.UniqueIdentifier, owner)
      .input('batch', sql.UniqueIdentifier, randomUUID())
      .query(`INSERT dbo.proactive_outreach (id, owner_object_id, tier, title, body, why, category, event_ids_json, batch_id)
        VALUES (@id, @owner, N'low', N'Older writer', N'Fits 400.', N'why', N'status', N'[]', @batch);`);

    // Applying it again restores the link; every existing row keeps a null message id.
    await pool.request().batch(await readFile(new URL('../../../../db/migrations/0147_outreach_message_link.sql', import.meta.url), 'utf8'));
    expect(await shape()).toEqual({ link: 1, wide: 3000, indexes: 1 });
    expect(await outreach.get(wideId)).toMatchObject({ body: wide, messageId: null });
    expect(await outreach.get(oldId)).toMatchObject({ messageId: null });
  });

  it('refuses rollback while outreach exists and drops both tables once it does not', async () => {
    const down = await readFile(new URL('../../../../db/migrations/down/0080_proactive_events.sql', import.meta.url), 'utf8');
    await expect(pool.request().batch(down)).rejects.toThrow('durable evidence');
    await pool.request().query('DELETE dbo.proactive_outreach');
    await pool.request().batch(down);
    const { recordset } = await pool.request().query(`SELECT COUNT(*) AS tables FROM sys.tables WHERE name IN (N'proactive_events', N'proactive_event_batches', N'proactive_outreach');`);
    expect(recordset[0]?.tables).toBe(0);
  });
});
