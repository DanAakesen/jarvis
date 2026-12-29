import { randomUUID } from 'node:crypto';
import type sql from 'mssql';
import { expect, it } from 'vitest';
import { piWorker } from '../proactive/worker-context.js';
import { createInboxIndexStore } from './inbox-index-store.js';
import { createInboxOpsStore } from './inbox-ops-store.js';
import { createSqlOperationalDocuments } from './operational-documents.js';

const owner = randomUUID();
const signal = new AbortController().signal;
const itemId = '8f5628278fda4518';
const path = 'Inbox/2026-11-16 Case 8f5628278fda4518.md';
const sha = 'a'.repeat(40);
const at = new Date();
const item = { itemId, path, sha };
const worker = (token: string, id = owner) => ({ owner: id, token, signal, current: () => true });

function mutations(pool: sql.ConnectionPool) {
  const index = createInboxIndexStore(pool, owner);
  const ops = createInboxOpsStore(pool, owner);
  const docs = createSqlOperationalDocuments(pool, owner);
  return {
    reserve: () => index.reserve(itemId, signal),
    remove: () => index.remove([itemId], signal),
    guarded: () => index.removeIfUnchanged(itemId, { path, sha, lastFeedback: 'down', lastFeedbackAt: at }, signal),
    release: () => index.releaseReservation(itemId, at, signal),
    upsert: () => index.upsert(item, signal),
    batch: () => index.upsertMany([item], signal),
    nudge: () => index.markNudged(itemId, at, signal),
    feedback: () => index.setFeedback(itemId, 'down', at, signal),
    rewrite: () => docs.inbox.write(path, 'old suggestion', 'test', sha, signal),
    create: () => docs.inbox.write(path, 'draft', 'test', undefined, signal),
    note: () => docs.pi.write('PI/Notes/Example.md', 'draft', 'test', sha, signal),
    state: () => ops.setState('sync', 'done', signal),
    clear: () => ops.deleteState('sync', signal),
  };
}

// A delayed request captures its original parameters. Simulate only the commit predicate,
// not SQL locking or a real transaction. The integration review exercises those separately.
it.each(Object.keys(mutations({} as sql.ConnectionPool)) as (keyof ReturnType<typeof mutations>)[])(
  'checks the current PI owner at commit for %s and leaves interactive writes alone', async name => {
    const stale = randomUUID();
    const successor = randomUUID();
    const captured = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let token: string = stale;
    let version = 'initial';
    let calls = 0;
    const pool = { request() {
      const inputs = new Map<string, unknown>();
      return {
        input(key: string, _type: unknown, value: unknown) { inputs.set(key, value); return this; },
        async query(statement: string) {
          calls += 1;
          if (calls === 1) { captured.resolve(); await resume.promise; }
          if (statement.includes('dbo.pi_worker')) {
            expect(statement.indexOf('BEGIN TRANSACTION')).toBeLessThan(statement.indexOf('dbo.pi_worker'));
            expect(statement.lastIndexOf('COMMIT TRANSACTION')).toBeGreaterThan(statement.indexOf('dbo.pi_worker'));
            expect(statement).toContain('WITH (UPDLOCK, HOLDLOCK)');
            expect(statement).toContain('owner_object_id = @workerOwner AND token = @workerToken AND lease_until > SYSUTCDATETIME()');
            expect(statement).toContain('ROLLBACK TRANSACTION');
            if (inputs.get('workerToken') !== token || inputs.get('workerOwner') !== owner) throw new Error('lease lost');
          }
          version = String(inputs.get('workerToken') ?? 'interactive');
          return { rowsAffected: [1], recordset: [{ item_id: itemId, inserted: true, updated: 1 }] };
        },
      };
    } } as unknown as sql.ConnectionPool;
    const write = mutations(pool)[name] as () => Promise<unknown>;
    const late = piWorker.run(worker(stale), write);
    await captured.promise;
    token = successor;
    await piWorker.run(worker(successor), write);
    resume.resolve();
    await expect(late).rejects.toThrow('lease lost');
    expect(version).toBe(successor);
    await expect(piWorker.run(worker(successor, randomUUID()), write)).rejects.toThrow();
    expect(calls).toBe(2);
    await write();
    expect(version).toBe('interactive');
  });
