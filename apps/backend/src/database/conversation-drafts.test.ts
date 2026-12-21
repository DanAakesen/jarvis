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
  // The handoff columns hold the provenance of the revision they were written with. Only an exact write carries them; every other
  // write moves the revision on and leaves them behind, exactly as the real statements do.
  interface Row {
    text: string; revision: number; sentRevision: number | null; sentMessageId: bigint | null; supersededRevision: number | null;
    handoff: { revision: number; id: string; start: number; digest: string } | null;
  }
  interface Message { id: string; session_id: string; role: string; text: string; model: string | null; at: Date; metadata: string | null }
  const db = {
    row: undefined as Row | undefined,
    messages: [] as Message[],
    commits: [] as Array<{ kind: 'put' | 'consume'; text: string; revision: number; provenance?: boolean }>,
    owners: new Set<unknown>(),
    afterRead: [] as Array<() => Promise<void>>,
    consumeGate: undefined as { reached: () => void; open: Promise<void> } | undefined,
    tail: Promise.resolve(),
    nextId: 1,
    reset() {
      db.owners.clear();
      Object.assign(db, { row: undefined, messages: [], commits: [], afterRead: [], consumeGate: undefined, tail: Promise.resolve(), nextId: 1 });
    },
  };
  type Params = Record<string, unknown>;

  async function run(command: string, p: Params, transaction: FakeTransaction | undefined) {
    const stage = (change: () => void) => { if (transaction) transaction.staged.push(change); else change(); };
    if (command.includes('dbo.conversation_drafts')) db.owners.add(p.owner);
    const recordset = (consume: boolean) => {
      const row = db.row;
      if (!row) return [];
      const read = {
        text: row.text, revision: row.revision, handoffRevision: row.handoff?.revision ?? null, handoffId: row.handoff?.id ?? null,
        handoffStart: row.handoff?.start ?? null, handoffDigest: row.handoff?.digest ?? null,
      };
      return [consume ? {
        ...read, sentRevision: row.sentRevision, supersededRevision: row.supersededRevision,
        sentMessageId: row.sentMessageId === null ? null : String(row.sentMessageId),
      } : read];
    };
    const draft = { text: p.text as string, revision: p.revision as number };
    const provenance = () => ({ revision: draft.revision, id: p.handoffId as string, start: p.handoffStart as number, digest: p.handoffDigest as string });
    const consumed = () => ({
      ...draft, sentRevision: p.sentRevision as number | null, sentMessageId: p.sentMessageId as bigint | null,
      supersededRevision: (p.supersededRevision ?? null) as number | null, handoff: db.row?.handoff ?? null,
    });
    if (command.includes('sent_revision AS sentRevision')) return { recordset: recordset(true) };
    if (command.includes('FROM dbo.conversation_drafts WITH (UPDLOCK, HOLDLOCK)')) return { recordset: recordset(false) };
    if (command.startsWith('SELECT draft_text AS text, revision, handoff_revision AS handoffRevision')) {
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
    if (command.startsWith('UPDATE dbo.conversation_drafts SET draft_text = @text, revision = @revision, handoff_revision = @revision,')) {
      stage(() => { db.row = { ...db.row!, ...draft, handoff: provenance() }; db.commits.push({ kind: 'put', ...draft, provenance: true }); });
      return { recordset: [] };
    }
    if (command.startsWith('INSERT dbo.conversation_drafts (owner_object_id, draft_text, revision, handoff_revision,')) {
      stage(() => {
        db.row = { ...draft, sentRevision: null, sentMessageId: null, supersededRevision: null, handoff: provenance() };
        db.commits.push({ kind: 'put', ...draft, provenance: true });
      });
      return { recordset: [] };
    }
    if (command.startsWith('UPDATE dbo.conversation_drafts SET draft_text = @text, revision = @revision WHERE')) {
      stage(() => { db.row = { ...db.row!, ...draft }; db.commits.push({ kind: 'put', ...draft }); });
      return { recordset: [] };
    }
    if (command.startsWith('INSERT dbo.conversation_drafts (owner_object_id, draft_text, revision) VALUES')) {
      stage(() => {
        db.row = { ...draft, sentRevision: null, sentMessageId: null, supersededRevision: null, handoff: null };
        db.commits.push({ kind: 'put', ...draft });
      });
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
    // What the Windows passage tool does against the real store: one pinned exact write that carries the stop in the same write.
    handOff: (passage: string, pin: number, provenance = true) =>
      appendPassageToChatDraft(app.conversationStore, owner, passage, () => true, pin, provenance ? { id: 'stop-1' } : undefined),
    status: route === 'steer' ? 202 : 200,
  };
}

describe.each(routes)('a stopped passage added to the shared draft around a Send, %s route', route => {
  it('keeps the passage once and not the sent draft when the passage was added first, and refuses the retry', async () => {
    const h = harness(route);
    const first = await h.begin();
    expect((await h.put(A, 0)).statusCode).toBe(200);
    expect(await h.handOff(P, 1)).toMatchObject({ outcome: 'added', draft: { text: withP, revision: 2 } });
    expect(await h.draft()).toEqual({
      text: withP, revision: 2, handoff: { id: 'stop-1', baseRevision: 1, digest: draftHandoffDigest(P) },
    });

    expect((await h.send({ text: A, draftRevision: 1 })).statusCode).toBe(h.status);
    const accepted = h.accepted(A)!;
    // A newer revision than the one that held the sent text, with the passage alone and the sent revision recorded for any device.
    // The composite the passage made is on record as superseded, and the provenance it carried does not follow the new revision.
    expect(fake.db.row).toMatchObject({ text: P, revision: 3, sentRevision: 1, sentMessageId: BigInt(accepted), supersededRevision: 2 });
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
    expect(fake.db.row).toMatchObject({ text: edited, revision: 3, sentRevision: 1, supersededRevision: 2 });
    expect(await h.draft()).toEqual({ text: edited, revision: 3 });
    expect(h.sent()).toEqual([...h.prefix, A]);
    // Nothing was cut, but the composite Dan's other device may still show is not A's words plus a passage to send again.
    const stale = await h.send({ text: withP, draftRevision: 2 });
    expect([stale.statusCode, stale.json().reason, stale.json().currentRevision]).toEqual([409, 'superseded_composite', 3]);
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

  it('keeps the sent draft and the passage together, with the sent revision on record, when the revision was written without provenance', async () => {
    const h = harness(route);
    const first = await h.begin();
    await h.put(A, 0);
    // An older backend or a plain save: nothing says which revision held a passage, so nothing is cut and nothing is superseded.
    expect(await h.handOff(P, 1, false)).toMatchObject({ outcome: 'added', draft: { text: withP, revision: 2 } });
    expect(await h.draft()).toEqual({ text: withP, revision: 2 });
    expect((await h.send({ text: A, draftRevision: 1 })).statusCode).toBe(h.status);
    expect(fake.db.row).toMatchObject({ text: withP, revision: 2, sentRevision: 1, supersededRevision: null, handoff: null });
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

type Reply = Awaited<ReturnType<ReturnType<typeof harness>['send']>>;

// The composite the passage made (A and the passage at revision 2) after A, sent at revision 1, took the passage out of the draft.
describe.each(routes)('the composite of a sent draft and its passage, %s route', route => {
  async function composite() {
    const h = harness(route);
    const first = await h.begin();
    await h.put(A, 0);
    await h.handOff(P, 1);
    return { h, first };
  }
  // The send that goes first is held while its message is stored but not committed, so the other is certainly in flight behind it.
  async function race(first: () => Promise<Reply>, second: () => Promise<Reply>) {
    const reached = Promise.withResolvers<void>();
    const open = Promise.withResolvers<void>();
    fake.db.consumeGate = { reached: reached.resolve, open: open.promise };
    const firstDone = first();
    await reached.promise;
    const secondDone = second();
    await new Promise<void>(resolve => setImmediate(resolve));
    open.resolve();
    return Promise.all([firstDone, secondDone]);
  }

  it('is refused with the message that already holds A, by a process that never saw the append, and P is kept', async () => {
    const { h, first } = await composite();
    // The passage and the proof of it are one write: there is no later step for a crash or another replica to miss.
    expect(fake.db.commits).toEqual([
      { kind: 'put', text: A, revision: 1 },
      { kind: 'put', text: withP, revision: 2, provenance: true },
    ]);
    expect(fake.db.row?.handoff).toEqual({ revision: 2, id: 'stop-1', start: A.length + 2, digest: draftHandoffDigest(P) });

    const replica = harness('turns');
    expect((await replica.send({ text: A, draftRevision: 1 })).statusCode).toBe(200);
    const accepted = replica.accepted(A)!;
    expect(fake.db.row).toMatchObject({ text: P, revision: 3, sentRevision: 1, supersededRevision: 2 });

    const stale = await h.send({ text: withP, draftRevision: 2 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      code: 'draft_already_sent', reason: 'superseded_composite', draftRevision: 2, sentRevision: 1, sentMessageId: accepted, currentRevision: 3,
    });
    // No receipt for the refused request: it was not stored, so it has no message, session or turn of its own.
    for (const receipt of ['messageId', 'sessionId', 'turnId']) expect(stale.json()).not.toHaveProperty(receipt);
    expect(h.sent()).toEqual([...h.prefix, A]);
    expect(await h.draft()).toEqual({ text: P, revision: 3 });
    expect(kinds()).toEqual(['put', 'put', 'consume']);
    expect([...fake.db.owners]).toEqual([owner]);
    await h.end(first);
  });

  it('never holds back a new message, edit B or the current draft, and still refuses the old composite after them', async () => {
    const { h, first } = await composite();
    expect((await h.send({ text: A, draftRevision: 1 })).statusCode).toBe(h.status);
    const b = `${P} Also bring the invoice.`;
    expect((await h.put(b, 3)).json()).toEqual({ text: b, revision: 4 });
    // No draft revision: a new message, whatever its words.
    expect((await h.send({ text: withP })).statusCode).toBe(h.status);
    expect(fake.db.row).toMatchObject({ text: b, revision: 4, sentRevision: 1, supersededRevision: 2 });
    const stale = await h.send({ text: withP, draftRevision: 2 });
    expect([stale.statusCode, stale.json().reason, stale.json().currentRevision]).toEqual([409, 'superseded_composite', 4]);
    // The current draft is Dan's own and is sent as he sees it.
    expect((await h.send({ text: b, draftRevision: 4 })).statusCode).toBe(h.status);
    expect(fake.db.row).toMatchObject({ text: '', revision: 5, sentRevision: 4 });
    expect(h.sent()).toEqual([...h.prefix, A, withP, b]);
    // After a later send the old composite is simply older than something sent: no reason, and the newest sent message is named.
    const late = await h.send({ text: withP, draftRevision: 2 });
    expect(late.json()).toMatchObject({ code: 'draft_already_sent', sentRevision: 4, sentMessageId: h.accepted(b) });
    expect(late.json()).not.toHaveProperty('reason');
    expect(h.sent()).toEqual([...h.prefix, A, withP, b]);
    await h.end(first);
  });

  it('keeps one message when A is sent first and the composite is in flight, and a retry of A still finds A', async () => {
    const { h, first } = await composite();
    const replica = harness('turns');
    const [a, stale] = await race(() => replica.send({ text: A, draftRevision: 1 }), () => h.send({ text: withP, draftRevision: 2 }));
    expect(a.statusCode).toBe(200);
    expect(stale.json()).toMatchObject({ code: 'draft_already_sent', reason: 'superseded_composite', sentRevision: 1, sentMessageId: h.accepted(A) });
    expect(h.sent()).toEqual([...h.prefix, A]);
    expect(fake.db.row).toMatchObject({ text: P, revision: 3, sentRevision: 1 });
    // A's own response was lost: the same press again is A's message, not a second one.
    const retry = await replica.send({ text: A, draftRevision: 1 });
    expect(retry.json()).toMatchObject({ code: 'draft_already_sent', sentRevision: 1, messageId: h.accepted(A) });
    expect(retry.json()).not.toHaveProperty('reason');
    expect(h.sent()).toEqual([...h.prefix, A]);
    await h.end(first);
  });

  it('keeps one message when the composite wins on another device, and tells A which message holds it', async () => {
    const { h, first } = await composite();
    const replica = harness('turns');
    const [composed, a] = await race(() => h.send({ text: withP, draftRevision: 2 }), () => replica.send({ text: A, draftRevision: 1 }));
    expect(composed.statusCode).toBe(h.status);
    expect(a.statusCode).toBe(409);
    expect(a.json()).toMatchObject({ code: 'draft_already_sent', draftRevision: 1, sentRevision: 2, sentMessageId: h.accepted(withP) });
    for (const field of ['reason', 'messageId']) expect(a.json()).not.toHaveProperty(field);
    expect(h.sent()).toEqual([...h.prefix, withP]);
    expect(fake.db.row).toMatchObject({ text: '', revision: 3, sentRevision: 2, supersededRevision: null });
    expect(kinds()).toEqual(['put', 'put', 'consume']);
    await h.end(first);
  });
});

describe('Send paths around a passage that never reach the cut', () => {
  it('never cuts or consumes for a client that sends no draft revision', async () => {
    const h = harness('turns');
    await h.put(A, 0);
    await h.handOff(P, 1);
    expect((await h.send({ text: A })).statusCode).toBe(200);
    expect(fake.db.row).toMatchObject({ text: withP, revision: 2, sentRevision: null, sentMessageId: null, supersededRevision: null });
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
    expect(fake.db.row).toMatchObject({ text: withP, revision: 2, sentRevision: null, sentMessageId: null, supersededRevision: null });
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
