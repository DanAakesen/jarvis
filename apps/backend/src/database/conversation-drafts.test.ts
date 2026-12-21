import type sql from 'mssql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { ConversationAgent } from '../core/chat-agent.js';
import { createConversationModule } from '../core/conversation.js';
import { appendPassageToChatDraft } from '../core/conversation-drafts.js';
import type { ConversationStore } from '../core/conversation-store.js';
import { draftHandoffDigest } from '../core/draft-handoff.js';
import { createConversationStore } from './conversation-store.js';

// A scripted SQL Server for the draft and message statements only: it answers the real store's own queries, serializes
// transactions like the row lock does, and applies a transaction's changes at commit. A statement it does not know fails the test.
const fake = vi.hoisted(() => {
  interface Row { text: string; revision: number; sentRevision: number | null; sentMessageId: bigint | null }
  interface Message { id: string; session_id: string; role: string; text: string; model: string | null; at: Date; metadata: string | null }
  const db = {
    row: undefined as Row | undefined,
    messages: [] as Message[],
    commits: [] as Array<{ kind: 'put' | 'consume'; text: string; revision: number }>,
    afterRead: [] as Array<() => Promise<void>>,
    consumeGate: undefined as { reached: () => void; open: Promise<void> } | undefined,
    tail: Promise.resolve(),
    nextId: 1,
    reset() {
      Object.assign(db, { row: undefined, messages: [], commits: [], afterRead: [], consumeGate: undefined, tail: Promise.resolve(), nextId: 1 });
    },
  };
  type Params = Record<string, unknown>;

  async function run(command: string, p: Params, transaction: FakeTransaction | undefined) {
    const stage = (change: () => void) => { if (transaction) transaction.staged.push(change); else change(); };
    const recordset = (consume: boolean) => db.row ? [consume
      ? { text: db.row.text, revision: db.row.revision, sentRevision: db.row.sentRevision,
        sentMessageId: db.row.sentMessageId === null ? null : String(db.row.sentMessageId) }
      : { text: db.row.text, revision: db.row.revision }] : [];
    const draft = { text: p.text as string, revision: p.revision as number };
    const consumed = () => ({ ...draft, sentRevision: p.sentRevision as number | null, sentMessageId: p.sentMessageId as bigint | null });
    if (command.includes('sent_revision AS sentRevision')) return { recordset: recordset(true) };
    if (command.startsWith('SELECT draft_text AS text, revision FROM dbo.conversation_drafts WITH (UPDLOCK, HOLDLOCK)')) {
      return { recordset: recordset(false) };
    }
    if (command.startsWith('SELECT draft_text AS text, revision FROM dbo.conversation_drafts WHERE')) {
      const result = recordset(false);
      // Another device writes after this read and before whatever the caller does next.
      await db.afterRead.shift()?.();
      return { recordset: result };
    }
    if (command.startsWith('UPDATE dbo.conversation_drafts SET draft_text = @text, revision = @revision, sent_revision')) {
      transaction!.consuming = true;
      stage(() => { db.row = consumed(); db.commits.push({ kind: 'consume', ...draft }); });
      return { recordset: [] };
    }
    if (command.startsWith('INSERT dbo.conversation_drafts (owner_object_id, draft_text, revision, sent_revision')) {
      transaction!.consuming = true;
      stage(() => { db.row = consumed(); db.commits.push({ kind: 'consume', ...draft }); });
      return { recordset: [] };
    }
    if (command.startsWith('UPDATE dbo.conversation_drafts SET draft_text = @text, revision = @revision WHERE')) {
      stage(() => { db.row = { ...db.row!, ...draft }; db.commits.push({ kind: 'put', ...draft }); });
      return { recordset: [] };
    }
    if (command.startsWith('INSERT dbo.conversation_drafts (owner_object_id, draft_text, revision) VALUES')) {
      stage(() => { db.row = { ...draft, sentRevision: null, sentMessageId: null }; db.commits.push({ kind: 'put', ...draft }); });
      return { recordset: [] };
    }
    if (command.startsWith('INSERT INTO dbo.messages')) {
      const stored: Message = {
        id: String(db.nextId++), session_id: String(p.sessionId), role: p.role as string, text: p.text as string,
        model: p.model as string | null, at: new Date(), metadata: p.metadata as string | null,
      };
      stage(() => { db.messages.push(stored); });
      return { recordset: [stored] };
    }
    if (command.startsWith('SELECT CONVERT(varchar(20), jarvis_session_id) AS sessionId FROM dbo.messages WHERE id = @id')) {
      const found = db.messages.find(message => message.id === String(p.id));
      return { recordset: found ? [{ sessionId: found.session_id }] : [] };
    }
    throw new Error(`The SQL fake does not know: ${command.slice(0, 120)}`);
  }

  class FakeRequest {
    private readonly params: Params = {};
    constructor(private readonly transaction?: FakeTransaction) {}
    input(name: string, ...rest: unknown[]) { this.params[name] = rest.length > 1 ? rest[1] : rest[0]; return this; }
    cancel() { /* Nothing runs long enough to cancel. */ }
    async query(command: string) { return run(command.replace(/\s+/gu, ' ').trim(), this.params, this.transaction); }
  }

  class FakeTransaction {
    staged: Array<() => void> = [];
    consuming = false;
    private release = () => {};
    async begin() {
      const previous = db.tail;
      const done = Promise.withResolvers<void>();
      db.tail = done.promise;
      this.release = () => { this.release = () => {}; done.resolve(); };
      await previous;
    }
    request() { return new FakeRequest(this); }
    async commit() {
      // A send whose message is stored but not yet committed still holds the draft row.
      if (this.consuming && db.consumeGate) { db.consumeGate.reached(); await db.consumeGate.open; }
      this.staged.splice(0).forEach(apply => apply());
      this.release();
    }
    async rollback() { this.staged = []; this.release(); }
  }
  return { db, FakeRequest, FakeTransaction };
});

vi.mock('mssql', async importOriginal => {
  const actual = await importOriginal<typeof import('mssql')>();
  return { ...actual, default: { ...actual.default, Transaction: fake.FakeTransaction } };
});

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const owner = config.auth.ownerObjectId;
const apps: ReturnType<typeof buildApp>[] = [];
beforeEach(() => fake.db.reset());
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

const A = 'To: Anna\n\nCan we move it to 5?';
const P = 'Item 120 is in stock.';
const withP = `${A}\n\n${P}`;

const pool = () => ({ request: () => new fake.FakeRequest() }) as unknown as sql.ConnectionPool;
const kinds = () => fake.db.commits.map(commit => commit.kind);

type Route = 'turns' | 'steer';
const routes: Route[] = ['turns', 'steer'];

// The real store (its draft reads and writes, and the transaction that stores a sent message and consumes the draft) behind the real
// Chat routes. Only the statements the SQL fake answers and a few reads that have nothing to do with the draft are replaced.
function harness(route: Route) {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let activations = 0;
  // In the steer route the first turn is the running one the steer joins, and it waits until the test ends it.
  const agent: ConversationAgent = {
    stream: async function* () {
      activations += 1;
      if (route === 'steer' && activations === 1) { entered.resolve(); await finish.promise; }
      yield 'Answer.';
    },
  };
  const messages = () => fake.db.messages.map(row => ({ id: row.id, sessionId: row.session_id, role: row.role, text: row.text, model: row.model, at: row.at }));
  const store = {
    ...createConversationStore(pool()),
    getSession: async (id: string) => ({ id, channel: 'chat', language: 'en', startedAt: new Date(), endedAt: null }),
    getDanMessagesAfter: async ({ sessionId, after }: { sessionId: string; after: string }) =>
      messages().filter(message => message.sessionId === sessionId && message.role === 'dan' && BigInt(message.id) > BigInt(after)),
    getDanMessageIdBySourceItemId: async () => null,
    readRecentUserMessages: async () => [],
    getHistory: async () => ({
      messages: messages().map(message => ({ ...message, channel: 'chat', language: 'en', interrupted: false, voiceMinutes: null, toolCalls: [], attachments: [] })),
      nextCursor: null,
    }),
  } as unknown as ConversationStore;
  const app = buildApp(config, undefined, {
    modules: [createConversationModule()],
    auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Owner' }),
    conversationStore: store, conversationAgent: agent, piAgent: agent,
  });
  apps.push(app);
  const call = (method: 'GET' | 'PUT' | 'POST', url: string, payload?: unknown, headers: Record<string, string> = {}) => app.inject({
    method, url, headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json', ...headers },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
  return {
    app, prefix: route === 'steer' ? ['First request'] : [],
    // Wrapped so the async function does not wait for the held request it hands back.
    begin: async (): Promise<{ done: Promise<unknown> } | undefined> => {
      if (route !== 'steer') return undefined;
      const done = Promise.resolve(call('POST', '/conversation/sessions/7/turns', { text: 'First request' }));
      await entered.promise;
      return { done };
    },
    end: async (first?: { done: Promise<unknown> }) => { finish.resolve(); await first?.done; },
    put: (text: string, expectedRevision: number) => call('PUT', '/conversation/draft', { text, expectedRevision }),
    /** The draft as a client reads it. This is a store read, so it also runs any write scheduled after the next read. */
    draft: async () => (await call('GET', '/conversation/draft')).json() as { text: string; revision: number; handoff?: unknown },
    send: (payload: Record<string, unknown>) => route === 'turns'
      ? call('POST', '/conversation/sessions/7/turns', payload)
      : call('POST', '/conversation/sessions/7/steer', payload, { 'x-jarvis-turn-id': '1' }),
    sent: () => fake.db.messages.filter(message => message.role === 'dan').map(message => message.text),
    accepted: (text: string) => fake.db.messages.find(message => message.role === 'dan' && message.text === text)?.id,
    // What the Windows passage tool does against the real store: one pinned exact write and, for the write it made, the handoff.
    handOff: async (passage: string, pin: number, record = true) => {
      const appended = await appendPassageToChatDraft(app.conversationStore, owner, passage, () => true, pin);
      if (appended.outcome === 'added' && record) {
        app.draftHandoffs.record(owner, { id: 'stop-1', baseRevision: pin, digest: draftHandoffDigest(passage) }, appended.draft.revision, appended.start);
      }
      return appended;
    },
    status: route === 'steer' ? 202 : 200,
  };
}

describe.each(routes)('a stopped passage added to the shared draft around a Send, %s route', route => {
  it('keeps the passage once and not the sent draft when the passage was added first, and refuses the retry', async () => {
    const h = harness(route);
    const first = await h.begin();
    expect((await h.put(A, 0)).statusCode).toBe(200);
    expect(await h.handOff(P, 1)).toMatchObject({ outcome: 'added', draft: { text: withP, revision: 2 } });
    expect(await h.draft()).toMatchObject({ text: withP, revision: 2, handoff: { id: 'stop-1', baseRevision: 1 } });

    expect((await h.send({ text: A, draftRevision: 1 })).statusCode).toBe(h.status);
    const accepted = h.accepted(A)!;
    // A newer revision than the one that held the sent text, with the passage alone and the sent revision recorded for any device.
    expect(fake.db.row).toEqual({ text: P, revision: 3, sentRevision: 1, sentMessageId: BigInt(accepted) });
    expect(await h.draft()).toEqual({ text: P, revision: 3 });

    // A response lost in flight: the same press again is the accepted message, not a second one.
    const retry = await h.send({ text: A, draftRevision: 1 });
    expect([retry.statusCode, retry.json().code]).toEqual([409, 'draft_already_sent']);
    expect(retry.json()).toMatchObject({ sentRevision: 1, messageId: accepted });
    expect(h.sent()).toEqual([...h.prefix, A]);
    expect(kinds()).toEqual(['put', 'put', 'consume']);
    expect(fake.db.row).toMatchObject({ text: P, revision: 3 });
    await h.end(first);
  });

  it('never puts a pinned passage into the cleared draft when Send won, whatever the next draft says', async () => {
    const h = harness(route);
    const first = await h.begin();
    await h.put(A, 0);
    expect((await h.send({ text: A, draftRevision: 1 })).statusCode).toBe(h.status);
    expect(fake.db.row).toMatchObject({ text: '', revision: 2, sentRevision: 1 });
    expect(await h.handOff(P, 1)).toEqual({ outcome: 'refused' });
    // The next draft Dan starts holds the passage's letters inside a word. That is not the passage, and not its draft either.
    expect((await h.put('start', 2)).statusCode).toBe(200);
    expect(await h.handOff('art', 1)).toEqual({ outcome: 'refused' });
    expect(await h.draft()).toEqual({ text: 'start', revision: 3 });
    expect(kinds()).toEqual(['put', 'consume', 'put']);
    await h.end(first);
  });

  it('refuses an append that read the draft while Send was committing, and the draft stays empty', async () => {
    const h = harness(route);
    const first = await h.begin();
    await h.put(A, 0);
    const reached = Promise.withResolvers<void>();
    const open = Promise.withResolvers<void>();
    fake.db.consumeGate = { reached: reached.resolve, open: open.promise };
    const sending = h.send({ text: A, draftRevision: 1 });
    await reached.promise;
    // The append reads A at revision 1 (the Send has not committed) and its write waits for the draft row behind the Send.
    const appending = h.handOff(P, 1);
    await new Promise<void>(resolve => setImmediate(resolve));
    open.resolve();
    expect(await appending).toEqual({ outcome: 'refused' });
    expect((await sending).statusCode).toBe(h.status);
    expect(fake.db.row).toMatchObject({ text: '', revision: 2, sentRevision: 1 });
    expect(kinds()).toEqual(['put', 'consume']);
    await h.end(first);
  });

  it('keeps the edit Dan made while the passage arrived, and what he typed back, as it is', async () => {
    const h = harness(route);
    const first = await h.begin();
    await h.put(A, 0);
    await h.handOff(P, 1);
    // Edit B: the draft is no longer the revision the passage made, so the Send of A leaves B whole and records A as sent.
    const edited = `${withP} Also bring the invoice.`;
    expect((await h.put(edited, 2)).statusCode).toBe(200);
    expect((await h.send({ text: A, draftRevision: 1 })).statusCode).toBe(h.status);
    expect(fake.db.row).toMatchObject({ text: edited, revision: 3, sentRevision: 1 });
    expect(await h.draft()).toEqual({ text: edited, revision: 3 });
    expect(h.sent()).toEqual([...h.prefix, A]);
    await h.end(first);
  });

  it('does not take the same words typed back for the passage the backend added', async () => {
    const h = harness(route);
    const first = await h.begin();
    await h.put(A, 0);
    await h.handOff(P, 1);
    await h.put('Something else', 2);
    await h.put(withP, 3);
    expect((await h.send({ text: A, draftRevision: 1 })).statusCode).toBe(h.status);
    // The words match but the revision is Dan's own: nothing is cut. Both versions stay, and the sent revision is on record.
    expect(fake.db.row).toMatchObject({ text: withP, revision: 4, sentRevision: 1 });
    expect(await h.draft()).toEqual({ text: withP, revision: 4 });
    await h.end(first);
  });

  it('claims nothing when the other device saved the same words between the read and the write, and cuts nothing at Send', async () => {
    const h = harness(route);
    const first = await h.begin();
    await h.put(A, 0);
    fake.db.afterRead.push(async () => { expect((await h.put(withP, 1)).statusCode).toBe(200); });
    // Dan's own save made revision 2. The exact write sees that, and so this is a draft that holds the passage, not one the backend added.
    expect(await h.handOff(P, 1)).toEqual({ outcome: 'present', draft: { text: withP, revision: 2 } });
    expect(await h.draft()).toEqual({ text: withP, revision: 2 });
    expect((await h.send({ text: A, draftRevision: 1 })).statusCode).toBe(h.status);
    expect(fake.db.row).toMatchObject({ text: withP, revision: 2, sentRevision: 1 });
    // Both writes are Dan's: the two saves and no exact append.
    expect(kinds()).toEqual(['put', 'put', 'consume']);
    await h.end(first);
  });

  it('keeps the sent draft and the passage together, with the sent revision on record, when this process cannot vouch for the append', async () => {
    const h = harness(route);
    const first = await h.begin();
    await h.put(A, 0);
    // A restart, another replica or the moment between the write and its record: nothing says which revision held a passage.
    expect(await h.handOff(P, 1, false)).toMatchObject({ outcome: 'added', draft: { text: withP, revision: 2 } });
    expect(await h.draft()).toEqual({ text: withP, revision: 2 });
    expect((await h.send({ text: A, draftRevision: 1 })).statusCode).toBe(h.status);
    expect(fake.db.row).toMatchObject({ text: withP, revision: 2, sentRevision: 1 });
    expect((await h.send({ text: A, draftRevision: 1 })).json().code).toBe('draft_already_sent');
    expect(h.sent()).toEqual([...h.prefix, A]);
    await h.end(first);
  });

  it('leaves every other writer\'s version alone and revisions only ever grow', async () => {
    const h = harness(route);
    const first = await h.begin();
    await h.put(A, 0);
    await h.handOff(P, 1);
    expect((await h.send({ text: A, draftRevision: 1 })).statusCode).toBe(h.status);
    const winning = { text: P, revision: 3 };
    // An older client still on the draft it showed before the send, or on the one with the passage, is told what won.
    for (const stale of [1, 2]) {
      const refused = await h.put('Typed on a device that missed the send', stale);
      expect([refused.statusCode, refused.json()]).toEqual([409, winning]);
    }
    expect(fake.db.row).toMatchObject({ text: P, revision: 3, sentRevision: 1 });
    // A device that did see it saves on top, and the sent record stays.
    expect((await h.put(`${P} Thanks.`, 3)).json()).toEqual({ text: `${P} Thanks.`, revision: 4 });
    expect(fake.db.row).toMatchObject({ revision: 4, sentRevision: 1 });
    expect(fake.db.commits.map(commit => commit.revision)).toEqual([1, 2, 3, 4]);
    await h.end(first);
  });
});

describe('Send paths around a passage that never reach the cut', () => {
  it('never cuts or consumes for a client that sends no draft revision', async () => {
    const h = harness('turns');
    await h.put(A, 0);
    await h.handOff(P, 1);
    expect((await h.send({ text: A })).statusCode).toBe(200);
    expect(fake.db.row).toEqual({ text: withP, revision: 2, sentRevision: null, sentMessageId: null });
    expect(kinds()).toEqual(['put', 'put']);
    expect(h.sent()).toEqual([A]);
  });

  it('leaves the draft and the passage untouched when a Send is refused because the answer is still running', async () => {
    const h = harness('steer');
    const first = await h.begin();
    await h.put(A, 0);
    await h.handOff(P, 1);
    const busy = await h.app.inject({
      method: 'POST', url: '/conversation/sessions/7/turns', payload: { text: A, draftRevision: 1 },
      headers: { authorization: 'Bearer a.b.c', 'content-type': 'application/json' },
    });
    expect([busy.statusCode, busy.json().code]).toEqual([409, 'chat_turn_active']);
    expect(fake.db.row).toEqual({ text: withP, revision: 2, sentRevision: null, sentMessageId: null });
    expect(kinds()).toEqual(['put', 'put']);
    // The same draft, steered: accepted once, and the passage is kept once.
    expect((await h.send({ text: A, draftRevision: 1 })).statusCode).toBe(202);
    expect(fake.db.row).toMatchObject({ text: P, revision: 3, sentRevision: 1 });
    expect(h.sent()).toEqual(['First request', A]);
    await h.end(first);
  });
});

describe('the exact draft write', () => {
  it('takes another writer\'s revision for the caller\'s own only when it is asked to retry, never when it is asked to be exact', async () => {
    const store = createConversationStore(pool());
    expect(await store.writeDraft!(owner, 'one', 0)).toEqual({ applied: true, draft: { text: 'one', revision: 1 } });
    expect(await store.writeDraft!(owner, 'two', 1)).toEqual({ applied: true, draft: { text: 'two', revision: 2 } });
    // The same words at a later revision: a retry of a lost save reads as applied, an exact write says it did not make that revision.
    expect(await store.writeDraft!(owner, 'two', 1)).toEqual({ applied: true, draft: { text: 'two', revision: 2 } });
    expect(await store.writeDraft!(owner, 'two', 1, { exact: true })).toEqual({ applied: false, draft: { text: 'two', revision: 2 } });
    expect(kinds()).toEqual(['put', 'put']);
    // The same words at the current revision: a save that changes nothing makes no revision, an exact write always makes one.
    expect(await store.writeDraft!(owner, 'two', 2)).toEqual({ applied: true, draft: { text: 'two', revision: 2 } });
    expect(kinds()).toEqual(['put', 'put']);
    expect(await store.writeDraft!(owner, 'two', 2, { exact: true })).toEqual({ applied: true, draft: { text: 'two', revision: 3 } });
    expect(kinds()).toEqual(['put', 'put', 'put']);
  });
});
