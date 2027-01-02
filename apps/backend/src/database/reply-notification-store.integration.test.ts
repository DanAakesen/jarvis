import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadDatabaseConfig } from './config.js';
import { applyMigrations, readMigrations } from './migrations.js';
import { createAzureUsageStore } from './azure-usage-store.js';
import { createConversationStore } from './conversation-store.js';
import { createToolCallStore } from './tool-call-store.js';
import { createApprovalNotificationStore } from './approval-notification-store.js';
import { createReplyNotificationStore } from './reply-notification-store.js';
import { createConfirmationStore } from './confirmation-store.js';
import { createNotificationUndoStore } from './notification-undo.js';
import { notificationBits } from '../push/notification-kind.js';
import { createPiActionReceiptStore } from './pi-action-receipts.js';
import { sqlBriefingStore } from './home-briefing-store.js';
import { sqlMailStore } from '../google/mail-store.js';
import { createPiStore } from './pi-store.js';
import { createProactiveEventStore } from './proactive-event-store.js';
import { createProactiveOutreachStore } from './proactive-outreach-store.js';
import { createProactiveStore } from './proactive-store.js';
import { createSqlConversationSelectionStore } from './proactive-conversation-context.js';
import { createProactiveConversationContext } from '../proactive/conversation-context.js';
import { OutreachRatingConflictError } from '../proactive/events/outreach-store.js';
import { picturePath } from '../pi/watch/picture.js';
import { describePiActionReceiptContract, type PiActionReceiptConversations } from './pi-action-receipt-contract.testkit.js';

const configuration = loadDatabaseConfig();
if (!configuration || process.env.NODE_ENV !== 'test' || configuration.server !== '127.0.0.1') {
  throw new Error('Database integration tests require an isolated loopback SQL Server test configuration');
}
const database = `jarvis_reply_${randomUUID().replaceAll('-', '')}`;
const administrator = new sql.ConnectionPool({ ...configuration, database: 'master' });
const pool = new sql.ConnectionPool({ ...configuration, database });
const outreachStore = (ownerId: string) => createProactiveOutreachStore(pool, ownerId, createProactiveStore(pool, ownerId).settings.read);

beforeAll(async () => {
  await administrator.connect();
  await administrator.request().batch(`CREATE DATABASE [${database}];`);
  await pool.connect();
  await applyMigrations(pool, await readMigrations());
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

it('persists one Home assessment per owner and serializes concurrent refresh and feedback revisions', async () => {
  const owner = randomUUID();
  const first = sqlBriefingStore(pool, owner);
  const second = sqlBriefingStore(pool, owner);
  const isolated = sqlBriefingStore(pool, randomUUID());
  const empty = { entries: [], pending: false, requestedAt: 0, dismissed: [], generatedAt: null };
  expect((await Promise.all([first.save(null, empty), second.save(null, empty)])).sort()).toEqual([false, true]);
  const stored = (await first.read())!;
  const voted = { ...empty, dismissed: [{ copy: 'fixture', evidence: 'synthetic' }] };
  const writes = await Promise.all([first.save(stored.revision, voted), second.save(stored.revision, voted)]);
  expect(writes.sort()).toEqual([false, true]);
  expect((await sqlBriefingStore(pool, owner).read())?.state).toEqual(voted);
  expect(await isolated.read()).toBeNull();
  expect(await isolated.save(stored.revision, empty)).toBe(false);
});

describePiActionReceiptContract('SQL Server', owner => ({
  open: () => ({
    receipts: createPiActionReceiptStore(pool, owner),
    conversations: createConversationStore(pool) as PiActionReceiptConversations,
  }),
}));

describe('Azure Usage cache', () => {
  it('grants one bounded refresh per owner and ignores release by an expired holder', async () => {
    const owner = randomUUID();
    const a = createAzureUsageStore(pool, owner);
    const b = createAzureUsageStore(pool, owner);
    const other = createAzureUsageStore(pool, randomUUID());
    const scope = 'ab'.repeat(32);
    const key = 'bill:current_month:service';
    const signal = new AbortController().signal;
    const holders = await Promise.all([a.claim(scope, key, signal), b.claim(scope, key, signal)]);
    expect(holders.filter(Boolean)).toHaveLength(1);
    expect(await other.claim(scope, key, signal)).toBeTypeOf('function');
    await pool.request().input('owner', sql.UniqueIdentifier, owner).query(
      'UPDATE dbo.azure_usage_refresh SET expires_at=DATEADD(second,-1,SYSUTCDATETIME()) WHERE owner_object_id=@owner');
    const replacement = await b.claim(scope, key, signal);
    expect(replacement).toBeTypeOf('function');
    await holders.find(Boolean)!();
    expect(await a.claim(scope, key, signal)).toBeUndefined();
    await replacement!();
    expect(await a.claim(scope, key, signal)).toBeTypeOf('function');
    await expect(a.claim(scope, 'budget', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    await expect(a.read(scope, key, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    await a.write(scope, 'denied', 1_800_000_000_000, null);
    expect(await b.revocations(signal)).toEqual([{ scope, part: 'denied', at: 1_800_000_000_000 }]);
    expect(await other.revocations(signal)).toEqual([]);
  });

  it('orders concurrent replacements, isolates owners and scopes and fences delayed writes after revocation', async () => {
    const owner = randomUUID();
    const first = createAzureUsageStore(pool, owner);
    const second = createAzureUsageStore(pool, owner);
    const scope = 'ab'.repeat(32);
    const key = 'bill:current_month:service';
    await Promise.all([
      first.write(scope, key, 1_800_000_000_100, '{"total":1}'),
      second.write(scope, key, 1_800_000_000_200, '{"total":2}'),
    ]);
    await first.write(scope, key, 1_800_000_000_100, '{"total":3}');
    expect(await second.read(scope, key)).toEqual({ version: 1_800_000_000_200, payload: '{"total":2}' });
    expect(await createAzureUsageStore(pool, randomUUID()).read(scope, key)).toBeUndefined();
    expect(await first.read('cd'.repeat(32), key)).toBeUndefined();
    await first.write(scope, 'denied', 1_800_000_000_400, null);
    await second.write(scope, key, 1_800_000_000_300, '{"total":4}');
    expect(await first.read(scope, key)).toBeUndefined();
    await first.write(scope, key, 1_800_000_000_500, '{"total":5}');
    expect((await second.read(scope, key))?.payload).toBe('{"total":5}');
    await first.write(scope, 'wait', 1_800_000_000_600, null);
    await second.write(scope, 'wait', 1_800_000_000_550, null);
    expect((await first.read(scope, 'wait'))?.version).toBe(1_800_000_000_600);
  });
});

describe('durable mail dispatch', () => {
  it('claims a due send exactly once when the connection inherits SERIALIZABLE', async () => {
    const transaction = pool.transaction();
    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
    try {
      const store = sqlMailStore(transaction);
      const job = { accountId: 'e'.repeat(64), key: randomUUID(), draftId: 'serial', revision: 'f'.repeat(64) };
      expect(await store.reserve(job.accountId, job.key, job.revision, 'd'.repeat(64))).toBe(true);
      await store.enqueue(job);
      expect(await store.claim()).toBeUndefined();
      await transaction.request().input('key', sql.UniqueIdentifier, job.key)
        .query('UPDATE dbo.mail_operations SET cancel_until=DATEADD(second,-1,SYSUTCDATETIME()) WHERE operation_id=@key');
      expect(await store.claim()).toEqual(job);
      expect(await store.claim()).toBeUndefined();
    } finally {
      await transaction.rollback();
    }
  });

  it('orders cancellation against dispatch across connections and never reclaims a lost sender',async () => {
    const first = sqlMailStore(pool), second = sqlMailStore(pool);
    const accountId = 'a'.repeat(64), resource = 'b'.repeat(64), revision = 'c'.repeat(64);
    const owner = randomUUID();
    await first.bindAccount(owner,accountId);
    expect(await second.ownsAccount(owner,accountId)).toBe(true);
    expect(await second.ownsAccount(randomUUID(),accountId)).toBe(false);
    expect(await second.ownsAccount(owner,'f'.repeat(64))).toBe(false);
    const cancelled = {accountId,key:randomUUID(),draftId:'draft',revision};
    expect(await first.reserve(accountId,cancelled.key,revision,resource)).toBe(true);
    expect(await second.reserve(accountId,randomUUID(),revision,resource)).toBe(false);
    const queued = await first.enqueue(cancelled);
    expect(await second.claim()).toBeUndefined();
    expect((await second.sends(accountId))[0]).toEqual(queued);
    expect((await second.cancel(accountId,cancelled.key)).status).toBe('cancelled');
    expect((await first.find(accountId,cancelled.key))?.receipt?.status).toBe('cancelled');
    const job = {...cancelled,key:randomUUID()};
    expect(await first.reserve(accountId,job.key,revision,resource)).toBe(true);
    await first.enqueue(job);
    expect(await second.find('f'.repeat(64),job.key)).toBeUndefined();
    await pool.request().input('key',sql.UniqueIdentifier,job.key)
      .query('UPDATE dbo.mail_operations SET cancel_until=DATEADD(second,-1,SYSUTCDATETIME()) WHERE operation_id=@key');
    const [a,b] = await Promise.all([first.claim(),second.claim()]);
    expect([a,b].filter(Boolean)).toEqual([job]);
    expect((await second.cancel(accountId,job.key)).status).toBe('sending');
    await pool.request().input('key',sql.UniqueIdentifier,job.key)
      .query('UPDATE dbo.mail_operations SET updated_at=DATEADD(minute,-6,SYSUTCDATETIME()) WHERE operation_id=@key');
    const restarted = sqlMailStore(pool);
    expect(await restarted.claim()).toBeUndefined();
    expect((await restarted.find(accountId,job.key))?.receipt?.status).toBe('uncertain');
    expect(await restarted.reserve(accountId,randomUUID(),revision,resource)).toBe(false);
    expect(await restarted.sends(accountId)).toEqual([]);
  });

  it('releases a reserved key after a throttle so it can reserve again, and never touches completed, queued or other accounts rows',async () => {
    const store = sqlMailStore(pool);
    const accountId = '1'.repeat(64), other = '2'.repeat(64), resource = '3'.repeat(64), revision = '4'.repeat(64);
    const key = randomUUID();
    expect(await store.reserve(accountId,key,revision,resource)).toBe(true);
    // The resource lock serializes one suggestion per message until the reservation ends.
    expect(await store.reserve(accountId,randomUUID(),revision,resource)).toBe(false);
    await store.release(other,key);
    expect(await store.find(accountId,key)).toEqual({fingerprint:revision});
    await store.release(accountId,key);
    expect(await store.find(accountId,key)).toBeUndefined();
    expect(await store.reserve(accountId,key,revision,resource)).toBe(true);
    await store.complete(accountId,key,{value:{text:'synthetic'}});
    await store.release(accountId,key);
    expect(await store.find(accountId,key)).toEqual({fingerprint:revision,replay:{value:{text:'synthetic'}}});
    // Unlocking frees the resource for the next writer while the first key stays reserved for its own completion.
    const writer = randomUUID(), next = randomUUID();
    expect(await store.reserve(accountId,writer,revision,resource)).toBe(true);
    await store.unlock(other,writer);
    expect(await store.reserve(accountId,next,revision,resource)).toBe(false);
    await store.unlock(accountId,writer);
    expect(await store.reserve(accountId,next,revision,resource)).toBe(true);
    expect(await store.reserve(accountId,writer,revision)).toBe(false);
    await store.complete(accountId,writer,{value:{results:[]}});
    expect(await store.find(accountId,writer)).toEqual({fingerprint:revision,replay:{value:{results:[]}}});
    await store.release(accountId,next);
    // The completed key no longer holds the resource, and a queued send survives a release of its own key.
    const send = {accountId,key:randomUUID(),draftId:'draft',revision};
    expect(await store.reserve(accountId,send.key,revision,resource)).toBe(true);
    const queued = await store.enqueue(send);
    await store.release(accountId,send.key);
    expect((await store.find(accountId,send.key))?.receipt).toEqual(queued);
    expect((await store.sends(accountId))[0]).toEqual(queued);
  });
});

describe('durable reply notification store', () => {
  it('stores the correction once in the proposing Chat even when two devices answer', async () => {
    const owner = randomUUID();
    const confirmations = createConfirmationStore(pool);
    const conversations = createConversationStore(pool);
    const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    const original = await conversations.addMessage({ sessionId: session.id, role: 'dan', text: 'Original request', model: null });
    const id = randomBytes(32).toString('base64url');
    await confirmations.createConfirmation(id, owner, 'browser', 'delete', 300);
    const change = (who: string) => confirmations.resolveConfirmation(id, who, 'browser', 'reject',
      { turnMessageId: original!.id, text: 'Archive instead' });
    expect(await change(randomUUID())).toBeNull();
    const results = await Promise.all([change(owner), change(owner)]);
    expect(results.filter(Boolean)).toEqual(['rejected']);
    const { recordset } = await pool.request().input('session', sql.BigInt, BigInt(session.id))
      .query('SELECT role,text FROM dbo.messages WHERE jarvis_session_id=@session ORDER BY id');
    expect(recordset).toEqual([{ role: 'dan', text: 'Original request' }, { role: 'dan', text: 'Archive instead' }]);
  });

  it('reads an open question and what was said since it from the real stores, across Chat and Voice', async () => {
    const owner = randomUUID();
    const conversations = createConversationStore(pool);
    const tools = createToolCallStore(pool);
    const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    const send = async (text: string, question: boolean) => {
      const at = new Date();
      const stored = await conversations.addProactiveMessage!({
        sessionId: session.id, text, model: 'pi', language: 'en', ownerObjectId: owner, runId: randomUUID(),
        textHash: randomBytes(32).toString('hex'), evidence: [], followUpIds: [], at,
        dayStart: new Date(at.getTime() - 86_400_000), maxMessages: 100,
        ...(question ? { questionOptions: ['Yes', 'No'] } : {}),
      });
      if (stored.status !== 'stored') throw new Error('message was not stored');
      return stored.message;
    };
    const context = createProactiveConversationContext(owner, { async get() { return undefined; } },
      createSqlConversationSelectionStore(pool, owner), createPiStore(pool), () => new Date(), conversations);
    const read = async (current: string) => {
      const text = (await context.read(owner, undefined, current))!;
      return JSON.parse(text.slice(text.lastIndexOf('\n') + 1));
    };
    const say = async (sessionId: string, role: 'dan' | 'jarvis', text: string) =>
      (await conversations.addMessage({ sessionId, role, text, model: role === 'dan' ? null : 'pi' }))!;
    // Opened the evening before: the question asked afterwards must survive it and the later update.
    const evening = await send('Evening summary.', false);
    await context.selectMessage!(owner, { sessionId: session.id, messageId: evening.id });
    await new Promise(resolve => setTimeout(resolve, 20));
    const question = await send('Should I remove both entries?', true);
    const update = await send('Unrelated news update.', false);
    const morning = await say(session.id, 'dan', 'Yes remove them');
    const first = await read(morning.id);
    expect(first.outgoingProactiveMessage).toMatchObject({ messageId: evening.id });
    expect(first.otherProactiveQuestions).toMatchObject([{ messageId: question.id, sinceAsked: 'no_owner_message' }]);
    expect(first).not.toHaveProperty('proactiveQuestionsStatus');
    await tools.record({ messageId: morning.id, tool: 'calendar_delete_event', arguments: {}, result: {}, outcome: 'ok' });
    await say(session.id, 'jarvis', 'Removed both.');
    const voice = await conversations.createSession({ channel: 'voice', language: 'en', ownerObjectId: owner });
    const later = await say(voice.id, 'dan', 'Yes');
    const next = await read(later.id);
    expect(next.otherProactiveQuestions).toMatchObject([{ messageId: question.id, sinceAsked: 'owner_conversation' }]);
    expect(next.conversationSinceQuestions).toMatchObject([
      { messageId: morning.id, channel: 'chat', tools: [{ tool: 'calendar_delete_event', outcome: 'ok' }] },
      { role: 'jarvis', text: 'Removed both.' },
    ]);
    // Only the notification's own submission answers the question; ordinary turns never do.
    const [open] = await conversations.notificationQuestions!(owner);
    expect(Date.parse(open!.expiresAt) - Date.parse(open!.sentAt)).toBe(86_400_000);
    // Opening a message after the question covers it.
    await context.selectMessage!(owner, { sessionId: session.id, messageId: update.id });
    expect(await read(later.id)).not.toHaveProperty('otherProactiveQuestions');
    await conversations.addMessage({ sessionId: session.id, role: 'dan', text: 'Keep them', model: null,
      submission: { owner, id: open!.id, kind: 'turn', payloadHash: randomBytes(32).toString('hex') } });
    expect(await conversations.notificationQuestions!(owner)).toEqual([]);
  });

  it('counts only enabled registrations when storing a PI question or update', async () => {
    const owner = randomUUID();
    const conversations = createConversationStore(pool);
    const registrations = createApprovalNotificationStore(pool);
    const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    const device = { deviceToken: randomBytes(32).toString('hex'), showActions: true, timeZone: 'UTC' };
    expect(await registrations.upsert(owner, { ...device, notificationKinds: notificationBits.needsYou })).toBe('saved');
    const at = new Date();
    const save = (question: boolean) => conversations.addProactiveMessage!({
      sessionId: session.id, text: question ? 'Which day?' : 'Schedule updated', model: 'pi', language: 'en',
      ownerObjectId: owner, runId: randomUUID(), textHash: (question ? 'e' : 'f').repeat(64), evidence: [],
      followUpIds: [], at, dayStart: new Date(at.getTime() - 86_400_000), maxMessages: 100,
      replyNotification: { ownerObjectId: owner }, ...(question ? { questionOptions: ['Monday', 'Tuesday'] } : {}),
    });
    expect(await save(false)).toMatchObject({ status: 'stored', pushDeliveries: 0 });
    expect(await save(true)).toMatchObject({ status: 'stored', pushDeliveries: 1 });
    expect(await conversations.notificationQuestions!(owner)).toMatchObject([{ options: ['Monday', 'Tuesday'] }]);
    expect(await conversations.notificationQuestions!(randomUUID())).toEqual([]);
  });

  it('keeps the whole outreach text with its message id and carries a message rating to that row', async () => {
    const owner = randomUUID();
    const conversations = createConversationStore(pool);
    const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    const text = `Synthetic notice. ${'A longer sentence about the dentist. '.repeat(20)}`.trim();
    const at = new Date();
    const stored = await conversations.addProactiveMessage!({
      sessionId: session.id, text, model: 'pi', language: 'en', ownerObjectId: owner, runId: randomUUID(),
      textHash: 'd'.repeat(64), evidence: [], followUpIds: [], at, dayStart: new Date(at.getTime() - 86_400_000), maxMessages: 100,
      outreachHistory: { tier: 'medium', title: 'Synthetic', why: 'Sent by PI', category: 'status', eventIds: [] },
    });
    if (stored.status !== 'stored') throw new Error('message was not stored');
    expect(text.length).toBeGreaterThan(400);
    const piStore = createPiStore(pool);
    expect(await piStore.recordProactiveMessageFeedback(owner, stored.message.id, 'wrong', new Date(), new AbortController().signal)).toBe(true);
    const row = (await pool.request().input('id', sql.UniqueIdentifier, stored.outreachId)
      .query<{ body: string; message_id: string; rating: string }>(
        `SELECT body, CONVERT(varchar(19), message_id) AS message_id, rating FROM dbo.proactive_outreach WHERE id = @id;`)).recordset[0];
    expect(row).toEqual({ body: text, message_id: stored.message.id, rating: 'down' });
  });

  it('keeps one shared vote for a message-linked outreach row across the chat thumb and the outreach rating', async () => {
    const owner = randomUUID();
    const stranger = randomUUID();
    const signal = new AbortController().signal;
    const conversations = createConversationStore(pool);
    const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    const at = new Date();
    const store = (text: string, history: boolean) => conversations.addProactiveMessage!({
      sessionId: session.id, text, model: 'pi', language: 'en', ownerObjectId: owner, runId: randomUUID(),
      textHash: randomBytes(32).toString('hex'), evidence: [], followUpIds: [], at, dayStart: new Date(at.getTime() - 86_400_000), maxMessages: 100,
      ...(history ? { outreachHistory: { tier: 'medium' as const, title: 'Synthetic', why: 'Sent by PI', category: 'status' as const, eventIds: [] } } : {}),
    });
    const linked = await store('Linked alert.', true);
    const plain = await store('Alert without an outreach row.', false);
    if (linked.status !== 'stored' || plain.status !== 'stored' || !linked.outreachId) throw new Error('messages were not stored');
    const outreach = outreachStore(owner);
    const piStore = createPiStore(pool);
    const state = async () => (await pool.request().input('id', sql.UniqueIdentifier, linked.outreachId)
      .input('linked', sql.BigInt, BigInt(linked.message.id)).input('plain', sql.BigInt, BigInt(plain.message.id))
      .query<{ rating: string | null; note: string | null; ratedAt: Date | null; voted: string | null; votedAt: string | null; plainVote: string | null }>(
        `SELECT o.rating, o.rating_note AS note, o.rated_at AS ratedAt,
          JSON_VALUE(m.metadata, '$.piFeedback.rating') AS voted, JSON_VALUE(m.metadata, '$.piFeedback.at') AS votedAt,
          (SELECT JSON_VALUE(metadata, '$.piFeedback.rating') FROM dbo.messages WHERE id = @plain) AS plainVote
        FROM dbo.proactive_outreach AS o INNER JOIN dbo.messages AS m ON m.id = o.message_id WHERE o.id = @id;`)).recordset[0]!;

    // A rating saved on the Outreach row before the vote reached the message (17 live rows look like this).
    const historical = new Date(Date.now() - 2 * 86_400_000);
    await pool.request().input('id', sql.UniqueIdentifier, linked.outreachId).input('at', sql.DateTime2, historical)
      .query(`UPDATE dbo.proactive_outreach SET rating = N'up', rating_note = N'kept', rated_at = @at WHERE id = @id;`);
    expect((await piStore.proactiveMessageVotes(owner, signal))[0])
      .toMatchObject({ messageId: linked.message.id, rating: 'useful', note: 'kept', title: 'Synthetic' });

    // The same vote keeps the note and the time and gives the message the Outreach time.
    expect(await piStore.recordProactiveMessageFeedback(owner, linked.message.id, 'useful', new Date(), signal)).toBe(true);
    const same = await state();
    expect(same).toMatchObject({ rating: 'up', note: 'kept', voted: 'useful' });
    expect(same.ratedAt?.getTime()).toBe(historical.getTime());
    const sameVotedAt = same.votedAt;
    expect(await piStore.recordProactiveMessageFeedback(owner, linked.message.id, 'useful', new Date(), signal)).toBe(true);
    expect(await state()).toEqual(same);

    // An opposite vote drops the note on both sides and restamps once.
    expect(await piStore.recordProactiveMessageFeedback(owner, linked.message.id, 'wrong', new Date(), signal)).toBe(true);
    const flipped = await state();
    expect(flipped).toMatchObject({ rating: 'down', note: null, voted: 'wrong', plainVote: null });
    expect(flipped.ratedAt!.getTime()).toBeGreaterThan(historical.getTime());
    expect(flipped.votedAt).not.toBe(sameVotedAt);

    // The Outreach rating reaches the message: a flip, a note edit and a cleared note, with a retry changing nothing.
    const rate = (rating: 'up' | 'down', note: string | null) => outreach.rate(linked.outreachId!, rating, note);
    expect(await rate('up', 'again')).toMatchObject({ rating: 'up', ratingNote: 'again', messageId: linked.message.id });
    const up = await state();
    expect(up).toMatchObject({ rating: 'up', note: 'again', voted: 'useful' });
    await rate('up', 'again');
    expect(await state()).toEqual(up);
    await rate('up', 'edited');
    const edited = await state();
    expect(edited).toMatchObject({ note: 'edited', voted: 'useful', votedAt: up.votedAt });
    expect(edited.ratedAt!.getTime()).toBe(up.ratedAt!.getTime());
    await rate('up', null);
    expect(await state()).toMatchObject({ note: null, voted: 'useful', votedAt: up.votedAt, ratedAt: up.ratedAt });
    await rate('down', 'no');
    const switched = await state();
    expect(switched).toMatchObject({ rating: 'down', note: 'no', voted: 'wrong' });
    expect(switched.ratedAt!.getTime()).toBeGreaterThan(up.ratedAt!.getTime());
    expect((await piStore.proactiveMessageVotes(owner, signal))[0])
      .toMatchObject({ messageId: linked.message.id, rating: 'wrong', note: 'no' });

    // Another owner and a message without an outreach row stay out of it.
    expect(await piStore.recordProactiveMessageFeedback(stranger, linked.message.id, 'useful', new Date(), signal)).toBe(false);
    expect(await outreachStore(stranger).rate(linked.outreachId!, 'up', null)).toBeUndefined();
    expect(await piStore.recordProactiveMessageFeedback(owner, plain.message.id, 'useful', new Date(), signal)).toBe(true);
    expect(await state()).toMatchObject({ rating: 'down', note: 'no', voted: 'wrong', plainVote: 'useful' });
    // One vote per message across both channels, newest first: the Chat vote carries no note.
    expect((await piStore.proactiveMessageVotes(owner, signal)).map(({ messageId, rating, note }) => ({ messageId, rating, note })))
      .toEqual([
        { messageId: plain.message.id, rating: 'useful', note: null },
        { messageId: linked.message.id, rating: 'wrong', note: 'no' },
      ]);
  });

  it('orders the latest feedback by the vote time, so a note edit never promotes an older vote', async () => {
    const owner = randomUUID();
    const signal = new AbortController().signal;
    const conversations = createConversationStore(pool);
    const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    const at = new Date();
    const store = (text: string) => conversations.addProactiveMessage!({
      sessionId: session.id, text, model: 'pi', language: 'en', ownerObjectId: owner, runId: randomUUID(),
      textHash: randomBytes(32).toString('hex'), evidence: [], followUpIds: [], at, dayStart: new Date(at.getTime() - 86_400_000), maxMessages: 100,
      outreachHistory: { tier: 'medium', title: 'Synthetic', why: 'Sent by PI', category: 'status', eventIds: [] },
    });
    const older = await store('Older alert.');
    const newer = await store('Newer alert.');
    if (older.status !== 'stored' || newer.status !== 'stored' || !older.outreachId || !newer.outreachId) throw new Error('messages were not stored');
    const outreach = outreachStore(owner);
    const piStore = createPiStore(pool);
    const first = new Date(Date.now() - 3 * 86_400_000);
    const second = new Date(Date.now() - 2 * 86_400_000);
    const seed = (id: string | undefined, rating: string, when: Date) => pool.request()
      .input('id', sql.UniqueIdentifier, id).input('rating', sql.NVarChar(8), rating).input('at', sql.DateTime2, when)
      .query(`UPDATE dbo.proactive_outreach SET rating = @rating, rating_note = N'seed', rated_at = @at WHERE id = @id;`);
    await seed(older.outreachId, 'up', first);
    await seed(newer.outreachId, 'down', second);
    const read = async (id: string) => (await pool.request().input('id', sql.UniqueIdentifier, id).query<{ rated: Date | null }>(
      `SELECT rated_at AS rated FROM dbo.proactive_outreach WHERE id = @id;`)).recordset[0]!.rated?.getTime();
    const chatVote = async (messageId: string) => (await pool.request().input('id', sql.BigInt, BigInt(messageId)).query<{ rating: string | null; at: string | null }>(
      `SELECT JSON_VALUE(metadata, '$.piFeedback.rating') AS rating, JSON_VALUE(metadata, '$.piFeedback.at') AS at FROM dbo.messages WHERE id = @id;`)).recordset[0]!;
    const latest = async () => (await piStore.proactiveMessageVotes(owner, signal))[0];
    expect(await latest()).toMatchObject({ messageId: newer.message.id, rating: 'wrong' });

    // Adding, editing and clearing a note on the older vote keeps its exact time, on the row and on its chat message.
    for (const note of ['added', 'edited', null]) {
      expect(await outreach.rate(older.outreachId, 'up', note)).toMatchObject({ rating: 'up', ratingNote: note, ratedAt: first.toISOString() });
      expect(await read(older.outreachId)).toBe(first.getTime());
      expect(await latest()).toMatchObject({ messageId: newer.message.id, rating: 'wrong' });
    }
    const olderChat = await chatVote(older.message.id);
    expect(olderChat.rating).toBe('useful');
    expect(Date.parse(`${olderChat.at!.slice(0, 23)}Z`)).toBe(first.getTime());
    expect(await piStore.recordProactiveMessageFeedback(owner, older.message.id, 'useful', new Date(), signal)).toBe(true);
    expect(await read(older.outreachId)).toBe(first.getTime());
    expect(await latest()).toMatchObject({ messageId: newer.message.id, rating: 'wrong' });

    // A real switch is the newest vote, in both stores and in the learning read.
    expect(await outreach.rate(older.outreachId, 'down', null)).toMatchObject({ rating: 'down', ratingNote: null });
    expect(await read(older.outreachId)).toBeGreaterThan(second.getTime());
    expect(await chatVote(older.message.id)).toMatchObject({ rating: 'wrong' });
    expect(await latest()).toMatchObject({ messageId: older.message.id, rating: 'wrong' });
    expect(await read(newer.outreachId)).toBe(second.getTime());

    // A vote with no saved date gets one; a note on it later does not move it.
    await pool.request().input('id', sql.UniqueIdentifier, newer.outreachId).query(`UPDATE dbo.proactive_outreach SET rated_at = NULL WHERE id = @id;`);
    const repaired = await outreach.rate(newer.outreachId, 'down', 'dated');
    expect(repaired?.ratedAt).toEqual(expect.any(String));
    expect(await outreach.rate(newer.outreachId, 'down', 'dated again')).toMatchObject({ ratedAt: repaired!.ratedAt });
  });

  it('recovers a confirmed action receipt after service reconstruction and claims one stable run group', async () => {
    const owner = randomUUID();
    const runId = randomUUID();
    const action = { id: randomUUID(), runId, tool: 'vault_task_create', certainty: 'confirmed' as const,
      confirmation: 'Created a synthetic task.' };
    const originalService = createPiActionReceiptStore(pool, owner);
    await expect(originalService.claimReady(owner, new Date(), randomUUID(), new Date(Date.now() + 60_000))).resolves.toBeNull();
    await originalService.record(action);
    const target = 'f'.repeat(64);
    await originalService.settle(owner, action.id, { ...action, undoTarget: target });

    // Simulate process recreation between the successful tool result and final wake finalization.
    const recoveredService = createPiActionReceiptStore(pool, owner);
    await recoveredService.ready(owner, runId);
    const claimToken = randomUUID();
    const claimed = await recoveredService.claimReady(owner, new Date(), claimToken, new Date(Date.now() + 60_000));
    expect(claimed).toMatchObject({ runId, claimToken, actions: [action] });

    const conversations = createConversationStore(pool);
    const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    const at = new Date();
    const stored = await conversations.addProactiveMessage!({
      sessionId: session.id, text: 'Synthetic action notice', model: 'pi', language: 'en', ownerObjectId: owner, runId,
      textHash: 'c'.repeat(64), evidence: [], followUpIds: [], actionReceipts: { actionIds: [action.id], claimToken },
      at, dayStart: new Date(at.getTime() - 86_400_000), maxMessages: 100,
    });
    expect(stored.status).toBe('stored');
    await expect(recoveredService.claimReady(owner, new Date(), randomUUID(), new Date(Date.now() + 60_000))).resolves.toBeNull();
    if (stored.status !== 'stored') throw new Error('Missing task receipt');
    const undo = createNotificationUndoStore(pool, owner);
    const claim = () => undo.lookup(action.id, session.id, stored.message.id, true);
    expect(await createNotificationUndoStore(pool, randomUUID()).lookup(action.id, session.id, stored.message.id, true))
      .toEqual({ status: 'gone' });
    expect(await Promise.all([claim(), claim()])).toEqual(expect.arrayContaining([{ target }, { status: 'running' }]));
    await undo.finish(action.id, null);
    expect(await claim()).toEqual({ target });
    await undo.finish(action.id, 'unverified');
    expect(await claim()).toEqual({ status: 'unverified' });
  });

  it('writes exact-turn suppression and one per-device outbox atomically with the assistant message', async () => {
    const owner = randomUUID();
    const conversations = createConversationStore(pool);
    const registrations = createApprovalNotificationStore(pool);
    const deliveries = createReplyNotificationStore(pool);
    const session = await conversations.createSession({
      channel: 'chat', language: 'en', ownerObjectId: owner,
    });
    const sourceA = await conversations.addMessage({
      sessionId: session.id, role: 'dan', text: 'First turn', model: null,
    });
    const sourceB = await conversations.addMessage({
      sessionId: session.id, role: 'dan', text: 'Second turn', model: null,
    });
    expect(sourceA).not.toBeNull();
    expect(sourceB).not.toBeNull();
    expect(await registrations.upsert(owner, {
      deviceToken: 'ab'.repeat(32), showActions: true, timeZone: 'Europe/Copenhagen',
    })).toBe('saved');
    expect(await registrations.upsert(owner, {
      deviceToken: 'cd'.repeat(32), showActions: false, timeZone: 'Europe/Copenhagen',
    })).toBe('saved');

    const confirmationId = randomBytes(32).toString('base64url');
    const approvalClaim = {
      owner,
      confirmationId,
      turnMessageId: sourceA!.id,
      expiresAt: new Date(Date.now() + 300_000),
    };
    const approvalClaims = await Promise.all([
      deliveries.claimApproval(approvalClaim),
      deliveries.claimApproval(approvalClaim),
    ]);
    expect(approvalClaims.map(({ claimed }) => claimed).sort()).toEqual([false, true]);
    const claimedApproval = approvalClaims.find(({ claimed }) => claimed)!;
    expect(claimedApproval.deliveries).toHaveLength(2);

    const approvedTurnReply = await conversations.addMessage({
      sessionId: session.id,
      role: 'jarvis',
      text: 'I staged the first change.',
      model: 'pi',
      replyNotification: { ownerObjectId: owner, turnMessageId: sourceA!.id },
    });
    expect(approvedTurnReply).not.toBeNull();
    const blockedAt = new Date(Date.now() + 1_000);
    expect(await deliveries.reconciliationComplete(owner, sourceA!.id)).toBe(false);
    expect(await deliveries.claimDue(
      owner, randomUUID(), blockedAt, new Date(blockedAt.getTime() + 20_000), 10,
    )).toEqual([]);
    const staleAt = new Date(Date.now() + 60_000);
    expect(await deliveries.reconciliationComplete(owner, sourceA!.id)).toBe(false);
    expect(await deliveries.claimDue(
      owner, randomUUID(), staleAt, new Date(staleAt.getTime() + 20_000), 10,
    )).toEqual([]);
    const acceptedApproval = claimedApproval.deliveries.find(({ showActions }) => showActions)!;
    const failedApproval = claimedApproval.deliveries.find(({ showActions }) => !showActions)!;
    await deliveries.approvalAccepted(
      owner, confirmationId, acceptedApproval.registrationId, 200,
    );
    await deliveries.approvalAccepted(
      owner, confirmationId, acceptedApproval.registrationId, 200,
    );
    await deliveries.approvalFailed(
      owner, confirmationId, failedApproval.registrationId, 'provider_rejected', 403,
    );
    expect(await deliveries.reconciliationComplete(owner, sourceA!.id)).toBe(true);
    await pool.request()
      .input('confirmationId', sql.Char(43), confirmationId)
      .query(`UPDATE dbo.reply_notification_approval_claims
        SET expires_at = DATEADD(minute, -1, SYSUTCDATETIME())
        WHERE confirmation_id = @confirmationId;`);
    const reconciledTurnReply = await conversations.addMessage({
      sessionId: session.id,
      role: 'jarvis',
      text: 'I reconciled the exact turn.',
      model: 'pi',
      replyNotification: { ownerObjectId: owner, turnMessageId: sourceA!.id },
    });
    expect(reconciledTurnReply).not.toBeNull();

    const unrelatedTurnReply = await conversations.addMessage({
      sessionId: session.id,
      role: 'jarvis',
      text: 'Design review moved to 10:30.',
      model: 'pi',
      replyNotification: {
        ownerObjectId: owner,
        turnMessageId: sourceB!.id,
        evidence: { category: 'work', evidenceSources: ['calendar'] },
      },
    });
    expect(unrelatedTurnReply).not.toBeNull();

    const rows = await pool.request()
      .input('messageA', sql.BigInt, BigInt(approvedTurnReply!.id))
      .input('messageB', sql.BigInt, BigInt(unrelatedTurnReply!.id))
      .input('messageC', sql.BigInt, BigInt(reconciledTurnReply!.id))
      .query<{
        message_id: string;
        session_id: string;
        preview: string;
        notification_id: string;
        state: string;
        evidence_json: string | null;
      }>(`SELECT CONVERT(varchar(20), message_id) AS message_id,
          CONVERT(varchar(20), jarvis_session_id) AS session_id,
          preview, notification_id, state, evidence_json
        FROM dbo.reply_notification_deliveries
        WHERE message_id IN (@messageA, @messageB, @messageC)
        ORDER BY preview;`);
    expect(rows.recordset).toHaveLength(6);
    const approvedRows = rows.recordset.filter(({ message_id }) =>
      message_id === approvedTurnReply!.id);
    expect(approvedRows.map(({ state }) => state).sort()).toEqual(['pending', 'suppressed']);
    const reconciledRows = rows.recordset.filter(({ message_id }) =>
      message_id === reconciledTurnReply!.id);
    expect(reconciledRows.map(({ state }) => state).sort()).toEqual(['pending', 'suppressed']);
    const unrelatedRows = rows.recordset.filter(({ message_id }) =>
      message_id === unrelatedTurnReply!.id);
    expect(unrelatedRows).toHaveLength(2);
    expect(unrelatedRows.every((row) =>
      row.session_id === session.id &&
      row.notification_id === `reply-${unrelatedTurnReply!.id}` &&
      row.state === 'pending')).toBe(true);
    expect(unrelatedRows.map(({ preview }) => preview).sort()).toEqual([
      'Design review moved to 10:30.',
      'Design review moved to 10:30.',
    ]);
    expect(unrelatedRows.every(({ evidence_json }) =>
      JSON.parse(evidence_json!)?.category === 'work')).toBe(true);

    const now = new Date(Date.now() + 1_000);
    const firstLease = randomUUID();
    const claimed = await deliveries.claimDue(
      owner, firstLease, now, new Date(now.getTime() + 20_000), 10,
    );
    expect(claimed).toHaveLength(4);
    expect(claimed.filter(({ messageId }) => messageId === approvedTurnReply!.id)).toHaveLength(1);
    expect(claimed.filter(({ messageId }) => messageId === reconciledTurnReply!.id)).toHaveLength(1);
    expect(claimed.filter(({ messageId }) => messageId === unrelatedTurnReply!.id)).toHaveLength(2);

    const approvedTurnDelivery = claimed.find(({ messageId }) =>
      messageId === approvedTurnReply!.id)!;
    const reconciledTurnDelivery = claimed.find(({ messageId }) =>
      messageId === reconciledTurnReply!.id)!;
    const unrelatedDeliveries = claimed.filter(({ messageId }) =>
      messageId === unrelatedTurnReply!.id);
    await deliveries.accepted(approvedTurnDelivery.id, firstLease, 200);
    await deliveries.accepted(reconciledTurnDelivery.id, firstLease, 200);
    await deliveries.accepted(unrelatedDeliveries[0]!.id, firstLease, 200);
    await deliveries.invalidateRegistration(
      owner,
      unrelatedDeliveries[1]!.registrationId,
      unrelatedDeliveries[1]!.id,
      firstLease,
      unrelatedDeliveries[1]!.deviceToken,
      410,
    );
    const restartedLease = randomUUID();
    expect(await deliveries.claimDue(
      owner, restartedLease, new Date(now.getTime() + 1_000),
      new Date(now.getTime() + 21_000), 10,
    )).toEqual([]);

    const states = await pool.request()
      .input('messageId', sql.BigInt, BigInt(unrelatedTurnReply!.id))
      .query<{ state: string }>(`SELECT state FROM dbo.reply_notification_deliveries
        WHERE message_id = @messageId ORDER BY state;`);
    expect(states.recordset.map(({ state }) => state)).toEqual(['accepted', 'invalid_token']);
    await expect(deliveries.diagnostics(owner)).resolves.toMatchObject({
      pending: 0,
      accepted: 3,
      failed: 0,
      expired: 0,
      invalidToken: 1,
      suppressed: 2,
    });
    const storedRegistrations = await registrations.list(owner);
    expect(storedRegistrations).toHaveLength(1);
  });

  it('terminalizes approval and reply rows before every registration deletion path', async () => {
    const conversations = createConversationStore(pool);
    const registrations = createApprovalNotificationStore(pool);
    const deliveries = createReplyNotificationStore(pool);

    const setup = async (tokenByte: string) => {
      const owner = randomUUID();
      const token = tokenByte.repeat(32);
      const session = await conversations.createSession({
        channel: 'chat', language: 'en', ownerObjectId: owner,
      });
      const source = await conversations.addMessage({
        sessionId: session.id, role: 'dan', text: 'Prepare the exact reply.', model: null,
      });
      expect(await registrations.upsert(owner, {
        deviceToken: token, showActions: true, timeZone: 'Europe/Copenhagen',
      })).toBe('saved');
      const registration = (await registrations.list(owner))[0]!;
      const confirmationId = randomBytes(32).toString('base64url');
      const approval = await deliveries.claimApproval({
        owner,
        confirmationId,
        turnMessageId: source!.id,
        expiresAt: new Date(Date.now() + 300_000),
      });
      expect(approval.deliveries).toHaveLength(1);
      const reply = await conversations.addMessage({
        sessionId: session.id,
        role: 'jarvis',
        text: 'Ready.',
        model: 'pi',
        replyNotification: { ownerObjectId: owner, turnMessageId: source!.id },
      });
      return {
        owner, token, session, source: source!, registration, confirmationId, reply: reply!,
      };
    };

    const assertTerminal = async (
      fixture: Awaited<ReturnType<typeof setup>>,
      approvalState: 'failed' | 'invalid_token',
      approvalResult: string,
      replyState: 'failed' | 'invalid_token',
      replyResult: string,
    ) => {
      const { recordset } = await pool.request()
        .input('confirmationId', sql.Char(43), fixture.confirmationId)
        .input('messageId', sql.BigInt, BigInt(fixture.reply.id))
        .query<{
          approval_state: string;
          approval_result: string;
          approval_registration_id: string | null;
          approval_reference: string;
          reply_state: string;
          reply_result: string;
          reply_registration_id: string | null;
          reply_reference: string;
        }>(`SELECT a.state AS approval_state, a.last_result AS approval_result,
            CONVERT(nvarchar(36), a.registration_id) AS approval_registration_id,
            CONVERT(nvarchar(36), a.device_reference) AS approval_reference,
            d.state AS reply_state, d.last_result AS reply_result,
            CONVERT(nvarchar(36), d.registration_id) AS reply_registration_id,
            CONVERT(nvarchar(36), d.device_reference) AS reply_reference
          FROM dbo.reply_notification_approval_deliveries a
          INNER JOIN dbo.reply_notification_deliveries d
            ON d.device_reference = a.device_reference
          WHERE a.confirmation_id = @confirmationId AND d.message_id = @messageId;`);
      expect(recordset).toHaveLength(1);
      expect(recordset[0]).toMatchObject({
        approval_state: approvalState,
        approval_result: approvalResult,
        approval_registration_id: null,
        reply_state: replyState,
        reply_result: replyResult,
        reply_registration_id: null,
      });
      expect(recordset[0]!.approval_reference.toLowerCase())
        .toBe(fixture.registration.registrationId);
      expect(recordset[0]!.reply_reference.toLowerCase())
        .toBe(fixture.registration.registrationId);
      expect(await registrations.list(fixture.owner)).toEqual([]);
    };

    const expired = await setup('10');
    await pool.request()
      .input('registrationId', sql.UniqueIdentifier, expired.registration.registrationId)
      .query(`UPDATE dbo.approval_notification_registrations
        SET expires_at = DATEADD(minute, -1, SYSUTCDATETIME())
        WHERE registration_id = @registrationId;`);
    const replacementToken = '11'.repeat(32);
    expect(await registrations.upsert(expired.owner, {
      deviceToken: replacementToken, showActions: true, timeZone: 'Europe/Copenhagen',
    })).toBe('saved');
    await registrations.remove(expired.owner, replacementToken);
    await assertTerminal(
      expired, 'failed', 'registration_expired', 'failed', 'registration_expired',
    );

    const workerExpired = await setup('12');
    await pool.request()
      .input('registrationId', sql.UniqueIdentifier, workerExpired.registration.registrationId)
      .query(`UPDATE dbo.approval_notification_registrations
        SET expires_at = DATEADD(minute, -1, SYSUTCDATETIME())
        WHERE registration_id = @registrationId;`);
    const expiredAt = new Date(Date.now() + 1_000);
    expect(await deliveries.claimDue(
      workerExpired.owner, randomUUID(), expiredAt,
      new Date(expiredAt.getTime() + 20_000), 10,
    )).toEqual([]);
    await assertTerminal(
      workerExpired, 'failed', 'registration_expired', 'failed', 'registration_expired',
    );

    const unregistered = await setup('20');
    await registrations.remove(unregistered.owner, unregistered.token);
    await assertTerminal(
      unregistered, 'failed', 'registration_removed', 'failed', 'registration_removed',
    );

    const invalidApproval = await setup('30');
    await deliveries.approvalInvalidToken(
      invalidApproval.owner,
      invalidApproval.confirmationId,
      invalidApproval.registration.registrationId,
      invalidApproval.token,
      410,
    );
    const restartedRegistrations = createApprovalNotificationStore(pool);
    expect(await restartedRegistrations.upsert(invalidApproval.owner, {
      deviceToken: invalidApproval.token,
      showActions: true,
      timeZone: 'Europe/Copenhagen',
    })).toBe('invalid_token');
    const genuinelyNewToken = '31'.repeat(32);
    expect(await restartedRegistrations.upsert(invalidApproval.owner, {
      deviceToken: genuinelyNewToken,
      showActions: true,
      timeZone: 'Europe/Copenhagen',
    })).toBe('saved');
    await restartedRegistrations.remove(invalidApproval.owner, genuinelyNewToken);
    await assertTerminal(
      invalidApproval,
      'invalid_token', 'apns_invalid_token',
      'invalid_token', 'apns_invalid_token',
    );
    expect((await pool.request()
      .input('owner', sql.UniqueIdentifier, invalidApproval.owner)
      .query<{ reason: string }>(`SELECT reason
        FROM dbo.approval_notification_token_tombstones
        WHERE owner_object_id = @owner`)).recordset).toEqual([
      { reason: 'apns_invalid_token' },
    ]);
    const staleRegistrationId = randomUUID();
    await pool.request()
      .input('registrationId', sql.UniqueIdentifier, staleRegistrationId)
      .input('owner', sql.UniqueIdentifier, invalidApproval.owner)
      .input('token', sql.VarChar(512), invalidApproval.token)
      .query(`INSERT dbo.approval_notification_registrations
          (registration_id, owner_object_id, device_token, language, show_actions, time_zone, expires_at)
        VALUES (
          @registrationId, @owner, @token, 'en', 1, 'Europe/Copenhagen',
          DATEADD(day, 30, SYSUTCDATETIME())
        );`);
    expect(await restartedRegistrations.list(invalidApproval.owner)).toEqual([]);
    const tombstonedSource = await conversations.addMessage({
      sessionId: invalidApproval.session.id,
      role: 'dan',
      text: 'A stale replacement must not receive delivery.',
      model: null,
    });
    const tombstonedClaim = await deliveries.claimApproval({
      owner: invalidApproval.owner,
      confirmationId: randomBytes(32).toString('base64url'),
      turnMessageId: tombstonedSource!.id,
      expiresAt: new Date(Date.now() + 300_000),
    });
    expect(tombstonedClaim.deliveries).toEqual([]);
    const tombstonedReply = await conversations.addMessage({
      sessionId: invalidApproval.session.id,
      role: 'jarvis',
      text: 'No stale device receives this.',
      model: 'pi',
      replyNotification: {
        ownerObjectId: invalidApproval.owner,
        turnMessageId: tombstonedSource!.id,
      },
    });
    expect((await pool.request()
      .input('messageId', sql.BigInt, BigInt(tombstonedReply!.id))
      .query<{ count: number }>(
        'SELECT COUNT(*) AS count FROM dbo.reply_notification_deliveries WHERE message_id = @messageId',
      )).recordset[0]?.count).toBe(0);
    await pool.request()
      .input('registrationId', sql.UniqueIdentifier, staleRegistrationId)
      .query('DELETE FROM dbo.approval_notification_registrations WHERE registration_id = @registrationId;');

    const proactiveInvalid = await setup('60');
    await registrations.invalidate(proactiveInvalid.owner, proactiveInvalid.token);
    await assertTerminal(
      proactiveInvalid,
      'invalid_token', 'apns_invalid_token',
      'invalid_token', 'apns_invalid_token',
    );
    expect(await createApprovalNotificationStore(pool).upsert(proactiveInvalid.owner, {
      deviceToken: proactiveInvalid.token,
      showActions: true,
      timeZone: 'Europe/Copenhagen',
    })).toBe('invalid_token');

    const raced = await setup('70');
    await registrations.remove(raced.owner, raced.token);
    await assertTerminal(
      raced, 'failed', 'registration_removed', 'failed', 'registration_removed',
    );
    expect(await registrations.upsert(raced.owner, {
      deviceToken: raced.token,
      showActions: true,
      timeZone: 'Europe/Copenhagen',
    })).toBe('saved');
    const replacement = (await registrations.list(raced.owner))[0]!;
    expect(replacement.registrationId).not.toBe(raced.registration.registrationId);
    const replacementSource = await conversations.addMessage({
      sessionId: raced.session.id,
      role: 'dan',
      text: 'A replacement registration turn.',
      model: null,
    });
    const replacementConfirmation = randomBytes(32).toString('base64url');
    const replacementClaim = await deliveries.claimApproval({
      owner: raced.owner,
      confirmationId: replacementConfirmation,
      turnMessageId: replacementSource!.id,
      expiresAt: new Date(Date.now() + 300_000),
    });
    expect(replacementClaim.deliveries.map(({ registrationId }) => registrationId))
      .toEqual([replacement.registrationId]);
    const replacementReply = await conversations.addMessage({
      sessionId: raced.session.id,
      role: 'jarvis',
      text: 'Replacement reply.',
      model: 'pi',
      replyNotification: {
        ownerObjectId: raced.owner,
        turnMessageId: replacementSource!.id,
      },
    });
    const lock = new sql.Transaction(pool);
    await lock.begin();
    let racingUpsert: ReturnType<typeof registrations.upsert> | undefined;
    let racingInvalidation: ReturnType<typeof deliveries.approvalInvalidToken> | undefined;
    try {
      const lockRequest = lock.request().input('owner', sql.UniqueIdentifier, raced.owner);
      const lockResult = await lockRequest.query<{ result: number }>(`DECLARE @result int;
        DECLARE @resource nvarchar(255) =
          CONCAT(N'jarvis.approval-notifications:', CONVERT(nvarchar(36), @owner));
        EXEC @result = sys.sp_getapplock
          @Resource=@resource, @LockMode='Exclusive', @LockOwner='Transaction', @LockTimeout=5000;
        SELECT @result AS result;`);
      expect(lockResult.recordset[0]?.result).toBeGreaterThanOrEqual(0);
      racingUpsert = registrations.upsert(raced.owner, {
        deviceToken: raced.token,
        showActions: true,
        timeZone: 'Europe/Copenhagen',
      });
      racingInvalidation = deliveries.approvalInvalidToken(
        raced.owner,
        replacementConfirmation,
        raced.registration.registrationId,
        raced.token,
        410,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      await lock.commit();
    }
    expect(racingUpsert).toBeDefined();
    expect(racingInvalidation).toBeDefined();
    const [racingOutcome] = await Promise.all([racingUpsert!, racingInvalidation!]);
    expect(['saved', 'invalid_token']).toContain(racingOutcome);
    await assertTerminal(
      {
        ...raced,
        registration: replacement,
        source: replacementSource!,
        confirmationId: replacementConfirmation,
        reply: replacementReply!,
      },
      'invalid_token', 'apns_invalid_token',
      'invalid_token', 'apns_invalid_token',
    );
    expect(await createApprovalNotificationStore(pool).upsert(raced.owner, {
      deviceToken: raced.token,
      showActions: true,
      timeZone: 'Europe/Copenhagen',
    })).toBe('invalid_token');

    const invalidReply = await setup('50');
    await deliveries.approvalFailed(
      invalidReply.owner,
      invalidReply.confirmationId,
      invalidReply.registration.registrationId,
      'provider_rejected',
      403,
    );
    const replyLease = randomUUID();
    const replyAt = new Date(Date.now() + 1_000);
    const [claimedReply] = await deliveries.claimDue(
      invalidReply.owner, replyLease, replyAt, new Date(replyAt.getTime() + 20_000), 10,
    );
    await deliveries.invalidateRegistration(
      invalidReply.owner,
      invalidReply.registration.registrationId,
      claimedReply!.id,
      replyLease,
      invalidReply.token,
      410,
    );
    await assertTerminal(
      invalidReply,
      'failed', 'provider_rejected',
      'invalid_token', 'apns_invalid_token',
    );

    const directDelete = await setup('40');
    await pool.request()
      .input('registrationId', sql.UniqueIdentifier, directDelete.registration.registrationId)
      .query('DELETE FROM dbo.approval_notification_registrations WHERE registration_id = @registrationId;');
    await assertTerminal(
      directDelete, 'failed', 'registration_removed', 'failed', 'registration_removed',
    );
  });

  it('reverses and reapplies per-device approval reconciliation without losing reply rows', async () => {
    const initialSchema = await readFile(
      new URL('../../../../db/migrations/0093_reply_notification_outbox.sql', import.meta.url),
      'utf8',
    );
    const initialDown = await readFile(
      new URL('../../../../db/migrations/down/0093_reply_notification_outbox.sql', import.meta.url),
      'utf8',
    );
    const schema = await readFile(
      new URL('../../../../db/migrations/0094_reply_notification_reconciliation.sql', import.meta.url),
      'utf8',
    );
    const down = await readFile(
      new URL('../../../../db/migrations/down/0094_reply_notification_reconciliation.sql', import.meta.url),
      'utf8',
    );
    const terminalSchema = await readFile(
      new URL('../../../../db/migrations/0095_notification_registration_terminalization.sql', import.meta.url),
      'utf8',
    );
    const terminalDown = await readFile(
      new URL('../../../../db/migrations/down/0095_notification_registration_terminalization.sql', import.meta.url),
      'utf8',
    );
    const tombstoneSchema = await readFile(
      new URL('../../../../db/migrations/0096_apns_device_token_tombstones.sql', import.meta.url),
      'utf8',
    );
    const tombstoneDown = await readFile(
      new URL('../../../../db/migrations/down/0096_apns_device_token_tombstones.sql', import.meta.url),
      'utf8',
    );
    const ownerReminderSchema = await readFile(
      new URL('../../../../db/migrations/0102_owner_reminder_delivery_outbox.sql', import.meta.url),
      'utf8',
    );
    const ownerReminderDown = await readFile(
      new URL('../../../../db/migrations/down/0102_owner_reminder_delivery_outbox.sql', import.meta.url),
      'utf8',
    );
    const before = await pool.request().query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM dbo.reply_notification_deliveries',
    );

    // Later migrations reference registrations and the delete trigger; unwind them first.
    await pool.request().batch(ownerReminderDown);
    await pool.request().batch(tombstoneDown);
    expect((await pool.request().query<{ table_id: number | null }>(
      `SELECT OBJECT_ID(N'dbo.approval_notification_token_tombstones', N'U') AS table_id`,
    )).recordset[0]?.table_id).toBeNull();
    await pool.request().batch(tombstoneSchema);
    await pool.request().batch(terminalDown);
    await pool.request().batch(down);
    expect((await pool.request().query<{ table_id: number | null }>(
      `SELECT OBJECT_ID(N'dbo.reply_notification_approval_deliveries', N'U') AS table_id`,
    )).recordset[0]?.table_id).toBeNull();
    await pool.request().batch(schema);
    await pool.request().batch(terminalSchema);

    const after = await pool.request().query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM dbo.reply_notification_deliveries',
    );
    expect(after.recordset[0]?.count).toBe(before.recordset[0]?.count);
    expect((await pool.request().query<{ table_id: number | null }>(
      `SELECT OBJECT_ID(N'dbo.reply_notification_approval_deliveries', N'U') AS table_id`,
    )).recordset[0]?.table_id).not.toBeNull();

    await pool.request().batch(terminalDown);
    await pool.request().batch(down);
    await pool.request().batch(initialDown);
    const legacyOwner = randomUUID();
    await pool.request()
      .input('owner', sql.UniqueIdentifier, legacyOwner)
      .input('token', sql.VarChar(512), 'ef'.repeat(32))
      .query(`INSERT dbo.approval_notification_registrations
          (owner_object_id, device_token, language, show_actions, time_zone, expires_at)
        VALUES (@owner, @token, 'en', 1, 'Europe/Copenhagen', DATEADD(day, 30, SYSUTCDATETIME()));`);
    await pool.request().batch(initialSchema);
    await pool.request().batch(schema);
    await pool.request().batch(terminalSchema);
    await pool.request().batch(ownerReminderSchema);
    const registrations = await pool.request()
      .input('owner', sql.UniqueIdentifier, legacyOwner)
      .query<{ registration_id: string | null }>(
        'SELECT CONVERT(nvarchar(36), registration_id) AS registration_id ' +
          'FROM dbo.approval_notification_registrations WHERE owner_object_id = @owner',
      );
    expect(registrations.recordset).toHaveLength(1);
    expect(registrations.recordset[0]?.registration_id).toMatch(
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu,
    );
  });
});

describe('linked proactive feedback on SQL Server', () => {
  const owner = randomUUID();
  const store = createProactiveStore(pool, owner);
  const items = store.items;
  const outreach = outreachStore(owner);
  const decision = {
    eventIds: ['e1'], tier: 'medium' as const, title: 'Deploy failed', body: 'Main is red.', why: 'blocks work',
    category: 'status' as const,
  };
  const newFinding = (extra: { relatedCategories?: Array<'news' | 'travel'>; suggestionScope?: 'personal' | 'work' | 'unknown' } = {}) =>
    items.upsertFinding({
      dedupeKey: `linked:${randomUUID()}`, title: 'Deploy failed', body: 'Main is red', category: 'status',
      suggestionScope: extra.suggestionScope ?? 'unknown', urgency: 'normal', dueAt: null, evidence: [], runId: null,
      ...(extra.relatedCategories ? { relatedCategories: extra.relatedCategories } : {}),
    });
  const linkedOutreach = async (itemId: string, at = new Date()) => outreach.create({ decision, batchId: randomUUID(), itemId }, at);
  const feedbackOf = async (itemId: string) => (await items.get(itemId, false))?.feedback;
  const resetVote = async (outreachId: string, itemId: string) => {
    await pool.request().input('id', sql.UniqueIdentifier, outreachId).input('item', sql.UniqueIdentifier, itemId)
      .query(`UPDATE dbo.proactive_outreach SET rating = NULL, rating_note = NULL, rated_at = NULL WHERE id = @id;
        UPDATE dbo.proactive_items SET feedback = NULL WHERE id = @item;`);
  };
  // A rating conflict is the only permitted failure of a conditional vote. Anything else, a deadlock (1205) included, is a bug.
  const fulfilled = async (writes: Array<Promise<unknown>>, permitConflict: boolean): Promise<number> => {
    const settled = await Promise.allSettled(writes);
    const unexpected = settled.flatMap((entry) =>
      entry.status === 'rejected' && !(permitConflict && entry.reason instanceof OutreachRatingConflictError) ? [entry.reason] : []);
    expect(unexpected).toEqual([]);
    return settled.filter((entry) => entry.status === 'fulfilled').length;
  };
  const injectFailure = async (table: 'proactive_items' | 'messages', condition: string) => {
    await pool.request().batch(`CREATE OR ALTER TRIGGER dbo.trg_linked_feedback_fault ON dbo.${table} AFTER UPDATE AS
      IF EXISTS (SELECT 1 FROM inserted WHERE ${condition}) THROW 51999, N'injected write failure', 1;`);
  };
  const removeFailure = (table: 'proactive_items' | 'messages') =>
    pool.request().batch(`DROP TRIGGER IF EXISTS dbo.trg_linked_feedback_fault;`).then(() => table);
  const injected = { number: 51999 };
  const piStore = createPiStore(pool, store.settings.read);
  const signal = new AbortController().signal;
  const conversations = createConversationStore(pool);
  // A delivered alert: a proactive chat message and its Outreach row, linked to the finding it came from.
  const linkedMessage = async (itemId: string, at = new Date()) => {
    const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    const stored = await conversations.addProactiveMessage!({
      sessionId: session.id, text: 'Linked alert.', model: 'pi', language: 'en', ownerObjectId: owner, runId: randomUUID(),
      textHash: randomBytes(32).toString('hex'), evidence: [], followUpIds: [], at, dayStart: new Date(at.getTime() - 86_400_000), maxMessages: 100,
      outreachHistory: { tier: 'medium', title: 'Synthetic', why: 'Sent by PI', category: 'status', eventIds: [] },
    });
    if (stored.status !== 'stored' || !stored.outreachId) throw new Error('message was not stored');
    await pool.request().input('id', sql.UniqueIdentifier, stored.outreachId).input('item', sql.UniqueIdentifier, itemId)
      .query('UPDATE dbo.proactive_outreach SET item_id = @item WHERE id = @id;');
    return { messageId: stored.message.id, outreachId: stored.outreachId };
  };
  const messageVote = async (messageId: string) => (await pool.request().input('id', sql.BigInt, BigInt(messageId))
    .query<{ rating: string | null }>(`SELECT JSON_VALUE(metadata, '$.piFeedback.rating') AS rating FROM dbo.messages WHERE id = @id;`)).recordset[0]!.rating;
  const voteOnMessage = (messageId: string, rating: 'useful' | 'wrong', who = owner) =>
    piStore.recordProactiveMessageFeedback(who, messageId, rating, new Date(), signal);

  it('rates from either side, keeps a same-rating note, drops the note of a flip and ignores another owner', async () => {
    const finding = await newFinding();
    const created = await linkedOutreach(finding.id);
    const rated = await outreach.rate(created.id, 'down', 'too noisy');
    expect(await feedbackOf(finding.id)).toBe('wrong');
    await pool.request().input('id', sql.UniqueIdentifier, created.id)
      .query(`UPDATE dbo.proactive_outreach SET rated_at = '2026-11-14T08:00:00' WHERE id = @id;`);
    expect(await outreach.rateByItem(finding.id, 'down')).toBe(true);
    expect(await outreach.getByItem(finding.id)).toMatchObject({
      id: created.id, rating: 'down', ratingNote: 'too noisy', ratedAt: '2026-11-14T08:00:00.000Z',
    });
    expect(await outreach.rateByItem(finding.id, 'up')).toBe(true);
    const flipped = await outreach.getByItem(finding.id);
    expect(flipped).toMatchObject({ rating: 'up', ratingNote: null });
    expect(flipped?.ratedAt).not.toBe(rated?.ratedAt);
    expect(await feedbackOf(finding.id)).toBe('useful');
    expect(await outreach.rateByItem(randomUUID(), 'up')).toBe(false);
    expect(await outreachStore(randomUUID()).rateByItem(finding.id, 'down')).toBe(false);
    expect(await outreachStore(randomUUID()).rate(created.id, 'down', null)).toBeUndefined();
    expect(await feedbackOf(finding.id)).toBe('useful');
  });

  it('writes the finding with the vote, keeps its other metadata, and a stale conditional vote changes nothing', async () => {
    const finding = await newFinding();
    await items.applyFeedback(finding.id, 'dismiss');
    const created = await linkedOutreach(finding.id);
    const first = await outreach.rate(created.id, 'down', 'noisy', { rating: null, note: null });
    expect(first).toMatchObject({ rating: 'down', ratingNote: 'noisy' });
    expect(await items.get(finding.id, false)).toMatchObject({ feedback: 'wrong', state: 'dismissed', title: 'Deploy failed' });
    await expect(outreach.rate(created.id, 'up', 'stale', { rating: null, note: null })).rejects.toBeInstanceOf(OutreachRatingConflictError);
    expect(await outreach.get(created.id)).toMatchObject({ rating: 'down', ratingNote: 'noisy', ratedAt: first?.ratedAt });
    expect(await feedbackOf(finding.id)).toBe('wrong');
    expect(await outreach.rate(created.id, 'down', 'noisy', { rating: 'down', note: 'noisy' })).toMatchObject({ ratedAt: first?.ratedAt });
    expect(await outreach.rateByItem(finding.id, 'up')).toBe(true);
    expect(await items.get(finding.id, false)).toMatchObject({ feedback: 'useful', state: 'dismissed' });
    expect(await outreach.rate(randomUUID(), 'up', null, { rating: null, note: null })).toBeUndefined();
  });

  it('stays on one value when every vote is allowed to succeed, whichever side it comes from', async () => {
    const finding = await newFinding();
    const created = await linkedOutreach(finding.id);
    for (let round = 0; round < 8; round += 1) {
      expect(await fulfilled([
        outreach.rate(created.id, 'down', `desktop ${round}`),
        outreach.rateByItem(finding.id, 'up'),
        outreach.rate(created.id, 'up', `phone ${round}`),
        outreach.rateByItem(finding.id, 'down'),
      ], false)).toBe(4);
      const settled = await outreach.get(created.id);
      expect(await feedbackOf(finding.id)).toBe(settled?.rating === 'up' ? 'useful' : 'wrong');
    }
  });

  it('lets exactly one of several devices that read the same revision win, and no other failure is allowed', async () => {
    const finding = await newFinding();
    const created = await linkedOutreach(finding.id);
    const absent = { rating: null, note: null };
    for (let round = 0; round < 8; round += 1) {
      await resetVote(created.id, finding.id);
      expect(await fulfilled([
        outreach.rate(created.id, 'up', `desktop ${round}`, absent),
        outreach.rateByItem(finding.id, 'down', absent),
        outreach.rate(created.id, 'down', `phone ${round}`, absent),
        outreach.rateByItem(finding.id, 'up', absent),
      ], true)).toBe(1);
      const settled = (await outreach.get(created.id))!;
      expect(await feedbackOf(finding.id)).toBe(settled.rating === 'up' ? 'useful' : 'wrong');
      expect(settled.ratingNote === null || /^(desktop|phone) \d+$/u.test(settled.ratingNote)).toBe(true);
    }
  });

  it('rejects a stale finding-side vote against the newest linked outreach and changes neither side', async () => {
    const finding = await newFinding();
    const older = await linkedOutreach(finding.id, new Date(Date.now() - 60_000));
    const newest = await linkedOutreach(finding.id);
    await outreach.rate(newest.id, 'down', 'phone note');
    await expect(outreach.rateByItem(finding.id, 'up', { rating: null, note: null })).rejects.toBeInstanceOf(OutreachRatingConflictError);
    expect(await outreach.get(newest.id)).toMatchObject({ rating: 'down', ratingNote: 'phone note' });
    expect(await feedbackOf(finding.id)).toBe('wrong');
    expect(await outreach.rateByItem(finding.id, 'down', { rating: 'down', note: 'phone note' })).toBe(true);
    expect(await outreach.get(newest.id)).toMatchObject({ rating: 'down', ratingNote: 'phone note' });
    // The finding-side vote reaches every linked row, so an older row cannot keep a different value.
    expect(await outreach.rateByItem(finding.id, 'up', { rating: 'down', note: 'phone note' })).toBe(true);
    expect(await outreach.get(older.id)).toMatchObject({ rating: 'up' });
    expect(await outreach.get(newest.id)).toMatchObject({ rating: 'up', ratingNote: null });
    expect(await feedbackOf(finding.id)).toBe('useful');
  });

  it('rates a confirmed-unlinked finding under the absence lock: a linked outreach is refused, and a link racing the vote never leaves a half write', async () => {
    const lone = await newFinding();
    expect(await outreach.rateUnlinked(lone.id, 'down')).toBe(true);
    expect(await feedbackOf(lone.id)).toBe('wrong');
    expect(await outreach.rateUnlinked(randomUUID(), 'down')).toBe(false);
    const finding = await newFinding();
    const created = await linkedOutreach(finding.id);
    await outreach.rate(created.id, 'up', 'phone note');
    await expect(outreach.rateUnlinked(finding.id, 'down')).rejects.toBeInstanceOf(OutreachRatingConflictError);
    expect(await outreach.get(created.id)).toMatchObject({ rating: 'up', ratingNote: 'phone note' });
    expect(await feedbackOf(finding.id)).toBe('useful');
    // A finding the owner's settings hide is not written, and the caller is told so.
    const original = await store.settings.read();
    const hidden = await newFinding();
    try {
      await store.settings.patch({ categories: { status: false } });
      expect(await outreach.rateUnlinked(hidden.id, 'down')).toBe(false);
    } finally {
      await store.settings.patch({ categories: original.categories, suggestionScope: original.suggestionScope });
    }
    expect(await feedbackOf(hidden.id)).toBeNull();
    // A link created at the same moment as the vote waits for its range lock or makes it conflict; the finding carries the
    // vote exactly when the vote was saved. Any other failure, a deadlock (1205) included, is a bug.
    for (let round = 0; round < 8; round += 1) {
      const racing = await newFinding();
      const [vote, link] = await Promise.allSettled([outreach.rateUnlinked(racing.id, 'down'), linkedOutreach(racing.id)]);
      expect(link.status).toBe('fulfilled');
      if (vote.status === 'rejected') expect(vote.reason).toBeInstanceOf(OutreachRatingConflictError);
      expect(await feedbackOf(racing.id)).toBe(vote.status === 'fulfilled' ? 'wrong' : null);
      expect(await outreach.getByItem(racing.id)).toMatchObject({ rating: null });
    }
  });

  it('keeps a vote on a confirmed-unlinked finding behind the finding\'s own freshness guard', async () => {
    const finding = await newFinding();
    const seen = (await items.get(finding.id, false))!;
    expect(await outreach.rateUnlinked(finding.id, 'up', seen)).toBe(true);
    expect(await feedbackOf(finding.id)).toBe('useful');
    // The guard was read before that vote, so the same guard is now stale and nothing is overwritten.
    expect(await outreach.rateUnlinked(finding.id, 'down', seen)).toBe(false);
    expect(await feedbackOf(finding.id)).toBe('useful');
    const current = (await items.get(finding.id, false))!;
    expect(await outreach.rateUnlinked(finding.id, 'down', current)).toBe(true);
    expect(await feedbackOf(finding.id)).toBe('wrong');
    // A finding that gained a link since the guard was read is refused, not written.
    const linked = await newFinding();
    const before = (await items.get(linked.id, false))!;
    const created = await linkedOutreach(linked.id);
    await expect(outreach.rateUnlinked(linked.id, 'down', before)).rejects.toBeInstanceOf(OutreachRatingConflictError);
    expect(await feedbackOf(linked.id)).toBeNull();
    expect(await outreach.get(created.id)).toMatchObject({ rating: null });
  });

  it('keeps a vote on an older outreach row on that row and leaves the finding with the newest row', async () => {
    const finding = await newFinding();
    const older = await linkedOutreach(finding.id, new Date(Date.now() - 60_000));
    const newest = await linkedOutreach(finding.id);
    await outreach.rate(newest.id, 'down', 'newer note');
    expect(await outreach.rate(older.id, 'up', 'older note')).toMatchObject({ rating: 'up', ratingNote: 'older note' });
    expect(await outreach.get(newest.id)).toMatchObject({ rating: 'down', ratingNote: 'newer note' });
    expect(await feedbackOf(finding.id)).toBe('wrong');
    // The newest row still speaks for the finding, and a conditional older vote is checked against its own row only.
    await outreach.rate(newest.id, 'up', null);
    expect(await feedbackOf(finding.id)).toBe('useful');
    expect(await outreach.rate(older.id, 'down', null, { rating: 'up', note: 'older note' })).toMatchObject({ rating: 'down' });
    expect(await feedbackOf(finding.id)).toBe('useful');
    // Older and newest rows voted at once: no deadlock, no unexpected error, and the finding follows the newest row.
    for (let round = 0; round < 6; round += 1) {
      await fulfilled([
        outreach.rate(older.id, round % 2 ? 'up' : 'down', null),
        outreach.rate(newest.id, round % 2 ? 'down' : 'up', null),
        outreach.rateByItem(finding.id, round % 2 ? 'up' : 'down'),
      ], false);
      const settled = (await outreach.get(newest.id))!;
      expect(await feedbackOf(finding.id)).toBe(settled.rating === 'up' ? 'useful' : 'wrong');
    }
  });

  it('rolls back the outreach vote when the finding write fails after it, from either side', async () => {
    const finding = await newFinding();
    const created = await linkedOutreach(finding.id);
    await outreach.rate(created.id, 'up', 'keep');
    const before = await outreach.get(created.id);
    await injectFailure('proactive_items', `id = '${finding.id}' AND feedback = N'wrong'`);
    try {
      await expect(outreach.rate(created.id, 'down', 'lost')).rejects.toMatchObject(injected);
      await expect(outreach.rate(created.id, 'down', 'lost', { rating: 'up', note: 'keep' })).rejects.toMatchObject(injected);
      await expect(outreach.rateByItem(finding.id, 'down')).rejects.toMatchObject(injected);
      await expect(outreach.rateByItem(finding.id, 'down', { rating: 'up', note: 'keep' })).rejects.toMatchObject(injected);
      expect(await outreach.get(created.id)).toEqual(before);
      expect(await feedbackOf(finding.id)).toBe('useful');
    } finally {
      await removeFailure('proactive_items');
    }
    expect(await outreach.rateByItem(finding.id, 'down')).toBe(true);
    expect(await outreach.get(created.id)).toMatchObject({ rating: 'down' });
    expect(await feedbackOf(finding.id)).toBe('wrong');
  });

  it('rolls back the outreach and the finding when the chat message write fails last', async () => {
    const finding = await newFinding();
    const stored = await linkedMessage(finding.id);
    const messageVoteOf = () => messageVote(stored.messageId);
    await outreach.rate(stored.outreachId, 'up', 'keep');
    expect([await feedbackOf(finding.id), await messageVoteOf()]).toEqual(['useful', 'useful']);
    const before = await outreach.get(stored.outreachId);
    await injectFailure('messages', `id = ${stored.messageId} AND JSON_VALUE(metadata, '$.piFeedback.rating') = N'wrong'`);
    try {
      await expect(outreach.rate(stored.outreachId, 'down', 'lost')).rejects.toMatchObject(injected);
      expect(await outreach.get(stored.outreachId)).toEqual(before);
      expect([await feedbackOf(finding.id), await messageVoteOf()]).toEqual(['useful', 'useful']);
    } finally {
      await removeFailure('messages');
    }
    expect(await outreach.rate(stored.outreachId, 'down', 'saved')).toMatchObject({ rating: 'down', ratingNote: 'saved' });
    expect([await feedbackOf(finding.id), await messageVoteOf()]).toEqual(['wrong', 'wrong']);
  });

  it('carries a vote on the alert message to the finding it came from, keeping a same-rating note and dropping the note of a flip', async () => {
    const finding = await newFinding();
    const alert = await linkedMessage(finding.id);
    expect(await voteOnMessage(alert.messageId, 'useful')).toBe(true);
    expect(await outreach.get(alert.outreachId)).toMatchObject({ rating: 'up' });
    expect([await feedbackOf(finding.id), await messageVote(alert.messageId)]).toEqual(['useful', 'useful']);
    await outreach.rate(alert.outreachId, 'up', 'desktop note');
    const rated = (await outreach.get(alert.outreachId))!;
    expect(await voteOnMessage(alert.messageId, 'useful')).toBe(true);
    expect(await outreach.get(alert.outreachId)).toEqual(rated);
    expect(await voteOnMessage(alert.messageId, 'wrong')).toBe(true);
    expect(await outreach.get(alert.outreachId)).toMatchObject({ rating: 'down', ratingNote: null });
    expect([await feedbackOf(finding.id), await messageVote(alert.messageId)]).toEqual(['wrong', 'wrong']);
    // A message that is not this owner's changes nothing anywhere.
    expect(await voteOnMessage(alert.messageId, 'useful', randomUUID())).toBe(false);
    expect([await feedbackOf(finding.id), await messageVote(alert.messageId)]).toEqual(['wrong', 'wrong']);
  });

  it('never lets a vote on an older alert message replace the feedback of the newest one', async () => {
    const finding = await newFinding();
    const older = await linkedMessage(finding.id, new Date(Date.now() - 60_000));
    const newest = await linkedMessage(finding.id);
    await outreach.rate(newest.outreachId, 'down', 'newer note');
    expect(await voteOnMessage(older.messageId, 'useful')).toBe(true);
    expect(await outreach.get(older.outreachId)).toMatchObject({ rating: 'up' });
    expect(await outreach.get(newest.outreachId)).toMatchObject({ rating: 'down', ratingNote: 'newer note' });
    expect([await feedbackOf(finding.id), await messageVote(older.messageId), await messageVote(newest.messageId)])
      .toEqual(['wrong', 'useful', 'wrong']);
    expect(await voteOnMessage(newest.messageId, 'useful')).toBe(true);
    expect(await feedbackOf(finding.id)).toBe('useful');
  });

  it('writes no finding the owner\'s settings hide, and none without a settings reader, while the message and Outreach still keep the vote', async () => {
    const original = await store.settings.read();
    const hidden = await newFinding();
    const alert = await linkedMessage(hidden.id);
    try {
      await store.settings.patch({ categories: { status: false } });
      expect(await voteOnMessage(alert.messageId, 'wrong')).toBe(true);
    } finally {
      await store.settings.patch({ categories: original.categories, suggestionScope: original.suggestionScope });
    }
    expect(await outreach.get(alert.outreachId)).toMatchObject({ rating: 'down' });
    expect(await messageVote(alert.messageId)).toBe('wrong');
    expect(await feedbackOf(hidden.id)).toBeNull();
    const unchecked = await newFinding();
    const second = await linkedMessage(unchecked.id);
    expect(await createPiStore(pool).recordProactiveMessageFeedback(owner, second.messageId, 'useful', new Date(), signal)).toBe(true);
    expect(await outreach.get(second.outreachId)).toMatchObject({ rating: 'up' });
    expect(await feedbackOf(unchecked.id)).toBeNull();
  });

  it('settles a message vote racing a finding-side or Outreach vote on one value, with no deadlock', async () => {
    const finding = await newFinding();
    const alert = await linkedMessage(finding.id);
    for (let round = 0; round < 6; round += 1) {
      await resetVote(alert.outreachId, finding.id);
      await fulfilled([
        voteOnMessage(alert.messageId, round % 2 ? 'useful' : 'wrong'),
        outreach.rate(alert.outreachId, round % 2 ? 'down' : 'up', `desktop ${round}`),
        outreach.rateByItem(finding.id, round % 2 ? 'up' : 'down'),
      ], false);
      const settled = (await outreach.get(alert.outreachId))!;
      expect(await feedbackOf(finding.id)).toBe(settled.rating === 'up' ? 'useful' : 'wrong');
    }
  });

  it('rolls back the message and Outreach vote when the finding write fails', async () => {
    const finding = await newFinding();
    const alert = await linkedMessage(finding.id);
    await voteOnMessage(alert.messageId, 'useful');
    const before = await outreach.get(alert.outreachId);
    await injectFailure('proactive_items', `id = '${finding.id}' AND feedback = N'wrong'`);
    try {
      await expect(voteOnMessage(alert.messageId, 'wrong')).rejects.toMatchObject(injected);
    } finally {
      await removeFailure('proactive_items');
    }
    expect(await outreach.get(alert.outreachId)).toEqual(before);
    expect([await feedbackOf(finding.id), await messageVote(alert.messageId)]).toEqual(['useful', 'useful']);
  });

  it('never writes a finding the owner\'s settings hide, by category, related category or suggestion scope', async () => {
    const original = await store.settings.read();
    const hiddenBy: Array<[string, () => Promise<{ id: string }>, () => Promise<unknown>]> = [
      ['category', () => newFinding(), () => store.settings.patch({ categories: { status: false } })],
      ['related category', () => newFinding({ relatedCategories: ['news'] }), () => store.settings.patch({ categories: { news: false } })],
      ['suggestion scope', () => newFinding({ suggestionScope: 'work' }), () => store.settings.patch({ suggestionScope: 'personal' })],
    ];
    for (const [name, create, hide] of hiddenBy) {
      const finding = await create();
      const created = await linkedOutreach(finding.id);
      try {
        await hide();
        expect(await items.get(finding.id, false), name).toBeUndefined();
        expect(await outreach.rateByItem(finding.id, 'down'), name).toBe(true);
        expect(await outreach.rate(created.id, 'up', null), name).toMatchObject({ rating: 'up' });
        expect(await outreach.get(created.id), name).toMatchObject({ rating: 'up' });
      } finally {
        await store.settings.patch({ categories: original.categories, suggestionScope: original.suggestionScope });
      }
      expect(await feedbackOf(finding.id), name).toBeNull();
    }
    // Visible again, the same finding takes the vote.
    const visible = await newFinding({ relatedCategories: ['news'] });
    await linkedOutreach(visible.id);
    expect(await outreach.rateByItem(visible.id, 'down')).toBe(true);
    expect(await feedbackOf(visible.id)).toBe('wrong');
  });
});

it('counts a direct vote only for the change its message cited or acted on in a mixed wake (#2255)', async () => {
  const owner = randomUUID();
  const queue = createProactiveEventStore(pool, owner);
  const conversations = createConversationStore(pool);
  const receipts = createPiActionReceiptStore(pool, owner);
  const piStore = createPiStore(pool);
  const signal = new AbortController().signal;
  const at = new Date();
  const runId = randomUUID();
  const change = async (source: string, kind: string) => (await queue.enqueue(
    { source, kind, dedupeKey: `${source}:${randomUUID()}`, summary: 'Synthetic change', occurredAt: at }, at)).id;
  const mail = await change('mail', 'message.new');
  const news = await change('news', 'observation.changed');
  const unrelated = await change('memory', 'memory.updated');
  await queue.settle([
    { id: mail, outcome: 'background_outreach:sent', batchId: runId },
    { id: news, outcome: 'report pending', batchId: runId },
    { id: unrelated, outcome: 'background_outreach:sent', batchId: runId },
  ], at);
  const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
  const acted = async (source: string) => {
    const id = randomUUID();
    await receipts.record({ id, runId, tool: 'calendar_create_event', certainty: 'unconfirmed', confirmation: 'Synthetic action.' });
    await receipts.settle(owner, id, { certainty: 'confirmed', confirmation: 'Synthetic action.', eventRef: source });
    return id;
  };
  const send = async (text: string, cited: string[], actionIds: string[]) => {
    const stored = await conversations.addProactiveMessage!({
      sessionId: session.id, text, model: 'pi', language: 'en', ownerObjectId: owner, runId,
      textHash: randomBytes(32).toString('hex'), followUpIds: [], at, dayStart: new Date(at.getTime() - 86_400_000), maxMessages: 100,
      evidence: cited.map(ref => ({ source: 'mail', ref, identity: `event:${ref}`, label: 'Synthetic', observedAt: at.toISOString(),
        verifiedAt: at.toISOString(), origin: 'event' as const })),
      ...(actionIds.length ? { actionReceipts: { actionIds }, actionReceipt: true } : {}),
    });
    if (stored.status !== 'stored') throw new Error(stored.status);
    return stored.message.id;
  };
  // The mail message cites and reports its change. The action report cites nothing and covers two receipts for one change.
  const cited = await send('Synthetic mail update.', [mail, mail], [await acted(mail)]);
  const report = await send('Synthetic action report.', [], [await acted(news), await acted(news)]);
  const vote = (messageId: string, rating: 'useful' | 'wrong') =>
    piStore.recordProactiveMessageFeedback(owner, messageId, rating, new Date(), signal);
  expect(await vote(cited, 'useful')).toBe(true);
  expect(await vote(report, 'wrong')).toBe(true);
  const stats = async () => Object.fromEntries(await queue.outcomeStats(new Date(at.getTime() - 60_000), 'direct'));
  expect(await stats()).toEqual({
    'mail:message.new': { sent: 1, quiet: 0, useful: 1, wrong: 0 },
    'news:observation.changed': { sent: 1, quiet: 0, useful: 0, wrong: 1 },
    'memory:memory.updated': { sent: 1, quiet: 0, useful: 0, wrong: 0 },
  });
  expect(await vote(report, 'useful')).toBe(true);
  expect((await stats())['news:observation.changed']).toEqual({ sent: 1, quiet: 0, useful: 1, wrong: 0 });

  // The retry hold on an unchanged row survives a new store instance, so a restart keeps it.
  const due = await change('followup', 'commitment.due');
  const [claimed] = await queue.claim(at, 1, 60_000);
  expect(claimed?.id).toBe(due);
  await queue.retryLater([due], at, 'deferred', 'assessment failed after paid work', undefined,
    new Map([[due, claimed!.claimId ?? null]]), at);
  expect(await createProactiveEventStore(pool, owner).claim(new Date(at.getTime() + 1), 1, 60_000))
    .toMatchObject([{ id: due, attempts: 1, heldOutreach: 'assessment failed after paid work' }]);
});

it('reads action report votes with the sources of the changes they acted on, not the rest of their wake (#2255)', async () => {
  const owner = randomUUID();
  const queue = createProactiveEventStore(pool, owner);
  const conversations = createConversationStore(pool);
  const receipts = createPiActionReceiptStore(pool, owner);
  const signal = new AbortController().signal;
  const at = new Date();
  const runId = randomUUID();
  const change = async (source: string, kind: string, detail?: Record<string, unknown>) => (await queue.enqueue(
    { source, kind, dedupeKey: `${source}:${randomUUID()}`, summary: 'Synthetic change', occurredAt: at, ...(detail ? { detail } : {}) },
    at)).id;
  const mail = await change('mail', 'message.new');
  await change('calendar', 'event.updated'); // same wake, never acted on
  const deploy = await change('github', 'workflow_run.failure');
  const followUp = await change('followup', 'commitment.due', { evidenceSources: ['todos'] });
  const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
  // Each report covers the receipts of the changes it acted on and cites nothing, or cites one unrelated source.
  const send = async (text: string, acted: string[], cited?: string) => {
    const actionIds: string[] = [];
    for (const source of acted) {
      const id = randomUUID();
      await receipts.record({ id, runId, tool: 'calendar_create_event', certainty: 'unconfirmed', confirmation: 'Synthetic action.' });
      await receipts.settle(owner, id, { certainty: 'confirmed', confirmation: 'Synthetic action.', eventRef: source });
      actionIds.push(id);
    }
    const stored = await conversations.addProactiveMessage!({
      sessionId: session.id, text, model: 'pi', language: 'en', ownerObjectId: owner, runId,
      textHash: randomBytes(32).toString('hex'), followUpIds: [], at, dayStart: new Date(at.getTime() - 86_400_000), maxMessages: 100,
      evidence: cited ? [{ source: cited, ref: 'synthetic', identity: 'synthetic', label: 'Synthetic', observedAt: null,
        verifiedAt: at.toISOString() }] : [],
      ...(actionIds.length ? { actionReceipts: { actionIds }, actionReceipt: true } : {}),
    });
    if (stored.status !== 'stored') throw new Error(stored.status);
    return stored.message.id;
  };
  const mailReport = await send('Synthetic mail action.', [mail, mail]);
  const factoryReport = await send('Synthetic factory action.', [deploy, followUp]);
  const newsUpdate = await send('Synthetic news update.', [], 'news');
  let minute = 0;
  const vote = (messageId: string, rating: 'useful' | 'wrong') => createPiStore(pool)
    .recordProactiveMessageFeedback(owner, messageId, rating, new Date(at.getTime() + ++minute * 60_000), signal);
  expect(await vote(mailReport, 'wrong')).toBe(true);
  expect(await vote(factoryReport, 'wrong')).toBe(true);
  expect(await vote(newsUpdate, 'useful')).toBe(true);
  // A new store instance reads the same votes, as after a restart.
  const read = () => createPiStore(pool).proactiveMessageVotes(owner, signal);
  expect((await read()).map(({ messageId, rating, sources, about }) =>
    ({ messageId, rating, sources: [...sources].sort(), about: about.map(({ summary }) => summary) }))).toEqual([
    { messageId: newsUpdate, rating: 'useful', sources: ['news'], about: ['Synthetic'] },
    { messageId: factoryReport, rating: 'wrong', sources: ['factory', 'todos'], about: ['Synthetic change', 'Synthetic change'] },
    { messageId: mailReport, rating: 'wrong', sources: ['mail'], about: ['Synthetic change'] },
  ]);
  expect(await vote(mailReport, 'useful')).toBe(true);
  expect((await read())[0]).toMatchObject({ messageId: mailReport, rating: 'useful', sources: ['mail'] });
});

it('reads an outreach rating with its note and the cited mail’s own words (#2997)', async () => {
  const owner = randomUUID();
  const at = new Date();
  const content = 'From: Example Accounts <alerts@accounts.example.com> | Subject: New sign-in | Snippet: A new device.';
  const event = await createProactiveEventStore(pool, owner).enqueue({
    source: 'mail', kind: 'message.new', dedupeKey: `mail:${randomUUID()}`, summary: 'Inbox new: New sign-in — Example Accounts',
    detail: { content }, occurredAt: at,
  }, at);
  const conversations = createConversationStore(pool);
  const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
  const cite = (ref: string, label: string) => ({ source: 'mail', ref, identity: 'mail:' + ref, label,
    observedAt: at.toISOString(), verifiedAt: at.toISOString(), origin: 'event' as const });
  const gone = randomUUID();
  const stored = await conversations.addProactiveMessage!({
    sessionId: session.id, text: 'Example Accounts reports a sign-in.', model: 'pi', language: 'en', ownerObjectId: owner,
    runId: randomUUID(), textHash: randomBytes(32).toString('hex'), followUpIds: [], at,
    dayStart: new Date(at.getTime() - 86_400_000), maxMessages: 100,
    evidence: [cite(event.id, 'Inbox new: New sign-in — Example Accounts'), cite(gone, 'Inbox new: Removed record')],
    outreachHistory: { tier: 'medium', title: 'New sign-in', why: 'Sent by PI', category: 'status', eventIds: [event.id] },
  });
  if (stored.status !== 'stored' || !stored.outreachId) throw new Error('message was not stored');
  await outreachStore(owner).rate(stored.outreachId, 'down', 'I always sign in myself.');
  const votes = () => createPiStore(pool).proactiveMessageVotes(owner, new AbortController().signal);
  expect(await votes()).toEqual([{
    messageId: stored.message.id, rating: 'wrong', note: 'I always sign in myself.', at: expect.any(Date), title: 'New sign-in',
    text: 'Example Accounts reports a sign-in.', sources: ['mail'], originUnknown: false,
    about: [{ summary: 'Inbox new: New sign-in — Example Accounts', content },
      { summary: 'Inbox new: Removed record', content: null }],
  }]);

  // An action that acted on no recorded change has no source to check.
  const receipts = createPiActionReceiptStore(pool, owner);
  const actionId = randomUUID();
  const runId = randomUUID();
  await receipts.record({ id: actionId, runId, tool: 'calendar_create_event', certainty: 'unconfirmed', confirmation: 'Synthetic action.' });
  await receipts.settle(owner, actionId, { certainty: 'confirmed', confirmation: 'Synthetic action.' });
  const report = await conversations.addProactiveMessage!({
    sessionId: session.id, text: 'Synthetic action report.', model: 'pi', language: 'en', ownerObjectId: owner, runId,
    textHash: randomBytes(32).toString('hex'), evidence: [], followUpIds: [], at, dayStart: new Date(at.getTime() - 86_400_000),
    maxMessages: 100, actionReceipts: { actionIds: [actionId] }, actionReceipt: true,
  });
  if (report.status !== 'stored') throw new Error(report.status);
  expect(await createPiStore(pool).recordProactiveMessageFeedback(owner, report.message.id, 'wrong', new Date(),
    new AbortController().signal)).toBe(true);
  expect((await votes())[0]).toMatchObject({ messageId: report.message.id, about: [], sources: [], originUnknown: true });

  // A derived watch or a follow-up stored without underlying sources could rest on a source it does not name.
  const watchVote = async (extra: Record<string, unknown>, followUpIds: string[] = []) => {
    const sent = await conversations.addProactiveMessage!({
      sessionId: session.id, text: 'Synthetic watch result.', model: 'pi', language: 'en', ownerObjectId: owner,
      runId: randomUUID(), textHash: randomBytes(32).toString('hex'), followUpIds, at,
      dayStart: new Date(at.getTime() - 86_400_000), maxMessages: 100,
      evidence: [{ source: 'notes', ref: 'watch:synthetic', identity: picturePath, label: 'Synthetic question',
        observedAt: at.toISOString(), verifiedAt: at.toISOString(), origin: 'event' as const, ...extra }],
    });
    if (sent.status !== 'stored') throw new Error(sent.status);
    await createPiStore(pool).recordProactiveMessageFeedback(owner, sent.message.id, 'wrong', new Date(), new AbortController().signal);
    return (await votes()).find(vote => vote.messageId === sent.message.id);
  };
  expect(await watchVote({})).toMatchObject({ sources: ['notes'], originUnknown: true });
  expect(await watchVote({ underlyingSources: ['notes', 'mail'] })).toMatchObject({ sources: ['notes', 'mail'], originUnknown: false });
  expect(await watchVote({ identity: 'PI/Watches/Invented.md' }, ['follow:synthetic'])).toMatchObject({ originUnknown: true });
});

it('keeps an opened finding beside an action report sent before it was opened, with its receipt, read through the real stores (#2255)', async () => {
  const owner = randomUUID();
  const at = new Date();
  let clock = new Date(at.getTime() + 1_000);
  const { items } = createProactiveStore(pool, owner);
  const finding = await items.upsertFinding({
    dedupeKey: `opened:${randomUUID()}`, title: 'Synthetic flight check', body: 'Synthetic finding', category: 'status',
    suggestionScope: 'unknown', urgency: 'normal', dueAt: null, evidence: [], runId: null,
  });
  const context = () => createProactiveConversationContext(owner, items, createSqlConversationSelectionStore(pool, owner),
    createPiStore(pool), () => clock);

  const mail = (await createProactiveEventStore(pool, owner).enqueue(
    { source: 'mail', kind: 'message.new', dedupeKey: `mail:${randomUUID()}`, summary: 'Synthetic change', occurredAt: at }, at)).id;
  const runId = randomUUID();
  const actionId = randomUUID();
  const receipts = createPiActionReceiptStore(pool, owner);
  await receipts.record({ id: actionId, runId, tool: 'calendar_create_event', certainty: 'unconfirmed', confirmation: 'Synthetic action.' });
  await receipts.settle(owner, actionId, { certainty: 'confirmed', confirmation: 'Synthetic action.', eventRef: mail });
  const conversations = createConversationStore(pool);
  const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
  const stored = await conversations.addProactiveMessage!({
    sessionId: session.id, text: 'Synthetic travel added.', model: 'pi', language: 'en', ownerObjectId: owner, runId,
    textHash: randomBytes(32).toString('hex'), evidence: [], followUpIds: [], at, dayStart: new Date(at.getTime() - 86_400_000),
    maxMessages: 100, actionReceipts: { actionIds: [actionId] }, actionReceipt: true,
  });
  if (stored.status !== 'stored') throw new Error(stored.status);

  expect(await context().select(owner, finding.id)).toBe(true);
  clock = new Date(clock.getTime() + 1_000);
  const read = (await context().read(owner))!;
  expect(JSON.parse(read.slice(read.lastIndexOf('\n') + 1))).toMatchObject({
    openedFinding: { id: finding.id },
    outgoingProactiveMessage: { messageId: stored.message.id, actions: [{ receiptId: actionId, sourceEventId: mail }] },
  });
});
