import sql from 'mssql';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryPiSituationStore, createPiSituationService, PI_SITUATION_SCHEMA_VERSION } from '../pi/situation.js';
import { createMemoryProactiveStore } from '../proactive/store.js';
import { createNowFeedStore } from './now-feed-store.js';
import { createPiSituationStore } from './pi-situation-store.js';
import { createProactiveStore } from './proactive-store.js';

const owner = '11111111-1111-4111-8111-111111111111';
type Row = Record<string, unknown>;

/** A pool that answers each query when the test says so; a cancelled request leaves the queue. */
function fakePool() {
  const queue: { statement: string; answer(recordsets: Row[][]): void }[] = [];
  const statements: string[] = [];
  let cancelled = 0;
  const pool = {
    request() {
      let fail: (error: Error) => void = () => {};
      let entry: (typeof queue)[number] | undefined;
      const request = {
        input: () => request,
        query: (statement: string) => new Promise((resolve, reject) => {
          statements.push(statement);
          fail = reject;
          entry = { statement, answer: recordsets => {
            queue.splice(queue.indexOf(entry!), 1);
            resolve({ recordset: recordsets[0] ?? [], recordsets });
          } };
          queue.push(entry);
        }),
        cancel: () => {
          cancelled += 1;
          if (entry) queue.splice(queue.indexOf(entry), 1);
          fail(new Error('Canceled.'));
        },
      };
      return request;
    },
  } as unknown as sql.ConnectionPool;
  return { pool, queue, statements, cancelled: () => cancelled };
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

  it('takes a settings or source read out of the queue once its caller has given up', async () => {
    const db = fakePool();
    const store = createProactiveStore(db.pool, owner);
    const caller = new AbortController();
    const reads = [store.settings.read(caller.signal), store.sources.list(caller.signal)];
    await vi.waitFor(() => expect(db.queue).toHaveLength(2));
    caller.abort();
    await Promise.all(reads.map(read => expect(read).rejects.toThrow('Canceled.')));
    expect(db.queue).toEqual([]);
    expect(db.cancelled()).toBe(2);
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
