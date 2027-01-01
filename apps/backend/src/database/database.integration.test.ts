import { createWakeWorkStore } from './pi-wake-work.js';
import { piWorker } from '../proactive/worker-context.js';
import { createHash, randomUUID } from 'node:crypto';
import { defaultTiboResetWatch, type XWatch } from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logging.js';
import { readFile } from 'node:fs/promises';
import sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadDatabaseConfig } from './config.js';
import { applyMigrations, type Migration } from './migrations.js';
import { createWatchCredentialStore, WatchCredentials } from '../auth/watch-credential.js';
import { MEMORY_EMBEDDING_DIMENSIONS } from '../core/memory-embeddings.js';
import { createInboxIndexStore } from './inbox-index-store.js';
import { createInboxOpsStore } from './inbox-ops-store.js';
import { createScreenFrameUsageStore, WATCH_FRAME_PENDING_COST_DKK } from './screen-usage-store.js';
import { createUsageStore } from './usage-store.js';
import { createLiveUsageStore } from './live-usage-store.js';
import { createPiStore } from './pi-store.js';
import { createNotesPreferencesStore } from './notes-preferences-store.js';
import { createXPostStore } from './x-post-store.js';
import { createSettingsStore } from './settings-store.js';
import { googleWriteLedger, GoogleWriteNotRecorded } from '../google/write-ledger.js';
import { GoogleApiError } from '../google/api-client.js';
import { withWriteClaim } from '../icloud/write-claims.js';
import { compareAndWriteXDailyPostCap } from '../core/settings.js';
import { createNotesFolderOrderStore } from './notes-folder-order-store.js';
import { createPiSituationStore } from './pi-situation-store.js';
import { parsePiSituationState } from '../pi/situation.js';
import { sourceIds } from '../proactive/types.js';
import { createInboxCaptureCredentialStore, InboxCaptureCredentialLimit, InboxCaptureCredentials } from '../auth/inbox-capture-credential.js';
import { createMemoryStore, createVaultIndexStore } from './memory-store.js';
import { readVaultPathHits } from '../pi/vault-context.js';
import { createMemoryProactiveStore, defaultProactiveSettings } from '../proactive/store.js';
import { createSourceChangePoller } from '../proactive/events/scheduled-producers.js';
import { createPiActivationService } from '../pi/activation.js';
import { createPiSituationService, piSituationHash } from '../pi/situation.js';
import { buildFullSituationState } from '../pi/situation.testkit.js';
import { createPiTurnRegistry } from '../pi/turns.js';
import { createProactiveEventStore } from './proactive-event-store.js';
import { createProactiveStore } from './proactive-store.js';
import { createPiBackgroundSlotService, MIN_WAKE_GAP_MS } from '../pi/activation-slots.js';
import { proactiveSettingsRevision } from '../proactive/preferences.js';
import { createHomeGenerationStore, homeLeaseMs, nilRevision } from '../home/generation.js';
import { createSqlHomeBackend } from './home-generation-store.js';
import { sqlBriefingReads, sqlBriefingStore } from './home-briefing-store.js';
import { createHomeBriefing } from '../home/briefing.js';

const configuration = loadDatabaseConfig();
if (!configuration || process.env.NODE_ENV !== 'test' || configuration.server !== '127.0.0.1') {
  throw new Error('Database integration tests require an isolated loopback SQL Server test configuration');
}
const database = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
const administrator = new sql.ConnectionPool({ ...configuration, database: 'master' });
const pool = new sql.ConnectionPool({ ...configuration, database });
function migration(name: string, text: string): Migration {
  return { name, sql: text, checksum: createHash('sha256').update(text).digest('hex') };
}
async function cleanupSoulStyleMigrationFixture() {
  await pool.request().batch(`DROP TABLE IF EXISTS dbo.soul_style_retirement_0128, dbo.profile_history;
    DROP TABLE IF EXISTS dbo.task_events, dbo.tool_calls, dbo.tasks, dbo.projects, dbo.activity,
      dbo.messages, dbo.jarvis_sessions, dbo.settings;`);
}
const first = migration('0001_fixture.sql', `CREATE TABLE dbo.migration_fixture (id int NOT NULL PRIMARY KEY, value nvarchar(32) NOT NULL);
  INSERT dbo.migration_fixture VALUES (1, N'original');`);

/** Receipts are kept forever: reads load only those their refs can use, with the same answers as loading them all. */
async function situationReceiptScenario() {
  const signal = new AbortController().signal;
  const owner = randomUUID();
  let tick = Date.parse('2026-11-16T08:00:00.000Z');
  const at = () => new Date(tick);
  const proactive = createProactiveStore(pool, owner);
  const store = createPiSituationStore(pool);
  let listed = { Walk: 'Walk at 14', Dinner: 'Dinner at 18' } as Record<string, string>;
  const calendar = () => ({ source: 'calendar' as const, state: 'ok' as const, reason: null, observedAt: at().toISOString(),
    facts: Object.entries(listed).map(([name, text]) => ({ ref: `event:${name}`, kind: 'event' as const, label: name,
      text, observedAt: at().toISOString() })) });
  const service = createPiSituationService({ owner, store, proactive, now: at,
    sources: [{ id: 'calendar', label: 'Calendar', read: async () => calendar() }] });
  const observe = async (events: Record<string, string>) => {
    listed = events;
    tick += 60_000;
    return service.observe('calendar', calendar(), signal);
  };
  const receiptsOf = async (identity: string) => (await pool.request().input('owner', sql.UniqueIdentifier, owner)
    .input('identity', sql.NVarChar(240), identity).query<{ active: number; reason: string | null }>(`
      SELECT CASE WHEN activated_at IS NOT NULL AND invalidated_at IS NULL THEN 1 ELSE 0 END AS active, stale_reason AS reason
      FROM dbo.pi_situation_ref_authority WHERE owner_object_id = @owner AND provider_identity = @identity
      ORDER BY verified_at, active`)).recordset;

  expect(await observe(listed)).toMatchObject({ baseline: true });
  await pool.request().input('owner', sql.UniqueIdentifier, owner).query(`
    INSERT dbo.pi_situation_ref_authority (receipt_id, owner_object_id, source_id, ref_id, provider_identity, label,
      observed_at, material_hash, verified_at, activated_at)
    SELECT TOP (500) NEWID(), @owner, IIF(object_id % 2 = 0, N'calendar', N'mail'),
      CONCAT(N'history:', ROW_NUMBER() OVER (ORDER BY (SELECT NULL))), N'history', N'History',
      '2026-11-01', REPLICATE('a', 64), '2026-11-01', '2026-11-01'
    FROM sys.all_objects`);

  const held = (await store.read(owner, signal))!;
  expect(held.authoritativeRefs.map(ref => ref.identity).sort()).toEqual(['event:Dinner', 'event:Walk']);
  expect((await store.read(owner, signal, { view: true }))!.authoritativeRefs).toHaveLength(2);
  // A source known only from receipts that left the state is still not observed for the first time.
  await expect(service.observe('mail', { source: 'mail', state: 'ok', reason: null, observedAt: at().toISOString(),
    facts: [] }, signal)).resolves.toMatchObject({ baseline: false });

  // Walk leaves the state, then returns changed: its old receipt is still found and superseded.
  await observe({ Dinner: 'Dinner at 18' });
  expect((await store.read(owner, signal))!.state.refs.map(ref => ref.identity)).toEqual(['event:Dinner']);
  await expect(observe({ Walk: 'Walk moved to 15', Dinner: 'Dinner at 18' })).resolves.toMatchObject({ changed: true });
  expect(await receiptsOf('event:Walk')).toEqual([
    { active: 0, reason: 'superseded_by_material_change' }, { active: 1, reason: null },
  ]);
  const view = await service.read(signal);
  expect(view.state!.refs.map(ref => ref.identity).sort()).toEqual(['event:Dinner', 'event:Walk']);

  // A looked-up record not yet in the state is patched in and activated.
  listed = { Lake: 'Swim at 9' };
  tick += 60_000;
  const looked = await service.lookup({ source: 'calendar', ref: 'event:Lake' }, signal) as { verifiedRef: Record<string, unknown> };
  const current = (await store.read(owner, signal))!;
  const patched = await service.patch({
    expectedRevision: current.revision, expectedHash: current.hash,
    policyRevision: proactiveSettingsRevision(await proactive.settings.read()),
    patch: { upsertRefs: [looked.verifiedRef] }, activation: { id: randomUUID(), type: 'event', source: 'test', at: at() },
  }, signal);
  expect(patched.record.state.refs.map(ref => ref.identity)).toContain('event:Lake');
  expect(await receiptsOf('event:Lake')).toEqual([{ active: 1, reason: null }]);

  // Unused lookups of one record pile up. Reads and writes take only the ones they name.
  const walk = patched.record.state.refs.find(ref => ref.identity === 'event:Walk')!;
  await pool.request().input('owner', sql.UniqueIdentifier, owner).input('ref', sql.NVarChar(120), walk.id).query(`
    INSERT dbo.pi_situation_ref_authority (receipt_id, owner_object_id, source_id, ref_id, provider_identity, label,
      observed_at, material_hash, verified_at)
    SELECT NEWID(), @owner, N'calendar', @ref, N'event:Walk', N'Walk', DATEADD(second, n, '2026-11-02'),
      LOWER(CONVERT(char(64), HASHBYTES('SHA2_256', CONCAT('lookup', n)), 2)), DATEADD(second, n, '2026-11-02')
    FROM (SELECT TOP (2000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_objects) AS numbered`);
  const unused = async () => (await pool.request().input('owner', sql.UniqueIdentifier, owner).query<{ n: number }>(`
    SELECT COUNT(*) AS n FROM dbo.pi_situation_ref_authority
    WHERE owner_object_id = @owner AND activated_at IS NULL AND invalidated_at IS NULL`)).recordset[0]!.n;
  const pendingOf = async (refs: Parameters<typeof store.read>[2]) => (await store.read(owner, signal, refs))!
    .authoritativeRefs.filter(ref => ref.activatedAt === null).map(ref => ref.materialHash);
  expect((await store.read(owner, signal))!.authoritativeRefs).toHaveLength(3);
  // Two lookups in the same millisecond with different material stay separate generations.
  tick += 60_000;
  const lookedUp = (materialHash: string) => ({ id: walk.id, source: 'calendar' as const, identity: 'event:Walk', label: 'Walk',
    observedAt: at().toISOString(), expiresAt: null, materialHash, verifiedAt: at().toISOString(),
    activatedAt: null, invalidatedAt: null, staleReason: null });
  const policy = proactiveSettingsRevision(await proactive.settings.read());
  const [third, fourth] = [lookedUp('c'.repeat(64)), lookedUp('d'.repeat(64))];
  await store.recordLookupAuthority(owner, third, policy, signal);
  await store.recordLookupAuthority(owner, fourth, policy, signal);
  expect(await pendingOf({ refs: [third] })).toEqual([third.materialHash]);
  expect((await pendingOf({ refs: [third, fourth] })).sort()).toEqual([third.materialHash, fourth.materialHash]);
  // A later observation of looked-up material finds that lookup, and no other.
  expect(await pendingOf({ refs: [{ ...third, verifiedAt: new Date(tick + 1).toISOString() }] })).toEqual([third.materialHash]);
  const piled = await unused();
  await expect(observe({ Walk: 'Walk moved to 16', Dinner: 'Dinner at 18' })).resolves.toMatchObject({ changed: true });
  tick += 60_000;
  listed = { Walk: 'Walk moved to 17' };
  const again = await service.lookup({ source: 'calendar', ref: 'event:Walk' }, signal) as { verifiedRef: Record<string, unknown> };
  expect(await unused()).toBe(piled + 1);
  const before = (await store.read(owner, signal))!;
  const saved = await service.patch({
    expectedRevision: before.revision, expectedHash: before.hash, policyRevision: policy,
    patch: { upsertRefs: [again.verifiedRef] }, activation: { id: randomUUID(), type: 'event', source: 'test', at: at() },
  }, signal);
  expect(saved.record.authoritativeRefs!.length).toBeLessThan(10);
  expect(await unused()).toBe(piled);
  // A failing source retires its active receipts and leaves unused lookups alone.
  tick += 60_000;
  await service.observe('calendar', { source: 'calendar', state: 'unavailable', reason: 'fixture', observedAt: at().toISOString(), facts: [] },
    signal);
  expect((await store.read(owner, signal, { view: true }))!.authoritativeRefs).toEqual([]);
  expect(await unused()).toBe(piled);
}

/** The Home row and a situation view mark the same authority in real SQL, and a change between their reads is noticed. */
async function homeMarkScenario() {
  const signal = AbortSignal.timeout(60_000);
  const owner = randomUUID();
  let tick = Date.parse('2026-11-16T08:00:00.000Z');
  const at = () => new Date(tick);
  const proactive = createProactiveStore(pool, owner);
  const situation = createPiSituationService({ owner, store: createPiSituationStore(pool), proactive, now: at, sources: [] });
  const observe = () => situation.observe('calendar', { source: 'calendar', state: 'ok', reason: null, observedAt: at().toISOString(),
    facts: [{ ref: 'event:walk', kind: 'event', label: 'Walk', text: 'Walk at 14', observedAt: at().toISOString() }] }, signal);
  const rows = sqlBriefingStore(pool, owner);
  let held: Promise<void> | undefined;
  let viewed: (() => void) | undefined;
  const home = createHomeBriefing({
    store: { save: rows.save, read: async (s) => {
      const wait = held;
      held = undefined;
      await wait;
      return rows.read(s);
    } },
    situation: { read: async (s, settings) => {
      const view = await situation.read(s, settings);
      viewed?.();
      return view;
    } },
    settings: () => proactive.settings.read(), instruction: async () => '', budget: async () => 'ok', now: at,
  });
  const marks = async () => [(await rows.read(signal))!.mark, (await situation.read(signal)).mark];
  try {
    await observe();
    const view = await situation.read(signal);
    const assessment = (await home.prepare(view, false, signal))!;
    expect(assessment.stage({ items: [{ headline: 'A planned walk is coming up', body: 'It fits the afternoon.',
      highlights: ['planned walk'], expiresAt: new Date(tick + 6 * 3_600_000).toISOString(), category: 'suggestion',
      scope: 'personal', refIds: [view.state!.refs[0]!.id] }] })).toBe(true);
    expect(await assessment.publish(signal)).toBe('published');
    const [published, current] = await marks();
    expect(published).toEqual(current);
    tick += 60_000;
    await observe();
    expect(await marks()).toEqual([published, published]);
    const card = (await home.read(signal)).items[0]!;
    expect(card.headline).toBe('A planned walk is coming up');
    // Production judges from one round trip; real SQL must give the same card.
    await createPiStore(pool).writeBrainSwitch(owner, true, at(), signal);
    const bound = createHomeBriefing({ store: rows, situation, settings: () => proactive.settings.read(),
      reads: sqlBriefingReads(pool, owner, situation, { active: async () => [] }), instruction: async () => '',
      budget: async () => 'ok', now: at });
    expect((await bound.read(signal)).items).toEqual([card]);
    expect(await bound.resolve({ id: card.id, revision: card.revision }, signal))
      .toMatchObject({ grounding: [{ source: 'calendar', label: 'Walk' }] });

    // Calendar is switched off after the view is read and before the row is.
    const release = Promise.withResolvers<void>();
    const seen = Promise.withResolvers<void>();
    held = release.promise;
    viewed = seen.resolve;
    const chat = home.resolve({ id: card.id, revision: card.revision }, signal);
    await seen.promise;
    await proactive.settings.patch({ sources: { calendar: false } });
    release.resolve();
    expect(await chat).toBe('stale');
    const [off, offView] = await marks();
    expect(off).toEqual(offView);
    expect(off).not.toEqual(published);
    expect((await home.read(signal)).items).toEqual([]);
    expect((await bound.read(signal)).items).toEqual([]);
  } finally { await pool.request().batch('DELETE FROM dbo.home_briefing;'); }
}

/** Migration 0151 and the Home generation store against the PI ledger schema built by the caller. Synthetic owners only. */
async function homeGenerationScenario() {
  const signal = new AbortController().signal;
  const at = new Date('2026-11-15T10:00:00.000Z');
  const dayStart = new Date('2026-11-14T23:00:00.000Z');
  const schema = async (table: string) => {
    const { recordset } = await pool.request().input('table', sql.NVarChar(128), table).query<{
      name: string; type: string; length: number | null; precision: number | null; scale: number | null; nullable: boolean;
    }>(`SELECT c.name, t.name AS type, c.max_length AS length, c.precision, c.scale, c.is_nullable AS nullable
      FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id
      WHERE c.object_id = OBJECT_ID(N'dbo.' + @table)`);
    return Object.fromEntries(recordset.map(({ name, type, length, precision, scale, nullable }) => [name,
      `${type === 'decimal' ? `decimal(${precision},${scale})` : type === 'datetime2' ? `datetime2(${scale})`
        : type === 'varchar' || type === 'char' ? `${type}(${length})` : type}${nullable ? ' null' : ''}`]));
  };
  expect(await schema('home_briefing_settings')).toEqual({
    owner_object_id: 'uniqueidentifier', revision: 'uniqueidentifier', monthly_ceiling_dkk: 'decimal(9,4) null', updated_at: 'datetime2(7)',
  });
  expect(await schema('home_briefing_generation')).toEqual({
    owner_object_id: 'uniqueidentifier', run_id: 'uniqueidentifier null', run_trigger: 'varchar(16) null',
    lease_until: 'datetime2(7) null', reserved_dkk: 'decimal(9,4)', month_key: 'char(7) null', attempted_at: 'datetime2(7) null',
    outcome: 'varchar(16) null', outcome_at: 'datetime2(7) null', failures: 'int', retry_at: 'datetime2(7) null',
    failed_basis: 'char(64) null', day_key: 'char(10) null', runs_today: 'int',
  });
  expect((await schema('proactive_spend')).kind).toBe('varchar(16)');
  const kindConstraint = await pool.request().query<{ definition: string }>(
    "SELECT definition FROM sys.check_constraints WHERE name = 'CK_proactive_spend_kind' AND parent_object_id = OBJECT_ID(N'dbo.proactive_spend')");
  expect(kindConstraint.recordset).toHaveLength(1);
  expect(kindConstraint.recordset[0]!.definition).toContain("'home'");

  const fresh = async (monthlyBudgetDkk: number) => {
    const owner = randomUUID();
    const proactive = createProactiveStore(pool, owner);
    await proactive.settings.patch({ monthlyBudgetDkk, backgroundTurnsPerDay: 12 });
    const queue = createProactiveEventStore(pool, owner);
    const policy = proactiveSettingsRevision(await proactive.settings.read());
    const home = createHomeGenerationStore(createSqlHomeBackend(pool, owner));
    return {
      owner, home, proactive,
      pi: (worstCaseDkk: number, when = at, paced?: { morning: string }) => queue.reserveBatch({
        batchId: randomUUID(), sampleTime: () => ({ at: when, dayStart, quiet: false }), eventCount: 1, activationType: 'event',
        allowQuiet: true, minimumGapMs: 0, fallbackAllowed: 12, expectedPolicyRevision: policy, worstCaseDkk, ...(paced ? { paced } : {}),
      }),
      claim: (runId: string, worstCaseDkk: number, trigger: 'manual' | 'scheduled' | 'material' = 'material', now = at) =>
        home.claim({ runId, trigger, basis: 'a'.repeat(64), now, worstCaseDkk }, signal),
      held: async () => Number((await pool.request().input('owner', sql.UniqueIdentifier, owner).query<{ held: number }>(`
        SELECT (SELECT ISNULL(SUM(reserved_dkk), 0) FROM dbo.proactive_event_batches WHERE owner_object_id = @owner AND actual_dkk IS NULL)
          + (SELECT ISNULL(SUM(reserved_dkk), 0) FROM dbo.home_briefing_generation WHERE owner_object_id = @owner) AS held`)).recordset[0]!.held),
      homeSpend: async () => (await pool.request().input('owner', sql.UniqueIdentifier, owner).query<{ run_id: string; estimated_dkk: number }>(`
        SELECT LOWER(CONVERT(char(36), run_id)) AS run_id, estimated_dkk FROM dbo.proactive_spend
        WHERE owner_object_id = @owner AND kind = 'home' ORDER BY estimated_dkk`)).recordset,
    };
  };

  // Unpriced rehearsal has no batch. Its cap reserve survives a retry without becoming reported spend.
  const rehearsal = await fresh(1);
  const spend = rehearsal.proactive.spend;
  const entry = { runId: randomUUID(), month: '2026-11', kind: 'rehearsal' as const, inputTokens: 1000, outputTokens: 100,
    createdAt: at, estimatedDkk: 0, capAccountedDkk: 0.01005 };
  expect(await spend.reserveSpend!({ ...entry, amount: 0.02, limit: 1 })).toBe(true);
  expect(await spend.monthTotal(entry.month)).toBeCloseTo(0.02, 7);
  expect(await spend.rehearsalTotals!([entry.runId])).toEqual({ costDkk: 0, capAccountedDkk: 0.02, heldDkk: 0.02, holds: 1 });
  expect(await spend.monthTotal(entry.month, 'reported')).toBe(0);
  expect((await rehearsal.pi(0.988)).allowed).toBe(false);
  expect((await rehearsal.claim(randomUUID(), 0.988)).ok).toBe(false);
  await spend.record(entry);
  await spend.record({ ...entry, capAccountedDkk: 0.6 });
  expect(await spend.monthTotal('2026-11')).toBeCloseTo(0.01005, 7);
  expect(await spend.rehearsalTotals!([entry.runId, entry.runId]))
    .toEqual({ costDkk: 0, capAccountedDkk: 0.01005, heldDkk: 0, holds: 0 });
  expect(await spend.monthTotal('2026-11', 'reported')).toBe(0);
  expect(await spend.monthTotalOfKind('2026-11', 'rehearsal')).toBe(0);
  expect((await spend.dayTotals('2026-11', dayStart)).day).toBe(0);
  expect((await rehearsal.claim(randomUUID(), 0.995)).ok).toBe(false);

  const scoring = await fresh(1);
  const score = { ...entry, kind: 'scoring' as const, runId: randomUUID(), estimatedDkk: 0.01645, capAccountedDkk: 0.01645 };
  expect(await scoring.proactive.spend.reserveSpend!({ ...score, amount: 0.03, limit: 1 })).toBe(true);
  const restarted = createProactiveStore(pool, scoring.owner).spend;
  await Promise.all([scoring.proactive.spend.record(score), restarted.record(score)]);
  expect(await restarted.monthTotal(score.month)).toBeCloseTo(0.0165, 3);
  expect((await scoring.pi(0.988)).allowed).toBe(false);
  expect((await scoring.claim(randomUUID(), 0.988)).ok).toBe(false);

  // Inbox shares the cap in either order. The hold stays a turn and survives failed ledger posting.
  const inbox = await fresh(1);
  const review = { ...score, kind: 'turn' as const, runId: randomUUID(), amount: 0.016439, limit: 1,
    estimatedDkk: 0.0164, capAccountedDkk: 0.0164 };
  const shared = inbox.proactive.spend;
  expect(await shared.reserveSpend!(review)).toBe(true);
  const nextReview = { ...review, runId: randomUUID() };
  expect(await shared.reserveSpend!({ ...nextReview, amount: 0.9836 })).toBe(false);
  expect(await shared.reserveSpend!({ ...nextReview, amount: 0.983561 })).toBe(true);
  expect(await shared.monthTotal(review.month)).toBe(1);
  await shared.releaseSpend!(nextReview.runId);
  expect((await inbox.pi(0.9836)).allowed).toBe(false);
  expect((await inbox.claim(randomUUID(), 0.9836)).ok).toBe(false);
  const undoInbox = await readFile(new URL('../../../../db/migrations/down/0171_pi_inbox_spend.sql', import.meta.url), 'utf8');
  await expect(pool.request().batch(undoInbox)).rejects.toThrow(/Reconcile pending Inbox charges/);
  await pool.request().batch(`CREATE TRIGGER dbo.test_inbox_post ON dbo.proactive_spend AFTER INSERT AS
    BEGIN THROW 51000, 'posting unavailable', 1; END`);
  try {
    await shared.record(review);
    expect(await shared.monthTotal(review.month)).toBe(review.capAccountedDkk);
    expect((await inbox.claim(randomUUID(), 0.988)).ok).toBe(false);
  } finally { await pool.request().batch('DROP TRIGGER dbo.test_inbox_post;'); }
  const recovered = createProactiveStore(pool, inbox.owner).spend;
  await Promise.all([shared.recoverSpend!(), recovered.recoverSpend!()]);
  await recovered.record(review);
  expect(await recovered.monthTotalOfKind(review.month, 'turn')).toBe(review.estimatedDkk);
  expect((await recovered.dayTotals(review.month, dayStart)).day).toBe(review.estimatedDkk);
  await pool.request().batch(undoInbox);
  await pool.request().batch(await readFile(new URL('../../../../db/migrations/0171_pi_inbox_spend.sql', import.meta.url), 'utf8'));
  for (const first of ['pi', 'home']) {
    const held = await fresh(1);
    if (first === 'pi') expect((await held.pi(0.9836)).allowed).toBe(true);
    else expect((await held.claim(randomUUID(), 0.9836)).ok).toBe(true);
    expect(await held.proactive.spend.reserveSpend!(review)).toBe(false);
    expect(await held.proactive.spend.reserveSpend!({ ...review, amount: 0.0164 })).toBe(true);
    await held.proactive.spend.releaseSpend!(review.runId);
  }

  for (const other of ['pi', 'home']) for (const first of [true, false]) for (const amount of [0.2503, 0.250301]) {
    const t = await fresh(1);
    const id = randomUUID();
    const standalone = () => t.proactive.spend.reserveSpend!({ ...review, runId: id, amount });
    const competing = async () => other === 'pi' ? (await t.pi(0.7497)).allowed : (await t.claim(randomUUID(), 0.7497)).ok;
    expect(await (first ? standalone() : competing())).toBe(true);
    expect(await (first ? competing() : standalone())).toBe(amount === 0.2503);
    expect(await t.held() + await t.proactive.spend.monthTotal(review.month)).toBeLessThanOrEqual(1);
    await t.proactive.spend.releaseSpend!(id);
  }
  for (const piFirst of [true, false]) {
    const t = await fresh(1);
    const batch = async () => (await t.pi(0.749701)).allowed;
    const id = randomUUID();
    const standalone = () => t.proactive.spend.reserveSpend!({ ...review, runId: id, amount: 0.2503 });
    expect(await (piFirst ? batch() : standalone())).toBe(true);
    expect(await (piFirst ? standalone() : batch())).toBe(false);
    expect(await t.held()).toBe(piFirst ? 0.7498 : 0);
    await t.proactive.spend.releaseSpend!(id);
  }

  // Exercise the real decimal(9,4) writer with a quote between stored units, in both lock orders.
  for (const amount of [0.8829, 0.882901, 0.882924]) {
    const allowed = amount === 0.8829;
    for (const homeFirst of [true, false]) {
      const t = await fresh(1);
      const id = randomUUID();
      const hold = () => t.proactive.spend.reserveSpend!({ ...review, runId: id, amount });
      if (homeFirst) {
        expect((await t.claim(randomUUID(), 0.1170758)).ok).toBe(true);
        expect(await hold()).toBe(allowed);
      } else {
        expect(await hold()).toBe(true);
        expect((await t.claim(randomUUID(), 0.1170758)).ok).toBe(allowed);
      }
      const reserved = (await t.home.peek(review.month, signal)).run.reservedDkk;
      expect(reserved).toBe(homeFirst || allowed ? 0.1171 : 0);
      expect(reserved + await t.proactive.spend.monthTotal(review.month)).toBeLessThanOrEqual(1);
      await t.proactive.spend.releaseSpend!(id);
    }
  }

  // Home holds the cap, then PI is refused; once Home settles below the cap PI is admitted and then holds the cap against Home.
  const sequential = await fresh(1);
  const firstRun = randomUUID();
  expect(await sequential.claim(firstRun, 0.6)).toEqual({ ok: true });
  expect(await sequential.pi(0.6)).toMatchObject({ allowed: false, reason: 'budget_exhausted' });
  expect(await sequential.held()).toBe(0.6);
  expect(await sequential.claim(randomUUID(), 0.1)).toEqual({ ok: false, reason: 'running' });
  expect(await sequential.home.settle({
    runId: firstRun, now: at, outcome: 'published', basis: 'a'.repeat(64), spend: { inputTokens: 10, outputTokens: 5, costDkk: 0.1 },
  }, signal)).toBe('settled');
  expect(await sequential.pi(0.6)).toMatchObject({ allowed: true });
  expect(await sequential.claim(randomUUID(), 0.6)).toEqual({ ok: false, reason: 'budget' });
  expect(await sequential.homeSpend()).toEqual([{ run_id: firstRun, estimated_dkk: 0.1 }]);
  const afterSettle = await sequential.home.peek('2026-11', signal);
  expect(afterSettle.run).toMatchObject({ runId: null, reservedDkk: 0, outcome: 'published', failures: 0 });
  expect(afterSettle.ledger).toMatchObject({ budgetLimitDkk: 1, paused: false, homeSpentDkk: 0.1, homeHeldDkk: 0, sharedSpentDkk: 0.1, otherReservedDkk: 0.6 });

  // Concurrent claimants on one cap: exactly one fits whichever side wins the lock, and never more than the cap is held.
  const outcomes = await Promise.all(Array.from({ length: 6 }, async () => {
    const racer = await fresh(1);
    const [homeResult, piResult] = await Promise.all([racer.claim(randomUUID(), 0.6), racer.pi(0.6)]);
    expect(Number(homeResult.ok) + Number(piResult.allowed)).toBe(1);
    if (!homeResult.ok) expect(homeResult).toMatchObject({ reason: 'budget' });
    if (!piResult.allowed) expect(piResult).toMatchObject({ reason: 'budget_exhausted' });
    expect(await racer.held()).toBe(0.6);
    return homeResult.ok;
  }));
  expect(outcomes).toHaveLength(6);
  const twoHome = await fresh(1);
  const homeRace = await Promise.all([twoHome.claim(randomUUID(), 0.4), twoHome.claim(randomUUID(), 0.4)]);
  expect(homeRace.filter(({ ok }) => ok)).toHaveLength(1);
  expect(homeRace.find(({ ok }) => !ok)).toMatchObject({ reason: 'running' });

  // Settling a PI wake's spend takes the same owner slot lock as admission and Home runs, so it waits for one in flight.
  const slotted = await fresh(100);
  expect(await slotted.pi(0.1)).toMatchObject({ allowed: true });
  const slottedBatch = (await pool.request().input('owner', sql.UniqueIdentifier, slotted.owner)
    .query<{ id: string }>('SELECT id FROM dbo.proactive_event_batches WHERE owner_object_id = @owner')).recordset[0]!.id;
  const settleWake = (owner: Awaited<ReturnType<typeof fresh>>, runId: string) => owner.proactive.spend.record({
    runId, month: '2026-11', inputTokens: 10, outputTokens: 5, estimatedDkk: 0.05, createdAt: at,
  });
  const slot = new sql.Transaction(pool);
  await slot.begin();
  await new sql.Request(slot).input('owner', sql.UniqueIdentifier, slotted.owner).query(`DECLARE @r int;
    DECLARE @resource nvarchar(255) = CONCAT(N'jarvis.pi.background:', LOWER(CONVERT(nvarchar(36), @owner)));
    EXEC @r = sys.sp_getapplock @Resource = @resource, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 10000;`);
  let settled = false;
  const waiting = settleWake(slotted, slottedBatch).then(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 400));
  expect(settled).toBe(false);
  await slot.rollback();
  await waiting;
  expect(settled).toBe(true);

  // Wake settlement, replayed settlement and a Home run racing for one owner never deadlock. Owners run one after another:
  // across owners, the near-empty test tables are scanned whole, which range-locks neighbouring owners' rows.
  for (let round = 0; round < 8; round++) {
    const racer = await fresh(100);
    expect(await racer.pi(0.1)).toMatchObject({ allowed: true });
    const batch = (await pool.request().input('owner', sql.UniqueIdentifier, racer.owner)
      .query<{ id: string }>('SELECT id FROM dbo.proactive_event_batches WHERE owner_object_id = @owner')).recordset[0]!.id;
    const runId = randomUUID();
    await Promise.all([
      settleWake(racer, batch), settleWake(racer, batch),
      (async () => {
        expect(await racer.claim(runId, 0.2)).toEqual({ ok: true });
        expect(await racer.home.settle({ runId, now: at, outcome: 'published', basis: 'a'.repeat(64),
          spend: { inputTokens: 1, outputTokens: 1, costDkk: 0.05 } }, signal)).toBe('settled');
      })(),
    ]);
    const stored = await pool.request().input('owner', sql.UniqueIdentifier, racer.owner).query<{ run_id: string; kind: string }>(
      'SELECT LOWER(CONVERT(char(36), run_id)) AS run_id, kind FROM dbo.proactive_spend WHERE owner_object_id = @owner');
    expect(stored.recordset.map(row => `${row.kind}:${row.run_id}`).sort())
      .toEqual([`turn:${batch.toLowerCase()}`, `home:${runId}`].sort());
    expect(await racer.held()).toBe(0);
  }

  // Paced work stops at what the day has opened (4 of 12 by 11:00); urgent work still fits.
  const paced = await fresh(100);
  for (let n = 0; n < 4; n += 1) expect(await paced.pi(0.1, at, { morning: '07:00' })).toMatchObject({ allowed: true });
  expect(await paced.pi(0.1, at, { morning: '07:00' })).toMatchObject({ allowed: false, reason: 'paced' });
  expect(await paced.pi(0.1)).toMatchObject({ allowed: true });

  // A reservation nothing was sent for is freed, its turn with it; a settled wake stays counted.
  const freed = await fresh(1);
  const freedQueue = createProactiveEventStore(pool, freed.owner);
  const wakes = async () => (await pool.request().input('owner', sql.UniqueIdentifier, freed.owner)
    .query<{ id: string }>('SELECT id FROM dbo.proactive_event_batches WHERE owner_object_id = @owner')).recordset.map(row => row.id);
  expect(await freed.pi(0.6)).toMatchObject({ allowed: true, status: { used: 1 } });
  await freedQueue.releaseBatch((await wakes())[0]!);
  expect(await freed.held()).toBe(0);
  expect(await freed.pi(0.6)).toMatchObject({ allowed: true, status: { used: 1 } });
  const [settledWake] = await wakes();
  await settleWake(freed, settledWake!);
  await freedQueue.releaseBatch(settledWake!);
  expect(await wakes()).toEqual([settledWake]);

  // A run that died holding its reservation keeps it against PI until a later claim turns it into a hold.
  const crashed = await fresh(1);
  const lost = randomUUID();
  expect(await crashed.claim(lost, 0.6)).toEqual({ ok: true });
  const afterLease = new Date(at.getTime() + homeLeaseMs + 1_000);
  expect(await crashed.pi(0.6, afterLease)).toMatchObject({ allowed: false, reason: 'budget_exhausted' });
  expect(await crashed.held()).toBe(0.6);
  expect((await crashed.home.peek('2026-11', signal)).run).toMatchObject({ runId: lost, reservedDkk: 0.6 });
  expect(await crashed.claim(randomUUID(), 0.1, 'manual', afterLease)).toEqual({ ok: true });
  expect(await crashed.pi(0.6, afterLease)).toMatchObject({ allowed: false, reason: 'budget_exhausted' });
  expect((await crashed.home.peek('2026-11', signal)).ledger).toMatchObject({ homeSpentDkk: 0.6, homeHeldDkk: 0.6 });
  expect(await crashed.proactive.spend.monthTotal('2026-11', 'reported')).toBe(0);

  // A reclaimed lease charges its reservation once, a late settle is refused, and a replayed spend never doubles.
  const settling = await fresh(10);
  const stale = randomUUID();
  const next = randomUUID();
  expect(await settling.claim(stale, 0.3)).toEqual({ ok: true });
  const later = new Date(at.getTime() + homeLeaseMs + 1_000);
  expect(await settling.claim(next, 0.2, 'manual', later)).toEqual({ ok: true });
  expect(await settling.home.settle({ runId: stale, now: later, outcome: 'published', basis: 'a'.repeat(64),
    spend: { inputTokens: 1, outputTokens: 1, costDkk: 0.3 } }, signal)).toBe('lost');
  const settleNext = () => settling.home.settle({ runId: next, now: later, outcome: 'failed', basis: 'b'.repeat(64),
    spend: { inputTokens: 5, outputTokens: 5, costDkk: 0.15 } }, signal);
  expect(await settleNext()).toBe('settled');
  expect(await settleNext()).toBe('lost');
  const backend = createSqlHomeBackend(pool, settling.owner);
  const replay = { runId: randomUUID(), month: '2026-11', inputTokens: 1, outputTokens: 1, estimatedDkk: 0.05, createdAt: later };
  await Promise.all([1, 2, 3].map(() => backend.transact(tx => tx.recordSpend(replay), signal)));
  expect(await settling.homeSpend()).toEqual([
    { run_id: replay.runId, estimated_dkk: 0.05 }, { run_id: next, estimated_dkk: 0.15 }, { run_id: stale, estimated_dkk: 0.3 },
  ]);
  const failed = await settling.home.peek('2026-11', signal);
  expect(failed.run).toMatchObject({ runId: null, reservedDkk: 0, outcome: 'failed', failures: 2, failedBasis: 'b'.repeat(64) });
  expect(failed.run.retryAt).toBe(later.getTime() + 60 * 60_000);
  expect(failed.run.attemptedAt).toBe(later.getTime());
  expect(failed.ledger).toMatchObject({ homeSpentDkk: 0.5, homeHeldDkk: 0.3, sharedSpentDkk: 0.5, otherReservedDkk: 0 });
  // A hold counts toward the cap and is not reported spend, so Home's status and the usage view show the same figure.
  const reported = await settling.proactive.spend.monthTotal('2026-11', 'reported');
  expect(reported).toBeCloseTo(0.2, 4);
  expect(await settling.proactive.spend.monthTotal('2026-11')).toBeCloseTo(0.5, 4);
  expect(failed.ledger.homeSpentDkk - failed.ledger.homeHeldDkk).toBeCloseTo(reported, 4);
  expect(await settling.proactive.spend.monthTotalOfKind('2026-11', 'home')).toBeCloseTo(0.5, 4);
  expect(await settling.claim(randomUUID(), 0.1, 'scheduled', new Date(later.getTime() + 60_000))).toMatchObject({ ok: false, reason: 'backoff' });
  expect(await settling.claim(randomUUID(), 0.1, 'manual', new Date(later.getTime() + 60_000))).toEqual({ ok: true });

  // The settings revision is a compare-and-set, including the first write, and zero disables Home without touching PI.
  const settings = await fresh(10);
  expect((await settings.home.peek('2026-11', signal)).settings).toEqual({ revision: nilRevision, monthlyCeilingDkk: null });
  expect(await settings.home.patchSettings('not-a-guid', 1, signal)).toBe('conflict');
  const created = await Promise.all(Array.from({ length: 6 }, (_, index) => settings.home.patchSettings(nilRevision, index, signal)));
  const winner = created.filter(result => result !== 'conflict');
  expect(winner).toHaveLength(1);
  const stored = winner[0]!;
  expect(stored.revision).not.toBe(nilRevision);
  expect((await settings.home.peek('2026-11', signal)).settings).toEqual(stored);
  expect(await settings.home.patchSettings(nilRevision, 7, signal)).toBe('conflict');
  const contenders = await Promise.all([3, 4].map(ceiling => settings.home.patchSettings(stored.revision, ceiling, signal)));
  expect(contenders.filter(result => result !== 'conflict')).toHaveLength(1);
  const current = (await settings.home.peek('2026-11', signal)).settings;
  expect(current.revision).not.toBe(stored.revision);
  expect(await settings.home.patchSettings(stored.revision, 1, signal)).toBe('conflict');
  await expect(settings.home.patchSettings(current.revision, -0.01, signal)).rejects.toThrow();
  await expect(settings.home.patchSettings(current.revision, 1000.0001, signal)).rejects.toThrow();
  expect((await settings.home.peek('2026-11', signal)).settings).toEqual(current);
  const disabled = await settings.home.patchSettings(current.revision, 0, signal);
  expect(disabled).toMatchObject({ monthlyCeilingDkk: 0 });
  expect(await settings.claim(randomUUID(), 0.1, 'manual')).toEqual({ ok: false, reason: 'disabled' });
  expect(await settings.held()).toBe(0);
  expect(await settings.pi(0.6)).toMatchObject({ allowed: true });
  const limited = await settings.home.patchSettings((disabled as { revision: string }).revision, 0.5, signal);
  expect(await settings.claim(randomUUID(), 0.6, 'manual')).toEqual({ ok: false, reason: 'ceiling' });
  const small = randomUUID();
  expect(await settings.claim(small, 0.4, 'manual')).toEqual({ ok: true });
  expect(await settings.home.settle({ runId: small, now: at, outcome: 'empty', basis: 'a'.repeat(64),
    spend: { inputTokens: 1, outputTokens: 1, costDkk: 0.4 } }, signal)).toBe('settled');
  expect(await settings.claim(randomUUID(), 0.2, 'manual')).toEqual({ ok: false, reason: 'ceiling' });
  expect(await settings.home.patchSettings((limited as { revision: string }).revision, 1000, signal)).toMatchObject({ monthlyCeilingDkk: 1000 });

  // Constraints: the spend kind accepts home only from this migration, and the run row refuses impossible values.
  const rawSpend = (kind: string) => pool.request().input('owner', sql.UniqueIdentifier, settings.owner)
    .input('kind', sql.VarChar(16), kind).query(`INSERT dbo.proactive_spend
      (id, owner_object_id, run_id, month_key, input_tokens, output_tokens, estimated_dkk, kind)
      VALUES (NEWID(), @owner, NEWID(), '2026-11', 0, 0, 0, @kind)`);
  await rawSpend('home');
  await expect(rawSpend('unknown')).rejects.toThrow(/CK_proactive_spend_kind/);
  const rawRun = (assignment: string) => pool.request().input('owner', sql.UniqueIdentifier, settings.owner)
    .query(`UPDATE dbo.home_briefing_generation SET ${assignment} WHERE owner_object_id = @owner`);
  await expect(rawRun('reserved_dkk = -0.0001')).rejects.toThrow(/CK_home_briefing_generation_reserved/);
  await expect(rawRun("outcome = 'bogus'")).rejects.toThrow(/CK_home_briefing_generation_outcome/);
  await expect(pool.request().input('owner', sql.UniqueIdentifier, settings.owner).query(
    'UPDATE dbo.home_briefing_settings SET monthly_ceiling_dkk = 1000.0001 WHERE owner_object_id = @owner')).rejects.toThrow(/CK_home_briefing_settings_ceiling/);

  // The rollback refuses to drop what counts toward the cap or holds the owner's ceiling.
  const down = await readFile(new URL('../../../../db/migrations/down/0151_home_briefing_generation.sql', import.meta.url), 'utf8');
  await expect(pool.request().batch(down)).rejects.toThrow(/Home briefing spend rows exist/);
  await pool.request().batch("DELETE FROM dbo.proactive_spend WHERE kind = 'home';");
  await expect(pool.request().batch(down)).rejects.toThrow(/Preserve the Home briefing monthly ceiling/);
}

beforeAll(async () => {
  await administrator.connect();
  await administrator.request().batch(`CREATE DATABASE [${database}];`);
  await pool.connect();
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

describe('real SQL Server migration contract', () => {
  it('keeps the image cap hold and both unpriced quantities exactly once on replay', async () => {
    await pool.request().batch(`
      CREATE TABLE dbo.jarvis_sessions (id bigint PRIMARY KEY, ended_at datetime2 NULL);
      INSERT dbo.jarvis_sessions VALUES (1, NULL);
      CREATE TABLE dbo.usage (
        jarvis_session_id bigint, source nvarchar(32), metric nvarchar(32), quantity decimal(19,6),
        cost_dkk decimal(19,8), cost_usd decimal(19,8), cost_status nvarchar(16), role nvarchar(24),
        model nvarchar(128), source_event_id nvarchar(300), at datetime2, task_id bigint, project_id bigint,
        UNIQUE(source_event_id, metric)
      );
      CREATE TABLE dbo.sandbox_sessions (task_id bigint, size nvarchar(8), started_at datetime2, ended_at datetime2, status nvarchar(16));
      CREATE TABLE dbo.tasks (id bigint, project_id bigint);`);
    try {
      const store = createScreenFrameUsageStore(pool);
      const at = new Date('2026-12-01T10:00:00Z');
      const image = { sessionId: '1', eventId: 'image:' + 'a'.repeat(64), model: 'gpt-6.1-terra' };
      expect(await store.reserveImage!({ ...image, at, limitDkk: 1 })).toBe('reserved');
      const observed = { ...image, inputTokens: 100_000, outputTokens: 2_000 };
      await store.recordImageTokens!(observed);
      await store.recordImageTokens!(observed);
      await store.recordImageTokens!({ ...image, inputTokens: 0, outputTokens: 0 });
      expect((await pool.request().query('SELECT metric, quantity, cost_status, cost_dkk FROM dbo.usage ORDER BY metric')).recordset)
        .toEqual([
          { metric: 'input_tokens', quantity: 100_000, cost_status: 'unverified', cost_dkk: WATCH_FRAME_PENDING_COST_DKK },
          { metric: 'output_tokens', quantity: 2_000, cost_status: 'unverified', cost_dkk: null },
        ]);
      expect(await store.readWatchBudget(at)).toBe(WATCH_FRAME_PENDING_COST_DKK);
      expect(await createUsageStore(pool).totalCostDkk!(at, new Date(at.getTime() + 1000))).toBe(0);
    } finally {
      await pool.request().batch('DROP TABLE dbo.usage, dbo.jarvis_sessions, dbo.sandbox_sessions, dbo.tasks;');
    }
  });

  it('folds explicit legacy Soul style into Soul and restores it without losing later Soul edits', async () => {
    const migrations = new URL('../../../../db/migrations/', import.meta.url);
    const core = await readFile(new URL('0001_core_tables.sql', migrations), 'utf8');
    const history = await readFile(new URL('0119_profile_history.sql', migrations), 'utf8');
    const up = await readFile(new URL('0128_retire_legacy_soul_style.sql', migrations), 'utf8');
    const down = await readFile(new URL('down/0128_retire_legacy_soul_style.sql', migrations), 'utf8');
    const originalSoul = 'I am Jarvis. Be present.';
    const legacyStyle = 'Use an occasional Danish phrase 🌱; do not overdo it.';
    const tone = JSON.stringify('british_butler');
    const style = JSON.stringify(legacyStyle);
    await pool.request().batch(core);
    try {
      await pool.request()
        .input('soul', sql.NVarChar(sql.MAX), JSON.stringify(originalSoul))
        .input('tone', sql.NVarChar(sql.MAX), tone)
        .input('style', sql.NVarChar(sql.MAX), style)
        .query(`INSERT dbo.settings (scope, [key], value) VALUES
          (N'global', N'identity.description', @soul),
          (N'global', N'personality.tone', @tone),
          (N'global', N'personality.custom_instructions', @style);`);
      await pool.request().batch(history);
      await pool.request().batch(up);

      const readSoul = async () => {
        const row = (await pool.request().query<{ value: string }>(
          `SELECT value FROM dbo.settings WHERE scope=N'global' AND [key]=N'identity.description';`,
        )).recordset[0];
        return row ? JSON.parse(row.value) as string : '';
      };
      const migratedSoul = await readSoul();
      expect(migratedSoul).toContain(originalSoul);
      expect(migratedSoul).toContain(legacyStyle);
      expect(migratedSoul).toContain('Courteous, composed and precise');
      expect((await pool.request().query<{ key: string }>(
        `SELECT [key] FROM dbo.settings WHERE [key] IN (N'personality.tone', N'personality.custom_instructions');`,
      )).recordset).toEqual([]);

      const editedSoul = migratedSoul.replace(originalSoul, 'I am 🌱 Jarvis, Dan’s companion.') + '\nOwner edit after migration.';
      await pool.request().input('soul', sql.NVarChar(sql.MAX), JSON.stringify(editedSoul))
        .query(`UPDATE dbo.settings SET value=@soul WHERE scope=N'global' AND [key]=N'identity.description';`);
      await pool.request().batch(down);

      expect(await readSoul()).toBe('I am 🌱 Jarvis, Dan’s companion.\nOwner edit after migration.');
      expect((await pool.request().query<{ key: string; value: string }>(
        `SELECT [key], value FROM dbo.settings WHERE [key] IN (N'personality.tone', N'personality.custom_instructions') ORDER BY [key];`,
      )).recordset).toEqual([
        { key: 'personality.custom_instructions', value: style },
        { key: 'personality.tone', value: tone },
      ]);
    } finally {
      await cleanupSoulStyleMigrationFixture();
    }
  });

  it('rolls back only the passage migration 0128 appended and refuses when an identical one makes it ambiguous', async () => {
    const migrations = new URL('../../../../db/migrations/', import.meta.url);
    const core = await readFile(new URL('0001_core_tables.sql', migrations), 'utf8');
    const history = await readFile(new URL('0119_profile_history.sql', migrations), 'utf8');
    const up = await readFile(new URL('0128_retire_legacy_soul_style.sql', migrations), 'utf8');
    const down = await readFile(new URL('down/0128_retire_legacy_soul_style.sql', migrations), 'utf8');
    const fold = (style: string) => `\n\nHow I sound\n- ${style}\n- Direct, concise and focused on the answer.`;
    const style = 'Use Danish now and then.';
    // The original already holds the exact passage, with other text after it.
    const repeated = `I am Jarvis 🌱.${fold(style)}\n\nKeep this last.  `;
    const plain = 'I am Jarvis.  ';
    // Longer than the 8000 bytes CHARINDEX can search for.
    const longStyle = `Keep ${'🌱'.repeat(1_995)}`;
    const cases: { original?: string; style?: string; edit?: (migrated: string) => string; expected: string | null }[] = [
      { original: repeated, expected: repeated },
      { original: repeated, edit: migrated => `${migrated}\nLater.`, expected: `${repeated}\nLater.` },
      { original: repeated, edit: () => repeated, expected: repeated },
      { original: repeated, edit: migrated => `Edited. ${migrated}`, expected: null },
      { original: plain, edit: migrated => migrated.replace('Danish', 'English'), expected: `${plain}${fold(style)}`.replace('Danish', 'English') },
      { original: plain, edit: () => `New.${fold(style)}${fold(style)}`, expected: null },
      { expected: '' },
      { original: plain, style: longStyle, expected: plain },
      { style: longStyle, expected: '' },
      // Only emoji are left, which the database's default collation compares equal to an empty string.
      { edit: migrated => `${migrated}🌱`, expected: '🌱' },
      // Each remaining refusal: no original with two copies, and a passage too long to search for after an edit before it.
      { edit: migrated => `${migrated}${migrated}x`, expected: null },
      { original: plain, style: longStyle, edit: migrated => `Edited. ${migrated}`, expected: null },
    ];
    await pool.request().batch(core);
    try {
      await pool.request().batch(history);
      const read = async (key: string) => (await pool.request().input('key', sql.NVarChar(100), key)
        .query<{ value: string }>("SELECT value FROM dbo.settings WHERE scope=N'global' AND [key]=@key;")).recordset[0]?.value;
      const readSoul = async () => JSON.parse(await read('identity.description') ?? '""') as string;
      const readHistory = async () => (await pool.request()
        .query<{ content: string }>('SELECT content FROM dbo.profile_history ORDER BY revision;')).recordset.map(row => row.content);
      const write = (key: string, value: string) => pool.request().input('key', sql.NVarChar(100), key)
        .input('value', sql.NVarChar(sql.MAX), JSON.stringify(value)).query(`UPDATE dbo.settings SET value=@value
          WHERE scope=N'global' AND [key]=@key;
          IF @@ROWCOUNT = 0 INSERT dbo.settings (scope, [key], value) VALUES (N'global', @key, @value);`);

      for (const [index, scenario] of cases.entries()) {
        const label = `case ${index}`;
        const notes = scenario.style ?? style;
        await pool.request().batch('DROP TABLE IF EXISTS dbo.soul_style_retirement_0128; DELETE dbo.settings; DELETE dbo.profile_history;');
        if (scenario.original !== undefined) await write('identity.description', scenario.original);
        await write('personality.tone', 'direct');
        await write('personality.custom_instructions', notes);
        await pool.request().batch(up);
        const migrated = await readSoul();
        expect(migrated, label).toBe(`${scenario.original ?? ''}${fold(notes)}`);
        const current = scenario.edit?.(migrated) ?? migrated;
        if (current !== migrated) await write('identity.description', current);
        const before = await readHistory();

        if (scenario.expected === null) {
          await expect(pool.request().batch(down), label).rejects.toThrow(/cannot tell which passage.*soul_value/u);
          expect(await readSoul(), label).toBe(current);
          expect(await readHistory(), label).toEqual(before);
          expect(await read('personality.tone'), label).toBeUndefined();
          expect((await pool.request().query('SELECT id FROM dbo.soul_style_retirement_0128;')).recordset, label).toHaveLength(1);
          // The advised recovery, followed as written: restore the snapshot's original, then retry.
          await pool.request().batch(`UPDATE dbo.settings SET value=ISNULL((SELECT soul_value FROM dbo.soul_style_retirement_0128), N'""')
            WHERE scope=N'global' AND [key]=N'identity.description';`);
          await pool.request().batch(down);
          expect(await readSoul(), label).toBe(scenario.original ?? '');
          expect(await read('personality.custom_instructions'), label).toBe(JSON.stringify(notes));
          continue;
        }
        await pool.request().batch(down);
        expect(await readSoul(), label).toBe(scenario.expected);
        expect(await read('identity.description') === undefined, label).toBe(scenario.original === undefined && scenario.expected === '');
        expect(await read('personality.tone'), label).toBe(JSON.stringify('direct'));
        expect(await read('personality.custom_instructions'), label).toBe(JSON.stringify(notes));
        expect(await readHistory(), label).toEqual(scenario.expected === current ? before : [...before, scenario.expected]);
      }
    } finally {
      await cleanupSoulStyleMigrationFixture();
    }
  });

  it('refuses to truncate a Unicode Soul that exceeds the limit after folding legacy style', async () => {
    const migrations = new URL('../../../../db/migrations/', import.meta.url);
    const core = await readFile(new URL('0001_core_tables.sql', migrations), 'utf8');
    const history = await readFile(new URL('0119_profile_history.sql', migrations), 'utf8');
    const up = await readFile(new URL('0128_retire_legacy_soul_style.sql', migrations), 'utf8');
    const fullSoul = '🌱'.repeat(3_000);
    await pool.request().batch(core);
    try {
      await pool.request()
        .input('soul', sql.NVarChar(sql.MAX), JSON.stringify(fullSoul))
        .input('style', sql.NVarChar(sql.MAX), JSON.stringify('Keep this exact legacy text.'))
        .query(`INSERT dbo.settings (scope, [key], value) VALUES
          (N'global', N'identity.description', @soul),
          (N'global', N'personality.custom_instructions', @style);`);
      await pool.request().batch(history);
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      let migrationError: unknown;
      try {
        await transaction.request().batch(up);
      } catch (error) {
        migrationError = error;
      }
      try {
        await transaction.rollback();
      } catch (error) {
        if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'EABORT') throw error;
      }
      expect(migrationError).toMatchObject({
        message: expect.stringContaining('exceeds the 3000-character limit'),
      });
      const soulJson = (await pool.request().query<{ value: string }>(
        `SELECT value FROM dbo.settings WHERE scope=N'global' AND [key]=N'identity.description';`,
      )).recordset[0]?.value;
      expect(soulJson).toBe(JSON.stringify(fullSoul));
      expect((await pool.request().query<{ value: string }>(
        `SELECT value FROM dbo.settings WHERE scope=N'global' AND [key]=N'personality.custom_instructions';`,
      )).recordset[0]?.value).toBe(JSON.stringify('Keep this exact legacy text.'));
    } finally {
      await cleanupSoulStyleMigrationFixture();
    }
  });

  it('migrates existing scalar profile settings and only fills an empty About me', async () => {
    const migrations = new URL('../../../../db/migrations/', import.meta.url);
    const transaction = new sql.Transaction(pool);
    const applyFile = async (name: string) => transaction.request().batch(await readFile(new URL(name, migrations), 'utf8'));
    const soul = 'Svar på dansk.\nUse "quotes" and \\ as written. ' + '🧭'.repeat(2200);
    const aboutMe = 'My existing profile.\nKeep this wording.';
    const guidance = 'Keep calendar updates brief.\nUse "today" when appropriate.';

    await transaction.begin();
    try {
      for (const name of ['0001_core_tables.sql', '0054_proactive_push.sql', '0055_proactive_foundation.sql']) {
        await applyFile(name);
      }
      await transaction.request()
        .input('soul', sql.NVarChar(sql.MAX), JSON.stringify(soul))
        .input('aboutMe', sql.NVarChar(sql.MAX), JSON.stringify(aboutMe))
        .input('guidance', sql.NVarChar(1000), guidance)
        .input('owner', sql.UniqueIdentifier, randomUUID())
        .query(`INSERT dbo.settings (scope, [key], value) VALUES
          (N'global', N'identity.description', @soul), (N'global', N'profile.about_me', @aboutMe);
          INSERT dbo.proactive_settings (owner_object_id, sources_json, news_feeds_json, guidance)
          VALUES (@owner, N'{}', N'[]', @guidance);`);

      await applyFile('0119_profile_history.sql');
      await applyFile('0121_proactive_guidance_profile.sql');
      const readHistory = () => transaction.request().query('SELECT field, revision, content FROM dbo.profile_history ORDER BY field, revision');
      expect((await readHistory()).recordset).toEqual([
        { field: 'about_me', revision: 1, content: aboutMe },
        { field: 'soul', revision: 1, content: soul },
      ]);

      await transaction.request().query(`UPDATE dbo.settings SET value=N'""'
        WHERE scope=N'global' AND [key]=N'profile.about_me';`);
      await applyFile('0121_proactive_guidance_profile.sql');
      expect((await readHistory()).recordset).toEqual([
        { field: 'about_me', revision: 1, content: aboutMe },
        { field: 'about_me', revision: 2, content: guidance },
        { field: 'soul', revision: 1, content: soul },
      ]);
      const saved = await transaction.request().query<{ value: string }>(`SELECT value FROM dbo.settings
        WHERE scope=N'global' AND [key]=N'profile.about_me';`);
      expect(JSON.parse(saved.recordset[0]!.value)).toBe(guidance);

      await applyFile('0129_retire_proactive_guidance.sql');
      const readColumn = () => transaction.request().query("SELECT COL_LENGTH('dbo.proactive_settings','guidance') AS bytes");
      expect((await readColumn()).recordset[0]?.bytes).toBeNull();
      await transaction.request().input('edited', sql.NVarChar(sql.MAX), JSON.stringify(aboutMe))
        .query("UPDATE dbo.settings SET value=@edited WHERE scope=N'global' AND [key]=N'profile.about_me';");
      await applyFile('down/0129_retire_proactive_guidance.sql');
      expect((await readColumn()).recordset[0]?.bytes).toBe(2000);
      const restored = await transaction.request().query(`SELECT guidance FROM dbo.proactive_settings;
        SELECT value FROM dbo.settings WHERE scope=N'global' AND [key]=N'profile.about_me';`);
      expect(restored.recordsets[0]).toEqual([{ guidance }]);
      expect(restored.recordsets[1]).toEqual([{ value: JSON.stringify(aboutMe) }]);
    } finally {
      await transaction.rollback();
    }
  });

  it('saves, reloads, pauses and removes X settings through the owner API using the production SQL constraints', async () => {
    const migrations = new URL('../../../../db/migrations/', import.meta.url);
    const core = '0001_core_tables.sql';
    const xReads = '0113_x_watch_reads.sql';
    const batchFile = async (name: string) => pool.request().batch(await readFile(new URL(name, migrations), 'utf8'));
    await batchFile(core);
    await batchFile(xReads);
    const config = loadConfig({});
    const app = buildApp(config, createLogger({ logLevel: 'fatal' }), {
      auth: async () => ({ objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Owner' }),
      settingsStore: createSettingsStore(pool),
    });
    const headers = { authorization: 'Bearer a.b.c' };
    const get = async (): Promise<XWatch[]> => {
      const response = await app.inject({ method: 'GET', url: '/settings', headers });
      expect(response.statusCode).toBe(200);
      return response.json().settings.xWatchlist.watches;
    };
    const save = async (watches: XWatch[], expectedXWatches: XWatch[]) => (await app.inject({
      method: 'PATCH', url: '/settings', headers, payload: { settings: { xWatchlist: { watches } }, expectedXWatches },
    })).statusCode;
    try {
      expect(await get()).toEqual([defaultTiboResetWatch]);
      const watches = Array.from({ length: 50 }, (_, index) => ({
        ...defaultTiboResetWatch, id: 'watch-' + index, interest: 'Codex ' + 'pricing '.repeat(28) + 'launch day',
      }));
      expect(await save(watches, [defaultTiboResetWatch])).toBe(200);
      expect(await get()).toEqual(watches);
      const row = await pool.request().query('SELECT [key], CONVERT(int,DATALENGTH(value)) AS bytes FROM dbo.settings');
      expect(row.recordset).toHaveLength(1);
      expect(row.recordset[0].key).toBe('x_watchlist.watches');
      expect(row.recordset[0].bytes).toBeGreaterThan(8000);
      expect(await save([], [defaultTiboResetWatch])).toBe(409);
      const paused = watches.map((watch, i) => i === 0 ? { ...watch, enabled: false } : watch);
      expect(await save(paused, watches)).toBe(200);
      expect(await get()).toEqual(paused);
      expect(await save([], paused)).toBe(200);
      expect(await get()).toEqual([]);
    } finally {
      await app.close();
      await batchFile('down/' + xReads);
      await batchFile('down/' + core);
    }
  });

  it('stores iCloud write claims under the real binary settings key constraint', async () => {
    const migrations = new URL('../../../../db/migrations/', import.meta.url);
    const core = '0001_core_tables.sql';
    await pool.request().batch(await readFile(new URL(core, migrations), 'utf8'));
    try {
      const store = createSettingsStore(pool);
      const calendar = 'icloud:AbCdEF12_-3456Gh';
      const key = 'icloud.writes.' + createHash('sha256').update(calendar).digest('hex');
      await expect(store.compareAndWriteInternal!('icloud.writes.' + calendar, undefined, '[]'))
        .rejects.toMatchObject({ number: 547 });
      await withWriteClaim(store, calendar, 'swim', { slot: 'later', request: 'edit' }, () => new Date(), async guard => {
        await guard.reserve();
        await guard.verify();
        expect(JSON.parse((await store.readInternal!(key))!)).toMatchObject([{ pending: true }]);
        await expect(withWriteClaim(createSettingsStore(pool), calendar, 'swim', undefined, () => new Date(),
          async () => { throw Error('Overlapping write reached CalDAV'); })).rejects.toMatchObject({ status: 409 });
      });
      expect(await store.readInternal!(key)).toBe('[]');
    } finally {
      await pool.request().batch(await readFile(new URL('down/' + core, migrations), 'utf8'));
    }
  });

  it('commits only one of two competing shared X post cap saves, keeps zero, and treats an absent row as the default', async () => {
    const migrations = new URL('../../../../db/migrations/', import.meta.url);
    const core = '0001_core_tables.sql';
    await pool.request().batch(await readFile(new URL(core, migrations), 'utf8'));
    try {
      const store = createSettingsStore(pool);
      const stored = async () => (await pool.request().query<{ value: string }>(
        `SELECT value FROM dbo.settings WHERE scope=N'global' AND [key]=N'global.x_daily_post_cap'`)).recordset[0]?.value;
      expect(await stored()).toBeUndefined();
      const results = await Promise.all([compareAndWriteXDailyPostCap(store, 100, 0), compareAndWriteXDailyPostCap(store, 100, 60)]);
      expect(results.filter(result => result.ok)).toEqual([{ ok: true, changed: true }]);
      const winner = Number(await stored());
      expect([0, 60]).toContain(winner);
      expect(results.find(result => !result.ok)).toEqual({ ok: false, current: winner });
      // A legacy plain write still overwrites without a compare.
      await store.write({ global: { xDailyPostCap: 0 } });
      expect(await stored()).toBe('0');
      expect(await compareAndWriteXDailyPostCap(store, 0, 0)).toEqual({ ok: true, changed: false });
      expect(await compareAndWriteXDailyPostCap(store, 100, 5)).toEqual({ ok: false, current: 0 });
      expect(await compareAndWriteXDailyPostCap(store, 0, 7)).toEqual({ ok: true, changed: true });
      expect(await stored()).toBe('7');
    } finally {
      await pool.request().batch(await readFile(new URL('down/' + core, migrations), 'utf8'));
    }
  });

  it('commits Calendar admission and release atomically across SQL workers', async () => {
    const migrations = new URL('../../../../db/migrations/', import.meta.url);
    const core = '0001_core_tables.sql';
    await pool.request().batch(await readFile(new URL(core, migrations), 'utf8'));
    try {
      const store = createSettingsStore(pool);
      const ledger = () => googleWriteLedger(createSettingsStore(pool));
      const writes = ['2026-12-01T10:00Z', '2026-12-01T11:00Z'].map(time => ({
        messageId: 'fixture-only', effect: 'event:' + time, content: time, turn: {}, subject: 'fixture',
      }));
      const signal = AbortSignal.timeout(30_000);
      let posts = 0;
      const post = async () => ({ status: 'completed', eventId: String(++posts) });
      const first = ledger();
      const claim = await first.beginBatch(writes);
      // The registry sorts before the event. Force the second merge to fail after
      // the first one ran, then simulate process death without calling finish.
      await pool.request().batch("ALTER TABLE dbo.settings ADD CONSTRAINT CK_test_rollback CHECK ([key] NOT LIKE 'google.write.%');");
      await expect(first.once({ ...writes[0]!, batchToken: claim.token! }, post, signal)).rejects.toThrow(GoogleWriteNotRecorded);
      await pool.request().batch('ALTER TABLE dbo.settings DROP CONSTRAINT CK_test_rollback;');
      const registry = 'google.targets.' + createHash('sha256').update('fixture-only').digest('hex');
      expect(JSON.parse((await store.readInternal!(registry))!)).toMatchObject([{ token: claim.token, preflight: expect.any(String) }]);
      expect(posts).toBe(0);

      const rejected = ledger();
      const second = await rejected.beginBatch(writes);
      await expect(rejected.once({ ...writes[0]!, batchToken: second.token! }, async () => {
        posts++;
        throw new GoogleApiError('throttled', 429);
      }, signal)).rejects.toMatchObject({ kind: 'throttled' });
      await second.finish!([{ status: 'failed' }, { status: 'not_attempted' }]);
      expect(await store.readInternal!(registry)).toBe('[]');

      const winner = ledger();
      const third = await winner.beginBatch(writes);
      const contender = ledger();
      const [created, blocked] = await Promise.all([
        winner.once({ ...writes[0]!, batchToken: third.token! }, post, signal),
        contender.once(writes[1]!, post, signal),
      ]);
      expect(created.kind).toBe('written');
      expect(blocked.kind).toBe('conflict');
      expect(JSON.parse((await store.readInternal!(registry))!)[0]).not.toHaveProperty('preflight');
      expect((await ledger().beginBatch(writes)).replay).toBeDefined();
      await winner.once({ ...writes[1]!, batchToken: third.token! }, post, signal);
      await third.finish!([{ status: 'completed' }, { status: 'completed' }]);
      expect((await ledger().beginBatch(writes)).replay).toEqual(['completed', 'completed']);
      expect(posts).toBe(3); // One refusal followed by two confirmed bookings.
    } finally {
      await pool.request().batch(await readFile(new URL('down/' + core, migrations), 'utf8'));
    }
  });

  it('recovers a rolled-back Google claim release and a rolled-back batch settlement without another POST', async () => {
    const migrations = new URL('../../../../db/migrations/', import.meta.url);
    const core = '0001_core_tables.sql';
    await pool.request().batch(await readFile(new URL(core, migrations), 'utf8'));
    try {
      const store = createSettingsStore(pool);
      const writes = ['first', 'second'].map(content => ({
        messageId: 'cleanup-fixture', effect: 'event:' + content, content, turn: {}, subject: content,
      }));
      const signal = AbortSignal.timeout(60_000);
      const rolledBack: string[] = [];
      const first = googleWriteLedger({ ...store, async compareAndWriteInternal(key, expected, value, guards) {
        try {
          return await store.compareAndWriteInternal!(key, expected, value, guards);
        } catch (error) {
          // Remove just the injected failure after the real transaction rolls back.
          const release = key.startsWith('google.write.') && value === '[]';
          const settlement = key.startsWith('google.batch.') && value === '[]';
          if (!release && !settlement) throw error;
          rolledBack.push(release ? 'release' : 'settlement');
          await pool.request().batch(release
            ? 'ALTER TABLE dbo.settings DROP CONSTRAINT CK_test_release;'
            : 'ALTER TABLE dbo.settings DROP CONSTRAINT CK_test_settlement;');
          throw error;
        }
      } });
      const claim = await first.beginBatch(writes);
      await pool.request().batch(`
        ALTER TABLE dbo.settings ADD CONSTRAINT CK_test_release CHECK ([key] NOT LIKE 'google.write.%' OR value <> '[]');
        ALTER TABLE dbo.settings ADD CONSTRAINT CK_test_settlement CHECK ([key] NOT LIKE 'google.targets.%' OR value <> '[]');`);
      let posts = 0;
      await expect(first.once({ ...writes[0]!, batchToken: claim.token! }, async () => {
        posts++;
        throw new GoogleApiError('throttled', 429);
      }, signal)).rejects.toMatchObject({ kind: 'throttled' });
      await claim.finish!([{ status: 'failed' }, { status: 'not_attempted' }]);
      expect(rolledBack).toEqual(['release', 'settlement']);
      expect(posts).toBe(1);
      const second = googleWriteLedger(createSettingsStore(pool));
      const retry = await second.beginBatch(writes);
      expect(retry.token).toBeDefined();
      for (const write of writes) {
        const result = await second.once({ ...write, batchToken: retry.token! },
          async () => ({ status: 'completed', eventId: String(++posts) }), signal);
        expect(result.kind).toBe('written');
      }
      await retry.finish!([{ status: 'completed' }, { status: 'completed' }]);
      expect((await googleWriteLedger(createSettingsStore(pool)).beginBatch(writes)).replay).toEqual(['completed', 'completed']);
      expect(posts).toBe(3);

      // Lose the release reply only after another worker has claimed the same mail.
      // That worker loses Google's reply. Its pending claim must survive cleanup.
      const mail = { ...writes[0]!, effect: 'mail:fixture' };
      let sends = 0;
      const send = async () => { sends++; throw new GoogleApiError('uncertain'); };
      const stale = googleWriteLedger({ ...store, async compareAndWriteInternal(key, expected, value, guards) {
        const result = await store.compareAndWriteInternal!(key, expected, value, guards);
        if (result.ok && value === '[]' && sends === 0) {
          await expect(googleWriteLedger(createSettingsStore(pool)).once(mail, send, signal)).rejects.toMatchObject({ kind: 'uncertain' });
          throw new Error('lost release acknowledgement');
        }
        return result;
      } });
      await expect(stale.once(mail, async () => { throw new GoogleApiError('throttled', 429); }, signal))
        .rejects.toMatchObject({ kind: 'throttled' });
      expect(await googleWriteLedger(createSettingsStore(pool)).once(mail, send, signal)).toEqual({ kind: 'earlier' });
      expect(sends).toBe(1);
    } finally {
      await pool.request().batch(await readFile(new URL('down/' + core, migrations), 'utf8'));
    }
  });

  it('writes a guarded setting only while every guard still holds, also against a change committing meanwhile', async () => {
    const migrations = new URL('../../../../db/migrations/', import.meta.url);
    const core = '0001_core_tables.sql';
    await pool.request().batch(await readFile(new URL(core, migrations), 'utf8'));
    try {
      const store = createSettingsStore(pool);
      const route = { key: 'pi.brain_route.v1', expected: '{"route":"direct","epoch":1}' };
      const model = 'pi.background_model.v1';
      const [first, late] = ['{"model":"first"}', '{"model":"late"}'];
      await store.writeInternal!(route.key, route.expected);
      expect(await store.compareAndWriteInternal!(model, undefined, first, [route])).toEqual({ ok: true });
      // A route switch still committing when the write starts must be seen by the write.
      const switching = new sql.Transaction(pool);
      await switching.begin();
      await switching.request().input('key', sql.NVarChar(128), route.key)
        .query(`UPDATE dbo.settings SET value=N'{"route":"direct","epoch":2}' WHERE scope=N'global' AND [key]=@key;`);
      const write = store.compareAndWriteInternal!(model, first, late, [route]);
      await new Promise((resolve) => setTimeout(resolve, 250));
      await switching.commit();
      expect(await write).toEqual({ ok: false, current: first });
      expect(await store.readInternal!(model)).toBe(first);
    } finally {
      await pool.request().batch(await readFile(new URL('down/' + core, migrations), 'utf8'));
    }
  });

  const readMigration = (path: string) => readFile(new URL('../../../../db/migrations/' + path, import.meta.url), 'utf8');
  const runMigrations = [
    '0054_proactive_push.sql',
    '0055_proactive_foundation.sql',
    '0145_proactive_schedule.sql',
    '0169_pi_run_review.sql',
  ];

  it('fails only an expired proactive run lease at startup and fences out the old holder', async () => {
    for (const file of runMigrations) await pool.request().batch(await readMigration(file));
    try {
      const owner = randomUUID();
      const at = new Date('2026-11-15T07:00:00.000Z');
      const after = (minutes: number) => new Date(at.getTime() + minutes * 60_000);
      const serving = createProactiveStore(pool, owner).runs;
      const starting = createProactiveStore(pool, owner).runs;
      const claim = await serving.claim({ trigger: 'scheduled', slot: '2026-11-15#morn', now: at });
      // A starting revision must leave the lease the serving revision still holds.
      expect(await starting.markInterruptedOnStartup(after(1))).toBe(0);
      expect(await serving.heartbeat(claim!.run.id, claim!.generation, after(1))).toBe(true);
      // An expired lease stays expired: its holder cannot revive it.
      expect(await serving.heartbeat(claim!.run.id, claim!.generation, after(11))).toBe(false);
      expect(await starting.markInterruptedOnStartup(after(12))).toBe(1);
      expect(await serving.heartbeat(claim!.run.id, claim!.generation, after(12))).toBe(false);
      expect(await serving.finish(claim!.run.id, claim!.generation, 'done', null, 0, after(12))).toBe(false);
    } finally {
      // 0145 cannot be rolled back while a run has one of its slot names.
      await pool.request().batch('DELETE dbo.proactive_runs;');
      for (const file of [...runMigrations].reverse()) await pool.request().batch(await readMigration('down/' + file));
    }
  });

  it('finishes a run past its lease as lost, and frees a reclaimed one only for the holder that did nothing', async () => {
    for (const file of runMigrations) await pool.request().batch(await readMigration(file));
    try {
      const at = new Date('2026-11-17T06:00:00.000Z');
      const after = (minutes: number) => new Date(at.getTime() + minutes * 60_000);
      const runs = createProactiveStore(pool, randomUUID()).runs;
      const input = { trigger: 'scheduled' as const, slot: '2026-11-17T07:00', now: at, preparing: true };
      const preparing = (await runs.claim(input))!;
      await runs.markInterruptedOnStartup(after(11));
      const slow = (await runs.claim({ ...input, now: after(11) }))!;
      expect(slow.run.id).toBe(preparing.run.id);
      expect(await runs.beginWake(preparing.run.id, preparing.generation, after(11))).toBe(false);
      expect(await runs.finish(preparing.run.id, preparing.generation, 'skipped', 'route_blocked', 0, after(11), true)).toBe(false);
      expect(await runs.beginWake(slow.run.id, slow.generation, after(11))).toBe(true);
      expect(await runs.finish(slow.run.id, slow.generation, 'done', null, 0, after(22))).toBe(false);
      expect(await runs.latest()).toMatchObject({ id: slow.run.id, status: 'failed', reason: 'claim_lost' });

      const lost = (await runs.claim({ trigger: 'scheduled', slot: '2026-11-17T18:00', now: after(11) }))!;
      expect(await runs.markInterruptedOnStartup(after(21))).toBe(1);
      const release = (freeReclaimed?: boolean) =>
        runs.finish(lost.run.id, lost.generation, 'skipped', 'route_blocked', 0, after(22), freeReclaimed);
      expect(await release()).toBe(false);
      expect(await release(true)).toBe(true);
      expect(await runs.claim({ trigger: 'catchup', slot: '2026-11-17T18:00', now: after(23) }))
        .toMatchObject({ run: { id: lost.run.id, status: 'running' } });
      expect(await release(true)).toBe(false);
    } finally {
      await pool.request().batch('DELETE dbo.proactive_runs;');
      for (const file of [...runMigrations].reverse()) await pool.request().batch(await readMigration('down/' + file));
    }
  });

  it('reopens a released proactive slot on its one row, fences the old holder and counts no released manual run', async () => {
    for (const file of runMigrations) await pool.request().batch(await readMigration(file));
    try {
      const owner = randomUUID();
      const at = new Date('2026-11-16T17:00:00.000Z');
      const after = (minutes: number) => new Date(at.getTime() + minutes * 60_000);
      const runs = createProactiveStore(pool, owner).runs;
      const first = (await runs.claim({ trigger: 'scheduled', slot: '2026-11-16T18:00', now: at }))!;
      expect(await runs.finish(first.run.id, first.generation, 'skipped', 'route_blocked', 0, after(1))).toBe(true);
      const claims = await Promise.all([runs, createProactiveStore(pool, owner).runs]
        .map((store) => store.claim({ trigger: 'catchup', slot: '2026-11-16T18:00', now: after(2) })));
      const reopened = claims.filter((claim) => claim !== null);
      expect(reopened).toEqual([{ generation: first.generation + 1,
        run: expect.objectContaining({ id: first.run.id, status: 'running', trigger: 'catchup', reason: null, finishedAt: null }) }]);
      expect(await runs.finish(first.run.id, first.generation, 'failed', 'internal_error', 0, after(3))).toBe(false);
      expect(await runs.finish(first.run.id, reopened[0]!.generation, 'done', null, 0, after(3))).toBe(true);
      expect(await runs.claim({ trigger: 'catchup', slot: '2026-11-16T18:00', now: after(4) })).toBeNull();
      expect(await runs.list(10)).toHaveLength(1);

      const manual = (await runs.claim({ trigger: 'manual', slot: null, now: after(5) }))!;
      expect(await runs.finish(manual.run.id, manual.generation, 'skipped', 'route_blocked', 0, after(5))).toBe(true);
      expect(await runs.countManualSince(at)).toBe(0);
      // Inside the five-minute limit, so only the released run lets this one through.
      expect(await runs.claim({ trigger: 'manual', slot: null, now: after(6) })).not.toBeNull();
      expect(await runs.countManualSince(at)).toBe(1);
    } finally {
      await pool.request().batch('DELETE dbo.proactive_runs;');
      for (const file of [...runMigrations].reverse()) await pool.request().batch(await readMigration('down/' + file));
    }
  });

  it('counts an X post once per UTC day and shares estimated cost across overlapping watches', async () => {
    const migrationPath = new URL('../../../../db/migrations/0113_x_watch_reads.sql', import.meta.url);
    await pool.request().batch(await readFile(migrationPath, 'utf8'));
    const store = createSettingsStore(pool);
    const events = createXPostStore(pool);
    const notice = { id: '123', title: 'An X announcement', createdAt: '2026-12-01T00:00:00Z', push: true, reset: false };
    const at = new Date('2026-12-01T00:00:00Z');
    await Promise.all([events.receive('123', ['alpha', 'beta'], at, notice), events.receive('123', ['alpha', 'beta'], at, notice)]);
    await events.receive('124', ['alpha'], at, null);
    await events.receive('123', ['alpha'], new Date('2026-11-30T23:59:59Z'), null);
    const pending = await createXPostStore(pool).next();
    expect(pending).toMatchObject({ day: '2026-12-01', waitMs: 0, notice: { id: '123', title: 'An X announcement', push: true } });
    await events.defer(pending!);
    expect((await events.next())!.waitMs).toBeGreaterThan(0);
    await events.receive('124', ['alpha'], at, { ...notice, id: '124', push: false });
    const newer = (await events.next())!;
    expect(newer).toMatchObject({ waitMs: 0, notice: { id: '124', push: false } });
    await events.acknowledge(newer);
    await events.acknowledge(pending!);
    await events.receive('123', ['alpha', 'beta'], at, notice);
    expect(await events.next()).toBeNull();
    expect((await pool.request().query('SELECT COUNT(*) AS n FROM dbo.x_watch_reads WHERE pending_notice IS NOT NULL')).recordset[0].n).toBe(0);
    await events.recordResearchReads(['123', '125', '125'], at);
    await events.recordResearchReads(['125'], at);
    expect(await events.next()).toBeNull();
    expect([await events.readsOnDay('2026-12-01'), await events.readsOnDay('2026-11-30')]).toEqual([3, 1]);
    await events.receive('125', ['alpha'], at, { ...notice, id: '125', watchIds: ['alpha'] });
    const researchedMatch = await events.next();
    expect(researchedMatch?.notice).toMatchObject({ id: '125', watchIds: ['alpha'] });
    await events.acknowledge(researchedMatch!);
    const candidate = { ...notice, id: '126', title: 'X post candidate', push: true, reset: false,
      watchIds: ['alpha'], semanticReviewCandidate: true, text: 'raw provider text must not persist' };
    await events.receive('126', ['alpha'], at, candidate);
    const stored = await pool.request().input('day', sql.Char(10), at.toISOString().slice(0, 10))
      .input('post', sql.VarChar(20), '126')
      .query<{ pending_notice: string }>('SELECT pending_notice FROM dbo.x_watch_reads WHERE utc_day=CONVERT(date,@day,23) AND post_id=@post');
    expect(stored.recordset).toHaveLength(1);
    expect(stored.recordset[0]!.pending_notice).not.toContain('raw provider text');
    expect(JSON.parse(stored.recordset[0]!.pending_notice)).toEqual({
      title: 'X post candidate', createdAt: notice.createdAt, push: true, watchIds: ['alpha'], reset: false,
      semanticReviewCandidate: true,
    });
    const afterRestart = await createXPostStore(pool).next();
    expect(afterRestart).toMatchObject({ notice: {
      id: '126', semanticReviewCandidate: true, watchIds: ['alpha'], push: true,
    } });
    expect(JSON.stringify(afterRestart)).not.toContain('raw provider text');
    await events.acknowledge(afterRestart!);
    expect(await store.readXUsage!('2026-12')).toEqual([
      { id: 'alpha', postReads: 3, estimatedUsd: 0.0125 },
      { id: 'beta', postReads: 1, estimatedUsd: 0.0025 },
      { id: 'research:recent', postReads: 1, estimatedUsd: 0.005 },
    ]);
    // A verified reset under a lower priority keeps its fact for PI without requesting a direct alert.
    const reset = { ...notice, id: '127', title: 'Codex reset update', resetFact: 'Codex reset update',
      watchIds: ['alpha'], priority: 'high' as const, watchRevision: 'a'.repeat(64) };
    await events.receive(reset.id, reset.watchIds, at, reset);
    const restarted = await createXPostStore(pool).next();
    expect(restarted?.notice).toMatchObject(reset);
    await events.acknowledge(restarted!);
  });
  it('serializes concurrent backend replicas and applies the same migration exactly once', async () => {
    const other = new sql.ConnectionPool({ ...configuration, database });
    try {
      await other.connect();
      const results = await Promise.all([applyMigrations(pool, [first]), applyMigrations(other, [first])]);
      expect(results.flat()).toEqual([first.name]);
      const rows = await pool.request().query('SELECT id, value FROM dbo.migration_fixture');
      expect(rows.recordset).toEqual([{ id: 1, value: 'original' }]);
      expect((await pool.request().query('SELECT name FROM dbo.schema_migrations')).recordset).toEqual([{ name: first.name }]);
    } finally { await other.close(); }
  });

  it('migrates existing vault summaries and lists notes with no search chunks', async () => {
    const migrationFiles = ['0021_vault_memory_index.sql', '0027_vault_knowledge_graph.sql', '0103_vault_note_metadata.sql'];
    const [chunks, links, notes] = await Promise.all(migrationFiles.map((name) =>
      readFile(new URL(`../../../../db/migrations/${name}`, import.meta.url), 'utf8')));
    await pool.request().batch(chunks!);
    await pool.request().batch(links!);
    const legacyPath = 'Work/Events/old-name.md';
    const titleOnlyPath = 'Personal/Test 2.md';
    const sha = 'a'.repeat(40);
    const signal = AbortSignal.timeout(10_000);
    try {
      // Apply the vault columns from 0028 and 0031 without the unrelated memory and job tables.
      await pool.request().batch(`ALTER TABLE dbo.vault_chunks ADD embedding_model nvarchar(128) NULL;
        IF TYPE_ID(N'vector') IS NULL
          ALTER TABLE dbo.vault_chunks ADD embedding_json nvarchar(max) NULL;`);
      await pool.request()
        .input('hash', sql.Binary(32), createHash('sha256').update(legacyPath).digest())
        .input('path', sql.NVarChar(180), legacyPath)
        .input('sha', sql.Char(40), sha)
        .query(`INSERT INTO dbo.vault_chunks (path_hash, path, blob_sha, chunk_index, heading, content)
          VALUES (@hash, @path, @sha, 0, N'Wrong section', N'Original searchable content')`);
      await pool.request().batch(notes!);
      const store = createVaultIndexStore(pool);
      await store.initialize();
      const previous = (await store.graphFiles(signal))[0]!;
      expect(await store.files(null, signal)).toMatchObject([{
        path: legacyPath, titleMissing: true, blobSha: sha, updatedAt: previous.updatedAt,
      }]);
      expect(previous.blobSha).toBe(sha);
      await store.backfillFileTitle(legacyPath, 'b'.repeat(40), 'Wrong blob', signal);
      expect(await store.graphFiles(signal)).toEqual([previous]);
      await store.backfillFileTitle(legacyPath, sha, 'Edited > title', signal);
      expect(await store.graphFiles(signal, [legacyPath])).toEqual([{ ...previous, title: 'Edited > title' }]);
      expect(await store.files(null, signal)).toMatchObject([{ path: legacyPath, titleMissing: false }]);

      await store.replaceFile(titleOnlyPath, sha, 'Test 2', [], [], signal);
      expect(await store.embeddedSections(titleOnlyPath, sha, null, signal)).toEqual([]);
      expect(await store.graphFiles(signal, [titleOnlyPath, 'Missing.md'])).toMatchObject([{ path: titleOnlyPath, title: 'Test 2' }]);
      expect(await store.summary(null, signal)).toMatchObject({ notes: 2, chunks: 1 });
      expect(await store.searchByTerms(['Original'], 5, signal)).toMatchObject([{ path: legacyPath }]);
      await store.deleteFiles([titleOnlyPath], signal);
      await store.replaceFile(titleOnlyPath, sha, 'Removed note', [], [], signal, { expectedBlobSha: sha });
      expect(await store.graphFiles(signal, [titleOnlyPath])).toEqual([]);
      expect(await store.summary(null, signal)).toMatchObject({ notes: 1, chunks: 1 });

      const embeddingModel = 'fixture-model';
      const repaired = [{
        index: 0, heading: '', content: 'Repaired chunks',
        embedding: Array<number>(MEMORY_EMBEDDING_DIMENSIONS).fill(0.25), embeddingModel,
      }];
      expect(await store.files(embeddingModel, signal)).toMatchObject([{ path: legacyPath, embeddingMissing: true }]);
      await store.replaceFile(legacyPath, sha, 'Edited > title', repaired, [], signal, { expectedBlobSha: sha });
      expect(await store.graphFiles(signal, [legacyPath])).toEqual([{ ...previous, title: 'Edited > title' }]);
      expect(await store.files(embeddingModel, signal)).toMatchObject([{ path: legacyPath, embeddingMissing: false }]);
      expect(await store.embeddedSections(legacyPath, sha, embeddingModel, signal)).toEqual(repaired);
      expect(await store.embeddedSections(legacyPath, sha, null, signal)).toEqual(repaired);
      expect(await store.embeddedSections(titleOnlyPath, sha, null, signal)).toBeUndefined();
      expect(await store.embeddedSections(legacyPath, sha, embeddingModel.toUpperCase(), signal)).toEqual([]);
      expect(await store.files(embeddingModel.toUpperCase(), signal)).toMatchObject([{ embeddingMissing: true }]);
      expect(await store.searchByTerms(['Repaired'], 5, signal)).toMatchObject([{ path: legacyPath }]);
      const newSha = 'b'.repeat(40);
      const newer = [{ ...repaired[0]!, content: 'Newer version' }];
      await store.replaceFile(legacyPath, newSha, 'Newer title', newer, [], signal, { expectedBlobSha: sha });
      await store.replaceFile(legacyPath, sha, 'Old title', repaired, [], signal, { expectedBlobSha: sha });
      await store.replaceFile(legacyPath, 'c'.repeat(40), 'Stale sync', repaired, [], signal, { expectedBlobSha: sha });
      expect(await store.embeddedSections(legacyPath, sha, embeddingModel, signal)).toBeUndefined();
      expect(await store.embeddedSections(legacyPath, newSha, embeddingModel, signal)).toEqual(newer);
      expect(await store.graphFiles(signal, [legacyPath])).toMatchObject([{ path: legacyPath, title: 'Newer title', blobSha: newSha }]);
      expect(await store.searchByTerms(['Newer'], 5, signal)).toMatchObject([{ path: legacyPath }]);

      const p0Chunks = Array.from({ length: 85 }, (_, index) => ({
        ...repaired[0]!, index, heading: `Section ${index}`, content: `Priority ${index}`,
      }));
      await store.replaceFile('p0.md', sha, 'p0', p0Chunks, [], signal);
      const firstPath = await store.searchByPath!('p0.md', 40, signal);
      expect(firstPath.map(({ heading }) => heading)).toEqual(p0Chunks.slice(0, 40).map(({ heading }) => heading));
      expect((await store.searchByPath!('p0.md', 40, signal, 80)).map(({ heading }) => heading))
        .toEqual(p0Chunks.slice(80).map(({ heading }) => heading));
      await expect(store.searchByPath!('p0.md', 41, signal)).rejects.toThrow(RangeError);
      expect((await readVaultPathHits(store, 'p0.md', signal)).map(({ heading }) => heading))
        .toEqual(p0Chunks.map(({ heading }) => heading));

      const linkSource = 'Work/Links.md';
      await store.replaceFile(linkSource, sha, 'Links', [], ['Work/Beta/a.md', 'Work/Betamax/a.md', 'Work/Beta/b.md'], signal);
      await store.renameLinkTargets!([{ from: 'Work/Beta/a.md', to: 'Work/Gamma/a.md' }, { from: 'Work/Beta/b.md', to: 'Work/Gamma/b.md' }], signal);
      const linkRows = await pool.request().query<{ target_path: string }>('SELECT target_path FROM dbo.vault_links ORDER BY target_path');
      expect(linkRows.recordset.map((row) => row.target_path)).toEqual(['Work/Betamax/a.md', 'Work/Gamma/a.md', 'Work/Gamma/b.md']);
      // Tags read the indexed text in chunk order.
      expect((await store.noteTexts!([legacyPath, 'Missing.md'], signal)).every(({ path }) => path === legacyPath)).toBe(true);
      expect((await store.noteTexts!([legacyPath], signal)).length).toBeGreaterThan(0);
    } finally {
      await pool.request().batch('DROP TABLE IF EXISTS dbo.vault_notes, dbo.vault_links, dbo.vault_chunks;');
    }
  });

  it('stores Settings corrections and deletion audits as Settings actions, never as the capture message', async () => {
    const core = await readFile(new URL('../../../../db/migrations/0001_core_tables.sql', import.meta.url), 'utf8');
    const memory = await readFile(new URL('../../../../db/migrations/0016_long_term_memory.sql', import.meta.url), 'utf8');
    const provenance = await readFile(new URL('../../../../db/migrations/0091_memory_action_provenance.sql', import.meta.url), 'utf8');
    const quarantine = await readFile(new URL('../../../../db/migrations/0092_memory_embedding_quarantine.sql', import.meta.url), 'utf8');
    const coreDown = await readFile(new URL('../../../../db/migrations/down/0001_core_tables.sql', import.meta.url), 'utf8');
    const memoryDown = await readFile(new URL('../../../../db/migrations/down/0016_long_term_memory.sql', import.meta.url), 'utf8');
    const provenanceDown = await readFile(new URL('../../../../db/migrations/down/0091_memory_action_provenance.sql', import.meta.url), 'utf8');
    const quarantineDown = await readFile(new URL('../../../../db/migrations/down/0092_memory_embedding_quarantine.sql', import.meta.url), 'utf8');
    await pool.request().batch(core);
    await pool.request().batch(memory);
    await pool.request().batch('ALTER TABLE dbo.memories ADD embedding_model nvarchar(128) NULL;');
    await pool.request().batch(provenance);
    await pool.request().batch(quarantine);
    let stage = 'schema verification';
    try {
      const columns = await pool.request().query<{
        quarantinedAt: number | null;
        quarantineReason: number | null;
      }>(`SELECT COL_LENGTH(N'dbo.memories', N'embedding_quarantined_at') AS quarantinedAt,
        COL_LENGTH(N'dbo.memories', N'embedding_quarantine_reason') AS quarantineReason;`);
      expect(columns.recordset[0]).toMatchObject({
        quarantinedAt: expect.any(Number),
        quarantineReason: expect.any(Number),
      });
      const session = await pool.request().query<{ id: string }>(
        "INSERT dbo.jarvis_sessions (channel, language) OUTPUT CONVERT(varchar(20), inserted.id) AS id VALUES (N'chat', N'en');",
      );
      const message = await pool.request()
        .input('sessionId', sql.BigInt, BigInt(session.recordset[0]!.id))
        .query<{ id: string }>(`INSERT dbo.messages (jarvis_session_id, role, text)
          OUTPUT CONVERT(varchar(20), inserted.id) AS id
          VALUES (@sessionId, N'dan', N'Remember that I prefer afternoons.');`);
      const messageId = message.recordset[0]!.id;
      const store = createMemoryStore(pool);
      stage = 'initialization';
      await store.initialize();
      stage = 'save';
      const saved = await store.save({
        category: 'preference',
        key: 'appointments.time',
        content: 'Prefers afternoon appointments.',
        source: { kind: 'conversation', messageId },
        embedding: null,
        embeddingModel: null,
      }, AbortSignal.timeout(10_000));
      const settingsRequestId = randomUUID();
      const ownerObjectId = randomUUID();
      stage = 'correction';
      const corrected = await store.correct(saved.memory.id, {
        category: 'preference',
        key: 'appointments.time',
        content: 'Prefers morning appointments.',
        source: { kind: 'settings', requestId: settingsRequestId, ownerObjectId },
        embedding: null,
        embeddingModel: null,
      }, AbortSignal.timeout(10_000));
      expect(corrected.memory).toMatchObject({
        sourceMessageId: null,
        settingsAction: { requestId: settingsRequestId, ownerObjectId },
        sourceText: '',
      });
      const history = await store.history(saved.memory.id, 10, AbortSignal.timeout(10_000));
      expect(history).toHaveLength(2);
      expect(history[0]).toMatchObject({ settingsAction: { requestId: settingsRequestId }, sourceMessageId: null });
      expect(history[1]).toMatchObject({ sourceMessageId: messageId, settingsAction: null });

      await expect(store.quarantineEmbedding(
        saved.memory.id,
        corrected.memory.revision,
        'credential',
        AbortSignal.timeout(10_000),
      )).resolves.toBe(true);
      await expect(pool.request().batch(quarantineDown)).rejects.toThrow(/durable policy evidence/u);
      const safeCorrection = await store.correct(saved.memory.id, {
        category: 'preference',
        key: 'appointments.time',
        content: 'Prefers an approved morning appointment.',
        source: { kind: 'settings', requestId: randomUUID(), ownerObjectId },
        embedding: null,
        embeddingModel: null,
      }, AbortSignal.timeout(10_000));
      const quarantineState = await pool.request()
        .input('memoryId', sql.BigInt, BigInt(safeCorrection.memory.id))
        .query<{
          embedding_quarantined_at: Date | null;
          embedding_quarantine_reason: string | null;
        }>(`SELECT embedding_quarantined_at, embedding_quarantine_reason
          FROM dbo.memories WHERE id = @memoryId;`);
      expect(quarantineState.recordset).toEqual([{
        embedding_quarantined_at: null,
        embedding_quarantine_reason: null,
      }]);

      const deleteRequestId = randomUUID();
      stage = 'forget';
      await expect(store.forget(saved.memory.id, {
        kind: 'settings',
        requestId: deleteRequestId,
        ownerObjectId,
      }, AbortSignal.timeout(10_000))).resolves.toMatchObject({ key: 'appointments.time' });
      const audit = await pool.request().query<{
        source_kind: string;
        request_message_id: string | null;
        action_request_id: string | null;
        action_owner_id: string | null;
      }>(`SELECT source_kind, CONVERT(varchar(20), request_message_id) AS request_message_id,
          LOWER(CONVERT(char(36), action_request_id)) AS action_request_id,
          LOWER(CONVERT(char(36), action_owner_id)) AS action_owner_id
        FROM dbo.memory_deletions;`);
      expect(audit.recordset).toEqual([{
        source_kind: 'settings',
        request_message_id: null,
        action_request_id: deleteRequestId,
        action_owner_id: ownerObjectId,
      }]);
      stage = 'down guard';
      await expect(pool.request().batch(provenanceDown)).rejects.toThrow(/durable audit evidence/u);
      stage = 'cleanup';
    } catch (error) {
      throw new Error(`Memory provenance SQL gate failed during ${stage}`, { cause: error });
    } finally {
      await pool.request().query(`IF OBJECT_ID(N'dbo.memory_deletions', N'U') IS NOT NULL
          DELETE FROM dbo.memory_deletions;
        IF OBJECT_ID(N'dbo.memories', N'U') IS NOT NULL
          DELETE FROM dbo.memories;`);
      await pool.request().batch(quarantineDown);
      await pool.request().batch(provenanceDown);
      await pool.request().batch(memoryDown);
      await pool.request().batch(coreDown);
    }
  });

  describe('persistent Watch-only credentials', () => {
    it('stores hashes only and preserves rotation, revocation and expiry across database clients', async () => {
      const schema = await readFile(new URL('../../../../db/migrations/0079_watch_credentials.sql', import.meta.url), 'utf8');
      const down = await readFile(new URL('../../../../db/migrations/down/0079_watch_credentials.sql', import.meta.url), 'utf8');
      await pool.request().batch(schema);
      const other = new sql.ConnectionPool({ ...configuration, database });
      const owner = randomUUID();
      const first = new WatchCredentials(createWatchCredentialStore(pool), owner);
      try {
        await other.connect();
        const restarted = new WatchCredentials(createWatchCredentialStore(other), owner);
        const issued = await first.issue();
        expect(await restarted.verify(issued.credential)).toBe(true);
        const stored = await pool.request().query<{ credential_hash: Buffer; created_at: Date; expires_at: Date }>(
          'SELECT credential_hash, created_at, expires_at FROM dbo.watch_credentials');
        expect(stored.recordset[0]?.credential_hash).toEqual(createHash('sha256').update(issued.credential).digest());
        expect(stored.recordset[0]!.expires_at.getTime() - stored.recordset[0]!.created_at.getTime()).toBe(86_400_000);
        expect(await new WatchCredentials(createWatchCredentialStore(other), randomUUID()).verify(issued.credential)).toBe(false);
        const rotated = await restarted.issue();
        expect(await first.verify(issued.credential)).toBe(false);
        expect(await first.verify(rotated.credential)).toBe(true);
        await first.revoke();
        expect(await restarted.verify(rotated.credential)).toBe(false);
        const concurrent = await Promise.all([first.issue(), restarted.issue()]);
        const active = await Promise.all(concurrent.map(value => restarted.verify(value.credential)));
        expect(active.filter(Boolean)).toHaveLength(1);
        expect((await pool.request().query('SELECT * FROM dbo.watch_credentials')).recordset).toHaveLength(1);
        await expect(pool.request().query('UPDATE dbo.watch_credentials SET expires_at = DATEADD(hour, 25, created_at)')).rejects.toThrow();
        await pool.request().query(`DECLARE @now datetime2(7) = SYSUTCDATETIME();
          UPDATE dbo.watch_credentials SET created_at = DATEADD(day, -2, @now), expires_at = DATEADD(day, -1, @now);`);
        for (const value of concurrent) expect(await first.verify(value.credential)).toBe(false);
      } finally {
        await other.close();
        await pool.request().batch(down);
      }
      expect((await pool.request().query("SELECT OBJECT_ID(N'dbo.watch_credentials', N'U') AS id")).recordset).toEqual([{ id: null }]);
    });
  });
  describe('inbox index', () => {
    it('keeps reservations, nudges and thumbs per item, and enforces its constraints', async () => {
      const schema = await readFile(new URL('../../../../db/migrations/0081_inbox_items.sql', import.meta.url), 'utf8');
      const down = await readFile(new URL('../../../../db/migrations/down/0081_inbox_items.sql', import.meta.url), 'utf8');
      const nudgeSchema = await readFile(new URL('../../../../db/migrations/0084_inbox_nudge_item.sql', import.meta.url), 'utf8');
      const nudgeDown = await readFile(new URL('../../../../db/migrations/down/0084_inbox_nudge_item.sql', import.meta.url), 'utf8');
      await pool.request().batch(schema);
      await pool.request().batch(nudgeSchema);
      const signal = new AbortController().signal;
      const store = createInboxIndexStore(pool);
      const at = new Date('2026-11-15T10:00:00.000Z');
      try {
        const [first, second] = await Promise.all([store.reserve('aaaaaaaa', signal), store.reserve('aaaaaaaa', signal)]);
        expect([first.inserted, second.inserted].sort()).toEqual([false, true]);
        expect(await store.get('aaaaaaaa', signal)).toMatchObject({ itemId: 'aaaaaaaa', path: null, sha: null, lastNudgedAt: null });
        await store.upsert({ itemId: 'aaaaaaaa', path: 'Inbox/2026-11-15 Idea.md', sha: 'a'.repeat(40), lastNudgedAt: at }, signal);
        expect((await store.get('aaaaaaaa', signal))?.lastNudgedAt).toBeNull();
        await store.upsert({ itemId: 'bbbbbbbb', path: 'Inbox/b.md', sha: 'b'.repeat(40), lastNudgedAt: at }, signal);
        expect((await store.get('bbbbbbbb', signal))?.lastNudgedAt).toEqual(at);
        expect(await store.markNudged('aaaaaaaa', at, signal, 'ABCDEF01-0000-4000-8000-000000000001')).toBe(true);
        expect((await store.get('aaaaaaaa', signal))?.lastNudgeItemId).toBe('abcdef01-0000-4000-8000-000000000001');
        // Stale nudge-item expectation fails without mutating feedback or nudge binding.
        expect(await store.setFeedback('aaaaaaaa', 'down', at, signal, {
          expectedNudgeItemId: '00000000-0000-4000-8000-000000000000', detachNudgeCard: true,
        })).toBe(false);
        expect((await store.get('aaaaaaaa', signal))?.lastFeedback).toBeNull();
        // Matching nudge-item expectation commits feedback and detaches the card atomically.
        expect(await store.setFeedback('aaaaaaaa', 'down', at, signal, {
          expectedNudgeItemId: 'abcdef01-0000-4000-8000-000000000001', detachNudgeCard: true,
        })).toBe(true);
        expect((await store.get('aaaaaaaa', signal))?.lastNudgeItemId).toBeNull();
        // Older feedback timestamp and mismatched optimistic feedback guard are rejected.
        expect(await store.setFeedback('aaaaaaaa', 'up', new Date(at.getTime() - 1_000), signal)).toBe(false);
        expect(await store.setFeedback('aaaaaaaa', 'up', new Date(at.getTime() + 1_000), signal, {
          expectedFeedback: 'up', expectedFeedbackAt: at,
        })).toBe(false);
        // Missing row without createIfMissing fails; createIfMissing inserts, and removeIfUnchanged only deletes an unchanged row.
        expect(await store.setFeedback('cccccccc', 'up', at, signal)).toBe(false);
        const createdPath = 'Inbox/2026-11-01 Created.md';
        const createdSha = '9'.repeat(40);
        expect(await store.setFeedback('cccccccc', 'up', at, signal, {
          createIfMissing: true, path: createdPath, sha: createdSha,
        })).toBe(true);
        expect(await store.removeIfUnchanged('cccccccc', {
          path: createdPath, sha: createdSha, lastFeedback: 'down', lastFeedbackAt: at,
        }, signal)).toBe(false);
        expect(await store.removeIfUnchanged('cccccccc', {
          path: createdPath, sha: createdSha, lastFeedback: 'up', lastFeedbackAt: at,
        }, signal)).toBe(true);
        expect(await store.get('cccccccc', signal)).toBeNull();
        // Re-create then advance the row; guarded cleanup must not delete the newer row.
        expect(await store.setFeedback('cccccccc', 'up', at, signal, {
          createIfMissing: true, path: createdPath, sha: createdSha,
        })).toBe(true);
        const newerAt = new Date(at.getTime() + 1_000);
        expect(await store.setFeedback('cccccccc', 'down', newerAt, signal, {
          expectedFeedback: 'up', expectedFeedbackAt: at,
        })).toBe(true);
        expect(await store.removeIfUnchanged('cccccccc', {
          path: createdPath, sha: createdSha, lastFeedback: 'up', lastFeedbackAt: at,
        }, signal)).toBe(false);
        expect((await store.get('cccccccc', signal))?.lastFeedback).toBe('down');
        await store.upsert({ itemId: 'aaaaaaaa', path: 'Inbox/renamed.md', sha: 'c'.repeat(40) }, signal);
        expect(await store.get('aaaaaaaa', signal)).toMatchObject({
          path: 'Inbox/renamed.md', sha: 'c'.repeat(40), lastNudgedAt: at, lastFeedback: 'down', lastFeedbackAt: at,
        });
        await expect(pool.request().query("INSERT dbo.inbox_items (item_id) VALUES ('NOT-HEX!!')")).rejects.toThrow();
        await expect(pool.request().query("INSERT dbo.inbox_items (item_id, path) VALUES ('dddddddd', 'Inbox/x.md')")).rejects.toThrow();
        await expect(pool.request().query("UPDATE dbo.inbox_items SET last_feedback='sideways', last_feedback_at=SYSUTCDATETIME()")).rejects.toThrow();
        await store.upsertMany([
          { itemId: 'bbbbbbbb', path: 'Inbox/b2.md', sha: 'd'.repeat(40), lastNudgedAt: null },
          { itemId: 'eeeeeeee', path: 'Inbox/e.md', sha: 'e'.repeat(40), lastNudgedAt: at },
        ], signal);
        expect(await store.get('bbbbbbbb', signal)).toMatchObject({ path: 'Inbox/b2.md', lastNudgedAt: at });
        expect(await store.get('eeeeeeee', signal)).toMatchObject({ path: 'Inbox/e.md', lastNudgedAt: at });
        await expect(store.upsertMany([
          { itemId: 'ffffffff', path: 'Inbox/f.md', sha: 'f'.repeat(40) },
          { itemId: 'NOT-HEX!!', path: 'Inbox/g.md', sha: 'a'.repeat(40) },
        ], signal)).rejects.toThrow();
        expect(await store.get('ffffffff', signal)).toBeNull();
        await store.remove(['eeeeeeee'], signal);
        await store.remove(['aaaaaaaa', 'cccccccc'], signal);
        // A reservation is released only as made: not a newer one, not one that gained a rating or a location.
        const { row: held } = await store.reserve('ffffffff', signal);
        expect(await store.releaseReservation('ffffffff', new Date(held.createdAt.getTime() - 1), signal)).toBe(false);
        expect(await store.releaseReservation('ffffffff', held.createdAt, signal)).toBe(true);
        const { row: rated } = await store.reserve('ffffffff', signal);
        expect(await store.setFeedback('ffffffff', 'up', at, signal)).toBe(true);
        expect(await store.releaseReservation('ffffffff', rated.createdAt, signal)).toBe(false);
        expect(await store.releaseReservation('bbbbbbbb', (await store.get('bbbbbbbb', signal))!.createdAt, signal)).toBe(false);
        await store.remove(['ffffffff'], signal);
        expect((await store.all(signal)).map((row) => row.itemId)).toEqual(['bbbbbbbb']);
      } finally {
        await pool.request().batch(nudgeDown);
        await pool.request().batch(down);
      }
      expect((await pool.request().query("SELECT OBJECT_ID(N'dbo.inbox_items', N'U') AS id")).recordset).toEqual([{ id: null }]);
    });
  });
  describe('inbox operational state and spend', () => {
    it('keeps small state, adds spend per day and kind, and enforces its constraints', async () => {
      const schema = await readFile(new URL('../../../../db/migrations/0085_inbox_ops.sql', import.meta.url), 'utf8');
      const down = await readFile(new URL('../../../../db/migrations/down/0085_inbox_ops.sql', import.meta.url), 'utf8');
      await pool.request().batch(schema);
      const signal = new AbortController().signal;
      const ops = createInboxOpsStore(pool);
      try {
        expect(await ops.getState('nudge_style', signal)).toBeNull();
        await Promise.all([ops.setState('nudge_style', 'first', signal), ops.setState('nudge_style', 'second', signal)]);
        expect(['first', 'second']).toContain(await ops.getState('nudge_style', signal));
        await ops.setState('nudge_style', 'Foretrækker weekendforslag om morgenen', signal);
        expect(await ops.getState('nudge_style', signal)).toBe('Foretrækker weekendforslag om morgenen');
        await ops.deleteState('nudge_style', signal);
        expect(await ops.getState('nudge_style', signal)).toBeNull();
        await expect(pool.request().query("INSERT dbo.inbox_state (state_key, state_value) VALUES ('Bad-Key', 'x')")).rejects.toThrow();

        await Promise.all(Array.from({ length: 6 }, () => ops.addSpend('2026-11-15', 'review', { calls: 1, inputTokens: 1000, outputTokens: 100, estimatedDkk: 0.0125 }, signal)));
        await ops.addSpend('2026-11-15', 'audit', { calls: 1, inputTokens: 2000, outputTokens: 200, estimatedDkk: 0.04 }, signal);
        await ops.addSpend('2026-11-10', 'triage', { calls: 2, inputTokens: 10, outputTokens: 5, estimatedDkk: 0.002 }, signal);
        expect(await ops.spendSince('2026-11-12', signal)).toEqual([
          { day: '2026-11-15', kind: 'audit', calls: 1, inputTokens: 2000, outputTokens: 200, estimatedDkk: 0.04 },
          { day: '2026-11-15', kind: 'review', calls: 6, inputTokens: 6000, outputTokens: 600, estimatedDkk: 0.075 },
        ]);
        await expect(ops.addSpend('2026-11-15', 'other' as never, { calls: 1, inputTokens: 1, outputTokens: 1, estimatedDkk: 0 }, signal)).rejects.toThrow();
      } finally {
        await pool.request().batch(down);
      }
      expect((await pool.request().query("SELECT OBJECT_ID(N'dbo.inbox_spend', N'U') AS id")).recordset).toEqual([{ id: null }]);
    });
  });
  describe('GPT-Live usage (#2634)', () => {
    it('folds ready, an unconfirmed end and the provider close of one provider session into a single confirmed row', async () => {
      const schema = await readFile(new URL('../../../../db/migrations/0158_live_voice_calls.sql', import.meta.url), 'utf8');
      const down = await readFile(new URL('../../../../db/migrations/down/0158_live_voice_calls.sql', import.meta.url), 'utf8');
      await pool.request().batch(schema);
      // The app's own store, which the Live entry host records through; synthetic ids only.
      const record = createUsageStore(pool).recordLiveCall!;
      const read = (from: Date | null, to: Date) => createLiveUsageStore(pool).liveUsage(from, to);
      const providerSessionId = 'synthetic-live-session-0001';
      const started = new Date('2026-12-01T10:00:00.000Z');
      const at = (seconds: number) => new Date(started.getTime() + seconds * 1000);
      const window = [new Date('2026-12-01T00:00:00.000Z'), new Date('2026-12-02T00:00:00.000Z')] as const;
      try {
        await record({ providerSessionId, jarvisSessionId: '1', epoch: 1, at: started });
        expect(await read(...window)).toMatchObject({
          calls: 1, providerSeconds: null, unreportedCalls: 1, unconfirmedCalls: 1, mayStillBeCharging: true,
          cost: { status: 'unverified', usd: null, dkk: null }, estimate: null,
          recent: [{ closure: 'unconfirmed', endedAt: null, providerSeconds: null, providerSecondsFinal: false, estimate: null }],
        });

        // The host's own end is not the provider's word: the call stays unconfirmed with no provider seconds.
        await record({ providerSessionId, jarvisSessionId: '1', epoch: 1, at: at(218), ended: true, elapsedSeconds: 218.5 });
        expect(await read(...window)).toMatchObject({
          calls: 1, providerSeconds: null, elapsedSeconds: 218.5, mayStillBeCharging: true,
          cost: { status: 'unverified', usd: null, dkk: null }, estimate: null,
          recent: [{ closure: 'unconfirmed', endedAt: at(218).toISOString(), providerSeconds: null, estimate: null }],
        });

        // The provider's close arrives on the same id: the one row is confirmed with the final seconds. A duplicate close and a
        // late unconfirmed observation change nothing.
        const close = { providerSessionId, jarvisSessionId: '1', epoch: 1, at: at(220), ended: true, providerSeconds: 216, providerSecondsFinal: true, closure: 'confirmed' as const };
        await record(close);
        await record({ ...close, at: at(221), providerSeconds: 999 });
        await record({ providerSessionId, jarvisSessionId: '1', epoch: 1, at: at(222), ended: true });
        const usage = await read(...window);
        expect(usage).toEqual({
          model: 'gpt-live-1.2', calls: 1, providerSeconds: 216, unreportedCalls: 0, elapsedSeconds: 218.5,
          cost: { status: 'unverified', usd: null, dkk: null }, unconfirmedCalls: 0, mayStillBeCharging: false,
          estimate: {
            usd: 0.18, dkk: 1.18413, lowUsd: 0.072, lowDkk: 0.473652,
            pricedCalls: 1, unpricedCalls: 0, notFinalCalls: 0,
            rate: { effectiveFrom: '2026-12-01', activeUsdPerHour: 3, standbyUsdPerHour: 1.2, minimumSeconds: 15, dkkPerUsd: 6.5785 },
          },
          recent: [{
            jarvisSessionId: '1', epoch: 1, startedAt: started.toISOString(), endedAt: at(218).toISOString(),
            elapsedSeconds: 218.5, providerSeconds: 216, providerSecondsFinal: true, closure: 'confirmed',
            estimate: { usd: 0.18, dkk: 1.18413, lowUsd: 0.072, lowDkk: 0.473652, billedSeconds: 216 },
          }],
        });
        expect(JSON.stringify(usage)).not.toContain(providerSessionId);
        expect((await pool.request().query('SELECT COUNT(*) AS rows_, MIN(provider_seconds) AS seconds FROM dbo.live_voice_calls')).recordset)
          .toEqual([{ rows_: 1, seconds: 216 }]);

        // Window scope: the call counts in the period it started in; `from` is inclusive and `to` exclusive.
        expect(await read(started, at(0.001))).toMatchObject({ calls: 1 });
        expect(await read(started, started)).toBeUndefined();
        expect(await read(at(0.001), window[1])).toBeUndefined();

        // The rollback keeps the only record of what the provider reported.
        await expect(pool.request().batch(down)).rejects.toThrow(/Live voice calls exist/);
      } finally {
        await pool.request().batch('DELETE FROM dbo.live_voice_calls;');
        await pool.request().batch(down);
      }
      expect((await pool.request().query("SELECT OBJECT_ID(N'dbo.live_voice_calls', N'U') AS id")).recordset).toEqual([{ id: null }]);
    });
  });
  describe('PI conversation and turn ledger', () => {
    it('binds one conversation per owner, re-binds on a new agent, and sums spend by month', async () => {
      const proactiveSchema = await readFile(new URL('../../../../db/migrations/0054_proactive_push.sql', import.meta.url), 'utf8');
      const proactiveDown = await readFile(new URL('../../../../db/migrations/down/0054_proactive_push.sql', import.meta.url), 'utf8');
      const foundationSchema = await readFile(new URL('../../../../db/migrations/0055_proactive_foundation.sql', import.meta.url), 'utf8');
      const foundationDown = await readFile(new URL('../../../../db/migrations/down/0055_proactive_foundation.sql', import.meta.url), 'utf8');
      const preferencesSchema = await readFile(new URL('../../../../db/migrations/0063_proactive_suggestion_preferences.sql', import.meta.url), 'utf8');
      const preferencesDown = await readFile(new URL('../../../../db/migrations/down/0063_proactive_suggestion_preferences.sql', import.meta.url), 'utf8');
      const eventsSchema = await readFile(new URL('../../../../db/migrations/0080_proactive_events.sql', import.meta.url), 'utf8');
      const eventsDown = await readFile(new URL('../../../../db/migrations/down/0080_proactive_events.sql', import.meta.url), 'utf8');
      const schema = await readFile(new URL('../../../../db/migrations/0086_pi_chat.sql', import.meta.url), 'utf8');
      const down = await readFile(new URL('../../../../db/migrations/down/0086_pi_chat.sql', import.meta.url), 'utf8');
      const brainSchema = await readFile(new URL('../../../../db/migrations/0087_pi_brain.sql', import.meta.url), 'utf8');
      const brainDown = await readFile(new URL('../../../../db/migrations/down/0087_pi_brain.sql', import.meta.url), 'utf8');
      const watchSchema = await readFile(new URL('../../../../db/migrations/0088_pi_watch_look.sql', import.meta.url), 'utf8');
      const watchDown = await readFile(new URL('../../../../db/migrations/down/0088_pi_watch_look.sql', import.meta.url), 'utf8');
      const situationSchema = await readFile(new URL('../../../../db/migrations/0090_pi_situational_intelligence.sql', import.meta.url), 'utf8');
      const situationDown = await readFile(new URL('../../../../db/migrations/down/0090_pi_situational_intelligence.sql', import.meta.url), 'utf8');
      const integritySchema = await readFile(new URL('../../../../db/migrations/0097_pi_proactive_integrity.sql', import.meta.url), 'utf8');
      const integrityDown = await readFile(new URL('../../../../db/migrations/down/0097_pi_proactive_integrity.sql', import.meta.url), 'utf8');
      const outboxSchema = await readFile(new URL('../../../../db/migrations/0098_pi_situation_followup_outbox.sql', import.meta.url), 'utf8');
      const outboxDown = await readFile(new URL('../../../../db/migrations/down/0098_pi_situation_followup_outbox.sql', import.meta.url), 'utf8');
      const reviewSchema = await readFile(new URL('../../../../db/migrations/0099_pi_review_integrity.sql', import.meta.url), 'utf8');
      const reviewDown = await readFile(new URL('../../../../db/migrations/down/0099_pi_review_integrity.sql', import.meta.url), 'utf8');
      const generationSchema = await readFile(new URL('../../../../db/migrations/0100_pi_observation_generations.sql', import.meta.url), 'utf8');
      const generationDown = await readFile(new URL('../../../../db/migrations/down/0100_pi_observation_generations.sql', import.meta.url), 'utf8');
      const pendingAuthoritySchema = await readFile(new URL('../../../../db/migrations/0101_pi_pending_lookup_authority.sql', import.meta.url), 'utf8');
      const pendingAuthorityDown = await readFile(new URL('../../../../db/migrations/down/0101_pi_pending_lookup_authority.sql', import.meta.url), 'utf8');
      const digestSchema = await readFile(new URL('../../../../db/migrations/0120_proactive_digest_windows.sql', import.meta.url), 'utf8');
      const digestDown = await readFile(new URL('../../../../db/migrations/down/0120_proactive_digest_windows.sql', import.meta.url), 'utf8');
      const priorityDown = await readFile(new URL('../../../../db/migrations/down/0131_pi_event_priority.sql', import.meta.url), 'utf8');
      await pool.request().batch(proactiveSchema);
      await pool.request().batch(foundationSchema);
      await pool.request().batch(preferencesSchema);
      await pool.request().batch(eventsSchema);
      await pool.request().batch(schema);
      await pool.request().batch(brainSchema);
      await pool.request().batch(watchSchema);
      await pool.request().batch(situationSchema);
      await pool.request().batch(integritySchema);
      await pool.request().batch(outboxSchema);
      await pool.request().batch(reviewSchema);
      await pool.request().batch(generationSchema);
      await pool.request().batch(pendingAuthoritySchema);
      const instructionsMigration = '0105_proactive_brain_instructions.sql';
      await pool.request().batch(await readFile(new URL(`../../../../db/migrations/${instructionsMigration}`, import.meta.url), 'utf8'));
      await pool.request().batch(digestSchema);
      // The Home read also returns the PI watch document from operational storage.
      await pool.request().batch(await readMigration('0127_operational_documents.sql'));
      // This ledger fixture skips the core tables. Migration 0130 needs the Chat message key for its foreign key.
      await pool.request().batch('CREATE TABLE dbo.messages (id bigint NOT NULL PRIMARY KEY);');
      await pool.request().batch(await readFile(new URL('../../../../db/migrations/0130_pi_action_receipts.sql', import.meta.url), 'utf8'));
      await pool.request().batch(await readFile(new URL('../../../../db/migrations/0131_pi_event_priority.sql', import.meta.url), 'utf8'));
      await pool.request().batch(await readFile(new URL('../../../../db/migrations/0134_pi_event_wake_score.sql', import.meta.url), 'utf8'));
      await pool.request().batch(await readFile(new URL('../../../../db/migrations/0142_proactive_wake_log.sql', import.meta.url), 'utf8'));
      await pool.request().batch(await readFile(new URL('../../../../db/migrations/0145_proactive_schedule.sql', import.meta.url), 'utf8'));
      await pool.request().batch(await readFile(new URL('../../../../db/migrations/0146_proactive_daily_limits.sql', import.meta.url), 'utf8'));
      await pool.request().batch(await readFile(new URL('../../../../db/migrations/0149_home_briefing.sql', import.meta.url), 'utf8'));
      await pool.request().batch(await readFile(new URL('../../../../db/migrations/0151_home_briefing_generation.sql', import.meta.url), 'utf8'));
      // Keep pi_worker in place until the claim format rollback has checked for active workers.
      const piMigrations = [
        '0161_pi_action_operation.sql',
        '0162_event_claim_identity.sql',
        '0163_pi_worker.sql',
        '0164_event_claim_deadline.sql',
        '0165_pi_inbox_review.sql',
        '0166_pi_cache_usage.sql',
        '0167_pi_inbox_review_claim.sql',
        '0168_pi_spend_cap.sql',
        '0169_pi_run_review.sql',
        '0170_pi_spend_pending.sql',
        '0171_pi_inbox_spend.sql',
        '0172_pi_wake_work.sql',
        '0173_pi_wake_assessment.sql',
      ];
      for (const file of piMigrations) await pool.request().batch(await readMigration(file));
      const signal = new AbortController().signal;
      const store = createPiStore(pool);
      const owner = randomUUID();
      try {
        const work = createWakeWorkStore(pool, owner);
        const key = 'b'.repeat(64);
        const op = 'c'.repeat(64);
        const original = randomUUID();
        const writers = [randomUUID(), randomUUID()];
        const attempts = await Promise.allSettled(writers.map(id => work.plan([key], original, id, [op])));
        expect(attempts.filter(a => a.status === 'fulfilled')).toHaveLength(1);
        const winner = writers[attempts.findIndex(a => a.status === 'fulfilled')]!;
        await work.plan([key], original, winner, [op]);
        await work.delivery(winner, op, original, 'd'.repeat(64));
        await expect(piWorker.run({ owner, token: randomUUID(), signal, current: () => true }, () => work.finish(winner)))
          .rejects.toThrow(/worker lease lost/);
        expect(await createWakeWorkStore(pool, owner).read([key])).toMatchObject([{ run: original, operation: op, finished: false }]);
        const receipt = randomUUID();
        const other = 'e'.repeat(64);
        await work.plan([key], original, winner, [other]);
        await pool.request().input('owner', sql.UniqueIdentifier, owner).input('run', sql.Char(36), original)
          .input('receipt', sql.UniqueIdentifier, receipt).query(`
            INSERT dbo.pi_action_receipts(id, owner_object_id, run_id, tool, certainty, confirmation, operation_key, source_events)
              VALUES (@receipt, @owner, @run, 'create_issue', 'unconfirmed', 'Uncertain', REPLICATE('e',64), N'[]');
            INSERT dbo.pi_message(owner_object_id, run_id, session_id, message_id, text_hash)
              VALUES (@owner, @run, 1, 23, REPLICATE('d',64));`);
        const recovered = await createWakeWorkStore(pool, owner).read([key]);
        expect(recovered.find(row => row.operation === other)?.receipt?.toLowerCase()).toBe(receipt);
        expect(recovered.find(row => row.operation === other)?.certainty).toBe('unconfirmed');
        expect(String(recovered.find(row => row.operation === op)?.message)).toBe('23');
        expect(recovered.some(row => row.mixedActions)).toBe(false);
        // A non-additive receipt belongs to the report even without a journal operation.
        // The operation join must still identify only the actual matching dispatch.
        await pool.request().input('owner', sql.UniqueIdentifier, owner).input('run', sql.Char(36), randomUUID())
          .query(`INSERT dbo.pi_action_receipts(id, owner_object_id, run_id, tool, certainty, confirmation, source_events)
            VALUES (NEWID(), @owner, @run, 'calendar_move_event', 'confirmed', 'Moved', N'[]');`);
        expect((await work.read([key])).some(row => row.mixedActions)).toBe(false);
        await pool.request().input('owner', sql.UniqueIdentifier, owner).input('run', sql.Char(36), original)
          .query(`INSERT dbo.pi_action_receipts(id, owner_object_id, run_id, tool, certainty, confirmation, source_events)
            VALUES (NEWID(), @owner, @run, 'calendar_move_event', 'confirmed', 'Moved', N'[]');`);
        const mixed = await work.read([key]);
        expect(mixed).toHaveLength(2);
        expect(mixed.every(row => row.mixedActions)).toBe(true);
        expect(mixed.filter(row => row.receipt).map(row => row.receipt?.toLowerCase())).toEqual([receipt]);
        await work.finish(winner);
        expect((await work.read([key])).every(row => row.finished)).toBe(true);
        // All links guard against replay, even across a lost commit reply. Only A was actually cited.
        const firstKey = '1'.repeat(64), secondKey = '2'.repeat(64), deliveryRun = randomUUID(), deliveryWriter = randomUUID();
        const delivery = '3'.repeat(64);
        await work.plan([firstKey, secondKey], deliveryRun, deliveryWriter, [delivery], { messages: [delivery], prior: [] });
        await work.delivery(deliveryWriter, delivery, original, 'd'.repeat(64), [firstKey]);
        // The matching run and hash alone cannot tell us what the stored message contained.
        expect((await work.read([firstKey]))[0]?.assessment).toBeNull();
        await pool.request().input('owner', sql.UniqueIdentifier, owner).input('run', sql.Char(36), original)
          .input('evidence', sql.NVarChar(sql.MAX), JSON.stringify([{ workKey: firstKey }])).query(`
            UPDATE dbo.pi_message SET evidence_json = @evidence WHERE owner_object_id = @owner AND run_id = @run;`);
        const siblings = await work.read([firstKey, secondKey]);
        expect(siblings.find(row => row.key === firstKey)?.assessment).toBe('sent');
        expect(siblings.find(row => row.key === secondKey)?.assessment).toBeNull();
        await work.finish(deliveryWriter, { [firstKey]: 'sent' });
        const stale = await work.read([secondKey]);
        const retried = randomUUID(), nextOp = '4'.repeat(64);
        await work.plan([secondKey], randomUUID(), retried, [nextOp], { messages: [nextOp], prior: stale });
        await expect(work.plan([secondKey], randomUUID(), randomUUID(), [op], { messages: [], prior: stale }))
          .rejects.toThrow(/already started/);
        await work.finish(retried, { [secondKey]: 'quiet' });
        expect((await work.read([secondKey])).find(row => row.operation === nextOp)?.assessment).toBe('quiet');
        await expect(work.plan([secondKey], randomUUID(), randomUUID(), [op], { messages: [], prior: await work.read([secondKey]) }))
          .rejects.toThrow(/already started/);
        await expect(pool.request().batch(await readMigration('down/0173_pi_wake_assessment.sql'))).rejects.toThrow(/Reconcile/);
        await pool.request().input('owner', sql.UniqueIdentifier, owner).query(`
          DELETE FROM dbo.pi_message WHERE owner_object_id = @owner;
          DELETE FROM dbo.pi_action_receipts WHERE owner_object_id = @owner;`);
        await expect(pool.request().batch(await readMigration('down/0172_pi_wake_work.sql'))).rejects.toThrow(/Reconcile/);
        await pool.request().input('owner', sql.UniqueIdentifier, owner).query('DELETE FROM dbo.pi_wake_work WHERE owner_object_id = @owner');
        expect(await store.getConversation(owner, signal)).toBeNull();
        const first = await store.bindConversation(owner, 'jarvis-pi', 'conv_1', signal);
        expect(first).toMatchObject({ agentName: 'jarvis-pi', conversationId: 'conv_1', warmedAt: null, contextHash: null });
        expect((await store.bindConversation(owner, 'jarvis-pi', 'conv_2', signal)).conversationId).toBe('conv_1');
        const at = new Date('2026-11-15T10:00:00Z');
        await store.markWarm(owner, 'a'.repeat(64), at, signal);
        expect(await store.getConversation(owner, signal)).toMatchObject({ warmedAt: at, contextHash: 'a'.repeat(64) });
        const moved = await store.bindConversation(owner, 'jarvis-pi-2', 'conv_3', signal);
        expect(moved).toMatchObject({ agentName: 'jarvis-pi-2', conversationId: 'conv_3', warmedAt: null });
        await store.dropConversation(owner, signal);
        expect(await store.getConversation(owner, signal)).toBeNull();

        const turn = { messageId: '42', model: 'gpt-6.1-terra', inputTokens: 11000, cachedTokens: 9000, outputTokens: 20, costDkk: 0.0731, firstTextMs: 1900, totalMs: 2400, outcome: 'ok' as const };
        await store.recordTurn({ ...turn, kind: 'chat' }, signal);
        await store.recordTurn({ ...turn, kind: 'warm', messageId: null, firstTextMs: null }, signal);
        await expect(store.recordTurn({ ...turn, kind: 'other' as never }, signal)).rejects.toThrow();
        await expect(store.recordTurn({ ...turn, kind: 'chat', outcome: 'maybe' as never }, signal)).rejects.toThrow();
        const chatKinds = ['chat', 'warm', 'smoke'] as const;
        const spent = await store.spendSince(new Date(Date.now() - 60_000), chatKinds, signal);
        expect(spent.turns).toBe(2);
        expect(spent.costDkk).toBeCloseTo(0.1462, 6);
        expect(await store.spendSince(new Date(Date.now() + 60_000), chatKinds, signal)).toEqual({ costDkk: 0, turns: 0 });
        expect(await store.lastTurn(chatKinds, signal)).toMatchObject({ kind: 'warm', messageId: null, cachedTokens: 9000, outcome: 'ok' });
        expect((await store.recentTurns(5, chatKinds, signal)).map((row) => row.kind)).toEqual(['warm', 'chat']);
        expect(await store.recentTurns(1, chatKinds, signal)).toHaveLength(1);

        // The brain's wakes are a kind of their own: they never count against the chat cap, nor show as the last chat turn.
        const activationId = randomUUID();
        await store.recordTurn({
          ...turn, kind: 'brain', messageId: null, costDkk: 0.2,
          activationId, activationType: 'scheduled', pushCount: 0, activationResult: 'silence',
        }, signal);
        expect((await store.spendSince(new Date(Date.now() - 60_000), chatKinds, signal)).turns).toBe(2);
        expect(await store.spendSince(new Date(Date.now() - 60_000), ['brain'], signal)).toMatchObject({ turns: 1 });
        expect(await store.lastTurn(chatKinds, signal)).toMatchObject({ kind: 'warm' });
        expect(await store.lastTurn(['brain'], signal)).toMatchObject({
          kind: 'brain', costDkk: 0.2, activationId, pushCount: 0, activationResult: 'silence',
        });
        await store.recordTurnDelivery(activationId, 1, signal);
        expect(await store.lastTurn(['brain'], signal)).toMatchObject({
          kind: 'brain', activationId, pushCount: 1, activationResult: 'push',
        });

        expect(await store.readBrainSwitch(owner, signal)).toEqual({ enabled: false, updatedAt: null });
        await store.writeBrainSwitch(owner, true, at, signal);
        expect(await store.readBrainSwitch(owner, signal)).toEqual({ enabled: true, updatedAt: at });
        await store.writeBrainSwitch(owner, false, at, signal);
        expect((await store.readBrainSwitch(owner, signal)).enabled).toBe(false);

        const day = new Date(Date.now() - 60_000);
        await store.recordMessage({
          ownerObjectId: owner,
          runId: randomUUID(),
          sessionId: '7',
          messageId: '9',
          textHash: 'b'.repeat(64),
          text: 'Would you like me to move the task?',
          evidence: [{
            source: 'calendar', ref: 'calendar-event:42', identity: 'calendar-event:42',
            label: 'Flight', observedAt: at.toISOString(), verifiedAt: at.toISOString(),
          }],
          followUpIds: ['follow:flight'],
        }, new Date(), signal);
        expect(await store.messagesSince(day, signal, owner)).toEqual({ count: 1, textHashes: ['b'.repeat(64)] });
        expect(await store.messagesSince(day, signal, randomUUID())).toEqual({ count: 0, textHashes: [] });
        expect(await store.messagesSince(new Date(Date.now() + 60_000), signal, owner)).toEqual({ count: 0, textHashes: [] });
        expect(await store.latestProactiveMessage(owner, day, signal)).toMatchObject({
          sessionId: '7',
          messageId: '9',
          text: 'Would you like me to move the task?',
          followUpIds: ['follow:flight'],
          evidence: [expect.objectContaining({ ref: 'calendar-event:42' })],
        });

        const proactive = createProactiveStore(pool, owner);
        await proactive.settings.patch({ backgroundTurnsPerDay: 1 });
        const queue = createProactiveEventStore(pool, owner);
        const slots = createPiBackgroundSlotService({
          queue,
          proactive,
          now: () => new Date('2026-11-15T10:00:00.000Z'),
        });
        const reservations = await Promise.all([
          slots.reserve({
            runId: randomUUID(), eventCount: 1, activationType: 'event', allowQuiet: true,
          }),
          slots.reserve({
            runId: randomUUID(), eventCount: 1, activationType: 'event', allowQuiet: true,
          }),
        ]);
        expect(reservations.filter(({ allowed }) => allowed)).toHaveLength(1);
        expect(reservations.find(({ allowed }) => !allowed)).toMatchObject({ reason: 'daily_cap' });
        const otherOwner = randomUUID();
        const otherSlots = createPiBackgroundSlotService({
          queue: createProactiveEventStore(pool, otherOwner),
          proactive: createProactiveStore(pool, otherOwner),
          now: () => new Date('2026-11-15T10:00:00.000Z'),
        });
        await expect(otherSlots.reserve({
          runId: randomUUID(), eventCount: 1, activationType: 'event', allowQuiet: true,
        })).resolves.toMatchObject({ allowed: true });

        // A background-only wake answers to the daily allowance in the same transaction; owner-class and scheduled reserves do not.
        // 2026-11-21 in Copenhagen leaves ten days in November: (31 - 11 spent before today) / 10 = 2 DKK.
        const classOwner = randomUUID();
        const classStore = createProactiveStore(pool, classOwner);
        // This schema stops at migration 0090, so the turn setting is 1 to 12 and spend kinds are 'turn' and 'scoring' only.
        await classStore.settings.patch({ monthlyBudgetDkk: 31, backgroundTurnsPerDay: 12 });
        let classNow = new Date('2026-11-21T10:00:00.000Z');
        const classSlots = createPiBackgroundSlotService({
          queue: createProactiveEventStore(pool, classOwner),
          proactive: classStore,
          now: () => classNow,
        });
        const classSpend = (estimatedDkk: number, createdAt: string, runId = randomUUID(), kind?: 'scoring') => classStore.spend.record({
          runId, month: '2026-11', inputTokens: 1, outputTokens: 1, estimatedDkk, createdAt: new Date(createdAt), ...(kind ? { kind } : {}),
        });
        await classSpend(11, '2026-11-05T10:00:00.000Z');
        await classSpend(0.5, '2026-11-21T08:00:00.000Z');
        await classSpend(0.3, '2026-11-21T08:30:00.000Z', randomUUID(), 'scoring');
        await expect(classSlots.status()).resolves.toMatchObject({ day: { todayDkk: 0.8, dailyAllowanceDkk: 2, spent: false } });
        const classReserve = (activationType: 'event' | 'scheduled', backgroundOnly = false, runId = randomUUID()) => classSlots.reserve({
          runId, eventCount: 1, activationType, allowQuiet: true, worstCaseDkk: 0.8, ...(backgroundOnly ? { backgroundOnly } : {}),
        });
        const classWake = randomUUID();
        await expect(classReserve('event', true, classWake)).resolves.toMatchObject({ allowed: true, status: { used: 1 } });
        await classSpend(1.2, '2026-11-21T10:05:00.000Z', classWake);
        classNow = new Date(classNow.getTime() + MIN_WAKE_GAP_MS);
        // Today's 2 DKK has reached the allowance.
        await expect(classReserve('event', true)).resolves.toMatchObject({ allowed: false, reason: 'daily_budget', status: { used: 1 } });
        await expect(classReserve('event')).resolves.toMatchObject({ allowed: true, status: { used: 2 } });
        classNow = new Date(classNow.getTime() + MIN_WAKE_GAP_MS);
        await expect(classReserve('scheduled')).resolves.toMatchObject({ allowed: true, status: { used: 3 } });

        const digestOwner = randomUUID();
        const digestSlots = createPiBackgroundSlotService({
          queue: createProactiveEventStore(pool, digestOwner),
          proactive: createProactiveStore(pool, digestOwner),
          now: () => new Date('2026-11-15T20:00:00.000Z'),
        });
        const reserveReflection = () => digestSlots.reserve({
          runId: randomUUID(), eventCount: 0, activationType: 'scheduled', digestWindow: '2026-11-15T21:00',
        });
        const digestReservations = await Promise.all([reserveReflection(), reserveReflection()]);
        expect(digestReservations.filter(({ allowed }) => allowed)).toHaveLength(1);
        expect(digestReservations.find(({ allowed }) => !allowed)).toMatchObject({ reason: 'digest_reserved' });

        const budgetOwner = randomUUID();
        const budgetStore = createProactiveStore(pool, budgetOwner);
        await budgetStore.settings.patch({ monthlyBudgetDkk: 1 });
        let budgetAt = new Date('2026-11-15T10:00:00.000Z');
        const budgetQueue = createProactiveEventStore(pool, budgetOwner);
        const budgetSlots = createPiBackgroundSlotService({
          queue: budgetQueue,
          proactive: budgetStore,
          now: () => budgetAt,
        });
        const budgetPolicy = proactiveSettingsRevision(await budgetStore.settings.read());
        const reserved = await Promise.all([
          budgetQueue.reserveBatch({
            batchId: randomUUID(),
            sampleTime: () => ({
              at: budgetAt,
              dayStart: new Date('2026-11-14T23:00:00.000Z'),
              quiet: false,
            }),
            eventCount: 1,
            activationType: 'event',
            allowQuiet: true,
            minimumGapMs: 0,
            fallbackAllowed: 12,
            expectedPolicyRevision: budgetPolicy,
            worstCaseDkk: 0.6,
          }),
          budgetQueue.reserveBatch({
            batchId: randomUUID(),
            sampleTime: () => ({
              at: budgetAt,
              dayStart: new Date('2026-11-14T23:00:00.000Z'),
              quiet: false,
            }),
            eventCount: 1,
            activationType: 'event',
            allowQuiet: true,
            minimumGapMs: 0,
            fallbackAllowed: 12,
            expectedPolicyRevision: budgetPolicy,
            worstCaseDkk: 0.6,
          }),
        ]);
        expect(reserved.filter(({ allowed }) => allowed)).toHaveLength(1);
        expect(reserved.find(({ allowed }) => !allowed))
          .toMatchObject({ reason: 'budget_exhausted' });
        const admittedBatch = await pool.request()
          .input('owner', sql.UniqueIdentifier, budgetOwner)
          .query<{ id: string; reserved_dkk: number; actual_dkk: number | null }>(`
            SELECT id, reserved_dkk, actual_dkk
            FROM dbo.proactive_event_batches
            WHERE owner_object_id = @owner;`);
        expect(admittedBatch.recordset).toMatchObject([{
          reserved_dkk: 0.6,
          actual_dkk: null,
        }]);
        await budgetStore.spend.record({
          runId: admittedBatch.recordset[0]!.id,
          month: '2026-11',
          inputTokens: 1,
          outputTokens: 1,
          estimatedDkk: 0.1,
          createdAt: budgetAt,
        });
        expect((await pool.request()
          .input('owner', sql.UniqueIdentifier, budgetOwner)
          .query<{ reserved_dkk: number; actual_dkk: number }>(`
            SELECT reserved_dkk, actual_dkk
            FROM dbo.proactive_event_batches
            WHERE owner_object_id = @owner;`)).recordset[0])
          .toEqual(expect.objectContaining({ reserved_dkk: 0.6, actual_dkk: 0.1 }));
        budgetAt = new Date(budgetAt.getTime() + 11 * 60_000);
        await expect(budgetSlots.reserve({
          runId: randomUUID(),
          eventCount: 1,
          activationType: 'event',
          allowQuiet: true,
          policyRevision: budgetPolicy,
          worstCaseDkk: 0.85,
        })).resolves.toMatchObject({ allowed: true });
        const continuationOwner = randomUUID();
        const continuationStore = createProactiveStore(pool, continuationOwner);
        await continuationStore.settings.patch({ monthlyBudgetDkk: 1, backgroundTurnsPerDay: 1 });
        let continuationAt = new Date('2026-11-15T10:00:00.000Z');
        const continuationQueue = createProactiveEventStore(pool, continuationOwner);
        const continuationSlots = createPiBackgroundSlotService({
          queue: continuationQueue,
          proactive: continuationStore,
          now: () => continuationAt,
        });
        const continuationPolicy = proactiveSettingsRevision(await continuationStore.settings.read());
        const continuationRun = randomUUID();
        await expect(continuationSlots.reserve({
          runId: continuationRun, eventCount: 1, activationType: 'event', allowQuiet: true,
          policyRevision: continuationPolicy, worstCaseDkk: 0.6,
        })).resolves.toMatchObject({ allowed: true, status: { used: 1 } });
        await expect(continuationSlots.reserve({
          runId: continuationRun, eventCount: 1, activationType: 'event', allowQuiet: true,
          policyRevision: continuationPolicy, worstCaseDkk: 0.6, continuationObservedDkk: 0.4,
        })).resolves.toMatchObject({ allowed: true, status: { used: 1 } });
        const continuedBatch = await pool.request()
          .input('owner', sql.UniqueIdentifier, continuationOwner)
          .query<{ id: string; reserved_dkk: number; actual_dkk: number | null }>(`
            SELECT LOWER(CONVERT(char(36), id)) AS id, reserved_dkk, actual_dkk
            FROM dbo.proactive_event_batches WHERE owner_object_id = @owner;`);
        expect(continuedBatch.recordset).toMatchObject([{ id: continuationRun, reserved_dkk: 1, actual_dkk: null }]);
        continuationAt = new Date(continuationAt.getTime() + 1_000);
        await expect(continuationSlots.reserve({
          runId: continuationRun, eventCount: 1, activationType: 'event', allowQuiet: true,
          policyRevision: continuationPolicy, worstCaseDkk: 0.6, continuationObservedDkk: 0.5,
        })).resolves.toMatchObject({ allowed: false, reason: 'budget_exhausted', status: { used: 1 } });
        expect(await continuationSlots.status()).toMatchObject({ used: 1, allowed: 1 });
        const rejectedTopUp = await pool.request()
          .input('owner', sql.UniqueIdentifier, continuationOwner)
          .query<{ reserved_dkk: number; actual_dkk: number | null }>(`
            SELECT reserved_dkk, actual_dkk FROM dbo.proactive_event_batches WHERE owner_object_id = @owner;`);
        expect(rejectedTopUp.recordset).toMatchObject([{ reserved_dkk: 1, actual_dkk: null }]);

        const unverified = { runId: continuationRun, month: '2026-11', inputTokens: 100_000, outputTokens: 2_000,
          estimatedDkk: 0, capAccountedDkk: 0.737, createdAt: continuationAt };
        await continuationStore.spend.record(unverified);
        await continuationStore.spend.record({ ...unverified, capAccountedDkk: 0 });
        expect(await continuationStore.spend.monthTotal('2026-11')).toBe(0.737);
        expect(await continuationStore.spend.monthTotal('2026-11', 'reported')).toBe(0);
        expect(await continuationStore.spend.dayTotals('2026-11', new Date('2026-11-15T00:00:00Z')))
          .toMatchObject({ day: 0.737, reportedDay: 0 });

        const rolloverOwner = randomUUID();
        const rolloverStore = createProactiveStore(pool, rolloverOwner);
        await rolloverStore.settings.patch({ monthlyBudgetDkk: 1, backgroundTurnsPerDay: 1 });
        let rolloverAt = new Date('2026-11-30T22:59:00.000Z');
        const rolloverQueue = createProactiveEventStore(pool, rolloverOwner);
        const rolloverSlots = createPiBackgroundSlotService({
          queue: rolloverQueue,
          proactive: rolloverStore,
          now: () => rolloverAt,
        });
        const rolloverPolicy = proactiveSettingsRevision(await rolloverStore.settings.read());
        const rolloverRun = randomUUID();
        await expect(rolloverSlots.reserve({
          runId: rolloverRun, eventCount: 1, activationType: 'event', allowQuiet: true,
          policyRevision: rolloverPolicy, worstCaseDkk: 0.6,
        })).resolves.toMatchObject({ allowed: true });
        rolloverAt = new Date('2026-11-30T23:01:00.000Z');
        await expect(rolloverSlots.reserve({
          runId: rolloverRun, eventCount: 1, activationType: 'event', allowQuiet: true,
          policyRevision: rolloverPolicy, worstCaseDkk: 0.6, continuationObservedDkk: 0.2,
        })).resolves.toMatchObject({ allowed: false, reason: 'budget_exhausted' });
        const rolloverBatch = await pool.request()
          .input('owner', sql.UniqueIdentifier, rolloverOwner)
          .query<{ month_key: string; reserved_dkk: number; actual_dkk: number | null }>(`
            SELECT month_key, reserved_dkk, actual_dkk FROM dbo.proactive_event_batches WHERE owner_object_id = @owner;`);
        expect(rolloverBatch.recordset).toMatchObject([{ month_key: '2026-11', reserved_dkk: 0.6, actual_dkk: null }]);
        const stalePolicy = budgetPolicy;
        await budgetStore.settings.patch({ sources: { x: true } });
        budgetAt = new Date(budgetAt.getTime() + 11 * 60_000);
        await expect(budgetQueue.reserveBatch({
          batchId: randomUUID(),
          sampleTime: () => ({
            at: budgetAt,
            dayStart: new Date('2026-11-14T23:00:00.000Z'),
            quiet: false,
          }),
          eventCount: 1,
          activationType: 'event',
          allowQuiet: true,
          minimumGapMs: 10 * 60_000,
          fallbackAllowed: 12,
          expectedPolicyRevision: stalePolicy,
          worstCaseDkk: 0.01,
        })).resolves.toMatchObject({ allowed: false, reason: 'policy_changed' });

        // Proactive schedule persistence (0145), independent SQL daily limits, reservation-time X-watch wake cap,
        // and atomic urgent spacing bypass dedupe (0146).
        const limitsOwner = randomUUID();
        const limitsStore = createProactiveStore(pool, limitsOwner);
        const limitsQueue = createProactiveEventStore(pool, limitsOwner);
        const limitsAt = new Date('2026-11-15T10:00:00.000Z');
        const limitsDayStart = new Date('2026-11-14T23:00:00.000Z');
        const customSchedule = {
          briefingTimes: { morning: '08:15', evening: '19:30' },
          digestTimes: ['11:00', '16:00'],
        };
        const updatedLimits = await limitsStore.settings.patch({
          monthlyBudgetDkk: 50,
          backgroundTurnsPerDay: 12,
          dailyOutreachLimit: 0,
          dailyXWatchChecksLimit: 0,
          schedule: customSchedule,
        });
        expect(updatedLimits).toMatchObject({
          dailyOutreachLimit: 0,
          dailyXWatchChecksLimit: 0,
          schedule: customSchedule,
        });
        expect(await limitsStore.settings.read()).toMatchObject({
          dailyOutreachLimit: 0,
          dailyXWatchChecksLimit: 0,
          schedule: customSchedule,
        });
        const morningClaim = await limitsStore.runs.claim({ trigger: 'scheduled', slot: '2026-11-15#morn', now: limitsAt });
        expect(morningClaim?.run.slot).toBe('2026-11-15#morn');
        expect(await limitsStore.runs.finish(morningClaim!.run.id, morningClaim!.generation, 'done', null, 0, limitsAt)).toBe(true);
        expect(await limitsStore.runs.claim({ trigger: 'scheduled', slot: '2026-11-15T07:00', now: limitsAt })).toBeNull();
        const limitsRev = proactiveSettingsRevision(updatedLimits);
        // dailyXWatchChecksLimit=0 blocks X-triggered wakes while ordinary wakes remain allowed.
        await expect(limitsQueue.reserveBatch({
          batchId: randomUUID(),
          sampleTime: () => ({ at: limitsAt, dayStart: limitsDayStart, quiet: false }),
          eventCount: 1,
          activationType: 'event',
          xWatchPromptWake: true,
          allowQuiet: true,
          minimumGapMs: 10 * 60_000,
          fallbackAllowed: 12,
          expectedPolicyRevision: limitsRev,
          worstCaseDkk: 0.2,
        })).resolves.toMatchObject({ allowed: false, reason: 'daily_budget' });
        await expect(limitsQueue.reserveBatch({
          batchId: randomUUID(),
          sampleTime: () => ({ at: limitsAt, dayStart: limitsDayStart, quiet: false }),
          eventCount: 1,
          activationType: 'event',
          allowQuiet: true,
          minimumGapMs: 10 * 60_000,
          fallbackAllowed: 12,
          expectedPolicyRevision: limitsRev,
          worstCaseDkk: 0.2,
        })).resolves.toMatchObject({ allowed: true });

        // Concurrent duplicate urgent spacing bypass inside 10m window: exactly 1 admitted, 1 spaced.
        const urgentAt = new Date(limitsAt.getTime() + 2 * 60_000);
        const bypassKey = 'urgent:' + 'f'.repeat(48);
        const urgentRace = await Promise.all([
          limitsQueue.reserveBatch({
            batchId: randomUUID(),
            sampleTime: () => ({ at: urgentAt, dayStart: limitsDayStart, quiet: false }),
            eventCount: 1,
            activationType: 'event',
            allowQuiet: true,
            minimumGapMs: 10 * 60_000,
            fallbackAllowed: 12,
            expectedPolicyRevision: limitsRev,
            worstCaseDkk: 0.2,
            urgentSpacingBypass: { key: bypassKey, reason: 'imminent_owner_event' },
          }),
          limitsQueue.reserveBatch({
            batchId: randomUUID(),
            sampleTime: () => ({ at: urgentAt, dayStart: limitsDayStart, quiet: false }),
            eventCount: 1,
            activationType: 'event',
            allowQuiet: true,
            minimumGapMs: 10 * 60_000,
            fallbackAllowed: 12,
            expectedPolicyRevision: limitsRev,
            worstCaseDkk: 0.2,
            urgentSpacingBypass: { key: bypassKey, reason: 'imminent_owner_event' },
          }),
        ]);
        expect(urgentRace.filter((r) => r.allowed)).toHaveLength(1);
        expect(urgentRace.filter((r) => r.urgentSpacingBypassed === 'imminent_owner_event')).toHaveLength(1);
        expect(urgentRace.filter((r) => !r.allowed && r.reason === 'spaced')).toHaveLength(1);
        expect(await limitsQueue.lastUrgentSpacingBypass!()).toMatchObject({ reason: 'imminent_owner_event' });

        // Concurrent X-watch prompt wakes when dailyXWatchChecksLimit=1: reservation-time atomic cap admits at most 1.
        const xEnabledRev = proactiveSettingsRevision(await limitsStore.settings.patch({ dailyXWatchChecksLimit: 1 }));
        const xAt = new Date(urgentAt.getTime() + 11 * 60_000);
        const xRace = await Promise.all([
          limitsQueue.reserveBatch({
            batchId: randomUUID(),
            sampleTime: () => ({ at: xAt, dayStart: limitsDayStart, quiet: false }),
            eventCount: 1,
            activationType: 'event',
            xWatchPromptWake: true,
            allowQuiet: true,
            minimumGapMs: 0,
            fallbackAllowed: 12,
            expectedPolicyRevision: xEnabledRev,
            worstCaseDkk: 0.2,
          }),
          limitsQueue.reserveBatch({
            batchId: randomUUID(),
            sampleTime: () => ({ at: xAt, dayStart: limitsDayStart, quiet: false }),
            eventCount: 1,
            activationType: 'event',
            xWatchPromptWake: true,
            allowQuiet: true,
            minimumGapMs: 0,
            fallbackAllowed: 12,
            expectedPolicyRevision: xEnabledRev,
            worstCaseDkk: 0.2,
          }),
        ]);
        expect(xRace.filter((r) => r.allowed)).toHaveLength(1);
        expect(xRace.filter((r) => !r.allowed && r.reason === 'daily_budget')).toHaveLength(1);
        expect(await limitsQueue.xWatchPromptBatchesSince(limitsDayStart)).toBe(1);

        await budgetStore.settings.patch({ sources: { mail: false } });
        await budgetStore.settings.patch({ sources: { mail: true } });
        const disabled = (await budgetStore.sources.list()).find(({ id }) => id === 'mail')!;
        expect(disabled).toMatchObject({
          state: 'stale',
          reason: 'source_disabled',
        });
        const invalidatedAt = new Date(disabled.invalidatedAt!);
        await budgetStore.sources.upsert({
          id: 'mail',
          label: 'Mail',
          enabled: true,
          state: 'ok',
          reason: null,
          observedAt: new Date(invalidatedAt.getTime() - 1).toISOString(),
          verifiedAt: invalidatedAt.toISOString(),
        });
        expect((await budgetStore.sources.list()).find(({ id }) => id === 'mail'))
          .toMatchObject({ state: 'stale' });
        await budgetStore.sources.upsert({
          id: 'mail',
          label: 'Mail',
          enabled: true,
          state: 'ok',
          reason: null,
          observedAt: new Date(invalidatedAt.getTime() - 1).toISOString(),
          verifiedAt: new Date(invalidatedAt.getTime() + 1).toISOString(),
        });
        expect((await budgetStore.sources.list()).find(({ id }) => id === 'mail'))
          .toMatchObject({
            state: 'ok',
            observedAt: new Date(invalidatedAt.getTime() - 1).toISOString(),
            verifiedAt: new Date(invalidatedAt.getTime() + 1).toISOString(),
          });

        // Standing-watch looks: counted per watch and day, with the wake's cost shared out afterwards.
        const dayStart = new Date(Date.now() - 3_600_000);
        const wake = randomUUID();
        await store.recordLook('Deploy of main', wake, new Date(), signal);
        await store.recordLook('Price', wake, new Date(Date.now() - 1000), signal);
        await store.recordLook('Price', randomUUID(), new Date(Date.now() - 2000), signal);
        await store.allocateRunCost(wake, 0.05, signal);
        const activity = await store.watchActivity(dayStart, signal);
        expect(activity.map(({ watch, looks, costDkk }) => ({ watch, looks, costDkk })).sort((a, b) => a.watch.localeCompare(b.watch)))
          .toEqual([{ watch: 'Deploy of main', looks: 1, costDkk: 0.05 }, { watch: 'Price', looks: 2, costDkk: 0.05 }]);
        expect(await store.watchActivity(new Date(Date.now() + 60_000), signal)).toEqual([]);

        const situations = createPiSituationStore(pool);
        const situation = parsePiSituationState({
          version: 1, asOf: at.toISOString(), summary: '', summaryRefIds: [],
          sources: sourceIds.map((id) => ({
            id, state: 'missing', observedAt: null, expiresAt: null, reason: 'not_observed', refIds: [],
          })),
          refs: [], facts: [], followUps: [],
        });
        const activation = {
          id: randomUUID(), type: 'event' as const, source: 'timer', at,
        };
        const policyRevision = proactiveSettingsRevision(await proactive.settings.read());
        const initialized = await Promise.all([
          situations.initialize(owner, situation, at, signal),
          situations.initialize(owner, situation, at, signal),
        ]);
        expect(initialized.map(({ revision }) => revision)).toEqual([1, 1]);
        const stored = await situations.commit({
          owner,
          expectedRevision: initialized[0].revision,
          expectedHash: initialized[0].hash,
          state: situation,
          activation,
          policyRevision,
          followUpActions: [],
          authoritativeRefs: [],
          observations: [],
        }, signal);
        expect(await situations.read(owner, signal)).toMatchObject({
          revision: 2, hash: stored.hash, lastActivation: { id: activation.id, type: 'event' },
        });

        const evidenceOwner = randomUUID();
        const evidenceStore = createProactiveStore(pool, evidenceOwner);
        const evidenceService = () => createPiSituationService({
          owner: evidenceOwner, store: createPiSituationStore(pool), proactive: evidenceStore, sources: [], now: () => at,
        });
        const observedAt = at.toISOString();
        await evidenceService().observe('mail', { source: 'mail', state: 'ok', reason: null, observedAt,
          facts: [{ ref: 'gmail-message:fixture', kind: 'mail', label: 'Mail', text: 'From Fixture | A client invoice for May', observedAt }],
        }, signal);
        const evidence = await evidenceService().read(signal);
        expect([...evidence.evidence!.values()]).toEqual([{ scope: 'work', subject: expect.stringMatching(/^20:[a-f0-9]{16}(?:,[a-f0-9]{16})*$/u) }]);
        expect(JSON.stringify(evidence.state)).not.toContain('A client invoice for May');
        // The observation commits an outbox row even when there are no follow-up actions.
        await expect(createProactiveEventStore(pool, evidenceOwner).reconcileSituationOutbox(at, signal))
          .resolves.toMatchObject({ pending: false });

        const boundedOwner = randomUUID();
        const boundedProactive = createProactiveStore(pool, boundedOwner);
        const boundedSettings = await boundedProactive.settings.read();
        const boundedObservedAt = at.toISOString();
        const makeBoundedState = (padding: number) => {
          const refs = (['factory', 'nutrition', 'location'] as const).flatMap((source) => {
            const count = source === 'factory' ? 8 : source === 'nutrition' ? 6 : 1;
            return Array.from({ length: count }, (_, index) => {
              const id = `${source}:fixture-${index}`;
              return {
                id, source, identity: `synthetic-${id}-${'x'.repeat(padding)}`,
                label: 'Synthetic source context', observedAt: boundedObservedAt, expiresAt: null,
                materialHash: 'a'.repeat(64), verifiedAt: boundedObservedAt,
              };
            });
          });
          return parsePiSituationState({
            version: 1, asOf: boundedObservedAt, summary: '', summaryRefIds: [],
            sources: sourceIds.map((id) => {
              const sourceRefs = refs.filter((ref) => ref.source === id);
              return {
                id, state: sourceRefs.length ? 'fresh' as const : 'missing' as const,
                observedAt: sourceRefs.length ? boundedObservedAt : null,
                ...(sourceRefs.length ? { verifiedAt: boundedObservedAt } : {}),
                expiresAt: null, reason: sourceRefs.length ? null : 'not_observed',
                refIds: sourceRefs.map(({ id: value }) => value),
              };
            }),
            refs,
            facts: [{
              id: 'fact:fixture', source: 'factory', refIds: ['factory:fixture-0'],
              text: 'Synthetic owner fact retained.', observedAt: boundedObservedAt, expiresAt: null, stale: false,
            }],
            followUps: [{
              id: 'follow:fixture', text: 'Synthetic owner follow-up retained.', dueAt: null,
              refIds: ['factory:fixture-0'],
            }],
          });
        };
        let boundedState: ReturnType<typeof parsePiSituationState> | undefined;
        let boundedBytes = 0;
        for (let padding = 0; padding <= 240; padding += 1) {
          try {
            const candidate = makeBoundedState(padding);
            const bytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
            if (bytes <= 7_990 && bytes > boundedBytes) {
              boundedState = candidate;
              boundedBytes = bytes;
            }
          } catch { /* Keep only schema-valid, bounded synthetic snapshots. */ }
        }
        expect(boundedState).toBeDefined();
        expect(boundedBytes).toBeGreaterThan(7_700);
        const boundedBlank = await situations.initialize(boundedOwner, situation, at, signal);
        const boundedAuthority = boundedState!.refs.map((ref) => ({
          ...ref, verifiedAt: ref.verifiedAt!, activatedAt: ref.verifiedAt!, invalidatedAt: null, staleReason: null,
        }));
        const boundedObservations = (['factory', 'nutrition', 'location'] as const).map((source) => ({
          source, state: 'ok' as const, reason: null, observedAt: boundedObservedAt, verifiedAt: boundedObservedAt,
        }));
        await situations.commit({
          owner: boundedOwner,
          expectedRevision: boundedBlank.revision,
          expectedHash: boundedBlank.hash,
          state: boundedState!,
          activation: { id: randomUUID(), type: 'event', source: 'timer', at },
          policyRevision: proactiveSettingsRevision(boundedSettings),
          followUpActions: [],
          authoritativeRefs: boundedAuthority,
          observations: boundedObservations,
        }, signal);
        const boundedService = createPiSituationService({
          owner: boundedOwner, store: situations, proactive: boundedProactive, sources: [], now: () => at,
        });
        const boundedQueue = createProactiveEventStore(pool, boundedOwner);
        boundedService.attachEvents(boundedQueue);
        await boundedService.synchronizeFollowUps(signal);
        await expect(boundedQueue.reconcileSituationOutbox(at, signal))
          .resolves.toMatchObject({ pending: false });
        const boundedTodoResult = {
          source: 'todos' as const, state: 'ok' as const, reason: null, observedAt: boundedObservedAt,
          facts: Array.from({ length: 35 }, (_, index) => ({
            ref: `vault-task:integration-${index}`, identity: `vault-task:integration-${index}`,
            kind: 'commitment' as const, label: 'Synthetic task', text: `Synthetic task ${index}`,
            observedAt: boundedObservedAt,
          })),
        };
        await expect(boundedService.observe('todos', boundedTodoResult, signal))
          .resolves.toMatchObject({ changed: true, admissible: true });
        const boundedRow = await pool.request()
          .input('owner', sql.UniqueIdentifier, boundedOwner)
          .query<{ state_json: string }>(`SELECT state_json FROM dbo.pi_situational_state WHERE owner_object_id=@owner;`);
        const persistedBoundedState = parsePiSituationState(JSON.parse(boundedRow.recordset[0]!.state_json));
        expect(Buffer.byteLength(JSON.stringify(persistedBoundedState), 'utf8')).toBeLessThanOrEqual(8_192);
        expect(persistedBoundedState.refs.length).toBeLessThanOrEqual(48);
        expect(persistedBoundedState.facts).toEqual(boundedState!.facts);
        expect(persistedBoundedState.followUps).toEqual(boundedState!.followUps);
        const persistedTodoRefIds = persistedBoundedState.sources.find(({ id }) => id === 'todos')!.refIds;
        expect(persistedTodoRefIds.length).toBeLessThanOrEqual(8);
        expect(persistedTodoRefIds.length).toBeGreaterThan(0);
        expect(persistedTodoRefIds.every((id) =>
          persistedBoundedState.refs.some((ref) => ref.id === id && ref.source === 'todos'))).toBe(true);
        expect(persistedBoundedState.facts.every((fact) =>
          fact.refIds.every((id) => persistedBoundedState.refs.some((ref) => ref.id === id)))).toBe(true);
        expect(persistedBoundedState.followUps.every((followUp) =>
          followUp.refIds.every((id) => persistedBoundedState.refs.some((ref) => ref.id === id)))).toBe(true);
        await expect(boundedService.observe('todos', boundedTodoResult, signal))
          .resolves.toMatchObject({ changed: false, admissible: true });
        const durableAuthority = await pool.request()
          .input('owner', sql.UniqueIdentifier, boundedOwner)
          .query<{ source_id: string; refs: number }>(`SELECT source_id, COUNT(*) refs
            FROM dbo.pi_situation_ref_authority
            WHERE owner_object_id=@owner AND activated_at IS NOT NULL AND invalidated_at IS NULL
            GROUP BY source_id;`);
        expect(durableAuthority.recordset.reduce((total, row) => total + row.refs, 0)).toBe(23);
        expect(durableAuthority.recordset.find(({ source_id }) => source_id === 'todos')?.refs).toBe(8);
        const laterObservedAt = new Date(at.getTime() + 1_000);
        const laterTodoService = createPiSituationService({
          owner: boundedOwner, store: situations, proactive: boundedProactive, sources: [], now: () => laterObservedAt,
        });
        const laterTodoResult = {
          ...boundedTodoResult,
          observedAt: laterObservedAt.toISOString(),
          facts: boundedTodoResult.facts.map((fact) => ({ ...fact, observedAt: laterObservedAt.toISOString() })),
        };
        await expect(laterTodoService.observe('todos', laterTodoResult, signal))
          .resolves.toMatchObject({ admissible: true });
        const laterTodoStateRow = await pool.request()
          .input('owner', sql.UniqueIdentifier, boundedOwner)
          .query<{ state_json: string }>(`SELECT state_json FROM dbo.pi_situational_state WHERE owner_object_id=@owner;`);
        const laterTodoState = parsePiSituationState(JSON.parse(laterTodoStateRow.recordset[0]!.state_json));
        const laterTodoRefIds = laterTodoState.sources.find(({ id }) => id === 'todos')!.refIds;
        expect(laterTodoRefIds.length).toBeGreaterThan(0);
        expect(laterTodoRefIds.every((id) => laterTodoState.refs.find(({ id: value }) => value === id)?.verifiedAt ===
          laterObservedAt.toISOString())).toBe(true);
        expect((await pool.request()
          .input('owner', sql.UniqueIdentifier, boundedOwner)
          .input('verifiedAt', sql.DateTime2, laterObservedAt)
          .query<{ refs: number }>(`SELECT COUNT(*) AS refs FROM dbo.pi_situation_ref_authority
            WHERE owner_object_id=@owner AND source_id=N'todos' AND activated_at IS NOT NULL
              AND invalidated_at IS NULL AND verified_at=@verifiedAt;`))
          .recordset[0]?.refs).toBe(8);
        await boundedService.synchronizeFollowUps(signal);
        await expect(boundedQueue.reconcileSituationOutbox(at, signal))
          .resolves.toMatchObject({ pending: false });
        expect((await pool.request()
          .input('owner', sql.UniqueIdentifier, boundedOwner)
          .query<{ pending: number }>(`SELECT COUNT(*) AS pending FROM dbo.pi_situation_outbox
            WHERE owner_object_id = @owner AND applied_at IS NULL;`))
          .recordset[0]?.pending).toBe(0);

        const { state: fullState, bytes: fullBytes } = buildFullSituationState(boundedObservedAt);
        expect(fullBytes).toBeGreaterThan(8_150);
        expect(fullBytes).toBeLessThanOrEqual(8_192);
        const fullAuthority = fullState.refs.map((ref) => ({
          ...ref, verifiedAt: ref.verifiedAt!, activatedAt: ref.verifiedAt!, invalidatedAt: null, staleReason: null,
        }));
        const readFullState = async (stateOwner: string) => parsePiSituationState(JSON.parse((await pool.request()
          .input('owner', sql.UniqueIdentifier, stateOwner)
          .query<{ state_json: string }>(`SELECT state_json FROM dbo.pi_situational_state WHERE owner_object_id=@owner;`))
          .recordset[0]!.state_json));
        for (const firstCount of [2, 0]) {
          // The compact context is so full that no source metadata fits, yet source changes must still reach the queue.
          const fullOwner = randomUUID();
          const fullProactive = createProactiveStore(pool, fullOwner);
          const fullBlank = await situations.initialize(fullOwner, situation, at, signal);
          await situations.commit({
            owner: fullOwner,
            expectedRevision: fullBlank.revision,
            expectedHash: fullBlank.hash,
            state: fullState,
            activation: { id: randomUUID(), type: 'event', source: 'timer', at },
            policyRevision: proactiveSettingsRevision(await fullProactive.settings.read()),
            followUpActions: [],
            authoritativeRefs: fullAuthority,
            observations: (['factory', 'nutrition', 'location'] as const).map((source) => ({
              source, state: 'ok' as const, reason: null, observedAt: boundedObservedAt, verifiedAt: boundedObservedAt,
            })),
          }, signal);
          let clock = new Date(at.getTime() + 60_000);
          const fullService = createPiSituationService({
            owner: fullOwner, store: situations, proactive: fullProactive, sources: [], now: () => clock,
          });
          const itinerary = (index: number, text = `Synthetic item ${index}`) => ({
            ref: `travel:synthetic-${index}`, identity: `travel:synthetic-${index}`, kind: 'travel' as const,
            label: 'Synthetic itinerary', text, observedAt: clock.toISOString(),
          });
          let itineraryFacts = Array.from({ length: firstCount }, (_, index) => itinerary(index));
          const queued: { source: string; kind: string }[] = [];
          const warnings: Record<string, unknown>[] = [];
          const fullQueue = createProactiveEventStore(pool, fullOwner);
          const poller = createSourceChangePoller({
            sources: [{ id: 'travel', label: 'Travel', async read() {
              return { source: 'travel', state: 'ok', reason: null, observedAt: clock.toISOString(), facts: itineraryFacts };
            } }],
            sink: { enqueue: async (event) => {
              if (event.kind === 'observation.baseline') await fullQueue.enqueue(event, clock);
              else queued.push(event);
            } },
            queue: fullQueue,
            now: () => clock,
            settings: async () => defaultProactiveSettings(),
            observe: (source, result, abort) => fullService.observe(source, result, abort),
            logger: { warn: (data) => { warnings.push(data); } },
          });
          const advance = () => { clock = new Date(clock.getTime() + 60_000); };

          await poller.poll();
          expect(warnings).toEqual([]);
          const afterFirst = await readFullState(fullOwner);
          expect(Buffer.byteLength(JSON.stringify(afterFirst), 'utf8')).toBeLessThanOrEqual(8_192);
          expect(afterFirst.refs.map(({ id }) => id)).toEqual(fullState.refs.map(({ id }) => id));
          expect(afterFirst.facts).toEqual(fullState.facts);
          expect(afterFirst.sources.find(({ id }) => id === 'travel')).toMatchObject({ state: 'missing', observedAt: null });
          expect(await fullProactive.sources.list()).toContainEqual(expect.objectContaining({ id: 'travel', state: 'ok' }));
          expect(await fullQueue.hasSource('travel', 'observation.baseline')).toBe(firstCount === 0);
          expect((await fullQueue.recovery(clock)).pending).toBe(0);
          expect(queued).toHaveLength(0);

          advance();
          itineraryFacts = firstCount > 0
            ? itineraryFacts.map((entry, index) => index === 0 ? itinerary(0, 'Synthetic item 0 changed') : entry)
            : [itinerary(0)];
          await poller.poll();
          expect(warnings).toEqual([]);
          expect(queued).toHaveLength(1);
          expect(queued[0]).toMatchObject({ source: 'travel', kind: 'observation.changed' });

          advance();
          await poller.poll();
          expect(warnings).toEqual([]);
          expect(queued).toHaveLength(1);
          const afterThird = await readFullState(fullOwner);
          expect(Buffer.byteLength(JSON.stringify(afterThird), 'utf8')).toBeLessThanOrEqual(8_192);
          expect(afterThird.refs.map(({ id }) => id)).toEqual(fullState.refs.map(({ id }) => id));
          expect(afterThird.facts).toEqual(fullState.facts);
          expect((await pool.request()
            .input('owner', sql.UniqueIdentifier, fullOwner)
            .query<{ refs: number }>(`SELECT COUNT(*) AS refs FROM dbo.pi_situation_ref_authority
              WHERE owner_object_id=@owner AND source_id=N'travel' AND activated_at IS NOT NULL
                AND invalidated_at IS NULL;`))
            .recordset[0]?.refs).toBe(firstCount > 0 ? firstCount : 1);
          // The ledger-wide pending-outbox check further down expects every situation commit to be reconciled.
          await expect(fullQueue.reconcileSituationOutbox(clock, signal))
            .resolves.toMatchObject({ pending: false });
        }

        const legacyOwner = randomUUID();
        await situations.initialize(legacyOwner, situation, at, signal);
        const legacy = structuredClone(situation);
        legacy.summary = 'Legacy bearerToken=fixture-secret';
        legacy.summaryRefIds = ['memory:fact-ref'];
        legacy.sources.find(({ id }) => id === 'memory')!.state = 'fresh';
        legacy.sources.find(({ id }) => id === 'memory')!.observedAt = at.toISOString();
        legacy.sources.find(({ id }) => id === 'memory')!.reason = 'provider api_token=fixture-secret';
        legacy.sources.find(({ id }) => id === 'memory')!.refIds = [
          'memory:unsafe-ref',
          'memory:fact-ref',
          'memory:follow-ref',
        ];
        legacy.refs.push({
          id: 'memory:unsafe-ref',
          source: 'memory',
          identity: 'memory:unsafe-ref',
          label: 'githubApiTokenValue',
          observedAt: at.toISOString(),
          expiresAt: null,
        }, {
          id: 'memory:fact-ref',
          source: 'memory',
          identity: 'memory:fact-ref',
          label: 'Appointment preference',
          observedAt: at.toISOString(),
          expiresAt: null,
        }, {
          id: 'memory:follow-ref',
          source: 'memory',
          identity: 'memory:follow-ref',
          label: 'Appointment follow-up',
          observedAt: at.toISOString(),
          expiresAt: null,
        });
        legacy.facts.push({
          id: 'fact:legacy-memory',
          source: 'memory',
          refIds: ['memory:fact-ref'],
          text: 'auth_token=fixture-secret',
          observedAt: at.toISOString(),
          expiresAt: null,
          stale: false,
        });
        legacy.followUps.push({
          id: 'follow:legacy-memory',
          text: 'Remember the api_token=fixture-secret.',
          dueAt: null,
          refIds: ['memory:follow-ref'],
        });
        const legacyHash = piSituationHash(legacy);
        await pool.request()
          .input('owner', sql.UniqueIdentifier, legacyOwner)
          .input('state', sql.NVarChar(sql.MAX), JSON.stringify(legacy))
          .input('hash', sql.Char(64), legacyHash)
          .query(`UPDATE dbo.pi_situational_state
            SET state_json=@state, content_hash=@hash
            WHERE owner_object_id=@owner;`);

        const memoryProactive = createMemoryProactiveStore(legacyOwner);
        const situationService = createPiSituationService({
          owner: legacyOwner,
          store: situations,
          proactive: memoryProactive,
          sources: [],
          now: () => at,
        });
        const registry = createPiTurnRegistry();
        const activations = createPiActivationService({ registry, situation: situationService });
        for (const [type, source] of [
          ['chat', 'chat'],
          ['voice', 'voice'],
          ['scheduled', 'timer'],
        ] as const) {
          const started = await activations.begin({
            type,
            source,
            ownerObjectId: legacyOwner,
            sessionId: `session-${type}`,
            messageId: type === 'scheduled' ? '' : `message-${type}`,
            signal,
          });
          expect(started.context).not.toContain('api_token');
          expect(started.context).not.toContain('auth_token');
          expect(started.context).not.toContain('bearerToken');
          expect(started.context).not.toContain('githubApiTokenValue');
          registry.close(started.grant.turn);
        }
        const migratedRow = await pool.request()
          .input('owner', sql.UniqueIdentifier, legacyOwner)
          .query<{ revision: string; state_json: string; content_hash: string }>(
            `SELECT revision, state_json, content_hash
              FROM dbo.pi_situational_state WHERE owner_object_id=@owner;`,
          );
        const migratedState = JSON.parse(migratedRow.recordset[0]!.state_json) as ReturnType<typeof parsePiSituationState>;
        expect(Number(migratedRow.recordset[0]!.revision)).toBe(2);
        expect(migratedRow.recordset[0]!.content_hash.trim()).toBe(piSituationHash(migratedState));
        expect(migratedState.summary).toBe('');
        expect(migratedState.sources.find(({ id }) => id === 'memory')?.reason).toBeNull();
        expect(migratedState.refs.map(({ id }) => id)).not.toContain('memory:unsafe-ref');
        expect(migratedState.refs.filter(({ source }) => source === 'memory')).toHaveLength(2);
        expect(migratedState.facts.some(({ source }) => source === 'memory')).toBe(false);
        expect(migratedState.followUps.some(({ id }) => id === 'follow:legacy-memory')).toBe(false);
        await expect(situations.commit({
          owner, expectedRevision: 1, expectedHash: initialized[0].hash, state: situation,
          activation: { ...activation, id: randomUUID() },
          policyRevision,
          followUpActions: [],
          authoritativeRefs: [],
          observations: [],
        }, signal)).rejects.toMatchObject({ code: 'conflict' });
        await proactive.settings.patch({ brainInstructions: 'Check upcoming deadlines.' });
        await proactive.settings.patch({ suggestionScope: 'work' });
        expect((await proactive.settings.read()).brainInstructions).toBe('Check upcoming deadlines.');
        await expect(situations.commit({
          owner,
          expectedRevision: stored.revision,
          expectedHash: stored.hash,
          state: situation,
          activation: { ...activation, id: randomUUID() },
          policyRevision,
          followUpActions: [],
          authoritativeRefs: [],
          observations: [],
        }, signal)).rejects.toMatchObject({ code: 'conflict' });
        const currentPolicy = proactiveSettingsRevision(await proactive.settings.read());
        const dueAt = new Date(at.getTime() + 60_000);
        const followUpState = parsePiSituationState({
          ...situation,
          sources: situation.sources.map((entry) => entry.id === 'calendar' ? {
            ...entry,
            state: 'fresh',
            observedAt: at.toISOString(),
            reason: null,
            refIds: ['calendar-event:flight'],
          } : entry),
          refs: [{
            id: 'calendar-event:flight',
            source: 'calendar',
            identity: 'calendar-event:flight',
            label: 'Flight',
            observedAt: at.toISOString(),
            expiresAt: null,
            materialHash: 'f'.repeat(64),
            verifiedAt: at.toISOString(),
          }],
          followUps: [{
            id: 'follow:flight',
            text: 'Check in.',
            dueAt: dueAt.toISOString(),
            refIds: ['calendar-event:flight'],
          }],
        });
        const followUpAuthority = followUpState.refs.map((ref) => ({
          ...ref,
          verifiedAt: ref.verifiedAt!,
          activatedAt: ref.verifiedAt!,
          invalidatedAt: null,
          staleReason: null,
        }));
        await expect(situations.commit({
          owner,
          expectedRevision: stored.revision,
          expectedHash: stored.hash,
          state: followUpState,
          activation: { ...activation, id: randomUUID() },
          policyRevision: currentPolicy,
          followUpActions: [],
          authoritativeRefs: [],
          observations: [],
        }, signal)).rejects.toMatchObject({ code: 'invalid' });
        expect((await situations.read(owner, signal))?.revision).toBe(stored.revision);
        await expect(situations.commit({
          owner,
          expectedRevision: stored.revision,
          expectedHash: stored.hash,
          state: followUpState,
          activation: { ...activation, id: randomUUID() },
          policyRevision: currentPolicy,
          followUpActions: [{
            operation: 'upsert',
            followUpId: 'follow:flight',
            event: {
              source: 'followup',
              kind: 'commitment.due',
              identity: 'pi-followup:follow:flight',
              material: { blob: 'x'.repeat(40_000) },
              dedupeKey: 'pi-followup:follow:flight:rollback',
              summary: 'Rollback probe.',
              detail: {},
              occurredAt: dueAt.toISOString(),
              notBeforeAt: dueAt.toISOString(),
            },
          }],
          authoritativeRefs: followUpAuthority,
          observations: [{
            source: 'calendar',
            state: 'ok',
            reason: null,
            observedAt: at.toISOString(),
            verifiedAt: at.toISOString(),
          }],
        }, signal)).rejects.toThrow();
        const atomic = await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .query<{
            revision: number;
            authority: number;
            statuses: number;
            outbox: number;
          }>(`SELECT
            (SELECT CONVERT(int, revision) FROM dbo.pi_situational_state
              WHERE owner_object_id = @owner) AS revision,
            (SELECT COUNT(*) FROM dbo.pi_situation_ref_authority WHERE owner_object_id = @owner) AS authority,
            (SELECT COUNT(*) FROM dbo.proactive_source_status WHERE owner_object_id = @owner) AS statuses,
            (SELECT COUNT(*) FROM dbo.pi_situation_outbox WHERE owner_object_id = @owner) AS outbox;`);
        expect(atomic.recordset[0]).toEqual({
          revision: stored.revision,
          authority: 0,
          statuses: 0,
          outbox: 1,
        });
        await situations.recordLookupAuthority(
          owner,
          followUpAuthority[0]!,
          currentPolicy,
          signal,
        );
        const pending = await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .query<{ active: number; pending: number; statuses: number }>(`
            SELECT
              SUM(CASE WHEN activated_at IS NULL THEN 0 ELSE 1 END) AS active,
              SUM(CASE WHEN activated_at IS NULL AND invalidated_at IS NULL THEN 1 ELSE 0 END) AS pending,
              (SELECT COUNT(*) FROM dbo.proactive_source_status
                WHERE owner_object_id = @owner) AS statuses
            FROM dbo.pi_situation_ref_authority
            WHERE owner_object_id = @owner;`);
        expect(pending.recordset[0]).toEqual({ active: 0, pending: 1, statuses: 0 });
        const pendingRead = await situations.read(owner, signal, { refs: followUpAuthority });
        expect(pendingRead?.authoritativeRefs).toEqual([
          expect.objectContaining({
            id: 'calendar-event:flight',
            source: 'calendar',
            verifiedAt: at.toISOString(),
            materialHash: expect.any(String),
            activatedAt: null,
            invalidatedAt: null,
          }),
        ]);
        const patchService = createPiSituationService({
          owner,
          store: situations,
          proactive,
          sources: [],
          now: () => at,
        });
        patchService.attachEvents(queue);
        const queuedPatch = await patchService.patch({
          expectedRevision: stored.revision,
          expectedHash: stored.hash,
          policyRevision: currentPolicy,
          patch: {
            upsertRefs: [followUpState.refs[0]],
            upsertFollowUps: followUpState.followUps,
          },
          activation: { ...activation, id: randomUUID() },
        }, signal);
        const queued = queuedPatch.record;
        const activated = await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .query<{ active: number; pending: number }>(`SELECT
            SUM(CASE WHEN activated_at IS NULL THEN 0 ELSE 1 END) AS active,
            SUM(CASE WHEN activated_at IS NULL THEN 1 ELSE 0 END) AS pending
          FROM dbo.pi_situation_ref_authority
          WHERE owner_object_id = @owner AND invalidated_at IS NULL;`);
        expect(activated.recordset[0]).toEqual({ active: 1, pending: 0 });
        await expect(situations.commit({
          owner,
          expectedRevision: queued.revision,
          expectedHash: queued.hash,
          state: situation,
          activation: { ...activation, id: randomUUID() },
          policyRevision: currentPolicy,
          followUpActions: [],
          authoritativeRefs: [],
          observations: [{
            source: 'calendar',
            state: 'unavailable',
            reason: 'stale_provider_result',
            observedAt: null,
            verifiedAt: new Date(at.getTime() - 1).toISOString(),
          }],
        }, signal)).rejects.toMatchObject({ code: 'conflict' });
        expect((await situations.read(owner, signal))?.revision).toBe(queued.revision);
        const reconciled = await Promise.all([
          queue.reconcileSituationOutbox(at, signal),
          queue.reconcileSituationOutbox(at, signal),
        ]);
        expect(reconciled.filter(({ changed }) => changed)).toHaveLength(1);
        expect(reconciled.every(({ pending }) => !pending)).toBe(true);
        expect(await queue.nextDueAt()).toEqual(dueAt);
        const cancelled = await situations.commit({
          owner,
          expectedRevision: queued.revision,
          expectedHash: queued.hash,
          state: situation,
          activation: { ...activation, id: randomUUID() },
          policyRevision: currentPolicy,
          followUpActions: [{
            operation: 'cancel',
            followUpId: 'follow:flight',
            identity: 'pi-followup:follow:flight',
          }],
          authoritativeRefs: [],
          observations: [],
        }, signal);
        await expect(queue.reconcileSituationOutbox(
          new Date(at.getTime() + 1),
          signal,
        )).resolves.toMatchObject({ changed: true, pending: false });
        expect(await queue.nextDueAt()).toBeNull();
        expect(cancelled.revision).toBe(4);
        const reactivated = await situations.commit({
          owner,
          expectedRevision: cancelled.revision,
          expectedHash: cancelled.hash,
          state: followUpState,
          activation: { ...activation, id: randomUUID() },
          policyRevision: currentPolicy,
          followUpActions: [{
            operation: 'upsert',
            followUpId: 'follow:flight',
            event: {
              source: 'followup',
              kind: 'commitment.due',
              identity: 'pi-followup:follow:flight',
              material: { text: 'Check in.', dueAt: dueAt.toISOString() },
              dedupeKey: 'pi-followup:follow:flight:v1',
              summary: 'Check in.',
              detail: { followUpId: 'follow:flight', evidenceSources: ['calendar'] },
              occurredAt: dueAt.toISOString(),
              notBeforeAt: dueAt.toISOString(),
            },
          }],
          authoritativeRefs: followUpAuthority,
          observations: [],
        }, signal);
        await expect(queue.reconcileSituationOutbox(
          new Date(at.getTime() + 2),
          signal,
        )).resolves.toMatchObject({ changed: true, pending: false });
        expect(await queue.nextDueAt()).toEqual(dueAt);
        expect(reactivated.revision).toBe(5);
        const oldGeneration = await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .query<{ id: string }>(`SELECT id FROM dbo.proactive_events
            WHERE owner_object_id = @owner AND source = N'followup'
              AND processed_at IS NULL;`);
        await proactive.settings.patch({ sources: { calendar: false } });
        await queue.reconcileSituationOutbox(new Date(), signal);
        expect(await queue.nextDueAt()).toBeNull();
        const invalidatedAuthority = await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .query<{ invalidated_at: Date | null; stale_reason: string | null }>(`
            SELECT invalidated_at, stale_reason
            FROM dbo.pi_situation_ref_authority
            WHERE owner_object_id = @owner AND source_id = N'calendar';`);
        expect(invalidatedAuthority.recordset[0]).toMatchObject({
          invalidated_at: expect.any(Date),
          stale_reason: 'source_disabled',
        });
        await proactive.settings.patch({ sources: { calendar: true } });
        const calendarStatus = (await proactive.sources.list())
          .find(({ id }) => id === 'calendar')!;
        const reverifiedAt = new Date(Date.parse(calendarStatus.invalidatedAt!) + 1);
        const reverifiedState = parsePiSituationState({
          ...followUpState,
          refs: followUpState.refs.map((ref) => ({
            ...ref,
            verifiedAt: reverifiedAt.toISOString(),
          })),
        });
        const reverifiedAuthority = reverifiedState.refs.map((ref) => ({
          ...ref,
          verifiedAt: ref.verifiedAt!,
          activatedAt: ref.verifiedAt!,
          invalidatedAt: null,
          staleReason: null,
        }));
        const reenabledPolicy = proactiveSettingsRevision(await proactive.settings.read());
        const reenabled = await situations.commit({
          owner,
          expectedRevision: reactivated.revision,
          expectedHash: reactivated.hash,
          state: reverifiedState,
          activation: { ...activation, id: randomUUID() },
          policyRevision: reenabledPolicy,
          followUpActions: [{
            operation: 'upsert',
            followUpId: 'follow:flight',
            event: {
              source: 'followup',
              kind: 'commitment.due',
              identity: 'pi-followup:follow:flight',
              material: { text: 'Check in.', dueAt: dueAt.toISOString() },
              dedupeKey: 'pi-followup:follow:flight:v1',
              summary: 'Check in.',
              detail: { followUpId: 'follow:flight', evidenceSources: ['calendar'] },
              occurredAt: dueAt.toISOString(),
              notBeforeAt: dueAt.toISOString(),
            },
          }],
          authoritativeRefs: reverifiedAuthority,
          observations: [{
            source: 'calendar',
            state: 'ok',
            reason: null,
            observedAt: at.toISOString(),
            verifiedAt: reverifiedAt.toISOString(),
          }],
        }, signal);
        await expect(queue.reconcileSituationOutbox(reverifiedAt, signal))
          .resolves.toMatchObject({ pending: false });
        const newGeneration = await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .query<{ id: string }>(`SELECT id FROM dbo.proactive_events
            WHERE owner_object_id = @owner AND source = N'followup'
              AND processed_at IS NULL;`);
        expect(newGeneration.recordset[0]?.id).not.toBe(oldGeneration.recordset[0]?.id);
        expect(reenabled.state.refs[0]).toMatchObject({
          observedAt: at.toISOString(),
          verifiedAt: reverifiedAt.toISOString(),
        });
        expect((await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .query<{ receipts: number; stale: number }>(`SELECT
            COUNT(*) AS receipts,
            SUM(CASE WHEN invalidated_at IS NULL THEN 0 ELSE 1 END) AS stale
          FROM dbo.pi_situation_ref_authority
          WHERE owner_object_id = @owner AND source_id = N'calendar';`))
          .recordset[0]).toEqual({ receipts: 2, stale: 1 });
        expect((await pool.request()
          .query<{ pending: number }>(`SELECT COUNT(*) AS pending
            FROM dbo.pi_situation_outbox
            WHERE applied_at IS NULL;`))
          .recordset[0]?.pending).toBe(0);
        const lookupOwner = randomUUID();
        const lookupProactive = createProactiveStore(pool, lookupOwner);
        const lookupQueue = createProactiveEventStore(pool, lookupOwner);
        const lookupService = createPiSituationService({
          owner: lookupOwner,
          store: situations,
          proactive: lookupProactive,
          sources: [],
          now: () => at,
        });
        lookupService.attachEvents(lookupQueue);
        const lookupInitial = await situations.initialize(lookupOwner, situation, at, signal);
        const lookupPolicy = proactiveSettingsRevision(await lookupProactive.settings.read());
        const firstLookup = {
          id: 'calendar:ambiguous',
          source: 'calendar' as const,
          identity: 'calendar-event:ambiguous',
          label: 'First',
          observedAt: at.toISOString(),
          expiresAt: null,
          materialHash: 'a'.repeat(64),
          verifiedAt: at.toISOString(),
          activatedAt: null,
          invalidatedAt: null,
          staleReason: null,
        };
        await situations.recordLookupAuthority(
          lookupOwner,
          firstLookup,
          lookupPolicy,
          signal,
        );
        const beforeFirstPatch = await situations.read(lookupOwner, signal, { refs: [firstLookup] });
        expect(beforeFirstPatch?.authoritativeRefs).toEqual([
          expect.objectContaining({
            id: firstLookup.id,
            materialHash: firstLookup.materialHash,
            activatedAt: null,
          }),
        ]);
        const firstRef = {
          id: firstLookup.id,
          source: firstLookup.source,
          identity: firstLookup.identity,
          label: firstLookup.label,
          observedAt: firstLookup.observedAt,
          expiresAt: firstLookup.expiresAt,
          materialHash: firstLookup.materialHash,
          verifiedAt: firstLookup.verifiedAt,
        };
        const firstPatch = await lookupService.patch({
          expectedRevision: lookupInitial.revision,
          expectedHash: lookupInitial.hash,
          policyRevision: lookupPolicy,
          patch: { upsertRefs: [firstRef] },
          activation: { ...activation, id: randomUUID() },
        }, signal);
        await lookupService.synchronizeFollowUps(signal);
        const secondVerifiedAt = new Date(at.getTime() + 1).toISOString();
        const secondLookup = {
          ...firstLookup,
          label: 'Second',
          materialHash: 'b'.repeat(64),
          verifiedAt: secondVerifiedAt,
        };
        const thirdLookup = {
          ...firstLookup,
          label: 'Third',
          materialHash: 'c'.repeat(64),
          verifiedAt: secondVerifiedAt,
        };
        await situations.recordLookupAuthority(
          lookupOwner,
          secondLookup,
          lookupPolicy,
          signal,
        );
        await situations.recordLookupAuthority(
          lookupOwner,
          thirdLookup,
          lookupPolicy,
          signal,
        );
        const beforeExactPatch = await situations.read(lookupOwner, signal, { refs: [secondLookup, thirdLookup] });
        expect(beforeExactPatch?.authoritativeRefs).toHaveLength(3);
        expect(beforeExactPatch?.authoritativeRefs.filter(({ activatedAt }) =>
          activatedAt === null)).toHaveLength(2);
        const secondRef = {
          id: secondLookup.id,
          source: secondLookup.source,
          identity: secondLookup.identity,
          label: secondLookup.label,
          observedAt: secondLookup.observedAt,
          expiresAt: secondLookup.expiresAt,
          materialHash: secondLookup.materialHash,
          verifiedAt: secondLookup.verifiedAt,
        };
        const exactPatch = await lookupService.patch({
          expectedRevision: firstPatch.record.revision,
          expectedHash: firstPatch.record.hash,
          policyRevision: lookupPolicy,
          patch: { upsertRefs: [secondRef] },
          activation: { ...activation, id: randomUUID() },
        }, signal);
        await lookupService.synchronizeFollowUps(signal);
        expect(exactPatch.record.state.refs[0]).toMatchObject({
          id: secondLookup.id,
          materialHash: secondLookup.materialHash,
          verifiedAt: secondLookup.verifiedAt,
          label: 'Second',
        });
        const exactRead = await situations.read(lookupOwner, signal, { refs: [firstRef, thirdLookup] });
        expect(exactRead?.authoritativeRefs.find(({ materialHash }) =>
          materialHash === secondLookup.materialHash)).toMatchObject({
          activatedAt: expect.any(String),
          invalidatedAt: null,
        });
        expect(exactRead?.authoritativeRefs.find(({ materialHash }) =>
          materialHash === firstLookup.materialHash)).toMatchObject({
          activatedAt: expect.any(String),
          invalidatedAt: expect.any(String),
        });
        expect(exactRead?.authoritativeRefs.find(({ materialHash }) =>
          materialHash === thirdLookup.materialHash)).toMatchObject({
          activatedAt: null,
          invalidatedAt: null,
        });
        expect((await pool.request()
          .input('owner', sql.UniqueIdentifier, lookupOwner)
          .query<{ pending: number }>(`SELECT COUNT(*) AS pending
            FROM dbo.pi_situation_outbox
            WHERE owner_object_id = @owner AND applied_at IS NULL;`))
          .recordset[0]?.pending).toBe(0);

        // Non-default daily limits (including 0) are part of the policy revision that both situation writers re-read.
        const limitedOwner = randomUUID();
        const limitedProactive = createProactiveStore(pool, limitedOwner);
        const defaultPolicy = proactiveSettingsRevision(await limitedProactive.settings.read());
        const outreachOnlyPolicy = proactiveSettingsRevision(
          await limitedProactive.settings.patch({ dailyOutreachLimit: 0 }),
        );
        const limitedPolicy = proactiveSettingsRevision(
          await limitedProactive.settings.patch({ dailyXWatchChecksLimit: 7 }),
        );
        expect(new Set([defaultPolicy, outreachOnlyPolicy, limitedPolicy]).size).toBe(3);
        const limitedBlank = await situations.initialize(limitedOwner, situation, at, signal);
        const limitedCommit = (policyRevision: string) => situations.commit({
          owner: limitedOwner,
          expectedRevision: limitedBlank.revision,
          expectedHash: limitedBlank.hash,
          state: situation,
          activation: { ...activation, id: randomUUID() },
          policyRevision,
          followUpActions: [],
          authoritativeRefs: [],
          observations: [],
        }, signal);
        await expect(limitedCommit(defaultPolicy)).rejects.toMatchObject({ code: 'conflict' });
        await expect(limitedCommit(outreachOnlyPolicy)).rejects.toMatchObject({ code: 'conflict' });
        const limitedStored = await limitedCommit(limitedPolicy);
        expect(limitedStored.revision).toBe(limitedBlank.revision + 1);

        const limitedLookup = { ...firstLookup, id: 'calendar:limited', identity: 'calendar-event:limited' };
        await expect(situations.recordLookupAuthority(limitedOwner, limitedLookup, defaultPolicy, signal))
          .rejects.toMatchObject({ code: 'conflict' });
        await expect(situations.recordLookupAuthority(limitedOwner, limitedLookup, outreachOnlyPolicy, signal))
          .rejects.toMatchObject({ code: 'conflict' });
        await situations.recordLookupAuthority(limitedOwner, limitedLookup, limitedPolicy, signal);
        // A receipt for a ref the state does not hold is read by naming it.
        expect((await situations.read(limitedOwner, signal, { refs: [limitedLookup] }))?.authoritativeRefs)
          .toEqual([expect.objectContaining({ id: limitedLookup.id })]);

        await situationReceiptScenario();
        await homeMarkScenario();
        await homeGenerationScenario();
      } finally {
        await pool.request().batch('DELETE FROM dbo.pi_situation_outbox;');
        await pool.request().batch('DELETE FROM dbo.pi_situational_state;');
        await pool.request().batch(
          'DELETE FROM dbo.proactive_events; DELETE FROM dbo.proactive_event_batches; ' +
          'DELETE FROM dbo.pi_message; DELETE FROM dbo.pi_turn; DELETE FROM dbo.proactive_spend; ' +
          'DELETE FROM dbo.proactive_runs; DELETE FROM dbo.proactive_source_status; DELETE FROM dbo.proactive_settings; ' +
          'DELETE FROM dbo.home_briefing_settings;',
        );
        const rollback = async (name: string, script: string) => {
          try { await pool.request().batch(script); }
          catch (error) { throw new Error(`Database rollback ${name} failed`, { cause: error }); }
        };
        // Home spend and settings must be gone before 0151 rolls back: its down script refuses to drop them.
        await pool.request().batch(
          "DELETE FROM dbo.proactive_spend WHERE kind = 'home'; DELETE FROM dbo.home_briefing_settings;");
        await pool.request().batch('DELETE FROM dbo.pi_situation_ref_authority;');
        for (const file of [...piMigrations].reverse()) await rollback(file, await readMigration('down/' + file));
        await rollback('0151', await readFile(new URL('../../../../db/migrations/down/0151_home_briefing_generation.sql', import.meta.url), 'utf8'));
        await rollback('0149', await readFile(new URL('../../../../db/migrations/down/0149_home_briefing.sql', import.meta.url), 'utf8'));
        await rollback('0146', await readFile(new URL('../../../../db/migrations/down/0146_proactive_daily_limits.sql', import.meta.url), 'utf8'));
        await rollback('0145', await readFile(new URL('../../../../db/migrations/down/0145_proactive_schedule.sql', import.meta.url), 'utf8'));
        await rollback('0142', await readFile(new URL('../../../../db/migrations/down/0142_proactive_wake_log.sql', import.meta.url), 'utf8'));
        await rollback('0134', await readFile(new URL('../../../../db/migrations/down/0134_pi_event_wake_score.sql', import.meta.url), 'utf8'));
        await rollback('0131', priorityDown);
        await rollback('0130', await readFile(new URL('../../../../db/migrations/down/0130_pi_action_receipts.sql', import.meta.url), 'utf8'));
        await pool.request().batch('DROP TABLE dbo.messages;');
        await rollback('0127', await readMigration('down/0127_operational_documents.sql'));
        await rollback('0120', digestDown);
        await rollback('0105', await readFile(new URL(`../../../../db/migrations/down/${instructionsMigration}`, import.meta.url), 'utf8'));
        await rollback('0101', pendingAuthorityDown);
        await rollback('0100', generationDown);
        await rollback('0099', reviewDown);
        await rollback('0098', outboxDown);
        await rollback('0097', integrityDown);
        await rollback('0090', situationDown);
        await rollback('watch', watchDown);
        await rollback('brain', brainDown);
        await rollback('core PI', down);
        await rollback('events', eventsDown);
        await rollback('preferences', preferencesDown);
        await rollback('foundation', foundationDown);
        await rollback('proactive', proactiveDown);
      }
      expect((await pool.request().query("SELECT OBJECT_ID(N'dbo.pi_watch_look', N'U') AS id")).recordset).toEqual([{ id: null }]);
      expect((await pool.request().query("SELECT OBJECT_ID(N'dbo.pi_message', N'U') AS id")).recordset).toEqual([{ id: null }]);
      expect((await pool.request().query("SELECT OBJECT_ID(N'dbo.pi_turn', N'U') AS id")).recordset).toEqual([{ id: null }]);
    });
  });
  it('persists isolated Notes preferences across replicas, concurrent first writes and replay', async () => {
    const schema = await readFile(new URL('../../../../db/migrations/0111_notes_preferences.sql', import.meta.url), 'utf8');
    const down = await readFile(new URL('../../../../db/migrations/down/0111_notes_preferences.sql', import.meta.url), 'utf8');
    await pool.request().batch(schema);
    try {
      const owner = randomUUID();
      const phone = randomUUID();
      const desktop = randomUUID();
      const first = createNotesPreferencesStore(pool);
      const second = createNotesPreferencesStore(pool);
      const add = { clientId: phone, sequence: 1, operations: [{ op: 'pinNote' as const, path: 'Phone.md' }] };
      await Promise.all([
        first.apply(owner, add),
        second.apply(owner, { clientId: desktop, sequence: 1, operations: [{ op: 'pinNote', path: 'Desktop.md' }] }),
      ]);
      expect((await first.read(owner)).pinnedNotePaths.sort()).toEqual(['Desktop.md', 'Phone.md']);
      await second.apply(owner, { clientId: desktop, sequence: 2, operations: [{ op: 'unpinNote', path: 'Phone.md' }] });
      expect((await createNotesPreferencesStore(pool).apply(owner, add)).pinnedNotePaths).toEqual(['Desktop.md']);
      expect((await first.read(randomUUID())).pinnedNotePaths).toEqual([]);
    } finally { await pool.request().batch(down); }
  });

  describe('manual folder order', () => {
    it('keeps one ordered list per owner and parent, replaces it whole and rejects broken rows', async () => {
      const schema = await readFile(new URL('../../../../db/migrations/0089_notes_folder_order.sql', import.meta.url), 'utf8');
      const down = await readFile(new URL('../../../../db/migrations/down/0089_notes_folder_order.sql', import.meta.url), 'utf8');
      await pool.request().batch(schema);
      const store = createNotesFolderOrderStore(pool);
      const owner = randomUUID();
      const other = randomUUID();
      const signal = new AbortController().signal;
      try {
        await store.replace(owner, '', ['Work', 'Personal', 'Økonomi'], signal);
        await store.replace(owner, 'Work', ['Work/Projects', 'Work/Archive'], signal);
        await store.replace(other, '', ['Other'], signal);
        expect(await store.read(owner, signal)).toEqual([
          { parent: '', folders: ['Work', 'Personal', 'Økonomi'] },
          { parent: 'Work', folders: ['Work/Projects', 'Work/Archive'] },
        ]);
        await store.replace(owner, '', ['Personal', 'Work'], signal);
        expect((await store.read(owner, signal))[0]).toEqual({ parent: '', folders: ['Personal', 'Work'] });
        expect(await store.read(other, signal)).toEqual([{ parent: '', folders: ['Other'] }]);
        await Promise.all([
          store.replace(owner, 'Work', ['Work/A', 'Work/B'], signal),
          store.replace(owner, 'Work', ['Work/B', 'Work/A'], signal),
        ]);
        const work = (await store.read(owner, signal)).find((row) => row.parent === 'Work');
        expect([['Work/A', 'Work/B'], ['Work/B', 'Work/A']]).toContainEqual(work?.folders);
        await store.replace(owner, 'Work', [], signal);
        expect((await store.read(owner, signal)).map((row) => row.parent)).toEqual(['']);
        await expect(pool.request().query(`INSERT dbo.notes_folder_order VALUES ('${owner}', N'', N'Work', -1)`)).rejects.toThrow();
        await expect(store.replace(owner, '', ['Same', 'Same'], signal)).rejects.toThrow();
        expect((await store.read(owner, signal))[0]).toEqual({ parent: '', folders: ['Personal', 'Work'] });
      } finally {
        await pool.request().batch(down);
      }
      expect((await pool.request().query("SELECT OBJECT_ID(N'dbo.notes_folder_order', N'U') AS id")).recordset).toEqual([{ id: null }]);
    });

    it('moves and removes a folder with its subfolders and never touches a prefix sibling', async () => {
      const schema = await readFile(new URL('../../../../db/migrations/0089_notes_folder_order.sql', import.meta.url), 'utf8');
      const down = await readFile(new URL('../../../../db/migrations/down/0089_notes_folder_order.sql', import.meta.url), 'utf8');
      await pool.request().batch(schema);
      const store = createNotesFolderOrderStore(pool);
      const owner = randomUUID();
      const other = randomUUID();
      const signal = new AbortController().signal;
      const folders = async (id: string, parent: string) => (await store.read(id, signal)).find((row) => row.parent === parent)?.folders;
      try {
        await store.replace(owner, 'Work', ['Work/Beta', 'Work/Betamax'], signal);
        await store.replace(owner, 'Work/Beta', ['Work/Beta/Two', 'Work/Beta/One'], signal);
        await store.replace(owner, 'Work/Betamax', ['Work/Betamax/Keep'], signal);
        await store.replace(other, 'Work', ['Work/Beta'], signal);

        await store.moveFolder(owner, 'Work/Beta', 'Work/Gamma', signal);
        expect(await folders(owner, 'Work')).toEqual(['Work/Gamma', 'Work/Betamax']);
        expect(await folders(owner, 'Work/Gamma')).toEqual(['Work/Gamma/Two', 'Work/Gamma/One']);
        expect(await folders(owner, 'Work/Beta')).toBeUndefined();
        expect(await folders(owner, 'Work/Betamax')).toEqual(['Work/Betamax/Keep']);
        expect(await folders(other, 'Work')).toEqual(['Work/Beta']);

        await store.removeFolder(owner, 'Work/Gamma', signal);
        expect(await folders(owner, 'Work')).toEqual(['Work/Betamax']);
        expect(await folders(owner, 'Work/Gamma')).toBeUndefined();
        expect(await folders(owner, 'Work/Betamax')).toEqual(['Work/Betamax/Keep']);
        expect(await folders(other, 'Work')).toEqual(['Work/Beta']);
      } finally {
        await pool.request().batch(down);
      }
    });
  });
  describe('inbox capture credentials', () => {
    it('stores hashes only, caps the count per owner, verifies per owner and revokes by id', async () => {
      const schema = await readFile(new URL('../../../../db/migrations/0082_inbox_capture_credentials.sql', import.meta.url), 'utf8');
      const down = await readFile(new URL('../../../../db/migrations/down/0082_inbox_capture_credentials.sql', import.meta.url), 'utf8');
      const scopeSchema = await readFile(new URL('../../../../db/migrations/0083_inbox_credential_scope.sql', import.meta.url), 'utf8');
      const scopeDown = await readFile(new URL('../../../../db/migrations/down/0083_inbox_credential_scope.sql', import.meta.url), 'utf8');
      await pool.request().batch(schema);
      await pool.request().batch(scopeSchema);
      const store = createInboxCaptureCredentialStore(pool);
      const owner = randomUUID();
      const credentials = new InboxCaptureCredentials(store, owner);
      try {
        const shortcut = await credentials.issue('iPhone Shortcut');
        expect(await credentials.verify(shortcut.credential)).toEqual({ scope: 'write', label: 'iPhone Shortcut' });
        expect(await new InboxCaptureCredentials(store, randomUUID()).verify(shortcut.credential)).toBeNull();
        expect(await credentials.verify(`ji.${'A'.repeat(43)}`)).toBeNull();
        const stored = await pool.request().query<{ credential_hash: Buffer }>('SELECT credential_hash FROM dbo.inbox_capture_credentials');
        expect(stored.recordset[0]?.credential_hash).toEqual(createHash('sha256').update(shortcut.credential).digest());
        const [listed] = await credentials.list();
        expect(listed).toMatchObject({ id: shortcut.id, label: 'iPhone Shortcut' });
        expect(listed?.lastUsedAt).not.toBeNull();
        const results = await Promise.allSettled(Array.from({ length: 8 }, (_value, index) => credentials.issue(`device ${index}`)));
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(4);
        expect(results.filter((result) => result.status === 'rejected' && result.reason instanceof InboxCaptureCredentialLimit)).toHaveLength(4);
        expect(await credentials.list()).toHaveLength(5);
        expect(await credentials.revoke(shortcut.id)).toBe(true);
        expect(await credentials.revoke(shortcut.id)).toBe(false);
        expect(await credentials.verify(shortcut.credential)).toBeNull();
        expect(await credentials.list()).toHaveLength(4);
        const assistant = await credentials.issue('Claude', 'read_write');
        expect(await credentials.verify(assistant.credential)).toEqual({ scope: 'read_write', label: 'Claude' });
        expect((await credentials.list()).map((row) => row.scope).sort()).toEqual(['read_write', 'write', 'write', 'write', 'write']);
        await expect(pool.request().query("UPDATE dbo.inbox_capture_credentials SET scope = 'admin'")).rejects.toThrow();
      } finally {
        await pool.request().batch(scopeDown);
        await pool.request().batch(down);
      }
      expect((await pool.request().query("SELECT OBJECT_ID(N'dbo.inbox_capture_credentials', N'U') AS id")).recordset).toEqual([{ id: null }]);
    });
  });
  it('rolls back schema, data and ledger together on a failed migration', async () => {
    const broken = migration('0002_broken.sql', `CREATE TABLE dbo.rollback_fixture (id int);
      UPDATE dbo.migration_fixture SET value=N'changed'; THROW 51000, 'fixture failure', 1;`);
    await expect(applyMigrations(pool, [first, broken])).rejects.toThrow();
    expect((await pool.request().query("SELECT OBJECT_ID(N'dbo.rollback_fixture', N'U') AS id")).recordset).toEqual([{ id: null }]);
    expect((await pool.request().query('SELECT value FROM dbo.migration_fixture')).recordset).toEqual([{ value: 'original' }]);
    expect((await pool.request().query('SELECT COUNT(*) AS count FROM dbo.schema_migrations')).recordset).toEqual([{ count: 1 }]);
    const second = migration('0002_recovered.sql', 'ALTER TABLE dbo.migration_fixture ADD recovered bit NULL;');
    expect(await applyMigrations(pool, [first, second])).toEqual([second.name]);
    expect(await applyMigrations(pool, [first, second])).toEqual([]);
  });
  it('rejects changed, removed or reordered applied history without changing stored data', async () => {
    await expect(applyMigrations(pool, [migration(first.name, 'DROP TABLE dbo.migration_fixture;')])).rejects.toThrow('committed migration history');
    await expect(applyMigrations(pool, [])).rejects.toThrow('committed migration history');
    expect((await pool.request().query('SELECT value FROM dbo.migration_fixture')).recordset).toEqual([{ value: 'original' }]);
  });
  it('cancels active SQL and rolls back before allowing another owner', async () => {
    const history = await pool.request().query<{ name: string; checksum: string }>('SELECT name, checksum FROM dbo.schema_migrations ORDER BY name');
    const applied = history.recordset.map((row) => ({ ...row, sql: '' }));
    const pending = migration('0003_cancelled.sql', "CREATE TABLE dbo.cancelled_fixture (id int); WAITFOR DELAY '00:00:30';");
    const controller = new AbortController();
    const timer = setTimeout(() => { controller.abort(); }, 500);
    try { await expect(applyMigrations(pool, [...applied, pending], 60_000, controller.signal)).rejects.toThrow(); }
    finally { clearTimeout(timer); }
    expect((await pool.request().query("SELECT OBJECT_ID(N'dbo.cancelled_fixture', N'U') AS id")).recordset).toEqual([{ id: null }]);
    expect(await applyMigrations(pool, applied)).toEqual([]);
  });
  it('refuses a migration when another owner holds the lock and leaves no new state', async () => {
    const blocker = new sql.Transaction(pool);
    await blocker.begin();
    try {
      await new sql.Request(blocker).query(`EXEC sys.sp_getapplock @Resource=N'jarvis.schema-migrations', @LockMode='Exclusive', @LockOwner='Transaction';`);
      await expect(applyMigrations(pool, [], 25)).rejects.toThrow('lock was not acquired');
    } finally { await blocker.rollback(); }
    expect((await pool.request().query('SELECT COUNT(*) AS count FROM dbo.schema_migrations')).recordset).toEqual([{ count: 2 }]);
  });
});
