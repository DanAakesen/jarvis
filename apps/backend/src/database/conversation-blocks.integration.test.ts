import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { ConversationAgent } from '../core/chat-agent.js';
import { createConversationModule } from '../core/conversation.js';
import { submissionPayloadHash } from '../core/conversation-submissions.js';
import { ConversationSubmissionReceivedError, type DraftWriteOptions } from '../core/conversation-store.js';
import { draftHandoffDigest, draftHandoffPolicy } from '../core/draft-handoff.js';
import { markVoicePressUndispatched, readVoicePress, saveTypedAnswer, saveVoicePress, voicePressContext, type VoicePress } from '../core/voice-press.js';
import { readOwnerMessageById } from '../core/owner-message.js';
import { loadDatabaseConfig } from './config.js';
import { consumeDraft } from './conversation-drafts.js';
import { applyMigrations, readDownMigration, readMigrations, revertMigration } from './migrations.js';
import { WorkspaceHtmlArtifactStore } from './workspace-html-artifact-store.js';
import { createToolCallStore } from './tool-call-store.js';
import { createTaskStore } from './task-store.js';
import { createConversationStore } from './conversation-store.js';
import { createApprovalNotificationStore } from './approval-notification-store.js';
import { createReplyNotificationStore } from './reply-notification-store.js';
import { NutritionStore } from '../health/nutrition/store.js';
import { mealCopy, prepareMeal } from '../health/nutrition/model.js';
import { createStatusEvidenceStore } from './status-evidence-store.js';
import { createPiStore } from './pi-store.js';
import { createPiSituationStore } from './pi-situation-store.js';
import { createProactiveStore } from './proactive-store.js';
import { createPiActionReceiptStore } from './pi-action-receipts.js';
import { createProactiveEventStore } from './proactive-event-store.js';
import { createSqlConversationSelectionStore } from './proactive-conversation-context.js';
import { createProactiveConversationContext } from '../proactive/conversation-context.js';
import { proactiveSettingsRevision } from '../proactive/preferences.js';
import { sourceIds } from '../proactive/types.js';
import { parsePiSituationState } from '../pi/situation.js';
import { archiveVoiceWindow, finalizeChatBlock } from '../core/chat-blocks.js';
import { htmlDeliveryId, voiceWindowSourceItemId } from '../core/html-delivery.js';
import { createBrainComms } from '../pi/brain/comms.js';

const configuration = loadDatabaseConfig();
if (!configuration || process.env.NODE_ENV !== 'test' || configuration.server !== '127.0.0.1') {
  throw new Error('Database integration tests require an isolated loopback SQL Server test configuration');
}
const database = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
const administrator = new sql.ConnectionPool({ ...configuration, database: 'master' });
const pool = new sql.ConnectionPool({ ...configuration, database });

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

it('returns the original Live answer to concurrent stores and rejects conflicting or stale request identities', async () => {
  const store = createConversationStore(pool);
  const retry = createConversationStore(pool);
  const { id: sessionId } = await store.createSession({ channel: 'voice', language: 'en' });
  const other = await store.createSession({ channel: 'voice', language: 'en' });
  const ask = (sessionId: string, text: string) => store.addMessage({ sessionId, role: 'dan', text, model: null });
  const first = await ask(sessionId, 'What time?');
  const second = await ask(sessionId, 'What time again?');
  const foreign = await ask(other.id, 'Different session');
  const key = () => `live-answer:${randomUUID()}`;
  const answer = { sessionId, role: 'jarvis' as const, model: 'pi', text: 'Ten.', replyToTurnId: first!.id, sourceItemId: key() };
  const [a, b] = await Promise.all([store.addMessage(answer), retry.addMessage(answer)]);
  expect(a).toMatchObject({ role: 'jarvis', text: answer.text, replyToTurnId: first!.id });
  expect(b).toEqual(a);
  expect(await retry.addMessage({ ...answer, replyToTurnId: second!.id })).toBeNull();
  expect(await retry.addMessage({ ...answer, text: 'ten. ' })).toBeNull();
  expect(await retry.addMessage({ ...answer, model: 'gpt-live-1.2' })).toBeNull();
  expect(await retry.addMessage({ ...answer, sourceItemId: key(), replyToTurnId: a!.id })).toBeNull();
  expect(await retry.addMessage({ ...answer, sourceItemId: key(), replyToTurnId: foreign!.id })).toBeNull();
  expect(await retry.addMessage({ ...answer, sourceItemId: key(), replyToTurnId: '9000000000000000000' })).toBeNull();
  const wrongRole = key();
  await store.addMessage({ sessionId, role: 'dan', text: answer.text, model: null, sourceItemId: wrongRole });
  expect(await retry.addMessage({ ...answer, sourceItemId: wrongRole })).toBeNull();
  const next = await retry.addMessage({ ...answer, sourceItemId: key(), replyToTurnId: second!.id });
  expect(next!.id).not.toEqual(a!.id);
  await store.endSession(sessionId);
  expect(await retry.addMessage({ ...answer, sourceItemId: key() })).toBeNull();
  const { messages } = await store.getHistory({ sessionId, limit: 10 });
  expect(messages.filter(m => m.role === 'jarvis').map(m => [m.replyToTurnId, m.text])).toEqual([[first!.id, 'Ten.'], [second!.id, 'Ten.']]);
});

it('keeps one Realtime booking answer for the exact spoken request across writers and a lost acknowledgement', async () => {
  const store = createConversationStore(pool);
  const other = createConversationStore(pool);
  const { id: sessionId } = await store.createSession({ channel: 'voice', language: 'en' });
  const ask = await store.addMessage({ sessionId, role: 'dan', text: 'Book both', model: null });
  const replyToTurnId = ask!.id;
  const answer = { sessionId, role: 'jarvis' as const, model: 'pi', text: 'One confirmed, one unverified.',
    replyToTurnId, sourceItemId: `realtime-answer:${replyToTurnId}` };
  expect(await other.addMessage({ ...answer, sourceItemId: 'realtime-answer:wrong' })).toBeNull();
  const [first, second] = await Promise.all([store.addMessage(answer), other.addMessage(answer)]);
  expect(first).toMatchObject({ replyToTurnId, text: answer.text });
  expect(second).toEqual(first);
  expect(await other.addMessage({ ...answer, model: 'different' })).toBeNull();
  expect(await other.addMessage({ ...answer, text: 'Both confirmed.' })).toBeNull();
  await store.endSession(sessionId);
  expect(await other.addMessage(answer)).toEqual(first);
  const { messages } = await store.getHistory({ sessionId, limit: 10 });
  expect(messages.map(m => m.id)).toEqual([replyToTurnId, first!.id]);
});

it('shares one Jarvis message per reminder occurrence across concurrent delivery attempts', async () => {
  let announced = 0;
  const chat = createConversationStore(pool);
  const session = await chat.createSession({ channel: 'chat', language: 'en' });
  const voice = await chat.createSession({ channel: 'voice', language: 'en' });
  await chat.addMessage({ sessionId: voice.id, role: 'dan', text: 'Voice request', model: null });
  const proactive = createProactiveStore(pool, randomUUID(), () => { announced++; });
  const occurrence = {
    shareReminderInChat: true, dedupeKey: randomUUID(), title: 'Bring the notebook',
    body: 'Due now', category: 'todo', urgency: 'time_critical', ownerRequested: true,
    dueAt: new Date().toISOString(), evidence: [], runId: null,
  } as const;
  const save = () => proactive.items.upsertFinding({ ...occurrence, evidence: [] });
  const [first, retry] = await Promise.all([save(), save()]);
  expect(first.id).toBe(retry.id);
  expect(announced).toBe(1);
  const next = await proactive.items.upsertFinding({ ...occurrence, evidence: [], dedupeKey: randomUUID() });
  expect(next.id).not.toBe(first.id);
  const { messages } = await chat.getHistory({ limit: 10, sessionId: session.id });
  expect(messages.filter(m => m.reminderItemId === first.id.toLowerCase())).toHaveLength(1);
  expect(messages.find(m => m.reminderItemId === next.id.toLowerCase())).toMatchObject({
    role: 'jarvis', text: 'Reminder: Bring the notebook',
  });
});

it('synchronizes unsent chat drafts across replicas and consumes only the sent revision in the message transaction', async () => {
  const owner = randomUUID();
  const other = randomUUID();
  const phone = createConversationStore(pool);
  const desktop = createConversationStore(pool);
  const initial = { text: '', revision: 0 };
  expect(await phone.readDraft!(owner)).toEqual(initial);
  const writes = await Promise.all(['desktop typing', 'phone typing'].map(text => desktop.writeDraft!(owner, text, 0)));
  expect(writes.map(r => r.applied).sort()).toEqual([false, true]);
  const current = writes.find(r => r.applied)!.draft;
  expect(current.revision).toBe(1);
  expect(await phone.readDraft!(owner)).toEqual(current);
  expect(await phone.readDraft!(other)).toEqual(initial);
  expect(await phone.writeDraft!(owner, current.text, 0)).toEqual({ applied: true, draft: current });
  const next = await desktop.writeDraft!(owner, '  a newer change ✍️  ', 1);
  expect(await phone.writeDraft!(owner, '', 1)).toEqual({ applied: false, draft: next.draft });
  const session = await phone.createSession({ channel: 'chat', language: 'en' });
  const send = { sessionId: session.id, role: 'dan', text: current.text, model: null } as const;
  await phone.addMessage({ ...send, draft: { owner, revision: 1 } });
  await expect(phone.addMessage({ ...send, draft: { owner, revision: 1 } })).rejects.toMatchObject({
    name: 'ConversationDraftAlreadySentError', draftRevision: 1, sentRevision: 1, sessionId: session.id,
  });
  expect((await phone.getHistory({ limit: 10, sessionId: session.id })).messages).toHaveLength(1);
  await phone.addMessage(send);
  expect(await desktop.readDraft!(owner)).toEqual(next.draft);
  await expect(phone.addMessage({ ...send, draft: { owner, revision: 2 }, attachmentIds: [randomUUID()],
    attachmentOwnerObjectId: owner, attachmentRetentionDays: 7 })).rejects.toThrow();
  expect(await phone.readDraft!(owner)).toEqual(next.draft);
  await phone.addMessage({ ...send, text: next.draft.text.trim(), draft: { owner, revision: 2 } });
  expect(await desktop.readDraft!(owner)).toEqual({ text: '', revision: 3 });
  expect((await desktop.writeDraft!(owner, next.draft.text, 2)).applied).toBe(false);
  await phone.addMessage({ ...send, draft: { owner: other, revision: 0 } });
  expect((await desktop.writeDraft!(other, 'in flight before send', 0)).applied).toBe(false);
  const clearedOwner = randomUUID();
  expect(await phone.writeDraft!(clearedOwner, '', 0)).toEqual({ applied: true, draft: { text: '', revision: 1 } });
  expect((await desktop.writeDraft!(clearedOwner, 'in flight before clear', 0)).applied).toBe(false);
  expect((await phone.writeDraft!(clearedOwner, '', 0)).draft.revision).toBe(1);
});

it('retains the newest service result across store instances and ignores a late older write', async () => {
  const store = createStatusEvidenceStore(pool);
  const old = '2026-01-01T10:00:00.000Z';
  const latest = '2026-01-01T11:00:00.000Z';
  await Promise.all([
    store.write({ id: 'runner', status: 'ok', checkedAt: old }),
    store.write({ id: 'runner', status: 'down', checkedAt: latest, details: { reason: 'research_runner_failed' } }),
  ]);
  const reader = createStatusEvidenceStore(pool);
  expect((await reader.read()).find(row => row.id === 'runner')).toEqual({
    id: 'runner', checkedAt: latest, status: 'down', details: { reason: 'research_runner_failed' },
  });
});

it('atomically decides and replays only the exact pending food estimate for the later owner reply', async () => {
  const conversations = createConversationStore(pool);
  const owner = randomUUID();
  const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
  const reply = (text: string) => conversations.addMessage({ sessionId: session.id, role: 'dan', text, model: null });
  const store = NutritionStore.forOwner(pool, owner);
  const otherReplica = NutritionStore.forOwner(pool, owner);
  const signal = new AbortController().signal;
  const meal = (kcal: number) => prepareMeal({ id: randomUUID(), idempotencyKey: randomUUID(),
    mealName: 'Soup', mealType: null, components: [], energyKcal: kcal, confidence: 'estimate',
    captureMethod: 'text', provenance: { source: 'jarvis-proposed' } }, new Date().toISOString());
  const first = meal(300);
  const request = await reply('Log my soup');
  await store.stageEstimate(session.id, request.id, first, signal);
  const decline = await reply('No');
  await store.resolveEstimate(session.id, request.id, decline.id, 'decline', signal);
  const later = await reply('OK');
  await expect(otherReplica.resolveEstimate(session.id, request.id, later.id, 'approve', signal)).rejects.toThrow();
  expect(await store.pendingEstimate(session.id, later.id, signal)).toBeNull();
  expect((await store.pendingEstimate(session.id, later.id, signal, true))?.decision).toBe('decline');
  await expect(store.stageEstimate(session.id, request.id, first, signal)).rejects.toThrow();
  expect(await store.intake(first.idempotencyKey, signal)).toBeNull();

  const revised = meal(150);
  const correction = await reply('Use half the portion');
  await store.stageEstimate(session.id, correction.id, revised, signal);
  const question = await reply('How much protein?');
  const approval = await reply('Yes, log the half portion');
  await expect(store.resolveEstimate(session.id, correction.id, question.id, 'approve', signal)).rejects.toThrow();
  await expect(store.resolveEstimate(session.id, request.id, approval.id, 'approve', signal)).rejects.toThrow();
  const receipts = await Promise.all([store, otherReplica].map(replica =>
    replica.resolveEstimate(session.id, correction.id, approval.id, 'approve', signal)));
  expect(receipts.map(row => row?.id)).toEqual([revised.id, revised.id]);
  expect(await store.intake(revised.idempotencyKey, signal)).toMatchObject({ energy_kcal: 150, revision: '1' });
  await expect(otherReplica.stageEstimate(session.id, approval.id, meal(280), signal)).rejects.toThrow();
  expect(await store.pendingEstimate(session.id, approval.id, signal))
    .toMatchObject({ messageId: correction.id, decision: 'approve' });
});

it('recovers a displayed food offer at its original SQL timestamp and persists the approved day across replicas', async () => {
  const conversations = createConversationStore(pool);
  const owner = randomUUID();
  const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
  const add = (role: 'jarvis' | 'dan', text: string) => conversations.addMessage({ sessionId: session.id, role, text, model: null });
  const saladRequest = await add('dan', 'Log my salad.');
  const offer = await add('jarvis', 'About 850 kcal and 45 g protein for the burger.');
  const reply = await add('dan', 'Sounds good, that can go under lunch yesterday.');
  const store = NutritionStore.forOwner(pool, owner);
  const replica = NutritionStore.forOwner(pool, owner);
  const signal = new AbortController().signal;
  const now = new Date().toISOString();
  const original = prepareMeal({ id: randomUUID(), idempotencyKey: randomUUID(), mealName: 'Burger', mealType: null,
    components: [], energyKcal: 850, proteinGrams: 45, confidence: 'estimate', captureMethod: 'text', provenance: {} }, now);
  const scheduled = { ...original, mealDate: '2026-11-29', occurredAt: '2026-11-29T11:00:00.000Z', mealType: 'lunch' };
  const salad = { ...original, id: randomUUID(), idempotencyKey: randomUUID(), mealName: 'Salad', energyKcal: 300 };
  await store.stageEstimate(session.id, saladRequest.id, salad, signal);
  const evidence = { expectedMeal: original, scheduledMeal: scheduled, conversationOffer: offer, supersededDraftId: saladRequest.id };
  await expect(store.resolveEstimate(session.id, offer.id, reply.id, 'approve', signal,
    { ...evidence, supersededDraftId: reply.id })).rejects.toThrow();
  await expect(store.resolveEstimate(session.id, offer.id, reply.id, 'approve', signal,
    { ...evidence, conversationOffer: { ...offer, text: 'Different, never shown food.' } })).rejects.toThrow();
  expect(await store.intake(original.idempotencyKey, signal)).toBeNull();
  const rows = await Promise.all([store, replica].map(instance =>
    instance.resolveEstimate(session.id, offer.id, reply.id, 'approve', signal, evidence, ['2026-11-28'])));
  expect(rows.map(row => row?.id)).toEqual([original.id, original.id]);
  expect(await store.intake(mealCopy(scheduled, '2026-11-28').idempotencyKey, signal))
    .toMatchObject({ meal_date: new Date('2026-11-28T00:00:00Z'), meal_type: 'lunch', energy_kcal: 850, revision: '1' });
  expect((await store.history({ limit: 10 }, signal)).rows).toHaveLength(2);
  expect(await store.intake(salad.idempotencyKey, signal)).toBeNull();
  expect(await store.pendingEstimate(session.id, reply.id, signal)).toMatchObject({
    messageId: offer.id, proposedAt: expect.any(Date), decision: 'approve', meal: scheduled });
  expect(await store.intake(original.idempotencyKey, signal)).toMatchObject({ energy_kcal: 850, protein_grams: 45, meal_type: 'lunch', revision: '1' });

  const request = await add('dan', 'Log the next portion');
  const latest = { ...original, id: randomUUID(), idempotencyKey: randomUUID() };
  await store.stageEstimate(session.id, request.id, latest, signal);
  const approval = await add('dan', 'Yes, please');
  await expect(replica.resolveEstimate(session.id, request.id, approval.id, 'approve', signal, {
    expectedMeal: { ...latest, energyKcal: 849 }, scheduledMeal: latest,
  })).rejects.toThrow();
  expect(await store.intake(latest.idempotencyKey, signal)).toBeNull();
});

it('links a wake to its own changes and Chat receipt even when a question has its own delivery key', async () => {
  const owner = randomUUID(), other = randomUUID(), runId = randomUUID();
  const at = new Date('2026-11-10T09:00:00Z');
  const chat = createConversationStore(pool);
  const session = await chat.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
  const store = createProactiveStore(pool, owner);
  const events = createProactiveEventStore(pool, owner);
  const event = await events.enqueue({ source: 'mail', kind: 'message.new', occurredAt: at,
    dedupeKey: randomUUID(), summary: 'Private description' }, at);
  await events.startBatch(randomUUID(), new Date(at.getTime() - 1000), 0);
  await events.startBatch(runId, at, 1);
  await events.settle([{ id: event.id, outcome: 'digest chose silence:covered', batchId: runId }], at);
  for (const id of [owner, other]) await createPiActionReceiptStore(pool, id).record({
    id: randomUUID(), runId, tool: 'calendar_create_event', certainty: 'confirmed', confirmation: 'Private details',
  });
  const sent = await chat.addProactiveMessage!({
    sessionId: session.id, text: 'Which day?', model: 'pi', language: 'en', ownerObjectId: owner,
    runId: 'doubt:' + 'b'.repeat(30), textHash: 'b'.repeat(64), evidence: [], followUpIds: [],
    at, dayStart: new Date(at.getTime() - 86_400_000), maxMessages: 8,
  });
  expect(sent.status).toBe('stored');
  const id = sent.message!.id;
  await store.spend.record({ runId, month: '2026-11', createdAt: at, estimatedDkk: 0, inputTokens: 0, outputTokens: 0,
    wake: { trigger: 'mail', ok: true, messages: [{ id, asked: true }] } });
  const rows = await store.recentWakes(2);
  expect(rows).toMatchObject([{ id: runId, trigger: 'mail', messages: [{ id, text: 'Which day?' }],
    outcomes: [{ code: 'calendar', count: 1 }, { code: 'quiet', reason: 'covered' }, { code: 'asked' }] },
  { trigger: 'event', messages: [], outcomes: [{ code: 'unknown' }] }]);
  expect(JSON.stringify(rows)).not.toContain('Private');
  expect(await createProactiveStore(pool, other).recentWakes(1)).toEqual([]);
});

it('keeps a delayed server notice in the wake log without charging it to X prompt admission', async () => {
  const owner = randomUUID(), runId = randomUUID(), at = new Date(Date.now() - 10_000);
  const store = createProactiveStore(pool, owner);
  const events = createProactiveEventStore(pool, owner);
  const match = () => events.enqueue({ source: 'x', kind: 'watch.matched', occurredAt: at,
    dedupeKey: randomUUID(), summary: 'Watch match', detail: { delivery: 'push' } }, at);
  const held = await match();
  await events.startBatch(runId, at, 1);
  await events.retryLater([held.id], at, undefined, 'background_outreach:held:missing_evidence', runId);
  await events.settle([{ id: held.id, outcome: 'held_notice_sent:missing_evidence' }], at);
  expect(await events.xWatchPromptBatchesSince(at)).toBe(0);
  expect((await store.recentWakes(1))[0]?.outcomes.map(item => item.code)).toEqual(['running', 'held']);
  await store.spend.record({ runId, month: at.toISOString().slice(0, 7), createdAt: at, estimatedDkk: 0,
    inputTokens: 0, outputTokens: 0, wake: { trigger: 'x', ok: true } });
  expect((await store.recentWakes(1))[0]?.outcomes.map(item => item.code)).toEqual(['held']);
  await events.settle([{ id: (await match()).id, outcome: 'background_outreach:quiet:covered', batchId: runId }], at);
  expect(await events.xWatchPromptBatchesSince(at)).toBe(1);
});

it('marks only a selected finding as asked in Chat and keeps that fact separate from Inbox feedback', async () => {
  const owner = randomUUID();
  const { items } = createProactiveStore(pool, owner);
  const selections = createSqlConversationSelectionStore(pool, owner);
  const handoff = createProactiveConversationContext(owner, items, selections);
  const input = { dedupeKey: randomUUID(), title: 'Check the date', body: 'Tomorrow', category: 'status' as const,
    urgency: 'normal' as const, dueAt: null, runId: null, evidence: [] };
  const item = await items.upsertFinding(input);
  expect(await handoff.select(randomUUID(), item.id)).toBe(false);
  expect((await items.get(item.id, true))?.conversationState).toBeUndefined();
  expect(await handoff.select(owner, item.id)).toBe(true);
  expect(await items.get(item.id)).toMatchObject({ state: 'new', conversationState: 'asked_in_chat' });
  expect(await selections.select({ itemId: randomUUID(), selectedAt: new Date() })).toBe(false);
  expect((await selections.read())?.itemId).toBe(item.id);
  await items.applyFeedback(item.id, 'dismiss');
  expect(await items.list('asked_in_chat', 1, new Date())).toMatchObject([
    { id: item.id, state: 'dismissed', conversationState: 'asked_in_chat' },
  ]);
  await items.upsertFinding({ ...input, dueAt: '2026-11-11T09:00:00.000Z' });
  expect(await items.list('asked_in_chat', 1, new Date())).toEqual([]);
});

describe('persisted Inbox nudge keys', () => {
  it('adopts the archived card once across concurrent reviews and preserves owner isolation', async () => {
    const owner = createProactiveStore(pool, randomUUID());
    const otherOwner = createProactiveStore(pool, randomUUID());
    const key = 'inbox:11111111';
    const legacy = {
      dedupeKey: key + ':2026-11-10', title: 'Archived nudge', body: 'Weekend', category: 'suggestion' as const,
      urgency: 'normal' as const, dueAt: null, runId: null, evidence: [],
    };
    const archived = await owner.items.upsertFinding(legacy);
    await owner.items.applyFeedback(archived.id, 'dismiss');
    await owner.items.upsertFinding({ ...legacy, dedupeKey: key + ':2026-11-11' });
    const active = await otherOwner.items.upsertFinding(legacy);
    const stable = { ...legacy, dedupeKey: key, adoptDatedInboxKey: true as const };

    const reviews = await Promise.all([owner.items.upsertFinding(stable), owner.items.upsertFinding(stable)]);
    for (const result of reviews) expect(result).toMatchObject({ id: archived.id, state: 'dismissed' });
    const saved = await pool.request().input('id', sql.UniqueIdentifier, archived.id)
      .query('SELECT dedupe_key FROM dbo.proactive_items WHERE id = @id');
    expect(saved.recordset).toEqual([{ dedupe_key: key }]);
    expect(await owner.items.list('all', 50, new Date())).toHaveLength(2);
    expect(await owner.items.list('open', 50, new Date())).toEqual([]);
    expect(await otherOwner.items.upsertFinding(stable)).toMatchObject({ id: active.id, state: 'new' });
  });
});

/** A store that keeps the message rows SQL returned for its last read. */
function readingSpy() {
  const sent: { metadata: string | null }[] = [];
  const reader = createConversationStore({ request: () => {
    const request = pool.request();
    const query = request.query.bind(request) as (command: string) => Promise<sql.IResult<unknown>>;
    request.query = (async (command: string) => {
      const result = await query(command);
      sent.splice(0, sent.length, ...(result.recordsets as unknown as typeof sent[])[0]!);
      return result;
    }) as typeof request.query;
    return request;
  } } as unknown as sql.ConnectionPool);
  return { reader, sent };
}

describe('conversation blocks in the message store', () => {
  it('updates a detached research window in its originating chat and preserves the published artifact revision', async () => {
    const store = createConversationStore(pool);
    const owner = randomUUID(), signal = new AbortController().signal;
    const artifacts = new WorkspaceHtmlArtifactStore(pool);
    const saved = await artifacts.create(owner, 'Research', '<p>Original</p>', [], signal);
    const first = await store.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    const turn = await store.addMessage({ sessionId: first.id, role: 'dan', text: 'Start research', model: null });
    const progress = {
      version: 1, type: 'view', windowId: 'research-example', id: randomUUID(), title: 'Research', summary: 'Research',
      source: { label: 'Jarvis', issuedAt: new Date().toISOString() },
      data: { view: { version: 1, renderer: 'detail', title: 'Research', source: { id: 'research', status: 'complete' },
        data: { fields: [{ label: 'Search', value: 'In progress' }] } } },
    } as const;
    expect(await store.saveChatWindow!(owner, turn!.id, 'research-example', progress)).toBe(true);
    await store.endSession(first.id);
    const second = await store.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    await artifacts.update(saved.id, owner, '<p>Edited</p>', signal);
    const result = { ...progress, id: randomUUID(), artifactVersion: 1, data: { view: { ...progress.data.view,
      renderer: 'html-app', data: { artifactId: saved.id } } } } as const;
    expect(await store.saveChatWindow!(owner, turn!.id, 'research-example', result)).toBe(true);
    const history = await store.getHistory({ sessionId: first.id, limit: 10 });
    expect(history.messages.flatMap(message => message.blocks ?? [])).toEqual([{ ...result, id: progress.id }]);
    expect(history.messages.map(message => message.replyToTurnId)).toEqual([undefined, undefined]);
    expect((await store.getHistory({ sessionId: second.id, limit: 10 })).messages).toEqual([]);
  });

  it.each(['failed', 'unverified'])('reopens and searches one factual receipt beside its partial Calendar card (%s)', async status => {
    const store = createConversationStore(pool);
    const ownerObjectId = randomUUID();
    const session = await store.createSession({ channel: 'voice', language: 'en', ownerObjectId });
    const sessionId = session.id;
    const turn = await store.addMessage({ sessionId, role: 'dan', text: 'Book both events', model: null });
    const turnId = turn!.id;
    const title = 'Confirmed events only';
    const reason = 'One event ' + status + '.';
    const source = { id: 'now', status: 'partial', reason, updatedAt: new Date().toISOString() } as const;
    const app = { ownerObjectId, conversationStore: store, nowEventHub: { publish: () => {} } };
    const event = { eventId: 'ev-a', calendarId: 'primary', readOnly: false };
    await archiveVoiceWindow({ app: app as never, turnId }, 'google-' + turnId,
      { version: 1, title, renderer: 'list', source, data: { items: [{ title: 'Training' }] } },
      { kind: 'calendar', events: [event] });
    const text = 'Training confirmed. Dinner ' + status + '.';
    const answer = await store.addMessage({ sessionId, role: 'jarvis', text, model: 'pi', replyToTurnId: turnId });
    await store.endSession(sessionId);
    const reopened = createConversationStore(pool);
    const history = await reopened.getHistory({ sessionId, limit: 10 });
    expect(history.messages).toMatchObject([
      { id: turnId },
      { text: title, replyToTurnId: turnId, blocks: [{ type: 'voice-window', title, summary: 'Training',
        source: { status: 'partial', reason }, data: { view: { source } } }], nativeResults: [{ kind: 'calendar', events: [event] }] },
      { id: answer!.id, text, replyToTurnId: turnId },
    ]);
    const found = await reopened.searchMessages!({ source: 'voice', query: 'Dinner', limit: 50 }, new AbortController().signal);
    expect(found.results.filter(hit => hit.sessionId === sessionId)).toMatchObject([{ messageId: answer!.id, snippet: text }]);
  });

  it('updates one archived window per call and keeps it in history after the next call starts', async () => {
    const store = createConversationStore(pool);
    const owner = randomUUID();
    const first = await store.createSession({ channel: 'voice', language: 'en' });
    const turn = await store.addMessage({ sessionId: first.id, role: 'dan', text: 'Show a window', model: null });
    const block = {
      version: 1, id: randomUUID(), type: 'voice-window', title: 'Result', summary: 'Result',
      source: { label: 'Voice', issuedAt: new Date().toISOString() },
      data: { view: { version: 1, renderer: 'detail', title: 'Result', source: { id: 'now', status: 'complete' },
        data: { fields: Array.from({ length: 24 }, (_, i) => ({ label: String(i), value: 'x'.repeat(1_800) })) } } },
    } as const;
    expect(await store.saveVoiceWindow!(owner, turn!.id, 'voice-window:example', block)).toBe(true);
    expect(await store.saveVoiceWindow!(owner, turn!.id, 'voice-window:example', { ...block, id: randomUUID(), title: 'Updated' })).toBe(true);
    await store.endSession(first.id);
    const second = await store.createSession({ channel: 'voice', language: 'en' });
    const history = await store.getHistory({ sessionId: first.id, limit: 10 });
    expect(history.messages.flatMap(message => message.blocks ?? [])).toEqual([{ ...block, title: 'Updated' }]);
    expect((await store.getHistory({ sessionId: second.id, limit: 10 })).messages).toEqual([]);
  });

  it('gives internal readers the same History without blocks and native results, which SQL does not send', async () => {
    const owner = randomUUID();
    const store = createConversationStore(pool);
    const { reader, sent } = readingSpy();

    const voice = await store.createSession({ channel: 'voice', language: 'en', ownerObjectId: owner });
    const booking = (await store.addMessage({ sessionId: voice.id, role: 'dan', text: 'Book both events', model: null }))!;
    await createToolCallStore(pool).record({ messageId: booking.id, tool: 'calendar_create_events', arguments: {},
      result: { activityStatus: 'partial' }, outcome: 'error' });
    const app = { ownerObjectId: owner, conversationStore: store, nowEventHub: { publish: () => {} } };
    await archiveVoiceWindow({ app: app as never, turnId: booking.id }, 'google-' + booking.id,
      { version: 1, title: 'Confirmed events only', renderer: 'list', data: { items: [{ title: 'Training' }] },
        source: { id: 'now', status: 'partial', reason: 'Dinner failed.', updatedAt: new Date().toISOString() } },
      { kind: 'calendar', events: [{ eventId: 'ev-a', calendarId: 'primary', readOnly: false }] });
    const card = (await store.getHistory({ sessionId: voice.id, limit: 10 })).messages.at(-1)!;
    // A row with blocks is not an answer, whatever its key says. Continuity must still see that.
    await store.addMessage({ sessionId: voice.id, role: 'jarvis', text: 'Training confirmed.', model: 'pi',
      replyToTurnId: booking.id, sourceItemId: `live-answer:${'a'.repeat(64)}`, blocks: card.blocks! });
    await store.addMessage({ sessionId: voice.id, role: 'jarvis', text: 'Dinner failed.', model: 'pi',
      replyToTurnId: booking.id, sourceItemId: `realtime-answer:${booking.id}` });
    await store.addMessage({ sessionId: voice.id, role: 'dan', text: 'Try again later', model: null });
    await store.addMessage({ sessionId: voice.id, role: 'jarvis', text: 'Maybe booked now', model: 'pi',
      sourceItemId: `live-speech:unverified:${booking.id}:${'b'.repeat(64)}` });

    const chat = await store.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    const question = (await store.addMessage({ sessionId: chat.id, role: 'dan', text: 'Show the week', model: null,
      visualContext: { source: 'camera', capturedAt: new Date().toISOString(), description: 'A wall calendar.' },
      submission: { owner, id: randomUUID(), kind: 'turn', payloadHash: submissionPayloadHash('Show the week') } }))!;
    await createToolCallStore(pool).record({ messageId: question.id, tool: 'vault_search', arguments: {}, result: {}, outcome: 'ok' },
      { activityId: randomUUID(), startedAt: 1, endedAt: 2, itemNames: ['Week plan'] });
    await store.addMessage({ sessionId: chat.id, role: 'jarvis', text: 'Here is the week.', model: 'pi',
      replyToTurnId: question.id, blocks: card.blocks!, nativeResults: card.nativeResults! });
    const reminder = (await store.addMessage({ sessionId: chat.id, role: 'jarvis', text: 'Reminder: Training', model: null,
      blocks: card.blocks! }))!;
    await pool.request().input('id', sql.BigInt, BigInt(reminder.id)).input('item', sql.NVarChar(36), randomUUID())
      .query("UPDATE dbo.messages SET metadata = JSON_MODIFY(metadata, '$.reminderItemId', @item) WHERE id = @id");

    const full = await store.getHistory({ sessionId: chat.id, limit: 20, submissionOwner: owner });
    expect(full.messages).toMatchObject([
      { id: question.id, metadata: { visualContext: { source: 'camera' } }, submissionKind: 'turn',
        toolCalls: [{ tool: 'vault_search', itemNames: ['Week plan'] }] },
      { replyToTurnId: question.id, blocks: card.blocks, nativeResults: card.nativeResults },
      { id: reminder.id, reminderItemId: expect.any(String), blocks: card.blocks },
    ]);

    const reads = [
      { sessionId: chat.id, limit: 20, submissionOwner: owner },
      { sessionId: chat.id, before: reminder.id, limit: 1 },
      { sessionId: voice.id, limit: 3 },
      { limit: 20 },
      { limit: 1, excludeRuntimeTests: true },
      // PI continuity: voice rows keep their cards, which its booking receipts and answer markers read.
      { sessionId: voice.id, limit: 8, excludeRuntimeTests: true, excludeLiveTranscripts: true },
      { limit: 8, excludeRuntimeTests: true, excludeLiveTranscripts: true },
    ];
    for (const read of reads) {
      const whole = await store.getHistory(read);
      expect(await reader.getHistory({ ...read, omitBlocks: true })).toEqual({ ...whole, messages: whole.messages.map(message => {
        if (read.excludeLiveTranscripts && message.channel === 'voice') return message;
        const rest = { ...message };
        Reflect.deleteProperty(rest, 'blocks');
        Reflect.deleteProperty(rest, 'nativeResults');
        return rest;
      }) });
    }

    const sentKeys = () => sent.map(row => Object.keys(JSON.parse(row.metadata ?? '{}') as object)
      .map(key => key.replace(/^work_\d+$/u, 'work')).sort());
    await reader.getHistory({ sessionId: chat.id, limit: 20, omitBlocks: true });
    expect(sentKeys()).toEqual([['visualContext', 'work'], ['replyToTurnId'], ['reminderItemId']]);
    await reader.getHistory({ sessionId: voice.id, limit: 20, omitBlocks: true });
    expect(sentKeys().flat()).not.toContain('blocks');
    expect(sentKeys().flat()).not.toContain('nativeResults');
    await reader.getHistory({ sessionId: voice.id, limit: 20, omitBlocks: true, excludeLiveTranscripts: true });
    expect(sentKeys().filter(keys => keys.includes('blocks'))).toHaveLength(2);
    await reader.getHistory({ sessionId: chat.id, limit: 20 });
    expect(sentKeys()[1]).toEqual(['blocks', 'nativeResults', 'replyToTurnId']);
    const continuity = await store.getHistory({ sessionId: voice.id, limit: 20, excludeLiveTranscripts: true });
    expect(continuity.messages.map(message => [message.text, !!message.blocks, !!message.liveAnswer, !!message.realtimeAnswer]))
      .toEqual([['Book both events', false, false, false], ['Confirmed events only', true, false, false],
        ['Training confirmed.', true, false, false], ['Dinner failed.', false, false, true], ['Try again later', false, false, false]]);
    expect(continuity.liveTranscriptQuotes).toHaveLength(1);
  });

  it('finds one exact owner message without reading any older row, whatever follows it', async () => {
    const store = createConversationStore(pool);
    const { reader, sent } = readingSpy();
    const signal = new AbortController().signal;
    const { id: sessionId } = await store.createSession({ channel: 'chat', language: 'en' });
    const say = async (role: 'dan' | 'jarvis', text: string, extra: object = {}) =>
      (await store.addMessage({ sessionId, role, text, model: null, ...extra }))!;
    const earlier = await say('dan', 'Show the week');
    // The older reply right under the question is the row a paging lookahead would read.
    const reply = await say('jarvis', 'Here is the week.', { replyToTurnId: earlier.id, blocks: [{
      version: 1, id: randomUUID(), type: 'voice-window', title: 'Week', summary: 'Week',
      source: { label: 'Jarvis', issuedAt: new Date().toISOString() },
      data: { view: { version: 1, renderer: 'detail', title: 'Week', source: { id: 'now', status: 'complete' },
        data: { fields: [{ label: 'Note', value: 'x'.repeat(1_800) }] } } },
    }] });
    const question = await say('dan', 'Open that file');
    // An identity used by a write that was rolled back leaves a gap.
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    const gap = (await new sql.Request(transaction).input('session', sql.BigInt, BigInt(sessionId)).query<{ id: string }>(
      `INSERT dbo.messages (jarvis_session_id, role, text) OUTPUT CONVERT(varchar(20), INSERTED.id) AS id
       VALUES (@session, N'dan', N'Never saved')`)).recordset[0]!.id;
    await transaction.rollback();
    await say('jarvis', 'A proactive message.');
    const newer = await say('dan', 'Something else');

    const history = (await store.getHistory({ sessionId, limit: 20 })).messages;
    for (const owner of [earlier, question, newer]) {
      expect(await readOwnerMessageById(reader, owner.id, signal)).toEqual(history.find(message => message.id === owner.id));
      expect(sent).toHaveLength(1);
    }
    for (const id of [reply.id, gap, String(BigInt(newer.id) + 1_000n), '9223372036854775807']) {
      expect(await readOwnerMessageById(reader, id, signal)).toBeUndefined();
      expect(sent).toHaveLength(1);
      expect(sent[0]!.metadata ?? '').not.toContain('"blocks"');
    }
    await expect(readOwnerMessageById(reader, question.id, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });

    // The largest possible ID has no cursor above it, so the lookup reads the newest row.
    const last = (await pool.request().query<{ id: string }>(
      "SELECT CONVERT(varchar(20), IDENT_CURRENT('dbo.messages')) AS id")).recordset[0]!.id;
    try {
      await pool.request().input('session', sql.BigInt, BigInt(sessionId)).batch(`SET IDENTITY_INSERT dbo.messages ON;
        INSERT dbo.messages (id, jarvis_session_id, role, text) VALUES (9223372036854775807, @session, N'dan', N'Last of all');
        SET IDENTITY_INSERT dbo.messages OFF;`);
      expect(await readOwnerMessageById(reader, '9223372036854775807', signal)).toMatchObject({ text: 'Last of all' });
      expect(sent).toHaveLength(1);
    } finally {
      await pool.request().query(`DELETE dbo.messages WHERE id = 9223372036854775807;
        DBCC CHECKIDENT('dbo.messages', RESEED, ${BigInt(last)}) WITH NO_INFOMSGS;`);
    }
  });

  it('keeps the archived HTML revision readable after an edit', async () => {
    const owner = randomUUID(), signal = new AbortController().signal;
    const artifacts = new WorkspaceHtmlArtifactStore(pool);
    const saved = await artifacts.create(owner, 'Example', '<p>Original</p>', [], signal);
    const store = createConversationStore(pool);
    const session = await store.createSession({ channel: 'voice', language: 'en' });
    const turn = await store.addMessage({ sessionId: session.id, role: 'dan', text: 'Show the report', model: null });
    await store.saveVoiceWindow!(owner, turn!.id, 'voice-window:html', {
      version: 1, id: randomUUID(), type: 'voice-window', title: 'Example', summary: 'Example',
      source: { label: 'Voice', issuedAt: new Date().toISOString() },
      data: { view: { version: 1, renderer: 'html-app', title: 'Example', source: { id: 'html_generation', status: 'complete' },
        data: { artifactId: saved.id } } },
    });
    await artifacts.update(saved.id, owner, '<p>Edited</p>', signal);
    const history = await store.getHistory({ sessionId: session.id, limit: 10 });
    const block = history.messages.flatMap(message => message.blocks ?? []).find(item => item.type === 'voice-window');
    expect(block?.artifactVersion).toBe(1);
    expect((await artifacts.read(saved.id, owner, signal, block?.artifactVersion)).html).toBe('<p>Original</p>');
  });

  it('keeps one history row per Voice turn, version and artifact, replays idempotently and keeps the first block id and turn', async () => {
    const owner = randomUUID(), signal = new AbortController().signal;
    const artifacts = new WorkspaceHtmlArtifactStore(pool);
    const first = await artifacts.create(owner, 'First', '<p>One</p>', [], signal);
    const other = await artifacts.create(owner, 'Other', '<p>Other</p>', [], signal);
    await artifacts.update(first.id, owner, '<p>Two</p>', signal);
    const store = createConversationStore(pool);
    const session = await store.createSession({ channel: 'voice', language: 'en' });
    const turnOne = await store.addMessage({ sessionId: session.id, role: 'dan', text: 'Show it', model: null });
    const turnTwo = await store.addMessage({ sessionId: session.id, role: 'dan', text: 'Show it again', model: null });
    const viewId = 'window-reused';
    const view = (artifactId: string) => ({ version: 1, renderer: 'html-app', title: 'Report', source: { id: 'html_generation', status: 'complete' },
      data: { artifactId } }) as const;
    const deliver = (turnId: string, artifactId: string, artifactVersion: number, issuedAt = new Date().toISOString()) => {
      const shown = view(artifactId);
      const block = { version: 1, type: 'voice-window', id: htmlDeliveryId(owner, turnId, viewId, artifactId, artifactVersion),
        title: 'Report', summary: 'Report', source: { label: 'Voice', issuedAt }, data: { view: shown }, artifactVersion } as const;
      return store.saveVoiceWindow!(owner, turnId, voiceWindowSourceItemId(turnId, viewId, shown, artifactVersion), block);
    };
    const saved = async () => (await store.getHistory({ sessionId: session.id, limit: 20 })).messages
      .filter(message => message.role === 'jarvis').map(message => ({ turn: message.replyToTurnId, block: message.blocks?.[0] }));

    expect(await deliver(turnOne!.id, first.id, 1, '2030-01-01T10:00:00.000Z')).toBe(true);
    expect(await deliver(turnTwo!.id, first.id, 1, '2030-01-01T11:00:00.000Z')).toBe(true);
    expect(await deliver(turnOne!.id, first.id, 2, '2030-01-01T10:05:00.000Z')).toBe(true);
    expect(await deliver(turnTwo!.id, other.id, 1, '2030-01-01T11:05:00.000Z')).toBe(true);
    const rows = await saved();
    expect(rows.map(row => [row.turn, row.block?.artifactVersion])).toEqual([
      [turnOne!.id, 1], [turnTwo!.id, 1], [turnOne!.id, 2], [turnTwo!.id, 1]]);
    expect(new Set(rows.map(row => row.block?.id)).size).toBe(4);
    expect(rows.map(row => row.block?.id)).toEqual([
      htmlDeliveryId(owner, turnOne!.id, viewId, first.id, 1), htmlDeliveryId(owner, turnTwo!.id, viewId, first.id, 1),
      htmlDeliveryId(owner, turnOne!.id, viewId, first.id, 2), htmlDeliveryId(owner, turnTwo!.id, viewId, other.id, 1)]);

    const concurrent = await Promise.all([1, 2, 3].map(() => deliver(turnOne!.id, first.id, 1, '2031-06-01T00:00:00.000Z')));
    expect(concurrent).toEqual([true, true, true]);
    expect(await deliver(turnTwo!.id, first.id, 1, '2031-06-01T00:00:00.000Z')).toBe(true);
    const replayed = await saved();
    expect(replayed).toHaveLength(4);
    expect(replayed.map(row => row.block?.id)).toEqual(rows.map(row => row.block?.id));
    expect(replayed.map(row => [row.turn, row.block?.artifactVersion])).toEqual(rows.map(row => [row.turn, row.block?.artifactVersion]));
    expect(replayed[2]).toEqual(rows[2]);
    expect(replayed[3]).toEqual(rows[3]);

    const legacyShown = view(first.id);
    const legacy = { version: 1, type: 'voice-window', id: randomUUID(), title: 'Report', summary: 'Report',
      source: { label: 'Voice', issuedAt: new Date().toISOString() }, data: { view: legacyShown } } as const;
    expect(await store.saveVoiceWindow!(owner, turnOne!.id, voiceWindowSourceItemId(turnOne!.id, viewId, legacyShown), legacy)).toBe(true);
    const withLegacy = await saved();
    expect(withLegacy).toHaveLength(5);
    expect(withLegacy.slice(0, 4)).toEqual(replayed);
    expect(withLegacy[4]?.block?.id).toBe(legacy.id);
  });

  it('projects only an explicit boolean unknown outcome on a failed tool call', async () => {
    const store = createConversationStore(pool);
    const tools = createToolCallStore(pool);
    const session = await store.createSession({ channel: 'chat', language: 'en', ownerObjectId: randomUUID() });
    const request = await store.addMessage({ sessionId: session.id, role: 'dan', text: 'Send', model: null });
    for (const outcomeUnknown of [true, false, 'true', undefined]) {
      await tools.record({ messageId: request!.id, tool: 'mail_send', arguments: {}, result: { redacted: true, outcomeUnknown }, outcome: 'error' });
    }
    for (const result of [{ redacted: true, status: 'partial', outcomeUnknown: true }, { redacted: true, status: 'partial' },
      { redacted: true, status: 'not_completed' }]) {
      await tools.record({ messageId: request!.id, tool: 'calendar_create_events', arguments: {}, result, outcome: 'error' });
    }
    const page = await store.getHistory({ sessionId: session.id, limit: 10 });
    expect(page.messages[0]?.toolCalls.map(call => call.outcomeUnknown)).toEqual([true, undefined, undefined, undefined, true, undefined, undefined]);
    expect(page.messages[0]?.toolCalls.slice(-3).map(call => call.status)).toEqual(['partial', 'partial', 'not_completed']);
  });

  it('links an already persisted spoken transcript once to a request in the same session', async () => {
    const store = createConversationStore(pool);
    const session = await store.createSession({ channel: 'voice', language: 'en', ownerObjectId: randomUUID() });
    const add = (role: 'dan' | 'jarvis', text: string) => store.addMessage({ sessionId: session.id, role, text, model: null });
    const a = await add('dan', 'First');
    const b = await add('dan', 'Next');
    const answer = await add('jarvis', 'Four.');
    const link = (replyToTurnId: string) => store.updateMessage!({
      sessionId: session.id, role: 'jarvis', messageId: answer!.id, text: 'Four.', replyToTurnId,
    });
    expect(await link(b!.id)).toBeTruthy();
    expect(await link(a!.id)).toBeNull();
    const page = await store.getHistory({ sessionId: session.id, limit: 10 });
    expect(page.messages.map(row => row.replyToTurnId)).toEqual([undefined, undefined, b!.id]);
  });

  it.each([false, true])('keeps the saved reply linked to its turn in history (reply push enabled: %s)', async (notify) => {
    const store = createConversationStore(pool);
    const owner = randomUUID();
    const session = await store.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    const request = await store.addMessage({ sessionId: session.id, role: 'dan', text: 'Question', model: null });
    const reply = await store.addMessage({
      sessionId: session.id, role: 'jarvis', text: 'Saved answer', model: 'pi', replyToTurnId: request!.id,
      ...(notify ? { replyNotification: { ownerObjectId: owner, turnMessageId: request!.id } } : {}),
    });
    expect(reply?.replyToTurnId).toBe(request!.id);
    const history = await store.getHistory({ limit: 10, sessionId: session.id });
    expect(history.messages.map(message => message.replyToTurnId)).toEqual([undefined, request!.id]);
  });

  it('stores a proactive message and continuation receipt atomically and idempotently', async () => {
    const store = createConversationStore(pool);
    const owner = randomUUID();
    const session = await store.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    expect(await createApprovalNotificationStore(pool).upsert(owner, {
      deviceToken: 'da'.repeat(32), showActions: false, timeZone: 'Europe/Copenhagen',
    })).toBe('saved');
    const runId = randomUUID();
    const input = {
      sessionId: session.id,
      text: 'I can move the reminder. Shall I?',
      model: 'pi',
      language: 'en' as const,
      ownerObjectId: owner,
      runId,
      textHash: 'a'.repeat(64),
      evidence: [{
        source: 'calendar',
        ref: 'calendar:42',
        identity: 'calendar-event:42',
        label: 'Flight',
        observedAt: '2026-11-16T09:00:00.000Z',
        verifiedAt: '2026-11-16T09:01:00.000Z',
      }],
      followUpIds: ['follow:flight'],
      at: new Date('2026-11-16T10:00:00.000Z'),
      dayStart: new Date('2026-11-15T23:00:00.000Z'),
      maxMessages: 8,
      replyNotification: { ownerObjectId: owner, notificationTitle: 'Calendar update' },
    };
    const [first, retry] = await Promise.all([
      store.addProactiveMessage!(input),
      store.addProactiveMessage!(input),
    ]);
    expect([first.status, retry.status].sort()).toEqual(['existing', 'stored']);
    expect(retry.message?.id).toBe(first.message?.id);
    expect(await store.hasProactiveRun!(owner, runId)).toBe(true);
    expect(await store.hasProactiveRun!(randomUUID(), runId)).toBe(false);
    const duplicate = await store.addProactiveMessage!({
      ...input,
      runId: randomUUID(),
    });
    expect(duplicate).toMatchObject({ status: 'duplicate', message: null });
    await expect(store.addProactiveMessage!({
      ...input,
      runId: randomUUID(),
      textHash: 'b'.repeat(64),
      evidence: [{
        ...input.evidence[0]!,
        label: 'x'.repeat(9_000),
      }],
    })).rejects.toThrow();
    const rows = await pool.request()
      .input('owner', sql.UniqueIdentifier, owner)
      .query<{ messages: number; receipts: number }>(`SELECT
        (SELECT COUNT(*) FROM dbo.messages WHERE jarvis_session_id = ${Number(session.id)}
          AND role = N'jarvis' AND text = N'I can move the reminder. Shall I?') AS messages,
        (SELECT COUNT(*) FROM dbo.pi_message WHERE owner_object_id = @owner) AS receipts;`);
    expect(rows.recordset[0]).toEqual({ messages: 1, receipts: 1 });
    const claimAt = new Date(Date.now() + 1_000);
    const deliveries = await createReplyNotificationStore(pool).claimDue(
      owner, randomUUID(), claimAt, new Date(claimAt.getTime() + 20_000),
    );
    expect(deliveries).toMatchObject([{
      messageId: first.message!.id, sessionId: session.id, proactiveText: input.text,
      notificationTitle: 'Calendar update',
    }]);

    const piStore = createPiStore(pool);
    const signal = new AbortController().signal;
    expect(await piStore.latestProactiveMessage(owner, input.dayStart, signal)).toMatchObject({
      messageId: first.message!.id, sessionId: session.id, evidence: input.evidence, followUpIds: input.followUpIds,
    });
    const stranger = randomUUID();
    expect(await piStore.recordProactiveMessageFeedback(stranger, first.message!.id, 'wrong', claimAt, signal)).toBe(false);
    expect(await piStore.recordProactiveMessageFeedback(owner, first.message!.id, 'useful', claimAt, signal)).toBe(true);
    expect(await piStore.latestProactiveMessageFeedback(owner, signal)).toEqual({
      messageId: first.message!.id, text: input.text, rating: 'useful',
    });
    expect(await piStore.latestProactiveMessageFeedback(stranger, signal)).toBeUndefined();
  });

  it('stores an X watch finding through the brain comms once, under a run id the receipt column holds (#2527)', async () => {
    const owner = randomUUID();
    const conversations = createConversationStore(pool);
    await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    const comms = createBrainComms({
      conversations, ownerObjectId: owner, pushEnabled: false, push: async () => undefined, announce: () => {}, now: () => new Date(),
    });
    const findingId = randomUUID().replaceAll('-', '');
    const finding = { runId: 'x-watch-finding:' + findingId, sent: [], wrote: [], looked: [] };
    const signal = AbortSignal.timeout(60_000);
    const first = await comms.send({ text: 'A watched account posted.' }, finding, signal);
    const replay = await comms.send({ text: 'The same finding, reworded on a retry.' }, { ...finding, sent: [] }, signal);
    expect(replay).toEqual({ ...first, delivery: 'existing' });
    const receipts = await pool.request().input('owner', sql.UniqueIdentifier, owner)
      .query<{ run_id: string }>('SELECT run_id FROM dbo.pi_message WHERE owner_object_id = @owner;');
    expect(receipts.recordset).toEqual([{ run_id: 'xwf:' + findingId }]);
    await expect(conversations.addProactiveMessage!({
      sessionId: first.sessionId, text: 'Too long a run.', model: 'pi', language: 'en', ownerObjectId: owner,
      runId: 'x-watch-finding:' + findingId, textHash: 'c'.repeat(64), evidence: [], followUpIds: [],
      at: new Date(), dayStart: new Date(Date.now() - 60_000), maxMessages: 8,
    })).rejects.toThrow('Invalid proactive run id');
  });

  it('delivers direct provider evidence outside the situation sample and rejects it after the source is disabled', async () => {
    const owner = randomUUID();
    const conversations = createConversationStore(pool);
    const proactive = createProactiveStore(pool, owner);
    const session = await conversations.createSession({ channel: 'chat', language: 'en', ownerObjectId: owner });
    const at = new Date();
    const receipt = {
      source: 'mail', ref: 'gmail-message:archived', identity: 'gmail-message:archived', label: 'Gmail message',
      observedAt: '2025-11-11T08:30:00Z', verifiedAt: at.toISOString(), origin: 'direct' as const,
    };
    const send = (textHash: string) => conversations.addProactiveMessage!({
      sessionId: session.id, text: 'I verified the venue in the original confirmation.', model: 'pi',
      language: 'en', ownerObjectId: owner, runId: randomUUID(), textHash, evidence: [receipt], followUpIds: [],
      at, dayStart: new Date(at.getTime() - 86_400_000), maxMessages: 8,
    });
    expect((await send('a'.repeat(64))).status).toBe('stored');
    await proactive.settings.patch({ sources: { mail: false } });
    await expect(send('b'.repeat(64))).rejects.toThrow(/permission changed/u);
    await proactive.settings.patch({ sources: { mail: true } });
    await expect(send('c'.repeat(64))).rejects.toThrow(/permission changed/u);
  });

  it('refuses grant-held situation evidence after its authority generation advances', async () => {
    const owner = randomUUID();
    const proactive = createProactiveStore(pool, owner);
    const situations = createPiSituationStore(pool);
    const conversations = createConversationStore(pool);
    const signal = new AbortController().signal;
    const observedAt = new Date('2026-11-16T09:00:00.000Z');
    const firstVerification = new Date('2026-11-16T10:00:00.000Z');
    const secondVerification = new Date('2026-11-16T10:01:00.000Z');
    const state = (materialHash: string, verifiedAt: Date) => parsePiSituationState({
      version: 1,
      asOf: verifiedAt.toISOString(),
      summary: '',
      summaryRefIds: [],
      sources: sourceIds.map((id) => ({
        id,
        state: id === 'calendar' ? 'fresh' : 'missing',
        observedAt: id === 'calendar' ? observedAt.toISOString() : null,
        verifiedAt: id === 'calendar' ? verifiedAt.toISOString() : undefined,
        expiresAt: null,
        reason: id === 'calendar' ? null : 'not_observed',
        refIds: id === 'calendar' ? ['calendar:flight'] : [],
      })),
      refs: [{
        id: 'calendar:flight',
        source: 'calendar',
        identity: 'calendar-event:flight',
        label: 'Flight',
        observedAt: observedAt.toISOString(),
        expiresAt: null,
        materialHash,
        verifiedAt: verifiedAt.toISOString(),
      }],
      facts: [],
      followUps: [],
    });
    const initial = await situations.initialize(
      owner,
      parsePiSituationState({
        ...state('0'.repeat(64), firstVerification),
        sources: sourceIds.map((id) => ({
          id,
          state: 'missing',
          observedAt: null,
          expiresAt: null,
          reason: 'not_observed',
          refIds: [],
        })),
        refs: [],
      }),
      observedAt,
      signal,
    );
    const policyRevision = proactiveSettingsRevision(await proactive.settings.read());
    const first = await situations.commit({
      owner,
      expectedRevision: initial.revision,
      expectedHash: initial.hash,
      state: state('a'.repeat(64), firstVerification),
      activation: null,
      policyRevision,
      followUpActions: [],
      authoritativeRefs: [{
        ...state('a'.repeat(64), firstVerification).refs[0]!,
        verifiedAt: firstVerification.toISOString(),
        activatedAt: firstVerification.toISOString(),
        invalidatedAt: null,
        staleReason: null,
      }],
      observations: [{
        source: 'calendar',
        state: 'ok',
        reason: null,
        observedAt: observedAt.toISOString(),
        verifiedAt: firstVerification.toISOString(),
      }],
    }, signal);
    const second = await situations.commit({
      owner,
      expectedRevision: first.revision,
      expectedHash: first.hash,
      state: state('b'.repeat(64), secondVerification),
      activation: null,
      policyRevision,
      followUpActions: [],
      authoritativeRefs: [{
        ...state('b'.repeat(64), secondVerification).refs[0]!,
        verifiedAt: secondVerification.toISOString(),
        activatedAt: secondVerification.toISOString(),
        invalidatedAt: null,
        staleReason: null,
      }],
      observations: [{
        source: 'calendar',
        state: 'ok',
        reason: null,
        observedAt: observedAt.toISOString(),
        verifiedAt: secondVerification.toISOString(),
      }],
    }, signal);
    expect(second.state.refs[0]?.materialHash).toBe('b'.repeat(64));
    const session = await conversations.createSession({ channel: 'chat', language: 'en' });
    await expect(conversations.addProactiveMessage!({
      sessionId: session.id,
      text: 'The old flight generation changed.',
      model: 'pi',
      language: 'en',
      ownerObjectId: owner,
      runId: randomUUID(),
      textHash: 'c'.repeat(64),
      evidence: [{
        source: 'calendar',
        ref: 'calendar:flight',
        identity: 'calendar-event:flight',
        label: 'Flight',
        observedAt: observedAt.toISOString(),
        verifiedAt: firstVerification.toISOString(),
        origin: 'situation',
        materialHash: 'a'.repeat(64),
      }],
      followUpIds: [],
      at: secondVerification,
      dayStart: new Date('2026-11-15T23:00:00.000Z'),
      maxMessages: 8,
    })).rejects.toThrow(/generation changed/u);
    const rows = await pool.request()
      .input('owner', sql.UniqueIdentifier, owner)
      .query<{ messages: number; receipts: number }>(`SELECT
        (SELECT COUNT(*) FROM dbo.messages
          WHERE jarvis_session_id = ${Number(session.id)} AND role = N'jarvis') AS messages,
        (SELECT COUNT(*) FROM dbo.pi_message WHERE owner_object_id = @owner) AS receipts;`);
    expect(rows.recordset[0]).toEqual({ messages: 0, receipts: 0 });
  });

  it('keeps each block with its own reply through history reads, in order, unchanged', async () => {
    const store = createConversationStore(pool);
    const session = await store.createSession({ channel: 'chat', language: 'en' });
    const forecast = finalizeChatBlock({
      version: 1, type: 'forecast', title: 'Copenhagen · Fri 20 Nov', source: { label: 'Open-Meteo', issuedAt: '2026-11-16T16:02:00.000Z' },
      summary: 'Mostly cloudy, high 9 °C, low 5 °C.',
      data: { place: 'Copenhagen', date: '2026-11-20', conditions: 'Mostly cloudy', symbol: 'cloudy', highC: 9, lowC: 5 },
    });
    const chart = finalizeChatBlock({
      version: 1, type: 'chart', title: 'Friday by hour', source: { label: 'Open-Meteo' },
      summary: 'Temperature peaks at 9 °C at 14:00.',
      data: { xLabel: 'Time of day', panels: [
        { title: 'Temperature', unit: '°C', kind: 'line', series: [{ name: 'Temperature', points: [{ x: '08:00', y: 6 }, { x: '14:00', y: null }] }] },
        { title: 'Rain probability', unit: '%', kind: 'bar', series: [{ name: 'Rain probability', points: [{ x: '08:00', y: 20 }] }] },
      ] },
    });
    await store.addMessage({ sessionId: session.id, role: 'dan', text: 'Friday in Copenhagen?', model: null });
    const first = await store.addMessage({ sessionId: session.id, role: 'jarvis', text: 'Here is Friday.', model: null, blocks: [forecast] });
    await store.addMessage({ sessionId: session.id, role: 'dan', text: 'Through the day?', model: null });
    const second = await store.addMessage({ sessionId: session.id, role: 'jarvis', text: 'Midday is warmest.', model: null, blocks: [chart] });
    await store.addMessage({ sessionId: session.id, role: 'jarvis', text: 'No block here.', model: null });

    expect(first?.blocks).toEqual([forecast]);
    const history = await store.getHistory({ limit: 50, sessionId: session.id });
    expect(history.messages.map((message) => message.blocks?.map((block) => block.id))).toEqual([
      undefined, [forecast.id], undefined, [chart.id], undefined,
    ]);
    expect(history.messages[3]!.blocks).toEqual([chart]);
    expect(history.messages[1]!.blocks).toEqual(first!.blocks);
    expect(second?.id).toBe(history.messages[3]!.id);
  });

  it('pages across a message ID digit boundary without skipping or repeating a row', async () => {
    const store = createConversationStore(pool);
    const session = await store.createSession({ channel: 'chat', language: 'en' });
    await pool.request()
      .input('sessionId', sql.BigInt, BigInt(session.id))
      .query(`SET IDENTITY_INSERT dbo.messages ON;
        INSERT INTO dbo.messages (id, jarvis_session_id, role, text) VALUES
          (999998, @sessionId, N'dan', N'First question'),
          (999999, @sessionId, N'jarvis', N'First reply'),
          (1000000, @sessionId, N'dan', N'Second question'),
          (1000001, @sessionId, N'jarvis', N'Second reply');
        SET IDENTITY_INSERT dbo.messages OFF;`);

    const latest = await store.getHistory({ limit: 2, sessionId: session.id });
    expect(latest.messages.map(({ id }) => id)).toEqual(['1000000', '1000001']);
    expect(latest.nextCursor).toBe('1000000');
    const earlier = await store.getHistory({ limit: 2, before: latest.nextCursor!, sessionId: session.id });
    expect(earlier.messages.map(({ id }) => id)).toEqual(['999998', '999999']);
    expect(earlier.nextCursor).toBeNull();
  });

  it('refuses blocks on the owner\'s own message, empty lists and broken blocks', async () => {
    const store = createConversationStore(pool);
    const session = await store.createSession({ channel: 'chat', language: 'en' });
    const block = finalizeChatBlock({
      version: 1, type: 'forecast', title: 'x', source: { label: 'y' }, summary: 'z',
      data: { place: 'Copenhagen', date: '2026-11-20', conditions: 'Clear', symbol: 'clear' },
    });
    await expect(store.addMessage({ sessionId: session.id, role: 'dan', text: 'hi', model: null, blocks: [block] })).rejects.toThrow('Invalid message blocks');
    await expect(store.addMessage({ sessionId: session.id, role: 'jarvis', text: 'hi', model: null, blocks: [] })).rejects.toThrow('Invalid message blocks');
    await expect(store.addMessage({ sessionId: session.id, role: 'jarvis', text: 'hi', model: null, blocks: [{ ...block, type: 'html' } as never] })).rejects.toThrow('Invalid message blocks');
  });

  it('saves the largest supported Chat replies and reads them back unchanged on another replica', async () => {
    const store = createConversationStore(pool);
    const session = await store.createSession({ channel: 'chat', language: 'en' });
    const turn = await store.addMessage({ sessionId: session.id, role: 'dan', text: 'Show everything', model: null });
    const at = '2026-12-28T10:00:00.000Z';
    const window = () => ({
      version: 1, id: randomUUID(), type: 'view', windowId: 'large', title: 'Large', summary: 'Large',
      source: { label: 'Jarvis', issuedAt: at },
      data: { view: { version: 1, renderer: 'table', title: 'Large', source: { id: 'now', status: 'complete' },
        data: { columns: ['Value'], rows: Array.from({ length: 128 }, () => ['æøå 🌱 "\\ ' + 'x'.repeat(1_990)]) } } },
    } as const);
    const blocks = Array.from({ length: 8 }, window);
    const nativeResults = blocks.map(block => ({
      version: 1, blockId: block.id, kind: 'calendar-schedule', timeZone: 'Europe/Copenhagen', complete: true,
      range: { start: at, end: '2026-12-29T10:00:00.000Z' },
      events: Array.from({ length: 50 }, (_, i) => ({
        eventId: String(i).padStart(1_024, 'e'), calendarId: 'c'.repeat(512), readOnly: true,
        title: '"'.repeat(200), location: 'ø'.repeat(200), allDay: false, start: at, end: at,
      })),
    } as const));
    const reply = { sessionId: session.id, role: 'jarvis' as const, model: null };
    const largest = await store.addMessage({ ...reply, text: 'All of it.', blocks, nativeResults, replyToTurnId: turn!.id });

    // One ordinary card within its own 64 KiB block limit already needs more than 64000 bytes as NVARCHAR.
    const card = finalizeChatBlock({
      version: 1, type: 'view', title: 'Card', source: { label: 'Jarvis' }, summary: 'Card',
      data: { view: { version: 1, renderer: 'detail', title: 'Card', source: { id: 'now', status: 'complete' },
        data: { fields: Array.from({ length: 24 }, (_, i) => ({ label: String(i), value: 'x'.repeat(1_800) })) } } },
    });
    const single = await store.addMessage({ ...reply, text: 'One card.', blocks: [card] });
    const detached = { ...window(), windowId: 'detached' };
    expect(await store.saveChatWindow!(randomUUID(), turn!.id, 'chat-window:large', detached)).toBe(true);

    const history = await createConversationStore(pool).getHistory({ sessionId: session.id, limit: 10 });
    expect(history.messages.slice(1).map(message => [message.text, message.blocks])).toEqual([
      ['All of it.', blocks], ['One card.', [card]], ['Large', [detached]],
    ]);
    expect(history.messages[1]!.nativeResults).toEqual(nativeResults);
    expect([largest!.id, single!.id]).toEqual(history.messages.slice(1, 3).map(message => message.id));
    const stored = await pool.request().input('id', sql.BigInt, BigInt(largest!.id))
      .query<{ bytes: string }>('SELECT CONVERT(varchar(20), DATALENGTH(metadata)) AS bytes FROM dbo.messages WHERE id = @id');
    expect(Number(stored.recordset[0]!.bytes)).toBeGreaterThan(5_000_000);
    await pool.request().input('session', sql.BigInt, BigInt(session.id))
      .query('DELETE dbo.messages WHERE jarvis_session_id = @session');
  });

  it('pages large saved replies by size without losing a row, a block, a file, a receipt or the live transcript mark', async () => {
    const appConfig = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
    const owner = appConfig.auth.ownerObjectId;
    const budget = 8 * 1024 * 1024;
    const store = createConversationStore(pool);
    const session = await store.createSession({ channel: 'chat', language: 'en' });
    // About 4 MiB of NVARCHAR per reply: eight tables as large as a window block may be.
    const largeBlocks = () => Array.from({ length: 8 }, () => ({
      version: 1, id: randomUUID(), type: 'view', windowId: 'large', title: 'Large', summary: 'Large',
      source: { label: 'Jarvis', issuedAt: '2026-12-28T10:00:00.000Z' },
      data: { view: { version: 1, renderer: 'table', title: 'Large', source: { id: 'now', status: 'complete' },
        data: { columns: ['Value'], rows: Array.from({ length: 128 }, () => ['x'.repeat(2_000)]) } } },
    } as const));
    const attachmentId = randomUUID();
    await pool.request().input('id', sql.VarChar(36), attachmentId).input('owner', sql.UniqueIdentifier, owner)
      .query(`INSERT dbo.conversation_attachments (id, owner_object_id, file_name, content_type, size_bytes, sha256, blob_name, status, expires_at)
        VALUES (@id, @owner, N'plan.txt', N'text/plain', 4, REPLICATE('a', 64), N'attachments/plan', N'ready', DATEADD(day, 1, SYSUTCDATETIME()))`);
    for (let exchange = 0; exchange < 6; exchange += 1) {
      const text = `Question ${exchange}`;
      const dan = await store.addMessage({ sessionId: session.id, role: 'dan', text, model: null,
        submission: { owner, id: randomUUID(), kind: 'turn', payloadHash: submissionPayloadHash(text, []) },
        ...(exchange === 1 ? { attachmentIds: [attachmentId], attachmentOwnerObjectId: owner, attachmentRetentionDays: 1 } : {}) });
      if (exchange === 3) {
        await createToolCallStore(pool).record({ messageId: dan!.id, tool: 'synthetic_check', arguments: {}, result: {}, outcome: 'ok' });
      }
      await store.addMessage({ sessionId: session.id, role: 'jarvis', text: `Answer ${exchange}`, model: 'pi', blocks: largeBlocks() });
    }

    const scope = { sessionId: session.id, submissionOwner: owner };
    const full = await store.getHistory({ ...scope, limit: 12 });
    expect([full.messages.length, full.nextCursor]).toEqual([12, null]);
    expect(full.messages[2]!.attachments.map(file => file.name)).toEqual(['plan.txt']);
    expect(full.messages[6]!.toolCalls.map(call => call.tool)).toEqual(['synthetic_check']);
    expect(full.messages.filter(message => message.submissionId)).toHaveLength(6);

    const pages = [];
    let before: string | undefined;
    do {
      const page = await store.getHistory({ ...scope, limit: 50, maxBytes: budget, ...(before === undefined ? {} : { before }) });
      expect(page.messages.length).toBeGreaterThan(0);
      expect(page.messages.reduce((bytes, message) => bytes + 2 * JSON.stringify(message.blocks ?? []).length, 0))
        .toBeLessThanOrEqual(budget);
      if (page.nextCursor !== null) expect(page.nextCursor).toBe(page.messages[0]!.id);
      pages.unshift(page.messages);
      before = page.nextCursor ?? undefined;
    } while (before !== undefined);
    expect(pages.length).toBeGreaterThan(2);
    expect(pages.flat()).toEqual(full.messages);

    // One message larger than the whole budget is still returned complete.
    const single = await store.getHistory({ ...scope, limit: 50, maxBytes: 1 });
    expect(single.messages).toEqual([full.messages.at(-1)]);
    expect(single.nextCursor).toBe(full.messages.at(-1)!.id);

    const app = buildApp(appConfig, undefined, {
      modules: [createConversationModule()], conversationStore: store,
      auth: async () => ({ objectId: owner, tenantId: appConfig.auth.tenantId, displayName: 'Owner' }),
    });
    try {
      const response = await app.inject({ method: 'GET', url: `/conversation/history?sessionId=${session.id}`,
        headers: { authorization: 'Bearer a.b.c' } });
      expect(response.statusCode).toBe(200);
      expect(response.rawPayload.length).toBeLessThan(budget);
      const body = response.json() as { messages: { id: string; blocks?: unknown }[]; nextCursor: string };
      const newest = pages.at(-1)!;
      expect(body.messages.map(message => message.id)).toEqual(newest.map(message => message.id));
      expect(body.messages.at(-1)!.blocks).toEqual(newest.at(-1)!.blocks);
      expect(body.nextCursor).toBe(newest[0]!.id);
    } finally { await app.close(); }

    const voice = await store.createSession({ channel: 'voice', language: 'en' });
    await store.addMessage({ sessionId: voice.id, role: 'dan', text: 'Book it', model: null });
    await store.addMessage({ sessionId: voice.id, role: 'jarvis', text: 'Booked.', model: 'pi',
      sourceItemId: `live-speech:unverified:${randomUUID()}` });
    expect((await store.getHistory({ sessionId: voice.id, limit: 50, maxBytes: 1 })).messages)
      .toEqual([expect.objectContaining({ provenance: 'live_transcript' })]);

    // Ordinary pages are the same with and without the limit.
    const common = await store.createSession({ channel: 'chat', language: 'en' });
    await pool.request().input('session', sql.BigInt, BigInt(common.id))
      .query(`INSERT dbo.messages (jarvis_session_id, role, text)
        SELECT TOP (60) @session, N'dan', N'Small' FROM sys.all_objects`);
    const ordinary = await store.getHistory({ sessionId: common.id, limit: 50, maxBytes: budget });
    expect(ordinary).toEqual(await store.getHistory({ sessionId: common.id, limit: 50 }));
    expect([ordinary.messages.length, ordinary.nextCursor]).toEqual([50, ordinary.messages[0]!.id]);
    const older = await store.getHistory({ sessionId: common.id, limit: 50, maxBytes: budget, before: ordinary.nextCursor! });
    expect([older.messages.length, older.nextCursor]).toEqual([10, null]);

    const ids = [session.id, voice.id, common.id].map(Number).join(', ');
    await pool.request().batch(`
      DELETE dbo.conversation_attachments WHERE id = '${attachmentId}';
      DELETE dbo.conversation_submissions WHERE session_id IN (${ids});
      DELETE t FROM dbo.tool_calls t JOIN dbo.messages m ON m.id = t.message_id WHERE m.jarvis_session_id IN (${ids});
      DELETE dbo.messages WHERE jarvis_session_id IN (${ids});`);
  });

  it('keeps 64000 bytes for all other metadata and caps a reply at 8 blocks and 8 MiB', async () => {
    const { id: sessionId } = await createConversationStore(pool).createSession({ channel: 'chat', language: 'en' });
    // Metadata of exactly `bytes` NVARCHAR bytes holding `blocks` entries, the ninth of which may be any JSON value.
    const envelope = (blocks: number, bytes: number, ninth?: unknown) => {
      const build = (padding: number) => JSON.stringify({ blocks: [...Array.from({ length: blocks }, () => ({})),
        ...(ninth === undefined ? [] : [ninth])], x: 'x'.repeat(padding) });
      return build(bytes / 2 - build(0).length);
    };
    const insert = (role: string, metadata: string) => pool.request().input('session', sql.BigInt, BigInt(sessionId))
      .input('role', sql.NVarChar(16), role).input('metadata', sql.NVarChar(sql.MAX), metadata)
      .query("INSERT dbo.messages (jarvis_session_id, role, text, metadata) VALUES (@session, @role, N'x', @metadata)");

    await insert('dan', envelope(1, 64_000));
    await insert('jarvis', envelope(0, 64_000));
    await insert('jarvis', envelope(8, 64_000, null));
    await insert('jarvis', envelope(8, 64_002));
    await insert('jarvis', envelope(1, 8_388_608));
    for (const [role, metadata] of [
      ['dan', envelope(1, 64_002)], ['jarvis', envelope(0, 64_002)], ['jarvis', envelope(9, 64_002)],
      ['jarvis', envelope(1, 8_388_610)],
      ...[5, 'x', false, null, []].map(ninth => ['jarvis', envelope(8, 64_002, ninth)] as const),
    ] as const) await expect(insert(role, metadata)).rejects.toThrow(/CK_messages_metadata/u);
    await pool.request().input('session', sql.BigInt, BigInt(sessionId))
      .query('DELETE dbo.messages WHERE jarvis_session_id = @session');
  });

  it('refuses to roll back the reply size limit while a larger reply exists and keeps the Voice window allowance', async () => {
    const name = '0175_reply_metadata_size.sql';
    const wanted = ['0001_core_tables.sql', '0040_message_visual_context.sql', '0104_voice_window_message_size.sql', name];
    const small = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
    await administrator.request().batch(`CREATE DATABASE [${small}];`);
    const connection = new sql.ConnectionPool({ ...configuration, database: small });
    try {
      await connection.connect();
      const migrations = (await readMigrations()).filter(migration => wanted.includes(migration.name));
      expect(await applyMigrations(connection, migrations.slice(0, -1))).toEqual(wanted.slice(0, -1));
      await connection.request().batch("INSERT dbo.jarvis_sessions (channel, language) VALUES (N'chat', N'en');");
      const insert = (type: string) => connection.request()
        .input('metadata', sql.NVarChar(sql.MAX), JSON.stringify({ blocks: [{ type, value: 'x'.repeat(40_000) }] }))
        .query("INSERT dbo.messages (jarvis_session_id, role, text, metadata) VALUES (1, N'jarvis', N'x', @metadata)");
      const down = await readDownMigration(name);
      // Rows saved under the earlier limits pass the new check when it is added.
      await insert('voice-window');
      await connection.request().batch(`INSERT dbo.messages (jarvis_session_id, role, text, metadata) VALUES
        (1, N'dan', N'x', N'{"visualContext":{"source":"camera"}}'), (1, N'jarvis', N'x', N'{"replyToTurnId":"1"}'),
        (1, N'jarvis', N'x', NULL);`);
      expect(await applyMigrations(connection, migrations)).toEqual([name]);

      await insert('view');
      await expect(revertMigration(connection, migrations, down)).rejects.toThrow(/Existing replies exceed the earlier message size limit/u);
      await insert('view');
      await connection.request().batch("DELETE dbo.messages WHERE JSON_VALUE(metadata, '$.blocks[0].type') = N'view'");

      expect(await revertMigration(connection, migrations, down)).toBe(name);
      await expect(insert('view')).rejects.toThrow(/CK_messages_metadata/u);
      await insert('voice-window');
      expect(await applyMigrations(connection, migrations)).toEqual([name]);
      await insert('view');
    } finally {
      await connection.close();
      await administrator.request().batch(`ALTER DATABASE [${small}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${small}];`);
    }
  });
});

describe('voice usage finalization in the conversation store', () => {
  it('does not invent minutes for abandoned sessions and retains provider-only duration', async () => {
    const store = createConversationStore(pool);
    const abandoned = await store.createSession({ channel: 'voice', language: 'en' });
    expect(await store.endSession(abandoned.id)).toBe(true);
    expect((await store.getSession(abandoned.id))?.endedAt).not.toBeNull();
    const abandonedUsage = await pool.request()
      .input('sessionId', sql.BigInt, BigInt(abandoned.id))
      .query('SELECT source, metric, quantity FROM dbo.usage WHERE jarvis_session_id = @sessionId;');
    expect(abandonedUsage.recordset).toEqual([]);

    const providerEnded = await store.createSession({ channel: 'voice', language: 'en' });
    expect(await store.endSession(providerEnded.id, {
      providerVoiceSeconds: 15,
      allowWallClockFallback: false,
    })).toBe(true);
    const providerUsage = await pool.request()
      .input('sessionId', sql.BigInt, BigInt(providerEnded.id))
      .query<{ source: string; metric: string; quantity: number }>(
        'SELECT source, metric, quantity FROM dbo.usage WHERE jarvis_session_id = @sessionId;',
      );
    expect(providerUsage.recordset).toEqual([{
      source: 'voice',
      metric: 'minutes',
      quantity: 0.25,
    }]);
  });
});

describe('one shared draft sent from Windows and iPhone, on SQL Server', () => {
  const appConfig = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net', LOG_LEVEL: 'error' });
  const owner = appConfig.auth.ownerObjectId;
  const orders = ['Windows first', 'iPhone first'] as const;
  type Order = (typeof orders)[number];
  type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
  // Each device has its own backend replica and connections; only the database is shared.
  const windowsPool = new sql.ConnectionPool({ ...configuration, database });
  const phonePool = new sql.ConnectionPool({ ...configuration, database });
  const control = new sql.ConnectionPool({ ...configuration, database });
  const windows = createConversationStore(windowsPool);
  const phone = createConversationStore(phonePool);
  const apps: ReturnType<typeof buildApp>[] = [];
  const chat = { channel: 'chat', language: 'en' } as const;
  const refusal = { name: 'ConversationDraftAlreadySentError' };

  beforeAll(async () => { await Promise.all([windowsPool, phonePool, control].map(connection => connection.connect())); });
  afterAll(async () => {
    await Promise.all(apps.map(app => app.close()));
    await Promise.all([windowsPool, phonePool, control].map(connection => connection.close()));
  });

  const settle = <T>(promise: Promise<T>): Promise<Settled<T>> =>
    promise.then(value => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
  const fulfilled = <T>(result: Settled<T>): T => {
    if (!result.ok) throw result.error;
    return result.value;
  };
  const send = (store: typeof windows, sessionId: string, text: string, revision: number, who: string) =>
    store.addMessage({ sessionId, role: 'dan', text, model: null, draft: { owner: who, revision } });
  const danMessages = async (text: string) => (await control.request().input('text', sql.NVarChar(sql.MAX), text)
    .query<{ id: string; sessionId: string }>(`SELECT CONVERT(varchar(20), id) AS id, CONVERT(varchar(20), jarvis_session_id) AS sessionId
      FROM dbo.messages WHERE role = N'dan' AND text = @text ORDER BY id`)).recordset;
  const storedDraft = async (who: string) => (await control.request().input('owner', sql.UniqueIdentifier, who)
    .query<{ text: string; revision: number; sentRevision: number | null; sentMessageId: string | null }>(
      `SELECT draft_text AS text, revision, sent_revision AS sentRevision, CONVERT(varchar(20), sent_message_id) AS sentMessageId
      FROM dbo.conversation_drafts WHERE owner_object_id = @owner`)).recordset[0];

  // Holds the owner's draft row so that both requests are inside SQL Server, queued on it in a known order, before either continues.
  async function race<A, B>(who: string, order: Order, calls: { windows: () => Promise<A>; phone: () => Promise<B> }) {
    const transaction = new sql.Transaction(control);
    await transaction.begin();
    await transaction.request().input('owner', sql.UniqueIdentifier, who)
      .query('UPDATE dbo.conversation_drafts SET revision = revision WHERE owner_object_id = @owner');
    const queued = async () => (await control.request()
      .query<{ n: number }>(`SELECT COUNT(*) AS n FROM sys.dm_exec_requests
        WHERE database_id = DB_ID() AND wait_type LIKE N'LCK[_]M[_]%' AND blocking_session_id <> 0`)).recordset[0]!.n;
    let windowsRun!: Promise<Settled<A>>;
    let phoneRun!: Promise<Settled<B>>;
    try {
      const launch = { windows: () => { windowsRun = settle(calls.windows()); }, phone: () => { phoneRun = settle(calls.phone()); } };
      const names = order === 'Windows first' ? ['windows', 'phone'] as const : ['phone', 'windows'] as const;
      for (const [index, name] of names.entries()) {
        launch[name]();
        for (let attempt = 0; await queued() < index + 1; attempt += 1) {
          if (attempt > 200) throw new Error('The request never reached the draft row lock');
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      }
    } finally { await transaction.commit(); }
    return { windows: await windowsRun, phone: await phoneRun };
  }

  it.each(orders)('keeps one message when a Windows steer and an iPhone send of the same revision overlap (%s)', async order => {
    const who = randomUUID();
    const text = `Shared draft ${randomUUID()}`;
    const [onWindows, onPhone] = await Promise.all([windows.createSession(chat), phone.createSession(chat)]);
    const { draft } = await windows.writeDraft!(who, text, 0);
    const result = await race(who, order, {
      windows: () => send(windows, onWindows.id, text, draft.revision, who),
      phone: () => send(phone, onPhone.id, text, draft.revision, who),
    });
    const [accepted, refused] = order === 'Windows first' ? [result.windows, result.phone] : [result.phone, result.windows];
    const winner = fulfilled(accepted)!;
    expect(refused).toMatchObject({ ok: false, error: {
      ...refusal, draftRevision: 1, sentRevision: 1, messageId: winner.id, sessionId: winner.sessionId,
    } });
    expect(await danMessages(text)).toEqual([{ id: winner.id, sessionId: winner.sessionId }]);
    expect(await storedDraft(who)).toEqual({ text: '', revision: 2, sentRevision: 1, sentMessageId: winner.id });
  });

  it('answers a retry on another replica with the message already accepted, and refuses it as older after a newer send', async () => {
    const who = randomUUID();
    const text = `Book the table ${randomUUID()}`;
    const [first, second] = await Promise.all([windows.createSession(chat), phone.createSession(chat)]);
    const { draft } = await windows.writeDraft!(who, text, 0);
    const accepted = (await send(windows, first.id, text, draft.revision, who))!;
    // The response never reached the client, which sends the same revision again, from the other device and session.
    await expect(send(phone, second.id, text, draft.revision, who)).rejects.toMatchObject({
      ...refusal, draftRevision: 1, sentRevision: 1, messageId: accepted.id, sessionId: first.id,
    });
    const next = await phone.writeDraft!(who, `${text}, for two`, draft.revision + 1);
    expect(next.applied).toBe(true);
    await send(phone, second.id, `${text}, for two`, next.draft.revision, who);
    const stale = await send(windows, first.id, text, draft.revision, who).catch((error: unknown) => error);
    expect(stale).toMatchObject({ ...refusal, draftRevision: 1, sentRevision: 3, messageId: undefined });
    expect(await danMessages(text)).toEqual([{ id: accepted.id, sessionId: first.id }]);
  });

  it.each(orders)('keeps the newer draft revision and never repeats the older one when different revisions overlap (%s)', async order => {
    const who = randomUUID();
    const label = randomUUID();
    const [older, newer] = [`First thought ${label}`, `Second thought ${label}`];
    const [onWindows, onPhone] = await Promise.all([windows.createSession(chat), phone.createSession(chat)]);
    const first = (await windows.writeDraft!(who, older, 0)).draft;
    const second = (await phone.writeDraft!(who, newer, first.revision)).draft;
    const result = await race(who, order, {
      windows: () => send(windows, onWindows.id, older, first.revision, who),
      phone: () => send(phone, onPhone.id, newer, second.revision, who),
    });
    const stored = fulfilled(result.phone)!;
    expect(await danMessages(newer)).toEqual([{ id: stored.id, sessionId: onPhone.id }]);
    if (order === 'Windows first') {
      expect(fulfilled(result.windows)).toBeTruthy();
      expect(await danMessages(older)).toHaveLength(1);
    } else {
      // The older text was already replaced by the newer one that was accepted first.
      expect(result.windows).toMatchObject({ ok: false, error: { ...refusal, draftRevision: 1, sentRevision: 2, messageId: undefined } });
      expect(await danMessages(older)).toEqual([]);
    }
    expect(await storedDraft(who)).toEqual({ text: '', revision: 3, sentRevision: 2, sentMessageId: stored.id });
  });

  it.each(orders)('never loses an edit silently when a send of the same revision overlaps it (%s)', async order => {
    const who = randomUUID();
    const label = randomUUID();
    const [text, edit] = [`Sent text ${label}`, `Edit from the other device ${label}`];
    const session = await windows.createSession(chat);
    const { draft } = await windows.writeDraft!(who, text, 0);
    const result = await race(who, order, {
      windows: () => send(windows, session.id, text, draft.revision, who),
      phone: () => phone.writeDraft!(who, edit, draft.revision),
    });
    const stored = fulfilled(result.windows)!;
    expect(await danMessages(text)).toHaveLength(1);
    if (order === 'Windows first') {
      // The send cleared the draft first: the edit is refused, with the current draft for the device to reload.
      expect(fulfilled(result.phone)).toEqual({ applied: false, draft: { text: '', revision: 2 } });
      expect(await storedDraft(who)).toEqual({ text: '', revision: 2, sentRevision: 1, sentMessageId: stored.id });
    } else {
      // The edit came first: the send is recorded for its own revision and the newer text stays.
      expect(fulfilled(result.phone)).toEqual({ applied: true, draft: { text: edit, revision: 2 } });
      expect(await storedDraft(who)).toEqual({ text: edit, revision: 2, sentRevision: 1, sentMessageId: stored.id });
    }
  });

  it('does not guard a send that names no saved draft revision', async () => {
    const who = randomUUID();
    const text = `No saved draft ${randomUUID()}`;
    const session = await windows.createSession(chat);
    await send(windows, session.id, text, 0, who);
    await send(phone, session.id, text, 0, who);
    expect(await danMessages(text)).toHaveLength(2);
    expect(await storedDraft(who)).toEqual({ text: '', revision: 1, sentRevision: null, sentMessageId: null });
  });

  describe('through the real Chat routes', () => {
    const headers = { authorization: 'Bearer a.b.c', 'content-type': 'application/json' };
    const answering: ConversationAgent = { stream: async function* () { yield 'Answer.'; } };
    const replica = (connection: sql.ConnectionPool, agent: ConversationAgent = answering) => {
      const app = buildApp(appConfig, undefined, {
        modules: [createConversationModule()],
        auth: async () => ({ objectId: owner, tenantId: appConfig.auth.tenantId, displayName: 'Owner' }),
        conversationStore: createConversationStore(connection), conversationAgent: agent, piAgent: agent,
      });
      apps.push(app);
      return app;
    };
    const post = (app: ReturnType<typeof replica>, sessionId: string, payload: Record<string, unknown>) => app.inject({
      method: 'POST', url: `/conversation/sessions/${sessionId}/turns`, payload, headers,
    });
    const steer = (app: ReturnType<typeof replica>, sessionId: string, payload: Record<string, unknown>, turnId: string) => app.inject({
      method: 'POST', url: `/conversation/sessions/${sessionId}/steer`, payload, headers: { ...headers, 'x-jarvis-turn-id': turnId },
    });
    const saveDraft = async (text: string) => (await windows.writeDraft!(owner, text, (await windows.readDraft!(owner)).revision)).draft;

    it.each(orders)('accepts one of a Windows steer and an iPhone send of one draft that reach different replicas (%s)', async order => {
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      let activations = 0;
      const holding: ConversationAgent = {
        stream: async function* () {
          if (activations++ === 0) { entered.resolve(); await finish.promise; }
          yield 'Answer.';
        },
      };
      const windowsApp = replica(windowsPool, holding);
      const phoneApp = replica(phonePool);
      const session = await windows.createSession(chat);
      const label = randomUUID();
      const running = post(windowsApp, session.id, { text: `First request ${label}` });
      await entered.promise;
      const [{ id: turnId }] = await danMessages(`First request ${label}`) as [{ id: string }];
      const text = `Shared draft ${label}`;
      const draft = await saveDraft(text);
      const body = { text, draftRevision: draft.revision };
      // The phone replica has no running turn, so only the database can tell that Windows already steered this revision.
      const result = await race(owner, order, {
        windows: () => steer(windowsApp, session.id, body, turnId),
        phone: () => post(phoneApp, session.id, body),
      });
      const [accepted, refused] = order === 'Windows first' ? [result.windows, result.phone] : [result.phone, result.windows];
      expect(fulfilled(accepted).statusCode).toBe(order === 'Windows first' ? 202 : 200);
      const [saved] = await danMessages(text) as [{ id: string }];
      expect(await danMessages(text)).toHaveLength(1);
      const answer = fulfilled(refused);
      expect(answer.statusCode).toBe(409);
      expect(answer.json()).toMatchObject({
        code: 'draft_already_sent', draftRevision: draft.revision, sentRevision: draft.revision, messageId: saved.id, sessionId: session.id,
      });
      expect(answer.json()).not.toHaveProperty('turnId');
      expect(await storedDraft(owner)).toEqual({ text: '', revision: draft.revision + 1, sentRevision: draft.revision, sentMessageId: saved.id });
      finish.resolve();
      expect((await running).statusCode).toBe(200);
    });

    it('answers a retry after a lost response and a restarted backend with the message already accepted', async () => {
      const session = await windows.createSession(chat);
      const text = `Book the table ${randomUUID()}`;
      const draft = await saveDraft(text);
      const body = { text, draftRevision: draft.revision };
      // The first response is read by nobody. A restarted backend remembers no turn, only the database.
      expect((await post(replica(windowsPool), session.id, body)).statusCode).toBe(200);
      const retry = await post(replica(phonePool), session.id, body);
      const [saved] = await danMessages(text) as [{ id: string }];
      expect(retry.statusCode).toBe(409);
      expect(retry.json()).toMatchObject({
        code: 'draft_already_sent', draftRevision: draft.revision, sentRevision: draft.revision, messageId: saved.id, sessionId: session.id,
      });
      expect(retry.json()).not.toHaveProperty('turnId');
      expect(await danMessages(text)).toHaveLength(1);
    });
  });

  it('adds the sent-revision guard to existing drafts and rolls back without losing draft text', async () => {
    const small = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
    await administrator.request().batch(`CREATE DATABASE [${small}];`);
    const connection = new sql.ConnectionPool({ ...configuration, database: small });
    try {
      await connection.connect();
      const wanted = ['0112_conversation_drafts.sql', '0152_conversation_draft_sent.sql'];
      const migrations = (await readMigrations()).filter(migration => wanted.includes(migration.name));
      expect(migrations.map(migration => migration.name)).toEqual(wanted);
      await applyMigrations(connection, migrations.slice(0, 1));
      const [typing, sendable] = [randomUUID(), randomUUID()];
      for (const [who, revision, text] of [[typing, 2, 'typed before the upgrade'], [sendable, 4, 'sent after the upgrade']] as const) {
        await connection.request().input('owner', sql.UniqueIdentifier, who).input('revision', sql.Int, revision).input('text', sql.NVarChar(sql.MAX), text)
          .query('INSERT dbo.conversation_drafts (owner_object_id, revision, draft_text) VALUES (@owner, @revision, @text)');
      }
      const row = async (who: string) => (await connection.request().input('owner', sql.UniqueIdentifier, who)
        .query<{ text: string; revision: number; sentRevision: number | null; sentMessageId: string | null }>(
          `SELECT draft_text AS text, revision, sent_revision AS sentRevision, CONVERT(varchar(20), sent_message_id) AS sentMessageId
          FROM dbo.conversation_drafts WHERE owner_object_id = @owner`)).recordset[0];
      const guardColumns = async () => (await connection.request().query<{ name: string }>(
        `SELECT name FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.conversation_drafts')
          AND name IN (N'sent_revision', N'sent_message_id') ORDER BY name`)).recordset.map(column => column.name);

      expect(await applyMigrations(connection, migrations)).toEqual([wanted[1]]);
      expect(await guardColumns()).toEqual(['sent_message_id', 'sent_revision']);
      // Existing drafts keep their text and revision and refuse nothing.
      expect(await row(typing)).toEqual({ text: 'typed before the upgrade', revision: 2, sentRevision: null, sentMessageId: null });
      // consumeDraft also reads the 0156 columns, so this schema step records the send the way 0152 did.
      await connection.request().input('owner', sql.UniqueIdentifier, sendable)
        .query("UPDATE dbo.conversation_drafts SET draft_text = N'', sent_revision = revision, sent_message_id = 41, revision = revision + 1 WHERE owner_object_id = @owner");
      expect(await row(sendable)).toEqual({ text: '', revision: 5, sentRevision: 4, sentMessageId: '41' });

      const down = await readDownMigration(wanted[1]!);
      // A sent marker is the evidence that the draft was already accepted: the rollback refuses and leaves it, the columns and the ledger as they were.
      await expect(revertMigration(connection, migrations, down)).rejects.toThrow(/Sent draft markers exist/u);
      expect(await guardColumns()).toEqual(['sent_message_id', 'sent_revision']);
      expect(await row(sendable)).toEqual({ text: '', revision: 5, sentRevision: 4, sentMessageId: '41' });
      await connection.request().query('UPDATE dbo.conversation_drafts SET sent_revision = NULL, sent_message_id = NULL');
      expect(await revertMigration(connection, migrations, down)).toBe(wanted[1]);
      expect(await guardColumns()).toEqual([]);
      const kept = await connection.request().input('owner', sql.UniqueIdentifier, typing)
        .query('SELECT draft_text AS text, revision FROM dbo.conversation_drafts WHERE owner_object_id = @owner');
      expect(kept.recordset).toEqual([{ text: 'typed before the upgrade', revision: 2 }]);
      expect(await applyMigrations(connection, migrations)).toEqual([wanted[1]]);
      expect(await row(typing)).toEqual({ text: 'typed before the upgrade', revision: 2, sentRevision: null, sentMessageId: null });
    } finally {
      await connection.close();
      await administrator.request().batch(`ALTER DATABASE [${small}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${small}];`);
    }
  });
});

describe('one Send, Steer or typed Voice press, named by its client ID, on SQL Server', () => {
  const appConfig = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net', LOG_LEVEL: 'error' });
  const owner = appConfig.auth.ownerObjectId;
  const orders = ['Windows first', 'iPhone first'] as const;
  type Order = (typeof orders)[number];
  const chat = { channel: 'chat', language: 'en' } as const;
  const headers = { authorization: 'Bearer a.b.c', 'content-type': 'application/json' };
  // Each device has its own backend replica and connections; only the database is shared.
  const windowsPool = new sql.ConnectionPool({ ...configuration, database });
  const phonePool = new sql.ConnectionPool({ ...configuration, database });
  const control = new sql.ConnectionPool({ ...configuration, database });
  const windows = createConversationStore(windowsPool);
  const phone = createConversationStore(phonePool);
  const apps: ReturnType<typeof buildApp>[] = [];
  const releases: Array<() => void> = [];

  beforeAll(async () => { await Promise.all([windowsPool, phonePool, control].map(connection => connection.connect())); });
  afterAll(async () => {
    for (const release of releases) release();
    await Promise.all(apps.map(app => app.close()));
    await Promise.all([windowsPool, phonePool, control].map(connection => connection.close()));
  });

  // The first activation of a held agent waits, so a root turn stays running; follow-up rounds and other turns answer at once.
  const agentFor = (hold: boolean) => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const calls: Array<{ text: string; steering: boolean }> = [];
    const agent: ConversationAgent = {
      stream: async function* (input) {
        calls.push({ text: input.text, steering: input.steering === true });
        if (hold && calls.length === 1) { entered.resolve(); await finish.promise; }
        yield 'Answer.';
      },
    };
    releases.push(finish.resolve);
    return { agent, calls, entered: entered.promise, finish: () => finish.resolve(), roots: () => calls.filter(call => !call.steering).map(call => call.text) };
  };
  const replica = (connection: sql.ConnectionPool, agent: ConversationAgent, who = owner) => {
    const app = buildApp(appConfig, undefined, {
      modules: [createConversationModule()],
      auth: async () => ({ objectId: who, tenantId: appConfig.auth.tenantId, displayName: 'Owner' }),
      conversationStore: createConversationStore(connection), conversationAgent: agent, piAgent: agent,
    });
    apps.push(app);
    return app;
  };
  type Replica = ReturnType<typeof replica>;
  type DanRow = { id: string; sessionId: string };
  const post = (app: Replica, sessionId: string, payload: Record<string, unknown>) => app.inject({
    method: 'POST', url: `/conversation/sessions/${sessionId}/turns`, payload, headers,
  });
  const steer = (app: Replica, sessionId: string, payload: Record<string, unknown>, turnId?: string) => app.inject({
    method: 'POST', url: `/conversation/sessions/${sessionId}/steer`, payload, headers: turnId ? { ...headers, 'x-jarvis-turn-id': turnId } : headers,
  });
  // The wire identity both clients read from History: the channel and conversation of the message, and what the receipt says about its press.
  const proof = async (app: Replica, sessionId: string) => ((await app.inject({ method: 'GET', url: `/conversation/history?sessionId=${sessionId}`, headers }))
    .json<{ messages: Array<Record<string, unknown>> }>().messages)
    .filter(message => message.role === 'dan')
    .map(({ channel, sessionId: inSession, text, submissionId, submissionKind, sourceTurnId }) => ({ channel, sessionId: inSession, text, submissionId, submissionKind, sourceTurnId }));
  const danMessages = async (text: string) => [...(await control.request().input('text', sql.NVarChar(sql.MAX), text)
    .query<{ id: string; sessionId: string }>(`SELECT CONVERT(varchar(20), id) AS id, CONVERT(varchar(20), jarvis_session_id) AS sessionId
      FROM dbo.messages WHERE role = N'dan' AND text = @text ORDER BY id`)).recordset];
  const receipts = async (id: string) => (await control.request().input('id', sql.UniqueIdentifier, id)
    .query<{ kind: string; sessionId: string; messageId: string; turnId: string }>(
      `SELECT kind, CONVERT(varchar(20), session_id) AS sessionId, CONVERT(varchar(20), message_id) AS messageId,
        CONVERT(varchar(20), turn_message_id) AS turnId FROM dbo.conversation_submissions WHERE submission_id = @id ORDER BY created_at`)).recordset;
  const saveDraft = async (text: string) => (await windows.writeDraft!(owner, text, (await windows.readDraft!(owner)).revision)).draft;
  const voice = { channel: 'voice', language: 'en' } as const;
  const press = (sessionId: string, text: string, over: Partial<VoicePress> = {}): VoicePress => ({ owner, id: randomUUID(), sessionId, text, ...over });
  const storeRoot = async (sessionId: string, text: string) => {
    const root = press(sessionId, text);
    const saved = await saveVoicePress(windows, root);
    if (saved.status !== 'stored') throw new Error(`The press was not stored: ${saved.status}`);
    return { press: root, messageId: saved.message.id };
  };
  const idOf = (result: unknown) => (result as { message: { id: string } }).message.id;
  const mark = (store: typeof windows, sessionId: string, requestMessageId: string, who = owner) =>
    markVoicePressUndispatched(store, { owner: who, sessionId, requestMessageId });
  const markedAt = async (messageId: string) => (await control.request().input('messageId', sql.BigInt, BigInt(messageId))
    .query<{ at: Date | null }>('SELECT undispatched_at AS at FROM dbo.conversation_submissions WHERE message_id = @messageId')).recordset.map(row => row.at);
  // What History says of each Dan message's dispatch; a missing field is told apart from a present one.
  const dispatchOf = async (app: Replica, sessionId: string) => Object.fromEntries(((await app.inject({ method: 'GET', url: `/conversation/history?sessionId=${sessionId}`, headers }))
    .json<{ messages: Array<Record<string, unknown>> }>().messages)
    .filter(message => message.role === 'dan')
    .map(message => [message.id as string, 'submissionDispatch' in message ? message.submissionDispatch : 'absent']));
  // The owner's receipt lock, taken the way the store takes it and kept by another connection, so a store waits its own 5 seconds and gives up.
  const holdOwnerLock = async (who: string) => {
    const holder = new sql.Transaction(control);
    await holder.begin();
    let held = true;
    const release = async () => { if (held) { held = false; await holder.rollback(); } };
    try {
      const granted = await holder.request().input('owner', sql.UniqueIdentifier, who).query<{ granted: number }>(`DECLARE @lockResult int;
        DECLARE @resource nvarchar(255) = CONCAT(N'jarvis.conversation-receipts:', LOWER(CONVERT(nvarchar(36), @owner)));
        EXEC @lockResult = sys.sp_getapplock @Resource=@resource, @LockMode='Exclusive', @LockOwner='Transaction', @LockTimeout=0;
        SELECT @lockResult AS granted;`);
      if (granted.recordset[0]!.granted < 0) throw new Error('The owner receipt lock was not granted');
    } catch (error) { await release(); throw error; }
    return release;
  };
  const typedAnswers = async (sessionId: string, messageId: string) => (await control.request()
    .input('sessionId', sql.BigInt, BigInt(sessionId)).input('key', sql.NVarChar(128), `typed-answer:${messageId}`)
    .query<{ id: string; text: string }>(`SELECT CONVERT(varchar(20), id) AS id, text FROM dbo.messages
      WHERE jarvis_session_id = @sessionId AND source_item_id = @key AND role = N'jarvis' ORDER BY id`)).recordset;
  // What a conversation holds in SQL: a press that was only saved again must leave all three exactly as they were.
  const counts = async (sessionId: string) => (await control.request().input('sessionId', sql.BigInt, BigInt(sessionId))
    .query<{ dan: number; jarvis: number; receipts: number }>(`SELECT
        (SELECT COUNT(*) FROM dbo.messages WHERE jarvis_session_id = @sessionId AND role = N'dan') AS dan,
        (SELECT COUNT(*) FROM dbo.messages WHERE jarvis_session_id = @sessionId AND role = N'jarvis') AS jarvis,
        (SELECT COUNT(*) FROM dbo.conversation_submissions WHERE session_id = @sessionId) AS receipts`)).recordset[0]!;
  const startRoot = async (app: Replica, held: ReturnType<typeof agentFor>, sessionId: string, text: string) => {
    const running = post(app, sessionId, { text, submissionId: randomUUID() });
    await held.entered;
    const [root] = await danMessages(text) as [DanRow, ...DanRow[]];
    return { running, rootId: root.id };
  };

  // Holds a key range of the receipts so that both requests are inside SQL Server, queued on it in a known order, before either continues.
  const raceOnReceipt = <A, B>(id: string, order: Order, calls: { windows: () => Promise<A>; phone: () => Promise<B> }) =>
    raceBehind(transaction => transaction.request().input('owner', sql.UniqueIdentifier, owner).input('id', sql.UniqueIdentifier, id)
      .query(`SELECT 1 AS held FROM dbo.conversation_submissions WITH (UPDLOCK, HOLDLOCK) WHERE owner_object_id = @owner AND submission_id = @id`), order, calls);
  // The same hold on the receipt of a stored message, the lock a typed answer and a joined correction both take on the press they name.
  // It reads every column, as the store does: a covering read would lock the message index while the store's plan locks the receipts themselves.
  const raceOnPress = <A, B>(messageId: string, order: Order, calls: { windows: () => Promise<A>; phone: () => Promise<B> }) =>
    raceBehind(transaction => transaction.request().input('owner', sql.UniqueIdentifier, owner).input('messageId', sql.BigInt, BigInt(messageId))
      .query(`SELECT * FROM dbo.conversation_submissions WITH (UPDLOCK, HOLDLOCK) WHERE owner_object_id = @owner AND message_id = @messageId`), order, calls);

  async function raceBehind<A, B>(
    hold: (transaction: sql.Transaction) => Promise<unknown>,
    order: Order,
    calls: { windows: () => Promise<A>; phone: () => Promise<B> },
  ) {
    const transaction = new sql.Transaction(control);
    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
    const holder = (await transaction.request().query<{ spid: number }>('SELECT @@SPID AS spid')).recordset[0]!.spid;
    await hold(transaction);
    // Counts the requests waiting on the held range, directly or behind another request that waits on it.
    const queued = async () => (await control.request().input('holder', sql.Int, holder)
      .query<{ n: number }>(`WITH waiting AS (
          SELECT session_id FROM sys.dm_exec_requests WHERE blocking_session_id = @holder
          UNION ALL
          SELECT r.session_id FROM sys.dm_exec_requests r JOIN waiting w ON r.blocking_session_id = w.session_id
        ) SELECT COUNT(DISTINCT session_id) AS n FROM waiting`)).recordset[0]!.n;
    let windowsRun!: Promise<A>;
    let phoneRun!: Promise<B>;
    try {
      const launch = { windows: () => { windowsRun = calls.windows(); }, phone: () => { phoneRun = calls.phone(); } };
      const names = order === 'Windows first' ? ['windows', 'phone'] as const : ['phone', 'windows'] as const;
      for (const [index, name] of names.entries()) {
        launch[name]();
        for (let attempt = 0; await queued() < index + 1; attempt += 1) {
          if (attempt > 200) throw new Error('The request never reached the receipt key lock');
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      }
    } finally { await transaction.commit(); }
    return { windows: await windowsRun, phone: await phoneRun };
  }

  it('answers a Steer whose 202 was lost, retried as a Send on another replica, and proves it again after the root finished', async () => {
    const [held, idle] = [agentFor(true), agentFor(false)];
    const [windowsApp, phoneApp] = [replica(windowsPool, held.agent), replica(phonePool, idle.agent)];
    const session = await windows.createSession(chat);
    const label = randomUUID();
    const { running, rootId } = await startRoot(windowsApp, held, session.id, `Morning plan ${label}`);
    const [id, text] = [randomUUID(), `Add oat milk ${label}`];

    const accepted = await steer(windowsApp, session.id, { text, submissionId: id }, rootId);
    expect(accepted.statusCode).toBe(202);
    const [steered] = await danMessages(text) as [DanRow, ...DanRow[]];
    expect(accepted.json()).toMatchObject({ id: steered.id, sourceTurnId: rootId, submissionId: id });
    // The client never read that 202 and sends the same press again, as a Send, from the other device.
    const retry = await post(phoneApp, session.id, { text, submissionId: id.toUpperCase() });
    expect(retry.statusCode).toBe(409);
    expect(retry.json()).toEqual({
      error: 'This message was already received. Nothing new was sent.', code: 'submission_received', submissionId: id.toUpperCase(),
      kind: 'steer', sessionId: session.id, messageId: steered.id, sourceTurnId: rootId,
    });
    expect(await danMessages(text)).toEqual([{ id: steered.id, sessionId: session.id }]);
    expect(await receipts(id)).toEqual([{ kind: 'steer', sessionId: session.id, messageId: steered.id, turnId: rootId }]);
    expect(idle.calls).toEqual([]);
    // The replica that runs the root also names the turn the message belongs to, because that turn can still be attached to.
    expect((await steer(windowsApp, session.id, { text, submissionId: id }, rootId)).json()).toMatchObject({ code: 'submission_received', turnId: rootId });

    held.finish();
    expect((await running).statusCode).toBe(200);
    // The root has completed and its first replica may be gone: the owner's history on the other replica still proves the press.
    const after = { channel: 'chat', sessionId: session.id, text, submissionId: id, submissionKind: 'steer', sourceTurnId: rootId };
    expect(await proof(phoneApp, session.id)).toEqual([
      { channel: 'chat', sessionId: session.id, text: `Morning plan ${label}`, submissionId: expect.any(String), submissionKind: 'turn', sourceTurnId: rootId }, after,
    ]);
    const late = await post(phoneApp, session.id, { text, submissionId: id });
    expect(late.json()).toMatchObject({ code: 'submission_received', kind: 'steer', messageId: steered.id, sourceTurnId: rootId });
    expect(await danMessages(text)).toHaveLength(1);
    expect(idle.calls).toEqual([]);
    expect(held.roots()).toEqual([`Morning plan ${label}`]);
  });

  it('stores nothing and burns no ID when a Steer or a draft Send is refused', async () => {
    const [held, idle] = [agentFor(true), agentFor(false)];
    const [windowsApp, phoneApp] = [replica(windowsPool, held.agent), replica(phonePool, idle.agent)];
    const session = await windows.createSession(chat);
    const label = randomUUID();
    const [id, text] = [randomUUID(), `Add oat milk ${label}`];
    // Nothing is running on this replica.
    const none = await steer(phoneApp, session.id, { text, submissionId: id });
    expect(none.json()).toMatchObject({ code: 'no_active_turn' });
    expect([await danMessages(text), await receipts(id)]).toEqual([[], []]);

    const { running, rootId } = await startRoot(windowsApp, held, session.id, `Morning plan ${label}`);
    const wrong = await steer(windowsApp, session.id, { text, submissionId: id }, `${BigInt(rootId) + 1n}`);
    expect(wrong.json()).toMatchObject({ code: 'turn_mismatch', turnId: rootId });
    expect([await danMessages(text), await receipts(id)]).toEqual([[], []]);
    // The same press, aimed at the right turn, is still the first time that ID is used.
    expect((await steer(windowsApp, session.id, { text, submissionId: id }, rootId)).statusCode).toBe(202);
    expect(await receipts(id)).toEqual([expect.objectContaining({ kind: 'steer', turnId: rootId })]);
    held.finish();
    await running;

    const booking = `Book the table ${label}`;
    const draft = await saveDraft(booking);
    const [first, second] = [randomUUID(), randomUUID()];
    expect((await post(windowsApp, session.id, { text: booking, draftRevision: draft.revision, submissionId: first })).statusCode).toBe(200);
    // The same draft revision is already sent. The refusal rolls the whole write back, receipt included.
    const refused = await post(phoneApp, session.id, { text: booking, draftRevision: draft.revision, submissionId: second });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'draft_already_sent', sentRevision: draft.revision });
    expect([await danMessages(booking), await receipts(second)]).toEqual([[expect.anything()], []]);
    const next = `${booking}, for two`;
    expect((await post(phoneApp, session.id, { text: next, draftRevision: (await saveDraft(next)).revision, submissionId: second })).statusCode).toBe(200);
    expect(await receipts(second)).toEqual([expect.objectContaining({ kind: 'turn' })]);
    expect(idle.roots()).toEqual([next]);
  });

  it.each(orders)('stores one message when a Steer and a Send with one ID reach different replicas together (%s)', async order => {
    const [held, idle] = [agentFor(true), agentFor(false)];
    const [windowsApp, phoneApp] = [replica(windowsPool, held.agent), replica(phonePool, idle.agent)];
    const session = await windows.createSession(chat);
    const label = randomUUID();
    const { running, rootId } = await startRoot(windowsApp, held, session.id, `Morning plan ${label}`);
    const [id, text] = [randomUUID(), `Add oat milk ${label}`];
    const result = await raceOnReceipt(id, order, {
      windows: () => steer(windowsApp, session.id, { text, submissionId: id }, rootId),
      phone: () => post(phoneApp, session.id, { text, submissionId: id }),
    });
    const kind = result.windows.statusCode === 202 ? 'steer' : 'turn';
    const [accepted, refused] = kind === 'steer' ? [result.windows, result.phone] : [result.phone, result.windows];
    expect([accepted.statusCode, refused.statusCode]).toEqual([kind === 'steer' ? 202 : 200, 409]);
    const [stored, ...extra] = await danMessages(text) as [DanRow, ...DanRow[]];
    expect(extra).toEqual([]);
    expect(refused.json()).toMatchObject({
      code: 'submission_received', kind, messageId: stored.id, sessionId: session.id, sourceTurnId: kind === 'steer' ? rootId : stored.id,
    });
    expect(await receipts(id)).toEqual([{ kind, sessionId: session.id, messageId: stored.id, turnId: kind === 'steer' ? rootId : stored.id }]);
    // Only the press that was accepted started work: the Send that lost never reached the agent.
    expect(idle.roots()).toEqual(kind === 'turn' ? [text] : []);
    held.finish();
    expect((await running).statusCode).toBe(200);
    expect(await danMessages(text)).toHaveLength(1);
    expect(held.roots()).toEqual([`Morning plan ${label}`]);
  });

  it.each(orders)('refuses the second of two Sends that reuse one ID with different words, whichever replica is first (%s)', async order => {
    const [windowsAgent, phoneAgent] = [agentFor(false), agentFor(false)];
    const [windowsApp, phoneApp] = [replica(windowsPool, windowsAgent.agent), replica(phonePool, phoneAgent.agent)];
    const [onWindows, onPhone] = await Promise.all([windows.createSession(chat), phone.createSession(chat)]);
    const label = randomUUID();
    const [id, fromWindows, fromPhone] = [randomUUID(), `Windows words ${label}`, `iPhone words ${label}`];
    const result = await raceOnReceipt(id, order, {
      windows: () => post(windowsApp, onWindows.id, { text: fromWindows, submissionId: id }),
      phone: () => post(phoneApp, onPhone.id, { text: fromPhone, submissionId: id }),
    });
    const winner = (order === 'Windows first' ? 'windows' : 'phone') as 'windows' | 'phone';
    const loser = winner === 'windows' ? 'phone' : 'windows';
    expect([result[winner].statusCode, result[loser].statusCode]).toEqual([200, 409]);
    expect(result[loser].json()).toEqual({
      error: 'This submission ID was already used for different words. Nothing new was sent.', code: 'submission_conflict', submissionId: id,
    });
    const [kept, dropped] = winner === 'windows' ? [fromWindows, fromPhone] : [fromPhone, fromWindows];
    expect([(await danMessages(kept)).length, (await danMessages(dropped)).length]).toEqual([1, 0]);
    expect(await receipts(id)).toHaveLength(1);
    expect([windowsAgent.roots(), phoneAgent.roots()]).toEqual(winner === 'windows' ? [[fromWindows], []] : [[], [fromPhone]]);
  });

  it.each(orders)('lets the first of two stores claim an ID held for both and tells the second it was received, never a database error (%s)', async order => {
    const session = await windows.createSession(chat);
    const [id, text] = [randomUUID(), `Added once ${randomUUID()}`];
    const press = (store: typeof windows) => store.addMessage({
      sessionId: session.id, role: 'dan', text, model: null, submission: { owner, id, kind: 'turn', payloadHash: submissionPayloadHash(text) },
    }).then(message => message, (error: unknown) => error);
    const result = await raceOnReceipt(id, order, { windows: () => press(windows), phone: () => press(phone) });
    const [first, second] = order === 'Windows first' ? [result.windows, result.phone] : [result.phone, result.windows];
    expect(first).toMatchObject({ role: 'dan', text });
    expect(second).toBeInstanceOf(ConversationSubmissionReceivedError);
    expect((second as ConversationSubmissionReceivedError).receipt).toMatchObject({
      kind: 'turn', sessionId: session.id, messageId: (first as { id: string }).id,
    });
    expect(await danMessages(text)).toEqual([{ id: (first as { id: string }).id, sessionId: session.id }]);
    expect(await receipts(id)).toHaveLength(1);
  });

  it('keeps receipts and the history proof to the owner, and an ID to the owner that minted it', async () => {
    const [windowsAgent, phoneAgent] = [agentFor(false), agentFor(false)];
    const ownerApp = replica(windowsPool, windowsAgent.agent);
    const strangerApp = replica(phonePool, phoneAgent.agent, randomUUID());
    const session = await windows.createSession(chat);
    const label = randomUUID();
    const [id, text] = [randomUUID(), `Add oat milk ${label}`];
    expect((await post(ownerApp, session.id, { text, submissionId: id })).statusCode).toBe(200);
    const [stored] = await danMessages(text) as [DanRow, ...DanRow[]];
    const mine = { channel: 'chat', sessionId: session.id, text, submissionId: id, submissionKind: 'turn', sourceTurnId: stored.id };
    expect(await proof(strangerApp, session.id)).toEqual([{ channel: 'chat', sessionId: session.id, text, submissionId: undefined, submissionKind: undefined, sourceTurnId: undefined }]);
    expect(await proof(replica(phonePool, phoneAgent.agent), session.id)).toEqual([mine]);

    // Another principal's request with the same ID is not the owner's press: it opens no receipt and is not refused by the owner's.
    const theirs = `Their own words ${label}`;
    const answer = await post(strangerApp, session.id, { text: theirs, submissionId: id });
    expect(answer.statusCode).toBe(200);
    expect(answer.body.toLowerCase()).not.toContain(id);
    expect(await receipts(id)).toEqual([{ kind: 'turn', sessionId: session.id, messageId: stored.id, turnId: stored.id }]);

    // The key is the owner and the ID: another owner's receipt with the same ID neither collides with this one nor reads as it.
    const otherOwner = randomUUID();
    const hash = submissionPayloadHash('words');
    await phone.addMessage({ sessionId: session.id, role: 'dan', text: `Other owner ${label}`, model: null,
      submission: { owner: otherOwner, id, kind: 'steer', payloadHash: hash, turnId: stored.id } });
    expect(await phone.readSubmission!(otherOwner, id)).toMatchObject({ kind: 'steer', payloadHash: hash, turnId: stored.id });
    expect(await windows.readSubmission!(owner, id)).toMatchObject({ kind: 'turn', messageId: stored.id });
    expect(await receipts(id)).toHaveLength(2);
    expect(await proof(replica(phonePool, phoneAgent.agent), session.id)).toEqual([mine, expect.objectContaining({ submissionId: undefined }), expect.objectContaining({ submissionId: undefined })]);
  });

  it('stores a typed Voice press once for the owner, finds it from another replica, and stores nothing new when it is saved again', async () => {
    const idle = agentFor(false);
    const session = await windows.createSession(voice);
    const label = randomUUID();
    const first = press(session.id, `Add oat milk ${label}`, {
      context: voicePressContext({ windowsOrigin: { sessionId: randomUUID(), surface: 'browser', tabId: `web-${randomUUID()}` } }),
    });
    expect(await readVoicePress(phone, first)).toEqual({ status: 'fresh' });
    const stored = await saveVoicePress(windows, first);
    expect(stored).toMatchObject({ status: 'stored', message: { role: 'dan', text: first.text } });
    const messageId = idOf(stored);
    const saved = { messageId, sessionId: session.id, turnId: messageId };
    expect(await receipts(first.id)).toEqual([{ kind: 'voice', ...saved }]);
    expect(await readVoicePress(phone, first)).toEqual({ status: 'saved', saved });

    // A saved press is a record that the words were stored, not that anything ran: nothing is stored, answered or dispatched again.
    const before = await counts(session.id);
    expect(before).toEqual({ dan: 1, jarvis: 0, receipts: 1 });
    for (const retry of [{ ...first, id: first.id.toUpperCase(), owner: owner.toUpperCase(), sourceItemId: 'input_b' }, { ...first, context: first.context }]) {
      expect(await saveVoicePress(phone, retry)).toEqual({ status: 'saved', saved });
    }
    expect(await counts(session.id)).toEqual(before);

    // The Chat history of either device proves the press as a Voice press that belongs to its own turn, and Chat never replays it.
    const phoneApp = replica(phonePool, idle.agent);
    expect(await proof(phoneApp, session.id)).toEqual([{ channel: 'voice', sessionId: session.id, text: first.text, submissionId: first.id, submissionKind: 'voice', sourceTurnId: messageId }]);
    const chatSend = await post(phoneApp, (await phone.createSession(chat)).id, { text: first.text, submissionId: first.id });
    expect(chatSend.statusCode).toBe(409);
    expect(chatSend.json()).toMatchObject({ code: 'submission_conflict', submissionId: first.id });
    expect([await counts(session.id), idle.calls]).toEqual([before, []]);

    // Other words, another context, another conversation and another owner each conflict or open their own press, never a replay.
    const other = await windows.createSession(voice);
    expect(await saveVoicePress(phone, { ...first, text: `${first.text}, please` })).toEqual({ status: 'conflict', reason: 'payload' });
    expect(await saveVoicePress(phone, { ...first, context: undefined })).toEqual({ status: 'conflict', reason: 'payload' });
    expect(await saveVoicePress(phone, { ...first, sessionId: other.id })).toEqual({ status: 'conflict', reason: 'conversation' });
    expect(await saveVoicePress(phone, { ...first, owner: randomUUID() })).toMatchObject({ status: 'stored' });
    expect(await counts(session.id)).toEqual({ ...before, dan: 2, receipts: 2 });
    expect(await counts(other.id)).toEqual({ dan: 0, jarvis: 0, receipts: 0 });
  });

  it.each(orders)('stores one answer to a typed Voice press when both replicas answer it together, and none for what is not a press (%s)', async order => {
    const session = await windows.createSession(voice);
    const { messageId: request } = await storeRoot(session.id, `Add bread ${randomUUID()}`);
    const answer = (text: string) => ({ owner, sessionId: session.id, requestMessageId: request, text, model: 'm' });
    const result = await raceOnPress(request, order, {
      windows: () => saveTypedAnswer(windows, answer('Bread added.')),
      phone: () => saveTypedAnswer(phone, answer('I added bread.')),
    });
    const [first, second] = order === 'Windows first' ? [result.windows, result.phone] : [result.phone, result.windows];
    expect(first).toMatchObject({ status: 'stored' });
    const answered = { id: idOf(first), text: (first as { message: { text: string } }).message.text };
    expect(second).toMatchObject({ status: 'existing', message: answered });
    expect(await typedAnswers(session.id, request)).toEqual([answered]);

    const other = await windows.createSession(voice);
    const chatTurn = await windows.addMessage({ sessionId: session.id, role: 'dan', text: `A Chat Send ${randomUUID()}`, model: null,
      submission: { owner, id: randomUUID(), kind: 'turn', payloadHash: submissionPayloadHash('chat') } });
    for (const foreign of [{ owner: randomUUID() }, { sessionId: other.id }, { requestMessageId: idOf(first) }, { requestMessageId: chatTurn!.id }]) {
      expect(await saveTypedAnswer(phone, { ...answer('Again.'), ...foreign })).toEqual({ status: 'unavailable', reason: 'no_press' });
    }
    expect(await saveTypedAnswer(windows, answer('Once more.'))).toMatchObject({ status: 'existing', message: { id: idOf(first) } });
    expect([(await typedAnswers(session.id, request)).length, (await counts(other.id)).jarvis]).toEqual([1, 0]);
  });

  it.each(orders)('stores one message when two replicas save one typed Voice press together, and the other is told it was saved (%s)', async order => {
    const session = await windows.createSession(voice);
    const first = press(session.id, `Add oat milk ${randomUUID()}`);
    const result = await raceOnReceipt(first.id, order, {
      windows: () => saveVoicePress(windows, first),
      phone: () => saveVoicePress(phone, { ...first, sourceItemId: 'input_after_reconnect' }),
    });
    const [winner, loser] = order === 'Windows first' ? [result.windows, result.phone] : [result.phone, result.windows];
    expect(winner).toMatchObject({ status: 'stored' });
    expect(loser).toEqual({ status: 'saved', saved: { messageId: idOf(winner), sessionId: session.id, turnId: idOf(winner) } });
    expect(await danMessages(first.text)).toEqual([{ id: idOf(winner), sessionId: session.id }]);
    expect(await receipts(first.id)).toEqual([{ kind: 'voice', sessionId: session.id, messageId: idOf(winner), turnId: idOf(winner) }]);
    expect(await counts(session.id)).toEqual({ dan: 1, jarvis: 0, receipts: 1 });
  });

  it.each(orders)('keeps the press a correction first joined when its ID reaches two replicas naming different presses (%s)', async order => {
    const session = await windows.createSession(voice);
    const label = randomUUID();
    const [a, b] = [await storeRoot(session.id, `Add oat milk ${label}`), await storeRoot(session.id, `Add bread ${label}`)];
    const correction = press(session.id, `Actually soy milk ${label}`);
    const result = await raceOnReceipt(correction.id, order, {
      windows: () => saveVoicePress(windows, { ...correction, joins: a.messageId }),
      phone: () => saveVoicePress(phone, { ...correction, joins: b.messageId }),
    });
    const [winner, loser, joined, other] = order === 'Windows first'
      ? [result.windows, result.phone, a.messageId, b.messageId] : [result.phone, result.windows, b.messageId, a.messageId];
    expect(winner).toMatchObject({ status: 'stored' });
    expect(loser).toEqual({ status: 'conflict', reason: 'target' });
    const saved = { messageId: idOf(winner), sessionId: session.id, turnId: joined };
    expect(await receipts(correction.id)).toEqual([{ kind: 'voice', ...saved }]);
    expect(await danMessages(correction.text)).toEqual([{ id: idOf(winner), sessionId: session.id }]);

    // A reconnect that lost its target is answered with the press it really joined; one that names the other press is still refused.
    expect(await saveVoicePress(windows, correction)).toEqual({ status: 'saved', saved });
    expect(await saveVoicePress(phone, { ...correction, joins: joined })).toEqual({ status: 'saved', saved });
    expect(await saveVoicePress(phone, { ...correction, joins: other })).toEqual({ status: 'conflict', reason: 'target' });
    // Naming the correction's own message is another target too, and none of it stores anything.
    expect(await saveVoicePress(phone, { ...correction, joins: idOf(winner) })).toEqual({ status: 'conflict', reason: 'target' });
    expect(await counts(session.id)).toEqual({ dan: 3, jarvis: 0, receipts: 3 });
  });

  it.each(orders)('joins a correction to a press or refuses it as answered, whichever of the correction and the answer reaches SQL first (%s)', async order => {
    const session = await windows.createSession(voice);
    const label = randomUUID();
    const { messageId: root } = await storeRoot(session.id, `Add oat milk ${label}`);
    const correction = press(session.id, `Actually soy milk ${label}`, { joins: root });
    const answer = { owner, sessionId: session.id, requestMessageId: root, text: 'Soy milk added.', model: 'm' };
    const result = await raceOnPress(root, order, {
      windows: () => saveVoicePress(windows, correction),
      phone: () => saveTypedAnswer(phone, answer),
    });
    // The root has one answer either way.
    expect(result.phone).toMatchObject({ status: 'stored' });
    expect(await typedAnswers(session.id, root)).toEqual([{ id: idOf(result.phone), text: answer.text }]);

    if (order === 'Windows first') {
      expect(result.windows).toMatchObject({ status: 'stored' });
      expect(await receipts(correction.id)).toEqual([{ kind: 'voice', sessionId: session.id, messageId: idOf(result.windows), turnId: root }]);
      // A joined correction is answered with its press, never with an answer of its own.
      expect(await saveTypedAnswer(phone, { ...answer, requestMessageId: idOf(result.windows) })).toEqual({ status: 'unavailable', reason: 'joined' });
      expect(await counts(session.id)).toEqual({ dan: 2, jarvis: 1, receipts: 2 });
    } else {
      expect(result.windows).toEqual({ status: 'join_refused', reason: 'turn_answered' });
      // Refused, so nothing was stored and the ID is still free: it can open an independent press.
      expect([await danMessages(correction.text), await receipts(correction.id)]).toEqual([[], []]);
      const independent: VoicePress = { owner, id: correction.id, sessionId: session.id, text: correction.text };
      expect(await saveVoicePress(phone, independent)).toMatchObject({ status: 'stored' });
      expect(await counts(session.id)).toEqual({ dan: 2, jarvis: 1, receipts: 2 });
    }
  });

  it.each(orders)('lets a Chat Send and a typed Voice press with one ID reach different replicas together and keeps only the first (%s)', async order => {
    const idle = agentFor(false);
    const phoneApp = replica(phonePool, idle.agent);
    const [chatSession, voiceSession] = await Promise.all([phone.createSession(chat), windows.createSession(voice)]);
    const text = `Add oat milk ${randomUUID()}`;
    const id = randomUUID();
    const result = await raceOnReceipt(id, order, {
      windows: () => saveVoicePress(windows, press(voiceSession.id, text, { id })),
      phone: () => post(phoneApp, chatSession.id, { text, submissionId: id }),
    });
    expect(await receipts(id)).toHaveLength(1);
    expect(await danMessages(text)).toHaveLength(1);
    if (order === 'Windows first') {
      expect(result.windows).toMatchObject({ status: 'stored' });
      expect(result.phone.statusCode).toBe(409);
      expect(result.phone.json()).toMatchObject({ code: 'submission_conflict', submissionId: id });
      expect(idle.calls).toEqual([]);
      expect((await receipts(id))[0]).toMatchObject({ kind: 'voice', sessionId: voiceSession.id });
    } else {
      expect(result.phone.statusCode).toBe(200);
      expect(result.windows).toEqual({ status: 'conflict', reason: 'kind' });
      expect(idle.roots()).toEqual([text]);
      expect((await receipts(id))[0]).toMatchObject({ kind: 'turn', sessionId: chatSession.id });
    }
  });

  it('runs answers, corrections, new presses and Chat Sends of one owner together without a deadlock or a second answer', async () => {
    const [session, chatSession] = await Promise.all([windows.createSession(voice), windows.createSession(chat)]);
    const chatSend = (store: typeof windows, text: string) => store.addMessage({ sessionId: chatSession.id, role: 'dan', text, model: null,
      submission: { owner, id: randomUUID(), kind: 'turn', payloadHash: submissionPayloadHash(text) } });
    for (let round = 0; round < 30; round += 1) {
      const label = randomUUID();
      const { messageId: root } = await storeRoot(session.id, `Root ${label}`);
      const answer = (text: string) => ({ owner, sessionId: session.id, requestMessageId: root, text, model: 'm' });
      const settled = await Promise.allSettled([
        saveTypedAnswer(windows, answer('Answer one.')),
        saveTypedAnswer(phone, answer('Answer two.')),
        saveVoicePress(phone, press(session.id, `Correction ${label}`, { joins: root })),
        saveVoicePress(windows, press(session.id, `Another press ${label}`)),
        chatSend(windows, `Chat Send ${label}`),
        chatSend(phone, `Chat Send two ${label}`),
      ]);
      // A deadlock victim or a lock timeout would show here as a rejection.
      expect(settled.filter(item => item.status === 'rejected')).toEqual([]);
      const [one, two, correction, another] = settled.map(item => (item as PromiseFulfilledResult<unknown>).value) as
        [{ status: string }, { status: string }, { status: string; reason?: string }, { status: string }];
      expect([one.status, two.status].sort()).toEqual(['existing', 'stored']);
      expect(await typedAnswers(session.id, root)).toHaveLength(1);
      expect(another.status).toBe('stored');
      // The correction joined before the one answer was stored, or was refused because it was already there.
      if (correction.status === 'stored') expect(BigInt(idOf(correction))).toBeLessThan(BigInt((await typedAnswers(session.id, root))[0]!.id));
      else expect(correction).toEqual({ status: 'join_refused', reason: 'turn_answered' });
    }
    // Every Dan message has the receipt of the press that stored it, and every press has one answer at most.
    const orphans = (await control.request().input('sessionId', sql.BigInt, BigInt(session.id))
      .query<{ n: number }>(`SELECT COUNT(*) AS n FROM dbo.messages AS m WHERE m.jarvis_session_id = @sessionId AND m.role = N'dan'
        AND NOT EXISTS (SELECT 1 FROM dbo.conversation_submissions AS c WHERE c.message_id = m.id)`)).recordset[0]!.n;
    expect(orphans).toBe(0);
    expect((await counts(session.id)).jarvis).toBe(30);
  });

  it('writes nothing while the owner receipt lock is unavailable, keeps an earlier press, writes once on an explicit retry and never holds another owner', async () => {
    const [session, chatSession] = await Promise.all([windows.createSession(voice), windows.createSession(chat)]);
    const idle = agentFor(false);
    const app = replica(windowsPool, idle.agent);
    const label = randomUUID();
    const { press: earlier, messageId: root } = await storeRoot(session.id, `Root ${label}`);
    const typed = `Chat Send ${label}`;
    const draft = await saveDraft(typed);
    const [sendId, retry] = [randomUUID(), press(session.id, `Correction ${label}`, { joins: root })];
    const send = () => post(app, chatSession.id, { text: typed, draftRevision: draft.revision, submissionId: sendId });
    const answer = (text: string, over: { owner?: string; requestMessageId?: string } = {}) => saveTypedAnswer(windows, { owner, sessionId: session.id, requestMessageId: root, text, model: 'm', ...over });
    const draftRow = async () => (await control.request().input('owner', sql.UniqueIdentifier, owner).query<{ text: string; revision: number; sentRevision: number | null; sentMessageId: string | null }>(
      `SELECT draft_text AS text, revision, sent_revision AS sentRevision, CONVERT(varchar(20), sent_message_id) AS sentMessageId
      FROM dbo.conversation_drafts WHERE owner_object_id = @owner`)).recordset[0];
    const snapshot = async () => ({ voice: await counts(session.id), chat: await counts(chatSession.id), draft: await draftRow(),
      earlier: await receipts(earlier.id), answers: await typedAnswers(session.id, root), retry: await receipts(retry.id), sent: await receipts(sendId) });

    // The owner's lock, taken the way the store takes it and kept by another connection, so the store waits its own 5 seconds and gives up.
    const holder = new sql.Transaction(control);
    await holder.begin();
    let held = true;
    const release = async () => { if (held) { held = false; await holder.rollback(); } };
    try {
      const granted = await holder.request().input('owner', sql.UniqueIdentifier, owner).query<{ granted: number }>(`DECLARE @lockResult int;
        DECLARE @resource nvarchar(255) = CONCAT(N'jarvis.conversation-receipts:', LOWER(CONVERT(nvarchar(36), @owner)));
        EXEC @lockResult = sys.sp_getapplock @Resource=@resource, @LockMode='Exclusive', @LockOwner='Transaction', @LockTimeout=0;
        SELECT @lockResult AS granted;`);
      expect(granted.recordset[0]!.granted).toBeGreaterThanOrEqual(0);

      // Another owner has its own lock: its press, Chat Send and answer are stored while this owner's lock is held.
      const stranger = randomUUID();
      const strangerText = `Stranger Send ${label}`;
      const [strangerPress, strangerSend] = await Promise.all([
        saveVoicePress(phone, press(session.id, `Stranger ${label}`, { owner: stranger })),
        phone.addMessage({ sessionId: chatSession.id, role: 'dan', text: strangerText, model: null,
          submission: { owner: stranger, id: randomUUID(), kind: 'turn', payloadHash: submissionPayloadHash(strangerText) } }),
      ]);
      expect([strangerPress.status, strangerSend?.role]).toEqual(['stored', 'dan']);
      expect(await answer('Stranger answer.', { owner: stranger, requestMessageId: idOf(strangerPress) })).toMatchObject({ status: 'stored' });

      const before = await snapshot();
      expect(before).toMatchObject({ earlier: [expect.objectContaining({ kind: 'voice', messageId: root })], answers: [], retry: [], sent: [], draft: { text: typed, revision: draft.revision } });
      const [refusedPress, refusedAnswer, refusedSend] = await Promise.allSettled([saveVoicePress(windows, retry), answer('Too early.'), send()]);
      for (const refused of [refusedPress, refusedAnswer]) {
        expect(refused).toMatchObject({ status: 'rejected', reason: { number: 51002, message: 'Conversation receipts unavailable' } });
      }
      // The Chat route answers with a plain failure: no receipt, no message and no claim that the Send was received or saved.
      expect(refusedSend).toMatchObject({ status: 'fulfilled', value: { statusCode: 500 } });
      expect((refusedSend as PromiseFulfilledResult<Awaited<ReturnType<typeof send>>>).value.json()).toEqual({ error: 'Internal server error' });
      // No new message or receipt, the draft is still unsent, and the press accepted earlier is still stored and still unanswered.
      expect(await snapshot()).toEqual(before);
      expect([await danMessages(retry.text), await danMessages(typed), idle.calls]).toEqual([[], [], []]);
    } finally { await release(); }

    // Only the owner's own explicit retry with the same IDs writes, and it writes once.
    const saved = await saveVoicePress(windows, retry);
    expect(saved).toMatchObject({ status: 'stored', message: { text: retry.text } });
    const savedId = idOf(saved);
    expect(await saveVoicePress(phone, retry)).toEqual({ status: 'saved', saved: { messageId: savedId, sessionId: session.id, turnId: root } });
    expect((await send()).statusCode).toBe(200);
    const received = await send();
    const [sent] = await danMessages(typed) as [DanRow];
    expect([received.statusCode, received.json()]).toEqual([409, expect.objectContaining({ code: 'submission_received', kind: 'turn', messageId: sent.id })]);
    expect(await answer('Bread added.')).toMatchObject({ status: 'stored' });
    expect(await answer('Again.')).toMatchObject({ status: 'existing' });
    expect(await snapshot()).toMatchObject({
      earlier: [expect.objectContaining({ kind: 'voice', messageId: root })],
      retry: [{ kind: 'voice', messageId: savedId, turnId: root }], sent: [expect.objectContaining({ kind: 'turn', messageId: sent.id })],
      draft: { text: '', sentRevision: draft.revision, sentMessageId: sent.id },
    });
    expect([(await danMessages(retry.text)).length, (await danMessages(typed)).length, (await typedAnswers(session.id, root)).length, idle.roots()]).toEqual([1, 1, 1, [typed]]);
  });

  it('records once that a stored press was never handed to the model, for its first writer only, apart from answers and corrections', async () => {
    const [session, other, chatSession] = await Promise.all([windows.createSession(voice), windows.createSession(voice), windows.createSession(chat)]);
    const idle = agentFor(false);
    const phoneApp = replica(phonePool, idle.agent);
    const label = randomUUID();
    const first = press(session.id, `Add oat milk ${label}`);
    const rootId = idOf(await saveVoicePress(windows, first));
    const saved = { messageId: rootId, sessionId: session.id, turnId: rootId };
    const answer = (requestMessageId: string) => saveTypedAnswer(phone, { owner, sessionId: session.id, requestMessageId, text: 'Done.', model: 'm' });
    const chatText = `Chat Send ${label}`;
    const chatSend = await windows.addMessage({ sessionId: chatSession.id, role: 'dan', text: chatText, model: null,
      submission: { owner, id: randomUUID(), kind: 'turn', payloadHash: submissionPayloadHash(chatText) } });

    // Unmarked is unknown: neither History nor a replay says anything about the dispatch, exactly what a server without 0155 answers.
    expect(await dispatchOf(phoneApp, session.id)).toEqual({ [rootId]: 'absent' });
    expect(await readVoicePress(phone, first)).toEqual({ status: 'saved', saved });
    expect(await markedAt(rootId)).toEqual([null]);

    // The receipt is the only authority: another owner, another conversation, a Chat Send and a message without a receipt are never marked.
    const refused = { status: 'unavailable', reason: 'no_press' };
    expect(await mark(phone, session.id, rootId, randomUUID())).toEqual(refused);
    expect(await mark(phone, other.id, rootId)).toEqual(refused);
    expect(await mark(phone, chatSession.id, chatSend!.id)).toEqual(refused);
    expect(await mark(phone, session.id, '999999999999')).toEqual(refused);
    expect([await markedAt(rootId), await markedAt(chatSend!.id)]).toEqual([[null], [null]]);

    // The first writer records it once; every later writer, on either replica and with any spelling of the owner, finds it and writes nothing.
    expect(await mark(windows, session.id, rootId)).toEqual({ status: 'stored' });
    const [at] = await markedAt(rootId);
    expect(at).toBeInstanceOf(Date);
    expect(await mark(phone, session.id, rootId)).toEqual({ status: 'existing' });
    expect(await mark(windows, session.id, rootId, owner.toUpperCase())).toEqual({ status: 'existing' });
    expect(await markedAt(rootId)).toEqual([at]);

    // A replay and History then carry it, and it is evidence only: nothing was stored, answered or dispatched.
    const marked = { ...saved, dispatch: 'undispatched' };
    expect(await readVoicePress(phone, first)).toEqual({ status: 'saved', saved: marked });
    expect(await saveVoicePress(phone, first)).toEqual({ status: 'saved', saved: marked });
    expect(await dispatchOf(phoneApp, session.id)).toEqual({ [rootId]: 'undispatched' });
    expect([await counts(session.id), idle.calls]).toEqual([{ dan: 1, jarvis: 0, receipts: 1 }, []]);

    // A later answer is still stored once and the evidence stays as it was: a repeat finds it, never an `answered` refusal.
    expect(await answer(rootId)).toMatchObject({ status: 'stored' });
    expect(await mark(windows, session.id, rootId)).toEqual({ status: 'existing' });
    expect([await markedAt(rootId), await dispatchOf(phoneApp, session.id), (await counts(session.id)).jarvis]).toEqual([[at], { [rootId]: 'undispatched' }, 1]);

    // A press that was answered first was dispatched: nothing is written, and History and a replay stay silent about it.
    const second = press(session.id, `Add bread ${label}`);
    const secondId = idOf(await saveVoicePress(windows, second));
    expect(await answer(secondId)).toMatchObject({ status: 'stored' });
    expect(await mark(windows, session.id, secondId)).toEqual({ status: 'unavailable', reason: 'answered' });
    expect(await markedAt(secondId)).toEqual([null]);
    expect(await readVoicePress(phone, second)).toEqual({ status: 'saved', saved: { messageId: secondId, sessionId: session.id, turnId: secondId } });
    expect((await dispatchOf(phoneApp, session.id))[secondId]).toBe('absent');

    // A correction is marked on its own receipt: it never marks the press it joined, and that press's answer never blocks it.
    const third = await storeRoot(session.id, `Add butter ${label}`);
    const [c1, c2] = [press(session.id, `Salted ${label}`, { joins: third.messageId }), press(session.id, `Unsalted ${label}`, { joins: third.messageId })];
    const [c1Id, c2Id] = [idOf(await saveVoicePress(windows, c1)), idOf(await saveVoicePress(windows, c2))];
    expect(await mark(windows, session.id, c1Id)).toEqual({ status: 'stored' });
    expect([await markedAt(third.messageId), await markedAt(c1Id), await markedAt(c2Id)]).toEqual([[null], [expect.any(Date)], [null]]);
    expect(await answer(third.messageId)).toMatchObject({ status: 'stored' });
    expect(await mark(windows, session.id, c2Id)).toEqual({ status: 'stored' });
    expect(await mark(windows, session.id, third.messageId)).toEqual({ status: 'unavailable', reason: 'answered' });
    expect(await readVoicePress(phone, c2)).toEqual({ status: 'saved', saved: { messageId: c2Id, sessionId: session.id, turnId: third.messageId, dispatch: 'undispatched' } });
    expect(await dispatchOf(phoneApp, session.id)).toMatchObject({ [third.messageId]: 'absent', [c1Id]: 'undispatched', [c2Id]: 'undispatched' });
    expect(idle.calls).toEqual([]);
  });

  it('runs marks, answers, replays, corrections and Chat Sends of one owner together without a deadlock, with one marker and one answer', async () => {
    const [session, chatSession] = await Promise.all([windows.createSession(voice), windows.createSession(chat)]);
    const chatSend = (store: typeof windows, text: string) => store.addMessage({ sessionId: chatSession.id, role: 'dan', text, model: null,
      submission: { owner, id: randomUUID(), kind: 'turn', payloadHash: submissionPayloadHash(text) } });
    const rounds = 20;
    for (let round = 0; round < rounds; round += 1) {
      const label = randomUUID();
      const { press: root, messageId } = await storeRoot(session.id, `Root ${label}`);
      const answer = (text: string) => ({ owner, sessionId: session.id, requestMessageId: messageId, text, model: 'm' });
      const settled = await Promise.allSettled([
        mark(windows, session.id, messageId),
        mark(phone, session.id, messageId),
        saveTypedAnswer(windows, answer('Answer one.')),
        saveTypedAnswer(phone, answer('Answer two.')),
        saveVoicePress(phone, root),
        saveVoicePress(windows, press(session.id, `Correction ${label}`, { joins: messageId })),
        chatSend(windows, `Chat Send ${label}`),
        chatSend(phone, `Chat Send two ${label}`),
      ]);
      // A deadlock victim or a lock timeout would show here as a rejection.
      expect(settled.filter(item => item.status === 'rejected')).toEqual([]);
      const [markOne, markTwo, answerOne, answerTwo, replay] = settled.map(item => (item as PromiseFulfilledResult<{ status: string; reason?: string }>).value);
      expect([answerOne!.status, answerTwo!.status].sort()).toEqual(['existing', 'stored']);
      expect(replay!.status).toBe('saved');
      // Both marks came first (one writes, the other finds it) or the answer did (neither writes): never two markers, never a mark over an answer.
      const outcome = [markOne!, markTwo!].map(item => item.reason ?? item.status).sort();
      expect([['existing', 'stored'], ['answered', 'answered']]).toContainEqual(outcome);
      expect((await markedAt(messageId)).map(at => at !== null)).toEqual([outcome.includes('stored')]);
      expect(await typedAnswers(session.id, messageId)).toHaveLength(1);
    }
    expect((await counts(session.id)).jarvis).toBe(rounds);
  });

  it('marks nothing while the owner receipt lock is unavailable, keeps the press unmarked, writes once on an explicit retry and never holds another owner', async () => {
    const [session, other] = await Promise.all([windows.createSession(voice), windows.createSession(voice)]);
    const idle = agentFor(false);
    const phoneApp = replica(phonePool, idle.agent);
    const label = randomUUID();
    const { messageId } = await storeRoot(session.id, `Root ${label}`);
    const stranger = randomUUID();
    const snapshot = async () => ({ counts: await counts(session.id), marks: await markedAt(messageId), history: await dispatchOf(phoneApp, session.id) });
    const before = await snapshot();
    expect(before).toEqual({ counts: { dan: 1, jarvis: 0, receipts: 1 }, marks: [null], history: { [messageId]: 'absent' } });

    const release = await holdOwnerLock(owner);
    try {
      // Another owner has its own lock: its press is stored and marked while this owner's lock is held.
      const strangerId = idOf(await saveVoicePress(phone, press(other.id, `Stranger ${label}`, { owner: stranger })));
      expect(await mark(phone, other.id, strangerId, stranger)).toEqual({ status: 'stored' });

      await expect(mark(windows, session.id, messageId)).rejects.toMatchObject({ number: 51002, message: 'Conversation receipts unavailable' });
      // No marker, message or receipt was written, and History says nothing about the press.
      expect(await snapshot()).toEqual(before);
    } finally { await release(); }

    // Nothing retried by itself: only the owner's own explicit retry marks, and it marks once.
    expect(await markedAt(messageId)).toEqual([null]);
    expect(await mark(windows, session.id, messageId)).toEqual({ status: 'stored' });
    expect(await mark(phone, session.id, messageId)).toEqual({ status: 'existing' });
    expect(await dispatchOf(phoneApp, session.id)).toMatchObject({ [messageId]: 'undispatched' });
    expect(idle.calls).toEqual([]);
  });

  // A is a draft a device sent; A+P is the draft the backend made from it by adding a verified Windows passage P, so the passage is written
  // as an exact write that carries its provenance. The draft's owner is the fixed owner, so the real routes can send it.
  const passageDraft = async (label: string) => {
    const base = await saveDraft(`Oat milk ${label}`);
    const passage = `Stopped at the oat milk shelf ${label}`;
    const composite = `${base.text}\n\n${passage}`;
    const made = await windows.writeDraft!(owner, composite, base.revision, {
      exact: true, handoff: { id: `stop-${label}`, digest: draftHandoffDigest(passage), start: base.text.length + 2 },
    });
    expect(made).toMatchObject({ applied: true, draft: { text: composite, revision: base.revision + 1 } });
    return { text: base.text, revision: base.revision, passage, composite };
  };
  const draftState = async () => (await control.request().input('owner', sql.UniqueIdentifier, owner)
    .query<{ text: string; revision: number; sentRevision: number | null; sentMessageId: string | null; superseded: number | null }>(
      `SELECT draft_text AS text, revision, sent_revision AS sentRevision, CONVERT(varchar(20), sent_message_id) AS sentMessageId,
        superseded_revision AS superseded FROM dbo.conversation_drafts WHERE owner_object_id = @owner`)).recordset[0];
  // The draft row, held the way the owner's Send holds it, so that both Sends are inside SQL Server, queued on it in a known order.
  const holdDraft = (transaction: sql.Transaction) => transaction.request().input('owner', sql.UniqueIdentifier, owner)
    .query('UPDATE dbo.conversation_drafts SET revision = revision WHERE owner_object_id = @owner');
  const handoffColumns = async (who: string) => {
    const row = (await control.request().input('owner', sql.UniqueIdentifier, who)
      .query<{ revision: number; handoffRevision: number | null; handoffId: string | null; handoffStart: number | null; handoffDigest: string | null; handoffRun: string | null }>(
        `SELECT revision, handoff_revision AS handoffRevision, handoff_id AS handoffId, handoff_start AS handoffStart, handoff_digest AS handoffDigest,
          handoff_run AS handoffRun FROM dbo.conversation_drafts WHERE owner_object_id = @owner`)).recordset[0]!;
    return { ...row, handoffRun: row.handoffRun === null ? null : JSON.parse(row.handoffRun) as Array<{ revision: number; start: number; digest: string }> };
  };

  it('keeps a Windows passage claim in the draft row for every process and replica, and ends it with any other write', async () => {
    const label = randomUUID();
    const passage = `Stopped at the oat milk shelf ${label}`;
    const digest = draftHandoffDigest(passage);
    const handoff = (start: number) => ({ id: `stop-${label}`, digest, start });
    // The draft the store hands back carries the run of passages that ends at its revision, worked out in the same statement as the revision.
    const claimed = (revision: number, start: number) => ({ ...handoff(start), run: [{ revision, start, digest }] });
    const restarted = new sql.ConnectionPool({ ...configuration, database });
    await restarted.connect();
    try {
      const fresh = createConversationStore(restarted);
      // The first write of an owner is an INSERT: the claim and its run go in with the revision they describe.
      const who = randomUUID();
      expect(await windows.writeDraft!(who, passage, 0, { exact: true, handoff: handoff(0) })).toEqual({ applied: true, draft: { text: passage, revision: 1, handoff: claimed(1, 0) } });
      for (const store of [phone, fresh]) expect(await store.readDraft!(who)).toEqual({ text: passage, revision: 1, handoff: claimed(1, 0) });
      expect(await handoffColumns(who)).toEqual({ revision: 1, handoffRevision: 1, handoffId: `stop-${label}`, handoffStart: 0, handoffDigest: digest, handoffRun: [{ revision: 1, start: 0, digest }] });

      // An ordinary save leaves the old columns behind, where they can never match the new revision, so a process that never saw the passage reads no claim.
      const typed = `Oat milk ${label}`;
      expect((await windows.writeDraft!(who, typed, 1)).draft).toEqual({ text: typed, revision: 2 });
      expect(await fresh.readDraft!(who)).toEqual({ text: typed, revision: 2 });
      expect(await handoffColumns(who)).toMatchObject({ revision: 2, handoffRevision: 1 });

      // Adding a passage to an existing draft is an UPDATE: the claim is written in the same statement as the revision it describes. Dan's edit
      // ended the earlier run, so this passage starts one of its own, behind the earlier chain that stays in the row as evidence of its revisions.
      const composite = `${typed}\n\n${passage}`;
      const run = [{ revision: 1, start: 0, digest }, { revision: 3, start: typed.length + 2, digest }];
      const claim = { text: composite, revision: 3, handoff: { ...handoff(typed.length + 2), run } };
      expect(await phone.writeDraft!(who, composite, 2, { exact: true, handoff: handoff(typed.length + 2) })).toEqual({ applied: true, draft: claim });
      for (const store of [windows, fresh]) expect(await store.readDraft!(who)).toEqual(claim);
      expect(await handoffColumns(who)).toEqual({
        revision: 3, handoffRevision: 3, handoffId: `stop-${label}`, handoffStart: typed.length + 2, handoffDigest: digest, handoffRun: run,
      });
      expect((await fresh.writeDraft!(who, `${composite} and more`, 3)).draft).toEqual({ text: `${composite} and more`, revision: 4 });
      expect(await windows.readDraft!(who)).toEqual({ text: `${composite} and more`, revision: 4 });
      expect(await handoffColumns(who)).toMatchObject({ revision: 4, handoffRevision: 3 });

      // A claim the store cannot vouch for is no claim: the words are still saved, and nothing is rejected.
      const unproven: Array<[string, DraftWriteOptions]> = [
        ['an id that does not fit the column', { exact: true, handoff: { ...handoff(0), id: 'x'.repeat(201) } }],
        ['an empty id', { exact: true, handoff: { ...handoff(0), id: '' } }],
        ['a digest that is not SHA-256 hex', { exact: true, handoff: { ...handoff(0), digest: 'Z'.repeat(64) } }],
        ['a start beyond the text', { exact: true, handoff: handoff(passage.length + 1) }],
        ['a negative start', { exact: true, handoff: handoff(-1) }],
        ['a write that is not exact', { handoff: handoff(0) }],
      ];
      for (const [, options] of unproven) {
        const other = randomUUID();
        expect(await windows.writeDraft!(other, passage, 0, options)).toEqual({ applied: true, draft: { text: passage, revision: 1 } });
        expect(await handoffColumns(other)).toMatchObject({ revision: 1, handoffRevision: null, handoffId: null, handoffStart: null, handoffDigest: null, handoffRun: null });
      }

      // A backend that restarted, on a pool of its own, tells the client the same thing through the real route.
      const made = await passageDraft(label);
      const read = await replica(restarted, agentFor(false).agent).inject({ method: 'GET', url: '/conversation/draft', headers });
      expect(read.json()).toEqual({ text: made.composite, revision: made.revision + 1, handoff: { id: `stop-${label}`, baseRevision: made.revision, digest } });
      await windows.writeDraft!(owner, `${made.composite} and more`, made.revision + 1);
      expect((await replica(restarted, agentFor(false).agent).inject({ method: 'GET', url: '/conversation/draft', headers })).json())
        .toEqual({ text: `${made.composite} and more`, revision: made.revision + 2 });
    } finally { await restarted.close(); }
  });

  const circuits = [
    { a: 'phone', first: 'A' }, { a: 'phone', first: 'A+P' }, { a: 'windows', first: 'A' }, { a: 'windows', first: 'A+P' },
  ] as const;
  it.each(circuits)('sends one of A and A+P once, whichever commits first, when $a sends A and the other device sends A+P ($first first)', async ({ a, first }) => {
    const [held, idle] = [agentFor(true), agentFor(false)];
    const [windowsApp, phoneApp] = [replica(windowsPool, held.agent), replica(phonePool, idle.agent)];
    const session = await windows.createSession(chat);
    const label = randomUUID();
    const { running, rootId } = await startRoot(windowsApp, held, session.id, `Morning plan ${label}`);
    const { text, revision, passage, composite } = await passageDraft(label);
    const [idA, idC] = [randomUUID(), randomUUID()];
    const bodies = { A: { text, draftRevision: revision, submissionId: idA }, composite: { text: composite, draftRevision: revision + 1, submissionId: idC } };
    // The Windows device steers the turn its replica runs; the iPhone sends from a replica that runs none.
    const [windowsBody, phoneBody] = a === 'windows' ? [bodies.A, bodies.composite] : [bodies.composite, bodies.A];
    const firstDevice = (first === 'A') === (a === 'windows') ? 'Windows first' : 'iPhone first';
    const result = await raceBehind(holdDraft, firstDevice, {
      windows: () => steer(windowsApp, session.id, windowsBody, rootId),
      phone: () => post(phoneApp, session.id, phoneBody),
    });
    const answerOf = (body: typeof windowsBody) => body === windowsBody ? result.windows : result.phone;
    const [won, lost] = first === 'A' ? [bodies.A, bodies.composite] : [bodies.composite, bodies.A];
    expect(answerOf(won).statusCode).toBe(won === windowsBody ? 202 : 200);
    const [stored, ...extra] = await danMessages(won.text) as [DanRow, ...DanRow[]];
    expect(extra).toEqual([]);
    const refused = answerOf(lost);
    expect(refused.statusCode).toBe(409);
    // Nothing of the refused Send was stored, and its ID is still unused.
    expect([await danMessages(lost.text), await receipts(lost.submissionId)]).toEqual([[], []]);
    for (const absent of ['messageId', 'turnId', 'sessionId']) expect(refused.json()).not.toHaveProperty(absent);
    if (first === 'A') {
      // A went first, so A+P can never be sent: the words it carries are in A's message and the passage is still the draft.
      expect(refused.json()).toMatchObject({
        code: 'draft_already_sent', reason: 'superseded_composite', draftRevision: revision + 1, sentRevision: revision,
        currentRevision: revision + 2, sentMessageId: stored.id, sentSessionId: session.id,
      });
      expect(await draftState()).toEqual({ text: passage, revision: revision + 2, sentRevision: revision, sentMessageId: stored.id, superseded: revision + 1 });
      // The passage survived the Send of the older revision, and is sent once on its own.
      const rest = await post(phoneApp, session.id, { text: passage, draftRevision: revision + 2, submissionId: randomUUID() });
      expect(rest.statusCode).toBe(200);
      expect(await danMessages(passage)).toHaveLength(1);
      expect(await draftState()).toMatchObject({ text: '', revision: revision + 3, sentRevision: revision + 2, superseded: revision + 1 });
    } else {
      // A+P went first, so A is already inside it: A is refused as older, with the message that holds its words.
      expect(refused.json()).toMatchObject({ code: 'draft_already_sent', draftRevision: revision, sentRevision: revision + 1, sentMessageId: stored.id, sentSessionId: session.id });
      for (const absent of ['reason', 'currentRevision']) expect(refused.json()).not.toHaveProperty(absent);
      const after = await draftState();
      expect(after).toMatchObject({ text: '', revision: revision + 2, sentRevision: revision + 1, sentMessageId: stored.id });
      // A marker left by an earlier Send names an older revision, which never comes back.
      expect(after?.superseded ?? 0).toBeLessThan(revision);
    }
    held.finish();
    expect((await running).statusCode).toBe(200);
    // The refused Send never reached an agent.
    expect([...held.calls, ...idle.calls].map(call => call.text)).not.toContain(lost.text);
  });

  it('keeps Dan\'s edit B on top of A+P when A commits late, and refuses A+P for good, on a retry too', async () => {
    const idle = agentFor(false);
    const app = replica(phonePool, idle.agent);
    const session = await windows.createSession(chat);
    const label = randomUUID();
    const { text, revision, composite } = await passageDraft(label);
    const edit = (await windows.writeDraft!(owner, `${composite}\n\nB ${label}`, revision + 1)).draft;
    expect(edit).toEqual({ text: `${composite}\n\nB ${label}`, revision: revision + 2 });
    expect((await post(app, session.id, { text, draftRevision: revision, submissionId: randomUUID() })).statusCode).toBe(200);
    const [stored] = await danMessages(text) as [DanRow];
    // B is the current draft, and only the intermediate revision A+P is out of reach.
    expect(await draftState()).toEqual({ text: edit.text, revision: revision + 2, sentRevision: revision, sentMessageId: stored.id, superseded: revision + 1 });
    for (const id of [randomUUID(), randomUUID()]) {
      const refused = await post(app, session.id, { text: composite, draftRevision: revision + 1, submissionId: id });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({
        code: 'draft_already_sent', reason: 'superseded_composite', draftRevision: revision + 1, sentRevision: revision, currentRevision: revision + 2, sentMessageId: stored.id,
      });
      for (const absent of ['messageId', 'turnId']) expect(refused.json()).not.toHaveProperty(absent);
      expect(await receipts(id)).toEqual([]);
    }
    expect(await danMessages(composite)).toEqual([]);
    expect((await post(app, session.id, { text: edit.text, draftRevision: edit.revision, submissionId: randomUUID() })).statusCode).toBe(200);
    expect(await danMessages(edit.text)).toHaveLength(1);
    expect(await draftState()).toMatchObject({ text: '', revision: revision + 3, sentRevision: revision + 2, superseded: revision + 1 });
  });

  it('keeps one A and Dan\'s B+Q when A commits late after his edit B and a second passage Q, and refuses A+P with a new ID on both routes', async () => {
    const [held, idle] = [agentFor(true), agentFor(false)];
    const [windowsApp, phoneApp] = [replica(windowsPool, held.agent), replica(phonePool, idle.agent)];
    const session = await windows.createSession(chat);
    const label = randomUUID();
    const { running, rootId } = await startRoot(windowsApp, held, session.id, `Morning plan ${label}`);
    // A at r, A+P at r+1, Dan's edit B at r+2 and B+Q at r+3: the second passage starts a chain after his edit.
    const { text, revision, composite } = await passageDraft(label);
    const edit = `${composite}\n\nB ${label}`;
    expect((await windows.writeDraft!(owner, edit, revision + 1)).draft).toEqual({ text: edit, revision: revision + 2 });
    const second = `Q stopped at the shelf ${label}`;
    const both = `${edit}\n\n${second}`;
    expect(await windows.writeDraft!(owner, both, revision + 2, {
      exact: true, handoff: { id: `stop-Q-${label}`, digest: draftHandoffDigest(second), start: edit.length + 2 },
    })).toMatchObject({ applied: true, draft: { text: both, revision: revision + 3 } });
    // The first chain stays in the row as the revisions it made, in front of the chain after Dan's edit (older drafts' entries may come before both).
    expect((await handoffColumns(owner)).handoffRun?.map(entry => entry.revision).slice(-2)).toEqual([revision + 1, revision + 3]);

    expect((await post(phoneApp, session.id, { text, draftRevision: revision, submissionId: randomUUID() })).statusCode).toBe(200);
    const [stored, ...extra] = await danMessages(text) as [DanRow, ...DanRow[]];
    expect(extra).toEqual([]);
    expect(await draftState()).toEqual({ text: both, revision: revision + 3, sentRevision: revision, sentMessageId: stored.id, superseded: revision + 1 });

    for (const via of ['turns', 'steer'] as const) {
      const id = randomUUID();
      const body = { text: composite, draftRevision: revision + 1, submissionId: id };
      const refused = via === 'turns' ? await post(phoneApp, session.id, body) : await steer(windowsApp, session.id, body, rootId);
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({
        code: 'draft_already_sent', reason: 'superseded_composite', draftRevision: revision + 1, sentRevision: revision, currentRevision: revision + 3, sentMessageId: stored.id,
      });
      for (const absent of ['messageId', 'turnId', 'sessionId']) expect(refused.json()).not.toHaveProperty(absent);
      expect(await receipts(id)).toEqual([]);
    }
    expect(await danMessages(composite)).toEqual([]);
    expect(await danMessages(text)).toHaveLength(1);
    expect(await draftState()).toEqual({ text: both, revision: revision + 3, sentRevision: revision, sentMessageId: stored.id, superseded: revision + 1 });

    // B+Q and a later edit are ordinary Sends: the marker of the refused composite never holds them back.
    expect((await post(phoneApp, session.id, { text: both, draftRevision: revision + 3, submissionId: randomUUID() })).statusCode).toBe(200);
    expect(await danMessages(both)).toHaveLength(1);
    const next = (await windows.writeDraft!(owner, `Next ${label}`, revision + 4)).draft;
    expect((await post(phoneApp, session.id, { text: next.text, draftRevision: next.revision, submissionId: randomUUID() })).statusCode).toBe(200);
    expect(await danMessages(next.text)).toHaveLength(1);
    held.finish();
    expect((await running).statusCode).toBe(200);
    expect([...held.calls, ...idle.calls].map(call => call.text)).not.toContain(composite);
  });

  it('keeps one of A and A+P when both race an edit of the same draft, without a deadlock, a 500 or a second message', async () => {
    const [windowsApp, phoneApp] = [replica(windowsPool, agentFor(false).agent), replica(phonePool, agentFor(false).agent)];
    const editor = createConversationStore(control);
    const session = await windows.createSession(chat);
    for (let round = 0; round < 4; round += 1) {
      const label = randomUUID();
      const { text, revision, passage, composite } = await passageDraft(label);
      const [idA, idC] = [randomUUID(), randomUUID()];
      // A deadlock victim or a lock timeout would show here as a rejection or a 500.
      const [a, c, edit] = await Promise.all([
        post(phoneApp, session.id, { text, draftRevision: revision, submissionId: idA }),
        post(windowsApp, session.id, { text: composite, draftRevision: revision + 1, submissionId: idC }),
        editor.writeDraft!(owner, `${composite} edit ${label}`, revision + 1),
      ]);
      const [aWon, cWon] = [a.statusCode === 200, c.statusCode === 200];
      expect([aWon, cWon].filter(Boolean)).toHaveLength(1);
      const lost = aWon ? c : a;
      expect(lost.statusCode).toBe(409);
      expect(lost.json()).toMatchObject({ code: 'draft_already_sent' });
      expect([(await danMessages(text)).length, (await danMessages(composite)).length]).toEqual(aWon ? [1, 0] : [0, 1]);
      expect(await receipts(aWon ? idC : idA)).toEqual([]);
      const row = await draftState();
      expect(row).toMatchObject({ revision: revision + 2, sentRevision: aWon ? revision : revision + 1 });
      // The passage is kept, or an edit made on top of it is, whichever Send came last; a refused edit is told so, never lost silently.
      if (aWon) expect(row).toMatchObject({ text: edit.applied ? edit.draft.text : passage, superseded: revision + 1 });
      else expect(row?.text).toBe(edit.applied ? edit.draft.text : '');
    }
  });

  // A, then the passages P, Q and R added one after another as exact writes that carry their provenance: the revisions are r, r+1, r+2 and r+3.
  const runDraft = async (store: typeof windows, label: string, count = 3) => {
    const current = (await store.readDraft!(owner)).revision;
    const first = (await store.writeDraft!(owner, `Oat milk ${label}`, current)).draft;
    const [texts, revisions, passages] = [[first.text], [first.revision], [] as string[]];
    for (const name of ['P', 'Q', 'R'].slice(0, count)) {
      const passage = `${name} stopped at the shelf ${label}`;
      const before = texts.at(-1)!;
      const made = await store.writeDraft!(owner, `${before}\n\n${passage}`, revisions.at(-1)!, {
        exact: true, handoff: { id: `stop-${name}-${label}`, digest: draftHandoffDigest(passage), start: before.length + 2 },
      });
      expect(made).toMatchObject({ applied: true, draft: { revision: revisions.at(-1)! + 1 } });
      texts.push(`${before}\n\n${passage}`);
      revisions.push(revisions.at(-1)! + 1);
      passages.push(passage);
    }
    return { texts, revisions, passages };
  };
  const lates = [{ through: 'A', sent: 0 }, { through: 'A+P', sent: 1 }, { through: 'A+P+Q', sent: 2 }] as const;
  it.each(lates)('keeps the passages after $through when its Send commits late, refuses the composites it covers on both routes after a restart, and sends the rest once', async ({ sent }) => {
    const [held, idle] = [agentFor(true), agentFor(false)];
    const windowsApp = replica(windowsPool, held.agent);
    const session = await windows.createSession(chat);
    const label = randomUUID();
    const { running, rootId } = await startRoot(windowsApp, held, session.id, `Morning plan ${label}`);
    // The passages are added by a process that is gone before the Send commits: only the row can tell the next one what they were.
    const writer = new sql.ConnectionPool({ ...configuration, database });
    await writer.connect();
    const { texts, revisions, passages } = await runDraft(createConversationStore(writer), label).finally(() => writer.close());
    const last = revisions.at(-1)!;
    const run = (await handoffColumns(owner)).handoffRun;
    // The row also holds the chains of drafts before this one, as evidence; the newest chain is the passages just added.
    expect(run?.map(entry => entry.revision).slice(-(revisions.length - 1))).toEqual(revisions.slice(1));
    const restarted = new sql.ConnectionPool({ ...configuration, database });
    await restarted.connect();
    try {
      const restartedApp = replica(restarted, idle.agent);
      const bodies = texts.map((text, index) => ({ text, draftRevision: revisions[index]!, submissionId: randomUUID() }));
      expect((await post(restartedApp, session.id, bodies[sent]!)).statusCode).toBe(200);
      const [stored, ...extra] = await danMessages(texts[sent]!) as [DanRow, ...DanRow[]];
      expect(extra).toEqual([]);

      // What was not sent stays, at a revision of its own; the composites that contained the sent words can never be sent.
      const rest = passages.slice(sent).join('\n\n');
      expect(await draftState()).toEqual({ text: rest, revision: last + 1, sentRevision: revisions[sent], sentMessageId: stored.id, superseded: last });
      expect((await restartedApp.inject({ method: 'GET', url: '/conversation/draft', headers })).json()).toEqual({ text: rest, revision: last + 1 });
      for (const index of texts.keys()) {
        if (index === sent) continue;
        for (const via of ['turns', 'steer'] as const) {
          const id = randomUUID();
          const body = { ...bodies[index]!, submissionId: id };
          const refused = via === 'turns' ? await post(restartedApp, session.id, body) : await steer(windowsApp, session.id, body, rootId);
          expect(refused.statusCode).toBe(409);
          for (const absent of ['messageId', 'turnId', 'sessionId']) expect(refused.json()).not.toHaveProperty(absent);
          expect(await receipts(id)).toEqual([]);
          if (index > sent) {
            expect(refused.json()).toMatchObject({
              code: 'draft_already_sent', reason: 'superseded_composite', draftRevision: revisions[index], sentRevision: revisions[sent],
              currentRevision: last + 1, sentMessageId: stored.id,
            });
          } else {
            expect(refused.json()).toMatchObject({ code: 'draft_already_sent', draftRevision: revisions[index], sentRevision: revisions[sent], sentMessageId: stored.id });
            for (const absent of ['reason', 'currentRevision']) expect(refused.json()).not.toHaveProperty(absent);
          }
          // Nothing of a refused Send was stored, and nothing of it ran.
          if (index !== sent) expect(await danMessages(texts[index]!)).toEqual([]);
        }
      }

      // The rest is sent once, at the revision after the last passage, and never twice.
      const restId = randomUUID();
      expect((await post(restartedApp, session.id, { text: rest, draftRevision: last + 1, submissionId: restId })).statusCode).toBe(200);
      expect(await danMessages(rest)).toHaveLength(1);
      const again = await steer(windowsApp, session.id, { text: rest, draftRevision: last + 1, submissionId: randomUUID() }, rootId);
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ code: 'draft_already_sent', draftRevision: last + 1, sentRevision: last + 1 });
      expect(await danMessages(rest)).toHaveLength(1);
      expect(await draftState()).toMatchObject({ text: '', revision: last + 2, sentRevision: last + 1, superseded: last });
      held.finish();
      expect((await running).statusCode).toBe(200);
      const texted = [...held.calls, ...idle.calls].map(call => call.text);
      for (const index of texts.keys()) if (index !== sent) expect(texted).not.toContain(texts[index]);
    } finally { await restarted.close(); }
  });

  it('runs late Sends, a passage added behind them, Dan\'s typed Voice presses and their markers of one owner together without a deadlock, a 500 or a lost passage', async () => {
    const [windowsApp, phoneApp] = [replica(windowsPool, agentFor(false).agent), replica(phonePool, agentFor(false).agent)];
    const [session, voiceSession] = await Promise.all([windows.createSession(chat), windows.createSession(voice)]);
    const editor = createConversationStore(control);
    for (let round = 0; round < 4; round += 1) {
      const label = randomUUID();
      const { texts, revisions, passages } = await runDraft(windows, label, 1);
      const next = `Q stopped at the shelf ${label}`;
      const root = press(voiceSession.id, `Add oat milk ${label}`);
      const saved = await saveVoicePress(windows, root);
      if (saved.status !== 'stored') throw new Error(`The press was not stored: ${saved.status}`);
      const settled = await Promise.allSettled([
        post(phoneApp, session.id, { text: texts[0]!, draftRevision: revisions[0]!, submissionId: randomUUID() }),
        post(windowsApp, session.id, { text: texts[1]!, draftRevision: revisions[1]!, submissionId: randomUUID() }),
        editor.writeDraft!(owner, `${texts[1]}\n\n${next}`, revisions[1]!, { exact: true, handoff: { id: `stop-Q-${label}`, digest: draftHandoffDigest(next), start: texts[1]!.length + 2 } }),
        mark(windows, voiceSession.id, saved.message.id),
        saveVoicePress(phone, press(voiceSession.id, `Another press ${label}`)),
        mark(phone, voiceSession.id, saved.message.id),
      ]);
      // A deadlock victim or a lock timeout would show here as a rejection or a 500.
      expect(settled.filter(item => item.status === 'rejected')).toEqual([]);
      const [a, composite, added] = settled.map(item => (item as PromiseFulfilledResult<unknown>).value) as [Awaited<ReturnType<typeof post>>, Awaited<ReturnType<typeof post>>, { applied: boolean }];
      expect([a.statusCode, composite.statusCode].sort()).toEqual([200, 409]);
      expect((a.statusCode === 409 ? a : composite).json()).toMatchObject({ code: 'draft_already_sent' });
      const state = await draftState();
      // Whichever Send came first, the passage added behind them is still in the draft, and P is in the sent words or in the draft, never both and never neither.
      const sentText = a.statusCode === 200 ? texts[0]! : texts[1]!;
      expect(await danMessages(sentText)).toHaveLength(1);
      expect(await danMessages(a.statusCode === 200 ? texts[1]! : texts[0]!)).toEqual([]);
      if (added.applied) expect(state?.text).toContain(next);
      expect((state?.text ?? '').includes(passages[0]!) !== (sentText === texts[1])).toBe(true);
      expect(await markedAt(saved.message.id)).toHaveLength(1);
    }
  });

  // The lookup reads stored rows only. Rows are written straight into SQL only where the store cannot write them: a Jarvis message in another conversation, a partial or visual-only message.
  const read = (app: Replica, id: string, query = '') => app.inject({ method: 'GET', url: `/conversation/submissions/${id}${query}`, headers });
  const rawJarvis = (sessionId: string, row: { text: string; key?: string; replyTo?: string; interrupted?: boolean }) => control.request()
    .input('sessionId', sql.BigInt, BigInt(sessionId)).input('text', sql.NVarChar(sql.MAX), row.text).input('key', sql.NVarChar(128), row.key ?? null)
    .input('interrupted', sql.Bit, row.interrupted === true)
    .input('metadata', sql.NVarChar(sql.MAX), row.replyTo === undefined ? null : JSON.stringify({ replyToTurnId: row.replyTo }))
    .query(`INSERT INTO dbo.messages (jarvis_session_id, role, text, interrupted, source_item_id, metadata)
      VALUES (@sessionId, N'jarvis', @text, @interrupted, @key, @metadata)`);
  const history = (sessionId: string, count: number) => control.request().input('sessionId', sql.BigInt, BigInt(sessionId)).input('count', sql.Int, count)
    .query(`WITH numbers AS (SELECT TOP (@count) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n FROM sys.all_columns AS a CROSS JOIN sys.all_columns AS b)
      INSERT INTO dbo.messages (jarvis_session_id, role, text, model, metadata)
      SELECT @sessionId, CASE WHEN n % 2 = 0 THEN N'jarvis' ELSE N'dan' END, CONCAT(N'Later ', n), NULL,
        CASE WHEN n % 2 = 0 THEN CONCAT(N'{"replyToTurnId":"', n + 900000000, N'"}') END FROM numbers`);

  it('names one press by its ID through the real lookup route after more than 200 later messages and a restart, and only a final reply that carries its own link', async () => {
    const label = randomUUID();
    const [chatSession, otherChat, voiceSession, otherVoice] = await Promise.all([windows.createSession(chat), windows.createSession(chat), windows.createSession(voice), windows.createSession(voice)]);
    const idle = agentFor(false);
    const chatPress = async (text: string, kind: 'turn' | 'steer', turnId?: string) => {
      const id = randomUUID();
      const message = await windows.addMessage({ sessionId: chatSession.id, role: 'dan', text, model: null,
        submission: { owner, id, kind, payloadHash: submissionPayloadHash(text), ...(turnId === undefined ? {} : { turnId }) } });
      return { id, messageId: message!.id };
    };
    const reply = async (replyToTurnId: string) => (await windows.addMessage({ sessionId: chatSession.id, role: 'jarvis', text: `Reply ${label}`, model: 'm', replyToTurnId }))!.id;
    const answer = async (rootMessageId: string, text = `Spoken ${label}`) => idOf(await saveTypedAnswer(windows, { owner, sessionId: voiceSession.id, requestMessageId: rootMessageId, text, model: 'm' }));
    const app = replica(windowsPool, idle.agent);
    const answerOf = async (id: string) => (await read(app, id)).json<{ answerMessageId?: string }>().answerMessageId;

    // Chat: a turn is answered by the final reply that names it, and its steer shares that answer.
    const answered = await chatPress(`Chat ${label}`, 'turn');
    const finalReply = await reply(answered.messageId);
    const steered = await chatPress(`Steer ${label}`, 'steer', answered.messageId);
    // A press whose own reply never completed: a stopped or partial reply, a later reply to another turn and a reply stored in another conversation name nothing.
    const lonely = await chatPress(`Lonely ${label}`, 'turn');
    await windows.addMessage({ sessionId: chatSession.id, role: 'jarvis', text: 'Partial', model: 'm', interrupted: true });
    await reply(answered.messageId);
    await rawJarvis(otherChat.id, { text: 'Elsewhere', replyTo: lonely.messageId });
    expect(await answerOf(lonely.id)).toBeUndefined();
    expect(await answerOf(answered.id)).toBe(finalReply);
    expect(await answerOf(steered.id)).toBe(finalReply);

    // Voice: stored only, answered, never dispatched, and never dispatched followed by a real answer.
    const stored = await storeRoot(voiceSession.id, `Stored ${label}`);
    const spoken = await storeRoot(voiceSession.id, `Spoken ${label}`);
    // A correction can only join a turn that is not answered yet; the root's answer then names nothing for it.
    const joined = press(voiceSession.id, `Correct it ${label}`, { joins: spoken.messageId });
    const correction = idOf(await saveVoicePress(windows, joined));
    const spokenAnswer = await answer(spoken.messageId);
    expect(await mark(windows, voiceSession.id, spoken.messageId)).toEqual({ status: 'unavailable', reason: 'answered' });
    const dropped = await storeRoot(voiceSession.id, `Dropped ${label}`);
    expect(await mark(windows, voiceSession.id, dropped.messageId)).toEqual({ status: 'stored' });
    const followed = await storeRoot(voiceSession.id, `Followed ${label}`);
    expect(await mark(windows, voiceSession.id, followed.messageId)).toEqual({ status: 'stored' });
    const followedAnswer = await answer(followed.messageId);

    // An unlinked partial transcript, a visual-only message and a message with the right key in another conversation are not its answer;
    // only the genuine final reply, stored under the exact key in this conversation, is. A partial saved under that key itself cannot be told apart in SQL,
    // so that case stays with the relay.
    const partial = await storeRoot(voiceSession.id, `Partial ${label}`);
    await rawJarvis(voiceSession.id, { text: 'Add bre', key: `transcript:${label}`, interrupted: true });
    await rawJarvis(voiceSession.id, { text: 'The page', key: `html-delivery:${label}` });
    await rawJarvis(otherVoice.id, { text: 'Added.', key: `typed-answer:${partial.messageId}` });
    expect(await answerOf(partial.press.id)).toBeUndefined();
    const genuine = await answer(partial.messageId, `Added ${label}`);
    expect(await answerOf(partial.press.id)).toBe(genuine);

    // Well beyond any History page, so each press is an older entry.
    await Promise.all([history(chatSession.id, 600), history(voiceSession.id, 600)]);

    const fields = (kind: string, channel: string, sessionId: string, messageId: string, extra: Record<string, unknown> = {}) =>
      ({ kind, channel, sessionId, messageId, sourceTurnId: messageId, ...extra });
    const expected: Array<[string, string, Record<string, unknown>]> = [
      ['chat turn with its reply', answered.id, fields('turn', 'chat', chatSession.id, answered.messageId, { answerMessageId: finalReply })],
      ['chat steer', steered.id, fields('steer', 'chat', chatSession.id, steered.messageId, { sourceTurnId: answered.messageId, answerMessageId: finalReply })],
      ['chat turn without its reply', lonely.id, fields('turn', 'chat', chatSession.id, lonely.messageId)],
      ['voice stored only', stored.press.id, fields('voice', 'voice', voiceSession.id, stored.messageId)],
      ['voice answered', spoken.press.id, fields('voice', 'voice', voiceSession.id, spoken.messageId, { answerMessageId: spokenAnswer })],
      ['voice correction', joined.id, fields('voice', 'voice', voiceSession.id, correction, { sourceTurnId: spoken.messageId })],
      ['voice never dispatched', dropped.press.id, fields('voice', 'voice', voiceSession.id, dropped.messageId, { dispatch: 'undispatched' })],
      ['voice never dispatched, then answered', followed.press.id, fields('voice', 'voice', voiceSession.id, followed.messageId, { dispatch: 'undispatched', answerMessageId: followedAnswer })],
      ['voice partial, then the final reply', partial.press.id, fields('voice', 'voice', voiceSession.id, partial.messageId, { answerMessageId: genuine })],
    ];
    const restarted = new sql.ConnectionPool({ ...configuration, database });
    await restarted.connect();
    try {
      const back = replica(restarted, idle.agent);
      for (const lookup of [app, back]) {
        const seen = await Promise.all(expected.map(async ([name, id]) => [name, (await read(lookup, id)).json()] as const));
        expect(seen).toEqual(expected.map(([name, id, body]) => [name, { submissionId: id, ...body }]));
      }
      expect(await Promise.all([[chatSession.id, answered.messageId], [voiceSession.id, stored.messageId]].map(async ([id, oldest]) => (await control.request()
        .input('sessionId', sql.BigInt, BigInt(id!)).input('oldest', sql.BigInt, BigInt(oldest!))
        .query<{ later: number }>('SELECT COUNT(*) AS later FROM dbo.messages WHERE jarvis_session_id = @sessionId AND id > @oldest')).recordset[0]!.later > 200))).toEqual([true, true]);
    } finally { await restarted.close(); }
    expect(idle.calls).toEqual([]);
  });

  it('answers while a save waits on the owner receipt lock, keeps other owners and test conversations out, and refuses a press described as another', async () => {
    const label = randomUUID();
    const [session, other, testSession] = await Promise.all([windows.createSession(voice), windows.createSession(voice), windows.createSession(chat)]);
    const idle = agentFor(false);
    const app = replica(windowsPool, idle.agent);
    const stranger = replica(windowsPool, idle.agent, randomUUID());
    const known = await storeRoot(session.id, `Known ${label}`);
    const unknownBody = (await read(app, randomUUID())).json();
    expect(unknownBody).toMatchObject({ code: 'submission_unknown' });

    // The read takes no lock of its own: it answers while a writer of the owner holds the receipt lock and another save waits behind it.
    const waiting = press(session.id, `Waiting ${label}`);
    const release = await holdOwnerLock(owner);
    const pending = saveVoicePress(phone, waiting);
    let finished = false;
    void pending.then(() => { finished = true; }, () => { finished = true; });
    try {
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(finished).toBe(false);
      const [found, missing] = await Promise.all([read(app, known.press.id), read(app, waiting.id)]);
      expect([found.statusCode, missing.statusCode]).toEqual([200, 404]);
      expect(found.headers['cache-control']).toBe('no-store');
      expect(missing.json()).toEqual({ ...unknownBody, submissionId: waiting.id });
    } finally { await release(); }
    const saved = await pending;
    expect(saved).toMatchObject({ status: 'stored' });
    expect((await read(app, waiting.id.toUpperCase())).json()).toEqual({
      submissionId: waiting.id.toUpperCase(), kind: 'voice', channel: 'voice', sessionId: session.id, messageId: idOf(saved), sourceTurnId: idOf(saved),
    });

    // Another principal, another owner's receipt and a runtime-test conversation answer exactly as an ID that was never used.
    const foreign = randomUUID();
    const otherOwner = randomUUID();
    await phone.addMessage({ sessionId: other.id, role: 'dan', text: `Theirs ${label}`, model: null,
      submission: { owner: otherOwner, id: foreign, kind: 'turn', payloadHash: submissionPayloadHash(`Theirs ${label}`) } });
    const testId = randomUUID();
    await windows.addMessage({ sessionId: testSession.id, role: 'dan', text: `Test ${label}`, model: null,
      submission: { owner, id: testId, kind: 'turn', payloadHash: submissionPayloadHash(`Test ${label}`) } });
    expect((await read(app, testId)).statusCode).toBe(200);
    await control.request().input('sessionId', sql.BigInt, BigInt(testSession.id)).input('owner', sql.UniqueIdentifier, owner)
      .query(`INSERT INTO dbo.session_runtime_tests (jarvis_session_id, owner_object_id, runtime_test) VALUES (@sessionId, @owner, N'current')`);
    for (const [name, lookup, id] of [['another principal', stranger, known.press.id], ['another owner', app, foreign], ['a test conversation', app, testId]] as const) {
      const refused = await read(lookup, id);
      expect([name, refused.statusCode, refused.json()]).toEqual([name, 404, { ...unknownBody, submissionId: id }]);
    }

    // A press described as another one is a conflict that carries nothing stored, and an invalid ID or description is refused before any read.
    for (const query of [`?sessionId=${other.id}`, '?channel=chat', '?kind=turn', `?sourceTurnId=${BigInt(known.messageId) + 1n}`]) {
      const refused = await read(app, known.press.id, query);
      expect([query, refused.statusCode, refused.json()]).toEqual([query, 409, expect.objectContaining({ code: 'submission_conflict', submissionId: known.press.id })]);
      expect(Object.keys(refused.json()).sort()).toEqual(['code', 'error', 'submissionId']);
    }
    expect((await read(app, known.press.id, `?sessionId=${session.id}&channel=voice&kind=voice&sourceTurnId=${known.messageId}`)).statusCode).toBe(200);
    expect((await read(app, 'not-an-id')).statusCode).toBe(400);
    expect((await read(app, known.press.id, '?sessionId=abc')).statusCode).toBe(400);
    expect(idle.calls).toEqual([]);
  });

  it('adds the draft handoff columns to existing drafts, claims nothing for them and refuses to roll back while a marker exists', async () => {
    const wanted = ['0112_conversation_drafts.sql', '0152_conversation_draft_sent.sql', '0156_conversation_draft_handoff.sql'];
    const small = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
    await administrator.request().batch(`CREATE DATABASE [${small}];`);
    const connection = new sql.ConnectionPool({ ...configuration, database: small });
    try {
      await connection.connect();
      const migrations = (await readMigrations()).filter(migration => wanted.includes(migration.name));
      expect(migrations.map(migration => migration.name)).toEqual(wanted);
      expect(await applyMigrations(connection, migrations.slice(0, 2))).toEqual(wanted.slice(0, 2));
      const [typing, sent] = [randomUUID(), randomUUID()];
      for (const [who, revision, text, sentRevision, sentMessageId] of [[typing, 2, 'typed before the upgrade', null, null], [sent, 5, '', 4, 41]] as const) {
        await connection.request().input('owner', sql.UniqueIdentifier, who).input('revision', sql.Int, revision).input('text', sql.NVarChar(sql.MAX), text)
          .input('sentRevision', sql.Int, sentRevision).input('sentMessageId', sql.BigInt, sentMessageId)
          .query('INSERT dbo.conversation_drafts (owner_object_id, revision, draft_text, sent_revision, sent_message_id) VALUES (@owner, @revision, @text, @sentRevision, @sentMessageId)');
      }
      const row = async (who: string) => (await connection.request().input('owner', sql.UniqueIdentifier, who)
        .query<{ text: string; revision: number; sentRevision: number | null; sentMessageId: string | null; handoff: number | null; superseded: number | null }>(
          `SELECT draft_text AS text, revision, sent_revision AS sentRevision, CONVERT(varchar(20), sent_message_id) AS sentMessageId,
            handoff_revision AS handoff, superseded_revision AS superseded FROM dbo.conversation_drafts WHERE owner_object_id = @owner`)).recordset[0];
      const columns = async () => (await connection.request().query<{ name: string; type: string; length: number; nullable: boolean }>(
        `SELECT name, TYPE_NAME(system_type_id) AS type, max_length AS length, is_nullable AS nullable FROM sys.columns
        WHERE object_id = OBJECT_ID(N'dbo.conversation_drafts') AND name IN (N'handoff_revision', N'handoff_id', N'handoff_start', N'handoff_digest', N'superseded_revision')
        ORDER BY name`)).recordset;
      const clear = () => connection.request().query(
        'UPDATE dbo.conversation_drafts SET handoff_revision = NULL, handoff_id = NULL, handoff_start = NULL, handoff_digest = NULL, superseded_revision = NULL');

      expect(await applyMigrations(connection, migrations)).toEqual([wanted[2]]);
      expect(await columns()).toEqual([
        { name: 'handoff_digest', type: 'char', length: 64, nullable: true },
        { name: 'handoff_id', type: 'nvarchar', length: 400, nullable: true },
        { name: 'handoff_revision', type: 'int', length: 4, nullable: true },
        { name: 'handoff_start', type: 'int', length: 4, nullable: true },
        { name: 'superseded_revision', type: 'int', length: 4, nullable: true },
      ]);
      // Drafts written before the upgrade keep their words, revision and sent marker and claim nothing. Only this migration is applied here, so the
      // rows are read as they are; the backend that reads them needs the run column of the next migration too.
      expect(await row(typing)).toEqual({ text: 'typed before the upgrade', revision: 2, sentRevision: null, sentMessageId: null, handoff: null, superseded: null });
      expect(await row(sent)).toEqual({ text: '', revision: 5, sentRevision: 4, sentMessageId: '41', handoff: null, superseded: null });

      const down = await readDownMigration(wanted[2]!);
      // Either marker is the evidence that a composite revision was already sent without its passage: the rollback refuses and changes nothing.
      for (const marker of [`handoff_revision = 3, handoff_id = N'stop-1', handoff_start = 0, handoff_digest = REPLICATE('b', 64)`, 'superseded_revision = 2']) {
        await connection.request().input('owner', sql.UniqueIdentifier, typing).query(`UPDATE dbo.conversation_drafts SET ${marker} WHERE owner_object_id = @owner`);
        await expect(revertMigration(connection, migrations, down)).rejects.toThrow(/Draft handoff or superseded-revision markers exist/u);
        expect(await columns()).toHaveLength(5);
        expect((await row(typing))).toMatchObject({ handoff: marker.startsWith('handoff') ? 3 : null, superseded: marker.startsWith('handoff') ? null : 2 });
        expect((await connection.request().query<{ name: string }>('SELECT name FROM dbo.schema_migrations ORDER BY name')).recordset.map(item => item.name)).toEqual(wanted);
        await clear();
      }
      expect(await revertMigration(connection, migrations, down)).toBe(wanted[2]);
      expect(await columns()).toEqual([]);
      const kept = await connection.request().query<{ revision: number; sentRevision: number | null }>(
        'SELECT revision, sent_revision AS sentRevision FROM dbo.conversation_drafts ORDER BY revision');
      expect(kept.recordset).toEqual([{ revision: 2, sentRevision: null }, { revision: 5, sentRevision: 4 }]);
      expect(await applyMigrations(connection, migrations)).toEqual([wanted[2]]);
      expect(await row(typing)).toMatchObject({ revision: 2, handoff: null, superseded: null });
    } finally {
      await connection.close();
      await administrator.request().batch(`ALTER DATABASE [${small}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${small}];`);
    }
  });

  it('adds the nullable draft handoff run after the handoff columns, keeps older drafts readable and sendable, and stores only a JSON array', async () => {
    const wanted = ['0112_conversation_drafts.sql', '0152_conversation_draft_sent.sql', '0156_conversation_draft_handoff.sql', '0157_conversation_draft_handoff_run.sql'];
    const small = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
    await administrator.request().batch(`CREATE DATABASE [${small}];`);
    const connection = new sql.ConnectionPool({ ...configuration, database: small });
    try {
      await connection.connect();
      const migrations = (await readMigrations()).filter(migration => wanted.includes(migration.name));
      expect(migrations.map(migration => migration.name)).toEqual(wanted);
      expect(await applyMigrations(connection, migrations.slice(0, 3))).toEqual(wanted.slice(0, 3));
      // The drafts of a deployment that has the handoff columns and not yet the run: one Dan was typing, and one holding a stopped passage.
      const label = randomUUID();
      const [base, passage] = [`Oat milk ${label}`, `Stopped at the oat milk shelf ${label}`];
      const composite = `${base}\n\n${passage}`;
      const digest = draftHandoffDigest(passage);
      const [typing, claimed] = [randomUUID(), randomUUID()];
      await connection.request().input('owner', sql.UniqueIdentifier, typing)
        .query(`INSERT dbo.conversation_drafts (owner_object_id, revision, draft_text) VALUES (@owner, 2, N'typed before the upgrade')`);
      await connection.request().input('owner', sql.UniqueIdentifier, claimed).input('text', sql.NVarChar(sql.MAX), composite)
        .input('id', sql.NVarChar(200), `stop-${label}`).input('start', sql.Int, base.length + 2).input('digest', sql.Char(64), digest)
        .query(`INSERT dbo.conversation_drafts (owner_object_id, revision, draft_text, handoff_revision, handoff_id, handoff_start, handoff_digest)
          VALUES (@owner, 4, @text, 4, @id, @start, @digest)`);
      const runOf = async (who: string) => (await connection.request().input('owner', sql.UniqueIdentifier, who)
        .query<{ run: string | null }>('SELECT handoff_run AS run FROM dbo.conversation_drafts WHERE owner_object_id = @owner')).recordset[0]?.run;
      const setRun = (who: string, run: string | null) => connection.request().input('owner', sql.UniqueIdentifier, who).input('run', sql.NVarChar(sql.MAX), run)
        .query('UPDATE dbo.conversation_drafts SET handoff_run = @run WHERE owner_object_id = @owner');
      const column = async () => (await connection.request().query<{ type: string; length: number; nullable: boolean }>(
        `SELECT TYPE_NAME(system_type_id) AS type, max_length AS length, is_nullable AS nullable FROM sys.columns
        WHERE object_id = OBJECT_ID(N'dbo.conversation_drafts') AND name = N'handoff_run'`)).recordset;
      const constraints = async () => (await connection.request().query<{ definition: string }>(
        `SELECT definition FROM sys.check_constraints WHERE parent_object_id = OBJECT_ID(N'dbo.conversation_drafts') AND name = N'CK_conversation_drafts_handoff_run'`)).recordset;
      const ledger = async () => (await connection.request().query<{ name: string }>('SELECT name FROM dbo.schema_migrations ORDER BY name')).recordset.map(item => item.name);
      const consume = async (who: string, revision: number, messageId: string) => {
        const transaction = new sql.Transaction(connection);
        await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
        try {
          await consumeDraft(transaction, { owner: who, revision, remainder: (draft, sent) => draftHandoffPolicy.remainderAfterSend(draft, sent) }, messageId);
          await transaction.commit();
        } catch (error) { await transaction.rollback(); throw error; }
      };
      const row = async (who: string) => (await connection.request().input('owner', sql.UniqueIdentifier, who)
        .query<{ text: string; revision: number; sentRevision: number | null; sentMessageId: string | null; superseded: number | null; handoff: number | null }>(
          `SELECT draft_text AS text, revision, sent_revision AS sentRevision, CONVERT(varchar(20), sent_message_id) AS sentMessageId,
            superseded_revision AS superseded, handoff_revision AS handoff FROM dbo.conversation_drafts WHERE owner_object_id = @owner`)).recordset[0];

      expect(await applyMigrations(connection, migrations)).toEqual([wanted[3]]);
      expect(await column()).toEqual([{ type: 'nvarchar', length: -1, nullable: true }]);
      expect(await constraints()).toEqual([{ definition: expect.stringMatching(/isjson/iu) }]);
      expect([await runOf(typing), await runOf(claimed)]).toEqual([null, null]);

      // Nothing was rewritten: the backend reads both drafts as before, and a passage from before the upgrade is a run of one.
      const store = createConversationStore(connection);
      expect(await store.readDraft!(typing)).toEqual({ text: 'typed before the upgrade', revision: 2 });
      expect(await store.readDraft!(claimed)).toEqual({ text: composite, revision: 4, handoff: { id: `stop-${label}`, digest, start: base.length + 2 } });
      await consume(typing, 2, '42');
      expect(await row(typing)).toEqual({ text: '', revision: 3, sentRevision: 2, sentMessageId: '42', superseded: null, handoff: null });
      // The revision before the passage is sent late: the passage stays at a new revision and the composite is superseded, with no run column written.
      await consume(claimed, 3, '43');
      expect(await row(claimed)).toEqual({ text: passage, revision: 5, sentRevision: 3, sentMessageId: '43', superseded: 4, handoff: 4 });
      expect(await runOf(claimed)).toBeNull();

      // The column holds a JSON array or nothing: an object, a scalar, the word null, broken JSON and an empty string are all refused, and the row is unchanged.
      const entry = `[{"revision":3,"start":0,"digest":"${'b'.repeat(64)}"}]`;
      for (const accepted of [entry, '[]', null]) {
        await setRun(typing, accepted);
        expect(await runOf(typing)).toBe(accepted);
      }
      await setRun(typing, entry);
      for (const refused of ['{"revision":3,"start":0}', '"text"', '7', 'null', '[{"revision":3', '']) {
        await expect(setRun(typing, refused)).rejects.toThrow(/CK_conversation_drafts_handoff_run/u);
        expect(await runOf(typing)).toBe(entry);
      }

      // The rollback refuses while any run exists, with its own error number, and changes nothing.
      const down = await readDownMigration(wanted[3]!);
      const refusal = async (name: string) => {
        const error = await revertMigration(connection, migrations, await readDownMigration(name)).then(() => undefined, (failure: unknown) => failure as { number?: number; message?: string });
        return { number: error?.number, message: error?.message };
      };
      expect(await refusal(wanted[3]!)).toEqual({ number: 51157, message: expect.stringMatching(/Draft handoff runs exist/u) });
      expect(await column()).toHaveLength(1);
      expect(await constraints()).toHaveLength(1);
      expect(await runOf(typing)).toBe(entry);
      expect(await ledger()).toEqual(wanted);
      await setRun(typing, null);
      // The markers of the migration below are not this migration's evidence: reversing the run column leaves them, and then that migration refuses.
      expect(await revertMigration(connection, migrations, down)).toBe(wanted[3]);
      expect(await column()).toEqual([]);
      expect(await constraints()).toEqual([]);
      expect(await ledger()).toEqual(wanted.slice(0, 3));
      expect(await row(claimed)).toMatchObject({ revision: 5, superseded: 4, handoff: 4 });
      expect(await refusal(wanted[2]!)).toEqual({ number: 51156, message: expect.stringMatching(/Draft handoff or superseded-revision markers exist/u) });
      expect(await applyMigrations(connection, migrations)).toEqual([wanted[3]]);
      expect(await row(claimed)).toMatchObject({ revision: 5, superseded: 4, handoff: 4 });
      expect(await runOf(claimed)).toBeNull();
    } finally {
      await connection.close();
      await administrator.request().batch(`ALTER DATABASE [${small}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${small}];`);
    }
  });

  it('adds the nullable undispatched marker right after the typed Voice press kind, keeps saved receipts unmarked and still accepts writes that do not know it', async () => {
    const [receipt, voicePress, marker] = ['0153_conversation_submissions.sql', '0154_conversation_voice_press.sql', '0155_conversation_voice_press_undispatched.sql'];
    const names = (await readMigrations()).map(migration => migration.name);
    expect(names.indexOf(marker)).toBe(names.indexOf(voicePress) + 1);
    const small = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
    await administrator.request().batch(`CREATE DATABASE [${small}];`);
    const connection = new sql.ConnectionPool({ ...configuration, database: small });
    try {
      await connection.connect();
      const migrations = (await readMigrations()).filter(migration => [receipt, voicePress, marker].includes(migration.name));
      const insert = () => connection.request().input('owner', sql.UniqueIdentifier, owner).input('id', sql.UniqueIdentifier, randomUUID())
        .query(`INSERT dbo.conversation_submissions (owner_object_id, submission_id, payload_hash, kind, session_id, message_id, turn_message_id)
          VALUES (@owner, @id, REPLICATE('a', 64), N'voice', 1, 2, 2)`);
      const markers = async () => (await connection.request().query<{ at: Date | null }>('SELECT undispatched_at AS at FROM dbo.conversation_submissions')).recordset.map(row => row.at);

      expect(await applyMigrations(connection, migrations.slice(0, 2))).toEqual([receipt, voicePress]);
      await insert();
      expect(await applyMigrations(connection, migrations)).toEqual([marker]);
      const column = (await connection.request().query<{ nullable: boolean; type: string; scale: number }>(
        `SELECT is_nullable AS nullable, TYPE_NAME(system_type_id) AS type, scale FROM sys.columns
        WHERE object_id = OBJECT_ID(N'dbo.conversation_submissions') AND name = N'undispatched_at'`)).recordset;
      expect(column).toEqual([{ nullable: true, type: 'datetime2', scale: 3 }]);
      // A press saved before the column existed, and one written by a server that does not name it, read as unknown.
      await insert();
      expect(await markers()).toEqual([null, null]);
    } finally {
      await connection.close();
      await administrator.request().batch(`ALTER DATABASE [${small}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${small}];`);
    }
  });

  it('adds the receipt table right after the sent-revision guard, keeps its keys and rolls back to nothing', async () => {
    const [guard, receipt] = ['0152_conversation_draft_sent.sql', '0153_conversation_submissions.sql'];
    const names = (await readMigrations()).map(migration => migration.name);
    expect(names.indexOf(receipt)).toBe(names.indexOf(guard) + 1);
    const small = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
    await administrator.request().batch(`CREATE DATABASE [${small}];`);
    const connection = new sql.ConnectionPool({ ...configuration, database: small });
    try {
      await connection.connect();
      const migrations = (await readMigrations()).filter(migration => migration.name === receipt);
      const keys = async () => (await connection.request().query<{ name: string; columns: string }>(
        `SELECT i.name, STRING_AGG(c.name, N', ') WITHIN GROUP (ORDER BY ic.key_ordinal) AS columns
        FROM sys.indexes AS i INNER JOIN sys.index_columns AS ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
        INNER JOIN sys.columns AS c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
        WHERE i.object_id = OBJECT_ID(N'dbo.conversation_submissions') GROUP BY i.name ORDER BY i.name`)).recordset;
      const insert = (who: string, id: string, kind: string) => connection.request()
        .input('owner', sql.UniqueIdentifier, who).input('id', sql.UniqueIdentifier, id).input('kind', sql.VarChar(8), kind)
        .query(`INSERT dbo.conversation_submissions (owner_object_id, submission_id, payload_hash, kind, session_id, message_id, turn_message_id)
          VALUES (@owner, @id, REPLICATE('a', 64), @kind, 1, 2, 2)`);

      expect(await applyMigrations(connection, migrations)).toEqual([receipt]);
      expect(await keys()).toEqual([
        { name: 'IX_conversation_submissions_message', columns: 'owner_object_id, message_id' },
        { name: 'PK_conversation_submissions', columns: 'owner_object_id, submission_id' },
      ]);
      const [who, id] = [randomUUID(), randomUUID()];
      await insert(who, id, 'steer');
      await expect(insert(who, id, 'turn')).rejects.toThrow(/PK_conversation_submissions/u);
      await expect(insert(randomUUID(), randomUUID(), 'edit')).rejects.toThrow(/CK_conversation_submissions_kind/u);
      await insert(randomUUID(), id, 'turn');

      // The receipts are the duplicate-write evidence: the rollback refuses and leaves the table, its keys and its rows as they were.
      const receipts = async () => (await connection.request().query<{ count: number }>('SELECT COUNT(*) AS count FROM dbo.conversation_submissions')).recordset[0]?.count;
      await expect(revertMigration(connection, migrations, await readDownMigration(receipt))).rejects.toThrow(/Chat submission receipts exist/u);
      expect(await receipts()).toBe(2);
      expect(await keys()).toHaveLength(2);
      await connection.request().query('DELETE dbo.conversation_submissions');
      expect(await revertMigration(connection, migrations, await readDownMigration(receipt))).toBe(receipt);
      expect(await keys()).toEqual([]);
      expect(await applyMigrations(connection, migrations)).toEqual([receipt]);
      expect(await keys()).toHaveLength(2);
    } finally {
      await connection.close();
      await administrator.request().batch(`ALTER DATABASE [${small}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${small}];`);
    }
  });

  it('adds the typed Voice press kind right after the receipt table, keeps its receipts and refuses to roll back while a press exists', async () => {
    const [receipt, voicePress] = ['0153_conversation_submissions.sql', '0154_conversation_voice_press.sql'];
    const names = (await readMigrations()).map(migration => migration.name);
    expect(names.indexOf(voicePress)).toBe(names.indexOf(receipt) + 1);
    const small = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
    await administrator.request().batch(`CREATE DATABASE [${small}];`);
    const connection = new sql.ConnectionPool({ ...configuration, database: small });
    try {
      await connection.connect();
      const migrations = (await readMigrations()).filter(migration => migration.name === receipt || migration.name === voicePress);
      const insert = (id: string, kind: string) => connection.request()
        .input('owner', sql.UniqueIdentifier, owner).input('id', sql.UniqueIdentifier, id).input('kind', sql.VarChar(8), kind)
        .query(`INSERT dbo.conversation_submissions (owner_object_id, submission_id, payload_hash, kind, session_id, message_id, turn_message_id)
          VALUES (@owner, @id, REPLICATE('a', 64), @kind, 1, 2, 2)`);
      const kinds = async () => (await connection.request().query<{ kind: string }>('SELECT kind FROM dbo.conversation_submissions ORDER BY kind')).recordset.map(row => row.kind);
      const ledger = async () => (await connection.request().query<{ name: string }>('SELECT name FROM dbo.schema_migrations ORDER BY name')).recordset.map(row => row.name);

      expect(await applyMigrations(connection, migrations.slice(0, 1))).toEqual([receipt]);
      await insert(randomUUID(), 'turn');
      await insert(randomUUID(), 'steer');
      await expect(insert(randomUUID(), 'voice')).rejects.toThrow(/CK_conversation_submissions_kind/u);

      // The receipts of Send and Steer survive the widening, and the new kind is accepted from then on.
      expect(await applyMigrations(connection, migrations)).toEqual([voicePress]);
      expect(await kinds()).toEqual(['steer', 'turn']);
      await insert(randomUUID(), 'voice');
      await expect(insert(randomUUID(), 'edit')).rejects.toThrow(/CK_conversation_submissions_kind/u);

      // A press that was saved is the evidence that its words were not stored twice: the rollback keeps it and the ledger as they were.
      await expect(revertMigration(connection, migrations, await readDownMigration(voicePress))).rejects.toThrow(/Typed Voice press receipts exist/u);
      expect(await kinds()).toEqual(['steer', 'turn', 'voice']);
      expect(await ledger()).toEqual([receipt, voicePress]);

      await connection.request().query(`DELETE dbo.conversation_submissions WHERE kind = 'voice'`);
      expect(await revertMigration(connection, migrations, await readDownMigration(voicePress))).toBe(voicePress);
      expect(await ledger()).toEqual([receipt]);
      expect(await kinds()).toEqual(['steer', 'turn']);
      await expect(insert(randomUUID(), 'voice')).rejects.toThrow(/CK_conversation_submissions_kind/u);
      expect(await applyMigrations(connection, migrations)).toEqual([voicePress]);
      await insert(randomUUID(), 'voice');
    } finally {
      await connection.close();
      await administrator.request().batch(`ALTER DATABASE [${small}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${small}];`);
    }
  });

  it('rolls the Chat migrations back newest first: each refuses while its evidence exists and an unused schema reverses cleanly', async () => {
    const order = ['0112_conversation_drafts.sql', '0152_conversation_draft_sent.sql', '0153_conversation_submissions.sql', '0154_conversation_voice_press.sql', '0155_conversation_voice_press_undispatched.sql', '0156_conversation_draft_handoff.sql', '0157_conversation_draft_handoff_run.sql'];
    const migrations = (await readMigrations()).filter(migration => order.includes(migration.name));
    expect(migrations.map(migration => migration.name)).toEqual(order);
    // Newest first: what each down script protects, how to see it, and how an operator clears it after retaining a copy.
    const guards = [
      { name: order[6]!, refusal: /Draft handoff runs exist/u, evidence: `SELECT CONCAT(handoff_revision, ':', JSON_VALUE(handoff_run, '$[0].revision')) AS item FROM dbo.conversation_drafts WHERE handoff_run IS NOT NULL`, expected: ['3:3'], clear: 'UPDATE dbo.conversation_drafts SET handoff_run = NULL' },
      { name: order[5]!, refusal: /Draft handoff or superseded-revision markers exist/u, evidence: `SELECT CONCAT(handoff_revision, ':', handoff_id, ':', superseded_revision) AS item FROM dbo.conversation_drafts WHERE handoff_revision IS NOT NULL OR superseded_revision IS NOT NULL`, expected: ['3:stop-1:4'], clear: 'UPDATE dbo.conversation_drafts SET handoff_revision = NULL, handoff_id = NULL, handoff_start = NULL, handoff_digest = NULL, superseded_revision = NULL' },
      { name: order[4]!, refusal: /Undispatched Voice press markers exist/u, evidence: 'SELECT kind AS item FROM dbo.conversation_submissions WHERE undispatched_at IS NOT NULL', expected: ['voice'], clear: 'UPDATE dbo.conversation_submissions SET undispatched_at = NULL' },
      { name: order[3]!, refusal: /Typed Voice press receipts exist/u, evidence: `SELECT kind AS item FROM dbo.conversation_submissions WHERE kind = 'voice'`, expected: ['voice'], clear: `DELETE dbo.conversation_submissions WHERE kind = 'voice'` },
      { name: order[2]!, refusal: /Chat submission receipts exist/u, evidence: 'SELECT kind AS item FROM dbo.conversation_submissions', expected: ['turn'], clear: 'DELETE dbo.conversation_submissions' },
      { name: order[1]!, refusal: /Sent draft markers exist/u, evidence: `SELECT CONCAT(sent_revision, ':', sent_message_id) AS item FROM dbo.conversation_drafts WHERE sent_message_id IS NOT NULL`, expected: ['4:41'], clear: 'UPDATE dbo.conversation_drafts SET sent_revision = NULL, sent_message_id = NULL' },
    ];
    const inDatabase = async (body: (connection: sql.ConnectionPool) => Promise<void>) => {
      const small = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
      await administrator.request().batch(`CREATE DATABASE [${small}];`);
      const connection = new sql.ConnectionPool({ ...configuration, database: small });
      try {
        await connection.connect();
        await body(connection);
      } finally {
        await connection.close();
        await administrator.request().batch(`ALTER DATABASE [${small}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${small}];`);
      }
    };
    const ledger = async (connection: sql.ConnectionPool) => (await connection.request().query<{ name: string }>('SELECT name FROM dbo.schema_migrations ORDER BY name')).recordset.map(row => row.name);
    const items = async (connection: sql.ConnectionPool, query: string) => (await connection.request().query<{ item: string }>(query)).recordset.map(row => row.item);
    const revert = async (connection: sql.ConnectionPool, name: string) => revertMigration(connection, migrations, await readDownMigration(name));
    const objects = async (connection: sql.ConnectionPool) => (await connection.request().query<{ receipts: number | null; sentRevision: number | null; handoff: number | null; handoffRun: number | null }>(
      `SELECT OBJECT_ID(N'dbo.conversation_submissions', N'U') AS receipts, COL_LENGTH(N'dbo.conversation_drafts', N'sent_revision') AS sentRevision,
        COL_LENGTH(N'dbo.conversation_drafts', N'handoff_revision') AS handoff, COL_LENGTH(N'dbo.conversation_drafts', N'handoff_run') AS handoffRun`)).recordset[0];

    await inDatabase(async connection => {
      expect(await applyMigrations(connection, migrations)).toEqual(order);
      const insertReceipt = (kind: string) => connection.request().input('owner', sql.UniqueIdentifier, owner).input('id', sql.UniqueIdentifier, randomUUID()).input('kind', sql.VarChar(8), kind)
        .query(`INSERT dbo.conversation_submissions (owner_object_id, submission_id, payload_hash, kind, session_id, message_id, turn_message_id)
          VALUES (@owner, @id, REPLICATE('a', 64), @kind, 1, 2, 2)`);
      await insertReceipt('turn');
      await insertReceipt('voice');
      await connection.request().query(`UPDATE dbo.conversation_submissions SET undispatched_at = SYSUTCDATETIME() WHERE kind = N'voice'`);
      await connection.request().query(`INSERT dbo.conversation_drafts (owner_object_id, revision, draft_text, sent_revision, sent_message_id)
        VALUES (NEWID(), 5, N'', 4, 41), (NEWID(), 2, N'still typing', NULL, NULL)`);
      await connection.request().query(`UPDATE dbo.conversation_drafts SET handoff_revision = 3, handoff_id = N'stop-1', handoff_start = 0,
        handoff_digest = REPLICATE('b', 64), superseded_revision = 4, handoff_run = N'[{"revision":3,"start":0,"digest":"' + REPLICATE('b', 64) + N'"}]' WHERE sent_message_id = 41`);

      // Only the newest migration can be reverted, so the older guards are never reached around it.
      await expect(revert(connection, order[2]!)).rejects.toThrow(/Only the latest applied database migration can be reverted/u);

      for (const [index, guard] of guards.entries()) {
        const applied = order.slice(0, order.length - index);
        expect(await ledger(connection)).toEqual(applied);
        expect(await items(connection, guard.evidence)).toEqual(guard.expected);
        await expect(revert(connection, guard.name)).rejects.toThrow(guard.refusal);
        // The refusal rolled back with the ledger: the evidence, the schema and the history are exactly as they were.
        expect(await items(connection, guard.evidence)).toEqual(guard.expected);
        expect(await ledger(connection)).toEqual(applied);
        await connection.request().batch(guard.clear);
        expect(await revert(connection, guard.name)).toBe(guard.name);
      }
      expect(await ledger(connection)).toEqual([order[0]]);
      expect(await objects(connection)).toEqual({ receipts: null, sentRevision: null, handoff: null, handoffRun: null });
      expect(await items(connection, `SELECT draft_text AS item FROM dbo.conversation_drafts WHERE draft_text <> N'' ORDER BY draft_text`)).toEqual(['still typing']);
      expect(await applyMigrations(connection, migrations)).toEqual(order.slice(1));
    });

    // A schema nobody has used reverses cleanly, newest first, and applies again.
    await inDatabase(async connection => {
      expect(await applyMigrations(connection, migrations)).toEqual(order);
      for (const guard of guards) expect(await revert(connection, guard.name)).toBe(guard.name);
      expect(await ledger(connection)).toEqual([order[0]]);
      expect(await objects(connection)).toEqual({ receipts: null, sentRevision: null, handoff: null, handoffRun: null });
      expect(await applyMigrations(connection, migrations)).toEqual(order.slice(1));
      expect(await objects(connection)).toEqual({ receipts: expect.any(Number), sentRevision: 4, handoff: 4, handoffRun: -1 });
    });
  });
});

it('links History only to the task a confirmed create_task made from that same message', async () => {
  const store = createConversationStore(pool);
  const calls = createToolCallStore(pool);
  const tasks = createTaskStore(pool, { publish: () => {} });
  const project = (await pool.request().input('repo', sql.NVarChar(140), `owner/links-${randomUUID()}`).query<{ id: string }>(
    `INSERT dbo.projects (name, repo, default_branch, default_agent, policy, sandbox_size, tech)
     OUTPUT CONVERT(varchar(20), INSERTED.id) AS id VALUES (N'Links', @repo, N'main', N'codex', N'deliver_pr', N'1x2', N'node')`)).recordset[0]!.id;
  const chat = await store.createSession({ channel: 'chat', language: 'en' });
  const voice = await store.createSession({ channel: 'voice', language: 'en' });
  const say = async (sessionId: string) => (await store.addMessage({ sessionId, role: 'dan', text: 'Make tasks', model: null }))!.id;
  const first = await say(chat.id);
  const second = await say(voice.id);
  const made = async (originMessageId: string, title: string) =>
    (await tasks.create({ projectId: project, title, request: title, source: 'chat', originMessageId }))!.id;
  const lake = await made(first, 'Lake');
  const boat = await made(first, 'Boat');
  const tent = await made(second, 'Tent');
  const result = (id: string) => ({ task: { id, title: 'Made' }, issue: { number: 7 } });
  const record = (messageId: string, tool: string, value: unknown, outcome: 'ok' | 'error' | 'refused' = 'ok') =>
    calls.record({ messageId, tool, arguments: {}, result: value, outcome });

  await record(first, 'create_task', result(lake));
  await record(first, 'create_task', result(boat));
  // Nothing below proves a task: a failure, an unknown result, another message's task, no such task, an issue number,
  // a redacted result and other tools.
  await record(first, 'create_task', { error: 'The issue was created, but its task could not be queued.', outcomeUnknown: true }, 'error');
  await record(first, 'create_task', result(lake), 'error');
  await record(first, 'create_task', { ...result(lake), outcomeUnknown: true });
  await record(first, 'create_task', result(tent));
  await record(first, 'create_task', result('999999999'));
  await record(first, 'create_task', { issue: { number: Number(lake) } });
  await record(first, 'create_task', { redacted: true });
  await record(first, 'vault_task_create', result(lake));
  await record(first, 'set_task_model', result(lake));
  await record(second, 'create_task', result(tent));

  const linked = async (sessionId: string) =>
    (await store.getHistory({ sessionId, limit: 10 })).messages[0]!.toolCalls.map(call => call.taskId);
  expect(await linked(chat.id)).toEqual([lake, boat, null, null, null, null, null, null, null, null, null]);
  expect(await linked(voice.id)).toEqual([tent]);
  // Read from stored evidence: no row was rewritten.
  expect((await pool.request().input('first', sql.BigInt, BigInt(first)).input('second', sql.BigInt, BigInt(second)).query<{ rows: number }>(
    'SELECT COUNT(*) AS rows FROM dbo.tool_calls WHERE message_id IN (@first, @second) AND task_id IS NOT NULL')).recordset[0]!.rows).toBe(0);
});
