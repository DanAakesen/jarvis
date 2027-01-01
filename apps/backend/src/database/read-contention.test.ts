import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHomeBriefing, type BriefingStore } from '../home/briefing.js';
import { createPiArea } from '../pi/area.js';
import { memoryVault } from '../pi/brain/brain.testkit.js';
import { createMemoryPiSituationStore, createPiSituationService, PI_SITUATION_SCHEMA_VERSION } from '../pi/situation.js';
import { createPicture, picturePath } from '../pi/watch/picture.js';
import { createMemoryProactiveStore } from '../proactive/store.js';
import { sqlBriefingReads, sqlBriefingStore } from './home-briefing-store.js';
import { createNowFeedStore } from './now-feed-store.js';
import { createSqlOperationalDocuments } from './operational-documents.js';
import { createPiSituationStore } from './pi-situation-store.js';
import { createPiStore } from './pi-store.js';
import { createProactiveStore } from './proactive-store.js';

const owner = '11111111-1111-4111-8111-111111111111';
type Row = Record<string, unknown>;

const observedAt = '2026-07-14T05:30:00.000Z';
const noSignal = () => new AbortController().signal;
const watchHeading = '# Current questions\n\nUse watch_list to inspect each question and its evidence.\n\n## Trail\n';
const watchDocument = watchHeading + JSON.stringify({ closed: [], open: [{ id: '22222222-2222-4222-8222-222222222222',
  title: 'Can the plan proceed?', why: 'Capacity decides it', change: 'A new limit', stop: 'Once decided', inferred: true,
  basis: [{ source: 'notes', identity: 'Plan.md', version: 'v1', verifiedAt: observedAt }], next: null,
  result: 'Awaiting evidence', checked: observedAt }] });
const walk = 'A planned walk is coming up';
const plan = 'The plan question is still open';
const protein = 'Protein is still short today';
const ready = (...headlines: string[]) => ({ state: 'ready',
  items: expect.arrayContaining(headlines.map(headline => expect.objectContaining({ headline }))) });
const headlines = (feed: { items: readonly { headline: string }[] }) => feed.items.map(item => item.headline).sort();

/**
 * Published Home cards with the SQL rows they rest on, and a pool where every round trip costs `latencyMs`, as a
 * connection did during a launch burst. The Home read is wired over the SQL adapters and the PI watch picture as
 * production wires them. One card rests on a watch fact; `health` adds one citing today's figures.
 */
async function burstHome(latencyMs: number, options: { health?: boolean; only?: 'health' } = {}) {
  vi.useFakeTimers();
  // `AbortSignal.timeout` runs outside the fake clock.
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(new DOMException('timeout', 'TimeoutError')), ms);
    return stop.signal;
  });
  const at = new Date(observedAt);
  const now = () => at;
  const signal = noSignal();
  const proactive = createMemoryProactiveStore(owner, now);
  const memory = createMemoryPiSituationStore();
  const vault = memoryVault();
  vault.files.set(picturePath, watchDocument);
  const published = createPicture({ area: createPiArea({ vault }), settings: () => proactive.settings.read(), now });
  const source = createPiSituationService({ owner, proactive, now, store: memory, sources: [],
    watches: s => published.active(s) });
  const observeWalk = (text: string) => source.observe('calendar', { source: 'calendar', state: 'ok', reason: null,
    observedAt, facts: [{ ref: 'event:1', kind: 'event', label: 'Walk', text, observedAt }] }, signal);
  await observeWalk('Walk starts at 11');
  await source.observe('notes', { source: 'notes', state: 'ok', reason: null, observedAt,
    facts: [{ ref: 'note:Plan.md', kind: 'note', label: 'Plan', observedAt,
      text: JSON.stringify({ path: 'Plan.md', sha: 'v1' }) }] }, signal);
  const figures = { date: '2026-07-14', mealsLogged: 2, proteinLeftGrams: 58 };
  const health = { delayMs: 0, figures };
  const readHealth = (stop: AbortSignal) => new Promise<typeof figures>((resolve, reject) => {
    if (!health.delayMs) return resolve(structuredClone(health.figures));
    const timer = setTimeout(() => resolve(structuredClone(health.figures)), health.delayMs);
    stop.addEventListener('abort', () => { clearTimeout(timer); reject(stop.reason); }, { once: true });
  });
  let card: { revision: string; state: Parameters<BriefingStore['save']>[1] } | undefined;
  const publisher = createHomeBriefing({
    store: { read: async () => card ? { ...card, mark: (await source.read(signal)).mark } : null,
      save: async (_, state) => { card = { revision: randomUUID(), state }; return true; } },
    situation: source, settings: () => proactive.settings.read(), instruction: async () => '', budget: async () => 'ok', now,
    ...(options.health ? { health: readHealth } : {}),
  });
  const view = await source.read(signal);
  const ref = (kind: string) => view.state!.refs.find(r => r.source === kind)!.id;
  expect(view.state!.facts.some(fact => fact.id.startsWith('watch:'))).toBe(true);
  const item = (headline: string, body: string, highlight: string, refId: string, category = 'suggestion') => ({ headline, body,
    highlights: [highlight], expiresAt: '2026-07-14T19:00:00Z', category, scope: 'personal', refIds: [refId] });
  const assessment = (await publisher.prepare(view, false, signal))!;
  expect(assessment.stage({ items: [
    ...(options.only ? [] : [item(walk, 'It fits the afternoon.', 'planned walk', ref('calendar')),
      item(plan, 'Capacity decides it.', 'plan question', ref('notes'))]),
    ...(options.health ? [item(protein, 'Add a meal that has it.', 'Protein', 'home-health:2026-07-14:protein', 'status')] : []),
  ] })).toBe(true);
  expect(await assessment.publish(signal)).toBe('published');

  const snapshot = async () => {
    const settings = await proactive.settings.read();
    const record = (await memory.read(owner, signal))!;
    return {
      card: card!, brain: true, cutover: true,
      settings: { paused: settings.paused, monthly_budget_dkk: settings.monthlyBudgetDkk,
        background_turns_per_day: settings.backgroundTurnsPerDay, sources_json: JSON.stringify(settings.sources),
        categories_json: JSON.stringify(settings.categories), suggestion_scope: settings.suggestionScope,
        news_feeds_json: JSON.stringify(settings.newsFeeds), brain_instructions: null },
      statuses: (await proactive.sources.list()).map(s => ({ source_id: s.id, state: s.state, reason: s.reason,
        observed_at: s.observedAt, verified_at: s.verifiedAt ?? s.observedAt, invalidated_at: s.invalidatedAt ?? null })),
      state: { owner_object_id: owner, schema_version: PI_SITUATION_SCHEMA_VERSION, revision: record.revision,
        state_json: JSON.stringify(record.state), content_hash: record.hash, last_activation_id: null,
        last_activation_type: null, last_activation_source: null, last_activation_at: null, as_of_at: at, updated_at: at },
      authority: record.authoritativeRefs!.map(ref => ({ receipt_id: ref.id, source_id: ref.source, ref_id: ref.id,
        provider_identity: ref.identity, label: ref.label, evidence_scope: ref.evidence?.scope ?? null,
        mail_subject_fingerprint: ref.evidence?.subject ?? null, observed_at: ref.observedAt, expires_at: ref.expiresAt,
        material_hash: ref.materialHash ?? null, verified_at: ref.verifiedAt, activated_at: ref.activatedAt,
        invalidated_at: ref.invalidatedAt, stale_reason: ref.staleReason })),
    };
  };
  let rows = await snapshot();
  const documents = new Map([[picturePath, watchDocument]]);
  const rowsFor = (select: string, params: Record<string, unknown>): Row[] =>
    select.includes('dbo.home_briefing') ? [{ revision: rows.card.revision, state_json: JSON.stringify(rows.card.state) }]
    : select.includes('dbo.pi_operational_documents') ? (params.path ? [params.path] : [params.document, params.otherDocument])
      .flatMap(path => {
        const content = documents.get(path as string);
        return content === undefined ? [] : [{ path, sha: 'a'.repeat(40), content, scope: null }];
      })
    : select.includes('dbo.pi_document_cutovers') ? (rows.cutover ? [{ owner_id: owner }] : [])
    : select.includes('dbo.pi_switch') ? [{ brain: rows.brain }]
    : select.includes('dbo.pi_situation_ref_authority') ? rows.authority
    : select.includes('dbo.proactive_source_status') ? rows.statuses
    : select.includes('dbo.proactive_settings') ? [rows.settings]
    : [rows.state];
  const roundTrips: string[] = [];
  let commit: (() => void) | undefined;
  const pool = {
    request() {
      const params: Record<string, unknown> = {};
      const request = {
        input: (name: string, _type: unknown, value: unknown) => { params[name] = value; return request; },
        cancel: () => {},
        query: (statement: string) => new Promise((resolve, reject) => {
          roundTrips.push(statement);
          setTimeout(() => {
            // The separate document reads refuse inactive storage before selecting.
            if (!rows.cutover && statement.includes('THROW 51291')) return reject(new Error('not activated'));
            const recordsets = statement.split(';').map(s => s.trim()).filter(s => s.startsWith('SELECT'))
              .map(s => structuredClone(rowsFor(s, params)));
            if (commit) {
              commit();
              commit = undefined;
              // The batch's last statement runs after the commit its earlier ones missed.
              recordsets[recordsets.length - 1] = [rows.state];
            }
            resolve({ recordset: recordsets[0] ?? [], recordsets, rowsAffected: [1] });
          }, latencyMs);
        }),
      };
      return request;
    },
  } as unknown as sql.ConnectionPool;

  const proactiveSql = createProactiveStore(pool, owner);
  const piStore = createPiStore(pool, () => proactiveSql.settings.read());
  const picture = createPicture({ area: createPiArea({ vault: createSqlOperationalDocuments(pool, owner).pi }),
    settings: () => proactiveSql.settings.read(), now });
  const situation = createPiSituationService({ owner, store: createPiSituationStore(pool), proactive: proactiveSql,
    now, sources: [], watches: async s => await picture.active(s) });
  const log = vi.fn();
  const home = createHomeBriefing({
    store: sqlBriefingStore(pool, owner),
    situation,
    settings: async signal => {
      const [brain, settings] = await Promise.all([piStore.readBrainSwitch(owner, signal), proactiveSql.settings.read(signal)]);
      return brain.enabled ? settings : null;
    },
    reads: sqlBriefingReads(pool, owner, situation, picture),
    instruction: async () => '', budget: async () => 'ok', now, log,
    ...(options.health ? { health: readHealth } : {}),
  });
  /** Runs `work` with the route's five-second deadline. */
  const route = async <T>(work: (signal: AbortSignal) => Promise<T>) => {
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(new DOMException('deadline', 'TimeoutError')), 5_000);
    const result = work(deadline.signal);
    result.catch(() => {});
    await vi.advanceTimersByTimeAsync(5_000);
    return result;
  };
  return { home, route, log, roundTrips, proactive, health, documents, rows: () => rows,
    reload: async () => { rows = await snapshot(); },
    observeWalk: async (text: string) => { await observeWalk(text); rows = await snapshot(); },
    stopWatch: () => { documents.set(picturePath, watchHeading + JSON.stringify({ open: [], closed: [] })); },
    commitDuringNextRead: (change: () => void) => { commit = change; } };
}

/** A pool that answers each query when the test says so. Queueing and cancellation are covered in `saturated-pool.test.ts`. */
function fakePool() {
  const queue: { statement: string; answer(recordsets: Row[][]): void }[] = [];
  const statements: string[] = [];
  const pool = {
    request() {
      const request = {
        input: () => request,
        query: (statement: string) => new Promise(resolve => {
          statements.push(statement);
          const entry = { statement, answer: (recordsets: Row[][]) => {
            queue.splice(queue.indexOf(entry), 1);
            resolve({ recordset: recordsets[0] ?? [], recordsets });
          } };
          queue.push(entry);
        }),
      };
      return request;
    },
  } as unknown as sql.ConnectionPool;
  return { pool, queue, statements };
}

describe('reads that share the database pool', () => {
  it('serves polls that arrive together from one Now read and never from one that started before the poll', async () => {
    const db = fakePool();
    const now = createNowFeedStore(db.pool);
    const item = (id: string) => ({ id, category: 'inbox', title: 'Fixture', link: '/inbox', at: new Date(0) });
    const answer = async (statements: number, items: Row[]) => {
      for (let done = 0; done < statements; done += 1) {
        await vi.waitFor(() => expect(db.queue).toHaveLength(1));
        db.queue[0]!.answer([db.queue[0]!.statement.includes("t.state = N'Running'") ? [] : items]);
      }
    };
    const first = now.read();
    await vi.waitFor(() => expect(db.queue).toHaveLength(1));
    // Asked while the first read runs, so they may follow a write it did not see.
    const later = Array.from({ length: 5 }, () => now.read());
    await answer(2, [item('1'), item('2')]);
    await answer(2, [item('2')]);
    expect((await first).items.map(i => i.id)).toEqual(['1', '2']);
    const feeds = await Promise.all(later);
    for (const feed of feeds) expect(feed.items.map(i => i.id)).toEqual(['2']);
    expect(feeds[0]).not.toBe(feeds[1]);
    expect(db.statements).toHaveLength(4);
  });

  it('reads a PI view in one query without update locks', async () => {
    const at = new Date('2026-07-14T05:30:00Z');
    const memory = createMemoryPiSituationStore();
    const situation = createPiSituationService({ owner, proactive: createMemoryProactiveStore(owner, () => at),
      now: () => at, store: memory, sources: [] });
    const signal = new AbortController().signal;
    await situation.observe('calendar', { source: 'calendar', state: 'ok', reason: null, observedAt: at.toISOString(),
      facts: [{ ref: 'event:1', kind: 'event', text: 'Walk starts at 11', label: 'Walk', observedAt: at.toISOString() }] }, signal);
    const record = (await memory.read(owner, signal))!;
    const db = fakePool();
    const read = createPiSituationStore(db.pool).read(owner, signal, { view: true });
    await vi.waitFor(() => expect(db.queue).toHaveLength(1));
    expect(db.queue[0]!.statement).not.toMatch(/UPDLOCK|HOLDLOCK/u);
    db.queue[0]!.answer([[{ owner_object_id: owner, schema_version: PI_SITUATION_SCHEMA_VERSION, revision: record.revision,
      state_json: JSON.stringify(record.state), content_hash: record.hash, last_activation_id: null,
      last_activation_type: null, last_activation_source: null, last_activation_at: null, as_of_at: at, updated_at: at }],
    record.authoritativeRefs!.map(ref => ({ receipt_id: owner, source_id: ref.source, ref_id: ref.id,
      provider_identity: ref.identity, label: ref.label, evidence_scope: ref.evidence?.scope ?? null,
      mail_subject_fingerprint: ref.evidence?.subject ?? null, observed_at: ref.observedAt, expires_at: ref.expiresAt,
      material_hash: ref.materialHash ?? null, verified_at: ref.verifiedAt, activated_at: ref.activatedAt,
      invalidated_at: ref.invalidatedAt, stale_reason: ref.staleReason }))]);
    expect((await read)!.authoritativeRefs).toEqual(record.authoritativeRefs!.map(ref => ({ ...ref, receiptId: owner })));
    expect(db.statements).toHaveLength(1);
  });
});

describe('Home reads during a launch burst', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('answers the cards, Seen and Chat inside the five-second deadline when every round trip waits 2 s', async () => {
    const f = await burstHome(2_000);
    // A watch fact used to add a settings read and a document read after the batch, each waiting for a connection.
    const feed = await f.route(signal => f.home.read(signal, true));
    expect(feed).toMatchObject(ready(walk, plan));
    expect(f.roundTrips).toHaveLength(1);
    expect(f.roundTrips[0]).not.toMatch(/\b(?:INSERT|UPDATE|MERGE|DELETE|UPDLOCK|HOLDLOCK)\b/u);
    const { id, revision } = feed.items.find(item => item.headline === plan)!;
    await expect(f.route(signal => f.home.seen(id, revision, signal))).resolves.toBe('seen');
    await expect(f.route(signal => f.home.resolve({ id, revision }, signal))).resolves.toMatchObject({
      grounding: [{ source: 'notes', label: 'Plan', facts: ['Inferred · Can the plan proceed? — Capacity decides it'] }] });
  });

  it('judges the cards by the switches, settings, watches and evidence that hold at each read', async () => {
    const f = await burstHome(10);
    const read = async () => headlines(await f.route(signal => f.home.read(signal)));
    // A situation commit between the statements of one batch is read again, never judged half old.
    f.commitDuringNextRead(() => { f.rows().state.revision += 1; f.rows().authority = []; });
    expect(await read()).toEqual([]);
    expect(f.roundTrips).toHaveLength(2);
    await f.reload();
    expect(await read()).toEqual([walk, plan].sort());
    // A switch, setting or watch turned off while the batch is in flight is read after the evidence, so it applies.
    f.commitDuringNextRead(() => {});
    f.stopWatch();
    expect(await read()).toEqual([walk]);
    f.documents.clear();
    expect(await read()).toEqual([walk]);
    f.documents.set(picturePath, watchDocument);
    f.rows().cutover = false;
    expect(await read()).toEqual([walk]);
    f.rows().cutover = true;
    expect(await read()).toEqual([walk, plan].sort());
    f.rows().brain = false;
    await expect(f.route(signal => f.home.read(signal))).resolves.toMatchObject({ state: 'unavailable' });
    f.rows().brain = true;
    // A disabled source's evidence stays retired until it is observed again.
    await f.proactive.settings.patch({ sources: { calendar: false } });
    await f.reload();
    expect(await read()).toEqual([plan]);
    await f.proactive.settings.patch({ sources: { notes: false } });
    await f.reload();
    expect(await read()).toEqual([]);
  });

  it('leaves out only the card whose Health figures cannot be read in time, and answers', async () => {
    const f = await burstHome(2_000, { health: true });
    f.health.delayMs = 500;
    await expect(f.route(signal => f.home.read(signal))).resolves.toMatchObject(ready(walk, plan, protein));
    // Health's own three seconds would end with the route's deadline, so the read stops waiting before it.
    f.health.delayMs = 10_000;
    expect(headlines(await f.route(signal => f.home.read(signal)))).toEqual([walk, plan].sort());
    expect(f.log).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'slow', stage: 'health' }));
    expect(f.rows().card.state.entries).toHaveLength(3);
    f.health.delayMs = 500;
    await expect(f.route(signal => f.home.read(signal))).resolves.toMatchObject(ready(walk, plan, protein));

    const alone = await burstHome(2_000, { health: true, only: 'health' });
    alone.health.delayMs = 10_000;
    // Never "empty", which would tell the client there is nothing to show.
    await expect(alone.route(signal => alone.home.read(signal)))
      .resolves.toEqual({ state: 'unavailable', generatedAt: null, items: [] });
  });

  it.each([
    ['the event changes', walk, (f: Awaited<ReturnType<typeof burstHome>>) => f.observeWalk('Walk was cancelled')],
    ['the watch stops', plan, async (f: Awaited<ReturnType<typeof burstHome>>) => f.stopWatch()],
    ['the source is switched off', walk, async (f: Awaited<ReturnType<typeof burstHome>>) => {
      await f.proactive.settings.patch({ sources: { calendar: false } });
      await f.reload();
    }],
    ['the Health figure moves', protein, async (f: Awaited<ReturnType<typeof burstHome>>) => {
      f.health.figures.proteinLeftGrams = 20;
    }],
  ])('refuses Seen and Chat for a card read before %s', async (_, headline, change) => {
    const f = await burstHome(1_000, { health: true });
    const feed = await f.route(signal => f.home.read(signal));
    const { id, revision } = feed.items.find(item => item.headline === headline)!;
    await change(f);
    await expect(f.route(signal => f.home.resolve({ id, revision }, signal))).resolves.toBe('stale');
    const conflict = await f.route(signal => f.home.seen(id, revision, signal));
    expect(conflict).toMatchObject({ error: 'stale_briefing' });
    expect(headlines((conflict as Exclude<typeof conflict, 'seen'>).current)).not.toContain(headline);
    expect(f.roundTrips.every(statement => !/\b(?:INSERT|UPDATE)\b/u.test(statement))).toBe(true);
  });

  it('still fails a read that cannot answer by its deadline and sends nothing more', async () => {
    const f = await burstHome(6_000);
    await expect(f.route(signal => f.home.read(signal))).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(f.log).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'timeout', stage: 'settings' }));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(f.roundTrips).toHaveLength(1);
  });
});
