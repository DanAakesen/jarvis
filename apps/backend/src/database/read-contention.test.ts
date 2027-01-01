import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHomeBriefing, type BriefingStore } from '../home/briefing.js';
import { createMemoryPiSituationStore, createPiSituationService, PI_SITUATION_SCHEMA_VERSION } from '../pi/situation.js';
import { createMemoryProactiveStore } from '../proactive/store.js';
import { sqlBriefingReads, sqlBriefingStore } from './home-briefing-store.js';
import { createNowFeedStore } from './now-feed-store.js';
import { createPiSituationStore } from './pi-situation-store.js';
import { createPiStore } from './pi-store.js';
import { createProactiveStore } from './proactive-store.js';

const owner = '11111111-1111-4111-8111-111111111111';
type Row = Record<string, unknown>;

/**
 * A published Home card with the SQL rows it rests on, and a pool where every round trip costs `latencyMs`, as a
 * connection did during a launch burst. The Home read is wired over the SQL adapters as production wires it.
 */
async function burstHome(latencyMs: number) {
  vi.useFakeTimers();
  const at = new Date('2026-07-14T05:30:00Z');
  const now = () => at;
  const signal = new AbortController().signal;
  const proactive = createMemoryProactiveStore(owner, now);
  const memory = createMemoryPiSituationStore();
  const source = createPiSituationService({ owner, proactive, now, store: memory, sources: [] });
  await source.observe('calendar', { source: 'calendar', state: 'ok', reason: null, observedAt: at.toISOString(),
    facts: [{ ref: 'event:1', kind: 'event', label: 'Walk', text: 'Walk starts at 11', observedAt: at.toISOString() }] }, signal);
  let card: { revision: string; state: Parameters<BriefingStore['save']>[1] } | undefined;
  const publisher = createHomeBriefing({
    store: { read: async () => card ? { ...card, mark: (await source.read(signal)).mark } : null,
      save: async (_, state) => { card = { revision: randomUUID(), state }; return true; } },
    situation: source, settings: () => proactive.settings.read(), instruction: async () => '', budget: async () => 'ok', now,
  });
  const view = await source.read(signal);
  const assessment = (await publisher.prepare(view, false, signal))!;
  assessment.stage({ items: [{ headline: 'A planned walk is coming up', body: 'It fits the afternoon.',
    highlights: ['planned walk'], expiresAt: '2026-07-14T19:00:00Z', category: 'suggestion', scope: 'personal',
    refIds: [view.state!.refs[0]!.id] }] });
  expect(await assessment.publish(signal)).toBe('published');

  const snapshot = async () => {
    const settings = await proactive.settings.read();
    const record = (await memory.read(owner, signal))!;
    return {
      card: card!, brain: true,
      settings: { paused: settings.paused, monthly_budget_dkk: settings.monthlyBudgetDkk,
        background_turns_per_day: settings.backgroundTurnsPerDay, sources_json: JSON.stringify(settings.sources),
        categories_json: JSON.stringify(settings.categories), suggestion_scope: settings.suggestionScope,
        news_feeds_json: JSON.stringify(settings.newsFeeds), brain_instructions: null },
      statuses: (await proactive.sources.list()).map(s => ({ source_id: s.id, state: s.state, reason: s.reason,
        observed_at: s.observedAt, verified_at: s.verifiedAt ?? s.observedAt, invalidated_at: s.invalidatedAt ?? null })),
      state: { owner_object_id: owner, schema_version: PI_SITUATION_SCHEMA_VERSION, revision: record.revision,
        state_json: JSON.stringify(record.state), content_hash: record.hash, last_activation_id: null,
        last_activation_type: null, last_activation_source: null, last_activation_at: null, as_of_at: at, updated_at: at },
      authority: record.authoritativeRefs!.map(ref => ({ receipt_id: owner, source_id: ref.source, ref_id: ref.id,
        provider_identity: ref.identity, label: ref.label, evidence_scope: ref.evidence?.scope ?? null,
        mail_subject_fingerprint: ref.evidence?.subject ?? null, observed_at: ref.observedAt, expires_at: ref.expiresAt,
        material_hash: ref.materialHash ?? null, verified_at: ref.verifiedAt, activated_at: ref.activatedAt,
        invalidated_at: ref.invalidatedAt, stale_reason: ref.staleReason })),
    };
  };
  let rows = await snapshot();
  const rowsFor = (select: string): Row[] =>
    select.includes('dbo.home_briefing') ? [{ revision: rows.card.revision, state_json: JSON.stringify(rows.card.state) }]
    : select.includes('dbo.pi_switch') ? [{ brain: rows.brain }]
    : select.includes('dbo.pi_situation_ref_authority') ? rows.authority
    : select.includes('dbo.proactive_source_status') ? rows.statuses
    : select.includes('dbo.proactive_settings') ? [rows.settings]
    : [rows.state];
  const roundTrips: string[] = [];
  let commit: (() => void) | undefined;
  const pool = {
    request() {
      const request = {
        input: () => request,
        cancel: () => {},
        query: (statement: string) => new Promise(resolve => {
          roundTrips.push(statement);
          setTimeout(() => {
            const recordsets = statement.split(';').map(s => s.trim()).filter(s => s.startsWith('SELECT'))
              .map(s => structuredClone(rowsFor(s)));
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
  const situation = createPiSituationService({ owner, store: createPiSituationStore(pool), proactive: proactiveSql,
    now, sources: [] });
  const log = vi.fn();
  const home = createHomeBriefing({
    store: sqlBriefingStore(pool, owner),
    situation,
    settings: async signal => {
      const [brain, settings] = await Promise.all([piStore.readBrainSwitch(owner, signal), proactiveSql.settings.read(signal)]);
      return brain.enabled ? settings : null;
    },
    reads: sqlBriefingReads(pool, owner, situation),
    instruction: async () => '', budget: async () => 'ok', now, log,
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
  return { home, route, log, roundTrips, source, proactive, rows: () => rows, reload: async () => { rows = await snapshot(); },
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
  afterEach(() => { vi.useRealTimers(); });

  it('answers the card, Seen and Chat inside the five-second deadline when every round trip waits 2 s', async () => {
    const f = await burstHome(2_000);
    // Read separately, as before, settings took 2 s, the feed 2 s beside it and the situation was still pending at 5 s.
    const feed = await f.route(signal => f.home.read(signal, true));
    expect(feed).toMatchObject({ state: 'ready', items: [{ headline: 'A planned walk is coming up', seen: false }] });
    expect(f.roundTrips).toHaveLength(1);
    expect(f.roundTrips[0]).not.toMatch(/\b(?:INSERT|UPDATE|MERGE|DELETE|UPDLOCK|HOLDLOCK)\b/u);
    const { id, revision } = feed.items[0]!;
    await expect(f.route(signal => f.home.seen(id, revision, signal))).resolves.toBe('seen');
    await expect(f.route(signal => f.home.resolve({ id, revision }, signal)))
      .resolves.toMatchObject({ grounding: [{ source: 'calendar', label: 'Walk' }] });
  });

  it('judges the card by the switches, settings and evidence that hold at each read', async () => {
    const f = await burstHome(10);
    const read = () => f.route(signal => f.home.read(signal));
    // A commit between the statements of one batch is read again, never judged half old.
    f.commitDuringNextRead(() => { f.rows().state.revision += 1; f.rows().authority = []; });
    await expect(read()).resolves.toMatchObject({ state: 'empty' });
    expect(f.roundTrips).toHaveLength(2);
    await f.reload();
    await expect(read()).resolves.toMatchObject({ state: 'ready' });
    f.rows().brain = false;
    await expect(read()).resolves.toMatchObject({ state: 'unavailable' });
    await f.proactive.settings.patch({ sources: { calendar: false } });
    await f.reload();
    await expect(read()).resolves.toMatchObject({ state: 'empty' });
    await f.proactive.settings.patch({ sources: { calendar: true } });
    const observedAt = '2026-07-14T05:30:00.000Z';
    await f.source.observe('calendar', { source: 'calendar', state: 'ok', reason: null, observedAt,
      facts: [{ ref: 'event:1', kind: 'event', label: 'Walk', text: 'Walk was cancelled', observedAt }] },
    new AbortController().signal);
    await f.reload();
    await expect(read()).resolves.toMatchObject({ state: 'empty' });
  });

  it('still fails a read that cannot answer by its deadline and sends nothing more', async () => {
    const f = await burstHome(6_000);
    await expect(f.route(signal => f.home.read(signal))).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(f.log).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'timeout', stage: 'settings' }));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(f.roundTrips).toHaveLength(1);
  });
});
