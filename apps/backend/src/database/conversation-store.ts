import { fencePiCommit, fencedPiStatement } from './pi-worker.js';
import { insertReplyNotificationDeliveries } from './reply-notification-outbox.js';
import { parseRuntimeTest, validateRuntimeSessionId } from '../core/runtime-session.js';
import { messageDraftWords } from '../core/messages.js';
import { createRuntimeSessionStore } from './runtime-session-store.js';
import sql from 'mssql';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { databaseReadRequest } from './wake-retry.js';
import { proactiveEvidence } from './pi-store.js';
import { defaultProactiveSettings } from '../proactive/store.js';
import { effectiveDailyOutreachLimit } from '../proactive/preferences.js';
import { consumeDraft, readDraft, writeDraft } from './conversation-drafts.js';
import { claimSubmission, lockMessageReceipt, lockOwnerReceipts, lockTypedAnswer, readSubmission, readSubmissionEvidence, recordSubmission } from './conversation-submissions.js';
import { decideTypedAnswer, decideUndispatched, typedAnswerSourceItemId, type SubmissionKind } from '../core/conversation-submissions.js';
import type {
  ConversationChannel,
  ConversationHistoryMessage,
  ConversationHistoryPage,
  LiveSpeechRow,
  ConversationSearchInput,
  ConversationLanguage,
  ConversationMessage,
  ConversationSteeringMessage,
  ConversationRole,
  ConversationSession,
  ConversationStore,
  ConversationToolCall,
  ConversationAttachmentReference,
  AddProactiveMessageResult,
  TypedAnswerResult,
  UndispatchedResult,
  ToldProactiveMessage,
} from '../core/conversation-store.js';
import { InvalidConversationAttachmentsError, isRealtimeBookingAnswer, isStoredVoiceAnswer, liveTranscriptQuote, liveTranscriptText } from '../core/conversation-store.js';
import {
  chatBlockLimits, filterNativeResultsForBlocks, isChatBlock, isNativeResults,
  type ChatBlock, type NativeResult,
} from '@jarvis/contracts';
import { trustedBlobHostFromEnvironment } from '../core/generated-view-validation.js';
import { normalizeVisualContext, persistedVisualContext } from '../core/visual-context.js';
import {
  safeReplyNotificationPreview,
  serializeReplyNotificationEvidence,
} from '../push/reply-notifications.js';

const conversationSearchSetupPath = fileURLToPath(
  new URL('../../../../db/migrations/setup/0032_conversation_search.sql', import.meta.url),
);
const execute = async <T>(request: sql.Request, signal: AbortSignal, work: () => Promise<T>): Promise<T> => {
  signal.throwIfAborted();
  const cancel = () => { request.cancel(); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const result = await work();
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
};

function searchTerms(query: string): string[] {
  return [...new Set(query.match(/[\p{L}\p{N}]{2,}/gu)?.map((term) => term.toLowerCase().slice(0, 64)) ?? [])].slice(0, 8);
}

interface SessionRow {
  id: string;
  channel: ConversationChannel;
  language: ConversationLanguage;
  started_at: Date;
  ended_at: Date | null;
  runtime_test?: unknown;
}

interface SessionIdRow extends SessionRow {
  id: string;
}

interface MessageRow {
  id: string;
  session_id: string;
  role: ConversationRole;
  text: string;
  model: string | null;
  at: Date;
  metadata?: string | null;
}

interface HistoryRow extends MessageRow {
  source_item_id: string | null;
  live_transcript: boolean;
  channel: ConversationChannel;
  language: ConversationLanguage;
  interrupted: boolean;
  voice_minutes: number | null;
  trimmed?: boolean;
}

// Older Live rows have only the server's speech key. Look up the partial action in the same session,
// independently of the page or search terms. It establishes risk, never ownership of these words.
const transcriptProjection = `CAST(CASE WHEN s.channel = N'voice' AND m.role = N'jarvis'
  AND m.source_item_id LIKE N'live-speech:%' AND m.source_item_id NOT LIKE N'live-speech:ordinary:%' AND (
    m.source_item_id LIKE N'live-speech:unverified:%' OR EXISTS (
      SELECT 1 FROM dbo.messages AS owner_message
      JOIN dbo.tool_calls AS tc ON tc.message_id = owner_message.id
      WHERE owner_message.jarvis_session_id = m.jarvis_session_id AND owner_message.role = N'dan'
        AND owner_message.id < m.id AND tc.tool = N'calendar_create_events'
        AND COALESCE(JSON_VALUE(CASE WHEN ISJSON(tc.result) = 1 THEN tc.result END, '$.activityStatus'),
          JSON_VALUE(CASE WHEN ISJSON(tc.result) = 1 THEN tc.result END, '$.status')) = N'partial'
    )
  ) THEN 1 ELSE 0 END AS bit) AS live_transcript`;

// Only the owner history route opts into these private presentation fields. A malformed entry loses
// only its decoration. SQL receipt identity, tool name and outcome remain authoritative.
export function withWorkEvidence(calls: ConversationToolCall[], metadata: string | null): ConversationToolCall[] {
  if (!metadata || !calls.length) return calls;
  try {
    const values = JSON.parse(metadata) as Record<string, unknown>;
    return calls.map(call => {
      const row = values?.['work_' + call.id];
      if (!row || typeof row !== 'object') return call;
      const { activityId, startedAt, endedAt, itemNames, incomplete } = row as Record<string, unknown>;
      if (typeof activityId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(activityId) ||
          typeof startedAt !== 'number' || typeof endedAt !== 'number' || !Number.isSafeInteger(startedAt) ||
          !Number.isSafeInteger(endedAt) || startedAt <= 0 || endedAt < startedAt) return call;
      return {
        ...call, activityId, startedAt, endedAt,
        ...(incomplete === true && call.outcome === 'ok' ? { incomplete: true as const } : {}),
        ...((call.outcome === 'ok' || call.status === 'partial') && Array.isArray(itemNames) && itemNames.length > 0 &&
          itemNames.length <= 3 && itemNames.every(name => typeof name === 'string' && name.trim() && name.length <= 100 &&
            !/\p{Cc}/u.test(name)) ? { itemNames } : {}),
      };
    });
  } catch { return calls; }
}

interface ToolCallRow {
  message_draft: string | null;
  id: string;
  message_id: string;
  tool: string;
  outcome: 'ok' | 'refused' | 'error';
  task_id: string | null;
  artifact_id: string | null;
  outcome_unknown: boolean;
  status: string | null;
}

function sessionFromRow(row: SessionRow): ConversationSession {
  const runtimeTest = row.runtime_test === null ? undefined : parseRuntimeTest(row.runtime_test);
  return {
    id: row.id,
    channel: row.channel,
    language: row.language,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    ...(runtimeTest === undefined ? {} : { runtimeTest }),
  };
}

function validReplyToTurnId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,18}$/u.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n;
}

function restoreArchivedImage(block: ChatBlock, trustedHost?: string): ChatBlock {
  if (!trustedHost || block.type !== 'voice-window' || !('view' in block.data)) return block;
  const { view } = block.data;
  if (view.renderer !== 'image' || view.source.id !== 'image_generation' || view.data.images.length !== 1) return block;
  const url = new URL(view.data.images[0]!.url);
  if (url.hostname !== trustedHost) return block;
  const imageId = /\/workspace-images\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.(?:png|webp|jpe?g)$/iu.exec(url.pathname)?.[1];
  return imageId ? { ...block, data: { imageArtifactId: imageId } } : block;
}

function messageFromRow(row: MessageRow): ConversationMessage {
  let visualContext;
  let replyToTurnId: string | undefined;
  let reminderItemId: string | undefined;
  let blocks: ChatBlock[] = [];
  let nativeResults: NativeResult[] | undefined;
  try {
    const metadata = row.metadata
      ? JSON.parse(row.metadata) as { visualContext?: unknown; blocks?: unknown; nativeResults?: unknown; replyToTurnId?: unknown; reminderItemId?: unknown }
      : undefined;
    if (row.role === 'jarvis' && typeof metadata?.reminderItemId === 'string' &&
        /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/iu.test(metadata.reminderItemId)) reminderItemId = metadata.reminderItemId;
    visualContext = metadata?.visualContext === undefined ? undefined : normalizeVisualContext(metadata.visualContext, true);
    if (row.role === 'jarvis' && validReplyToTurnId(metadata?.replyToTurnId)) replyToTurnId = metadata.replyToTurnId;
    if (row.role === 'jarvis' && Array.isArray(metadata?.blocks)) {
      const trustedBlobHost = trustedBlobHostFromEnvironment();
      blocks = metadata.blocks.filter((block): block is ChatBlock =>
        isChatBlock(block, trustedBlobHost ? { trustedBlobHost } : {})).map(block => restoreArchivedImage(block, trustedBlobHost));
      if (blocks.length > 0 && metadata.nativeResults !== undefined) {
        nativeResults = filterNativeResultsForBlocks(metadata.nativeResults, blocks);
      }
    }
  } catch { /* Ignore malformed legacy metadata. */ }
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    text: row.text,
    model: row.model,
    at: row.at,
    ...(replyToTurnId === undefined ? {} : { replyToTurnId }),
    ...(reminderItemId ? { reminderItemId } : {}),
    ...(visualContext ? { metadata: { visualContext } } : {}),
    ...(blocks.length > 0 ? { blocks } : {}),
    ...(nativeResults ? { nativeResults } : {}),
  };
}

interface HistoryAttachmentRow extends ConversationAttachmentReference {
  message_id: string;
}

interface ToldRow {
  message_id: string;
  run_id: string;
  message_text: string;
  evidence_json: string;
}

function storedEvidence(json: string) {
  let evidence: unknown = [];
  try { evidence = JSON.parse(json); } catch { /* Unreadable evidence tells nothing. */ }
  return Array.isArray(evidence) ? evidence.filter(proactiveEvidence) : [];
}

function toldFromRow(row: ToldRow): ToldProactiveMessage {
  return {
    messageId: String(row.message_id),
    runId: row.run_id.trim(),
    text: row.message_text,
    evidence: storedEvidence(row.evidence_json),
  };
}

async function addComposerMessage(
  pool: sql.ConnectionPool,
  input: Parameters<ConversationStore['addMessage']>[0],
): Promise<ConversationMessage | null> {
  const ids = input.attachmentIds ?? [];
  if (input.role !== 'dan' || (ids.length > 0 && (ids.length > 5 ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id)) ||
      !input.attachmentOwnerObjectId ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(input.attachmentOwnerObjectId) ||
      !Number.isInteger(input.attachmentRetentionDays) ||
      input.attachmentRetentionDays! < 1 || input.attachmentRetentionDays! > 90))) {
    throw new InvalidConversationAttachmentsError();
  }
  const transaction = new sql.Transaction(pool);
  await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
  try {
    if (input.submission) await claimSubmission(transaction, input.submission, input.sessionId);
    const messageResult = await transaction.request()
      .input('sessionId', sql.BigInt, BigInt(input.sessionId))
      .input('role', sql.NVarChar(16), input.role)
      .input('text', sql.NVarChar(sql.MAX), input.text)
      .input('model', sql.NVarChar(100), input.model)
      .input('language', sql.NVarChar(8), input.language ?? null)
      .input('interrupted', sql.Bit, input.interrupted ?? false)
      .input('sourceItemId', sql.NVarChar(128), input.sourceItemId ?? null)
      .input('allowEndedSession', sql.Bit, input.allowEndedSession ?? false)
      .input('metadata', sql.NVarChar(sql.MAX), messageMetadata(input))
      .query<MessageRow>(`INSERT INTO dbo.messages
          (jarvis_session_id, role, text, model, language, interrupted, source_item_id, metadata)
        OUTPUT CONVERT(varchar(20), INSERTED.id) AS id,
          CONVERT(varchar(20), INSERTED.jarvis_session_id) AS session_id,
          INSERTED.role, INSERTED.text, INSERTED.model, INSERTED.at, INSERTED.metadata
        SELECT id, @role, @text, @model, @language, @interrupted, @sourceItemId, @metadata
        FROM dbo.jarvis_sessions
        WHERE id = @sessionId AND (ended_at IS NULL OR @allowEndedSession = 1)
          AND (@sourceItemId IS NULL OR @sourceItemId NOT LIKE N'screen:chat:%' OR NOT EXISTS (
            SELECT 1 FROM dbo.messages WITH (UPDLOCK, HOLDLOCK)
            WHERE source_item_id = @sourceItemId AND role = N'dan'
          ));`);
    const row = messageResult.recordset[0];
    if (!row) {
      await transaction.commit();
      return null;
    }
    if (ids.length > 0) {
      const attachRequest = transaction.request()
        .input('messageId', sql.BigInt, BigInt(row.id))
        .input('owner', sql.UniqueIdentifier, input.attachmentOwnerObjectId)
        .input('retentionDays', sql.Int, input.attachmentRetentionDays);
      ids.forEach((id, index) => attachRequest.input(`id${index}`, sql.VarChar(36), id));
      const linked = await attachRequest.query<{ id: string }>(`UPDATE dbo.conversation_attachments WITH (UPDLOCK, HOLDLOCK)
        SET message_id = @messageId, expires_at = DATEADD(day, @retentionDays, SYSUTCDATETIME())
        OUTPUT INSERTED.id
        WHERE owner_object_id = @owner AND message_id IS NULL
          AND status IN (N'ready', N'failed') AND expires_at > SYSUTCDATETIME()
          AND id IN (${ids.map((_, index) => `@id${index}`).join(', ')});`);
      if (linked.recordset.length !== ids.length) throw new InvalidConversationAttachmentsError();
    }
    if (input.draft) await consumeDraft(transaction, input.draft, row.id);
    if (input.submission) await recordSubmission(transaction, input.submission, { id: row.id, sessionId: row.session_id });
    await transaction.commit();
    return messageFromRow(row);
  } catch (error) {
    try { await transaction.rollback(); } catch { /* Preserve the original message error. */ }
    throw error;
  }
}

/**
 * The one Jarvis answer to a typed Voice press. The owner's receipt for the press message, read under its range lock, is the only
 * authority for the owner and conversation; the answer's identity is derived from that message here, so a transport's own key
 * decides nothing. Two attempts for one press serialize on that receipt: the second finds the first's message and stores nothing.
 */
async function addTypedAnswer(
  pool: sql.ConnectionPool,
  input: Parameters<NonNullable<ConversationStore['addTypedAnswer']>>[0],
): Promise<TypedAnswerResult> {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(input.owner) || !validReplyToTurnId(input.requestMessageId) ||
      !/^[1-9]\d{0,18}$/u.test(input.sessionId) || typeof input.text !== 'string' || input.text.trim() === '') {
    throw new TypeError('Invalid typed answer');
  }
  const transaction = new sql.Transaction(pool);
  await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
  try {
    await lockOwnerReceipts(transaction, input.owner);
    const refusal = decideTypedAnswer(await lockMessageReceipt(transaction, input.owner, input.requestMessageId), input.sessionId);
    if (refusal) {
      await transaction.commit();
      return { status: 'unavailable', reason: refusal };
    }
    const savedId = await lockTypedAnswer(transaction, input.sessionId, input.requestMessageId);
    const result = savedId === undefined
      ? await transaction.request()
        .input('sessionId', sql.BigInt, BigInt(input.sessionId))
        .input('text', sql.NVarChar(sql.MAX), input.text)
        .input('model', sql.NVarChar(100), input.model)
        .input('language', sql.NVarChar(8), input.language ?? null)
        .input('interrupted', sql.Bit, input.interrupted ?? false)
        .input('answerKey', sql.NVarChar(128), typedAnswerSourceItemId(input.requestMessageId))
        .input('metadata', sql.NVarChar(sql.MAX), JSON.stringify({ replyToTurnId: input.requestMessageId }))
        .query<MessageRow>(`INSERT INTO dbo.messages
            (jarvis_session_id, role, text, model, language, interrupted, source_item_id, metadata)
          OUTPUT CONVERT(varchar(20), INSERTED.id) AS id,
            CONVERT(varchar(20), INSERTED.jarvis_session_id) AS session_id,
            INSERTED.role, INSERTED.text, INSERTED.model, INSERTED.at, INSERTED.metadata
          SELECT id, N'jarvis', @text, @model, @language, @interrupted, @answerKey, @metadata
          FROM dbo.jarvis_sessions WHERE id = @sessionId;`)
      : await transaction.request().input('id', sql.BigInt, BigInt(savedId))
        .query<MessageRow>(`SELECT CONVERT(varchar(20), id) AS id, CONVERT(varchar(20), jarvis_session_id) AS session_id,
            role, text, model, at, metadata FROM dbo.messages WHERE id = @id;`);
    const row = result.recordset[0];
    if (!row) throw new Error('The typed answer could not be stored.');
    await transaction.commit();
    return { status: savedId === undefined ? 'stored' : 'existing', message: messageFromRow(row) };
  } catch (error) {
    try { await transaction.rollback(); } catch { /* Preserve the original answer error. */ }
    throw error;
  }
}

/**
 * Evidence that a freshly stored typed Voice press was never handed to the model, written only by its first writer. It takes the
 * locks of `addTypedAnswer` in the same order (the owner's receipt lock first, then the owner's receipt for the press message, then
 * the answer key), so it adds no cycle to the receipt writers, and runs no external work. The owner's receipt is the only authority
 * for owner, conversation and kind. A press that already has its own stored answer was dispatched, so nothing is written and the
 * contradiction stays visible. A correction has no answer of its own, so it is marked on its own receipt whatever happened to the
 * press it joined. The column is set once.
 */
async function markPressUndispatched(
  pool: sql.ConnectionPool,
  input: Parameters<NonNullable<ConversationStore['markPressUndispatched']>>[0],
): Promise<UndispatchedResult> {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(input.owner) || !validReplyToTurnId(input.requestMessageId) ||
      !/^[1-9]\d{0,18}$/u.test(input.sessionId)) {
    throw new TypeError('Invalid undispatched press');
  }
  const transaction = new sql.Transaction(pool);
  await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
  try {
    await lockOwnerReceipts(transaction, input.owner);
    const receipt = await lockMessageReceipt(transaction, input.owner, input.requestMessageId);
    const answered = receipt !== undefined && receipt.turnId === receipt.messageId && receipt.sessionId === input.sessionId
      ? await lockTypedAnswer(transaction, input.sessionId, input.requestMessageId) !== undefined
      : false;
    const decision = decideUndispatched(receipt, input.sessionId, answered);
    if (decision === 'record') {
      await transaction.request()
        .input('owner', sql.UniqueIdentifier, input.owner).input('messageId', sql.BigInt, BigInt(input.requestMessageId))
        .query(`UPDATE dbo.conversation_submissions SET undispatched_at = SYSUTCDATETIME()
          WHERE owner_object_id = @owner AND message_id = @messageId AND kind = N'voice' AND undispatched_at IS NULL;`);
    }
    await transaction.commit();
    return decision === 'record' ? { status: 'stored' }
      : decision === 'already' ? { status: 'existing' } : { status: 'unavailable', reason: decision };
  } catch (error) {
    try { await transaction.rollback(); } catch { /* Preserve the original error. */ }
    throw error;
  }
}

function messageMetadata(input: Parameters<ConversationStore['addMessage']>[0]): string | null {
  const { replyToTurnId } = input;
  // A Live reply a lost connection cut off is still that request's one reply (#2910); other partial replies are never linked.
  const cutLiveReply = input.interrupted && input.sourceItemId?.startsWith('live-answer:');
  if (replyToTurnId !== undefined && (input.role !== 'jarvis' || (input.interrupted && !cutLiveReply) || !validReplyToTurnId(replyToTurnId))) {
    throw new TypeError('Invalid reply turn ID');
  }
  if (input.nativeResults !== undefined) {
    if (input.role !== 'jarvis' || input.blocks === undefined || !isNativeResults(input.nativeResults, input.blocks)) {
      throw new TypeError('Invalid native results');
    }
  }
  if (input.blocks !== undefined) {
    const trustedBlobHost = trustedBlobHostFromEnvironment();
    const options = trustedBlobHost ? { trustedBlobHost } : {};
    if (input.role !== 'jarvis' || input.visualContext !== undefined || input.blocks.length < 1 ||
        input.blocks.length > chatBlockLimits.blocksPerMessage || !input.blocks.every((block) => isChatBlock(block, options))) {
      throw new TypeError('Invalid message blocks');
    }
    return JSON.stringify({
      blocks: input.blocks,
      ...(input.nativeResults === undefined ? {} : { nativeResults: input.nativeResults }),
      replyToTurnId,
    });
  }
  if (input.visualContext === undefined) return replyToTurnId === undefined ? null : JSON.stringify({ replyToTurnId });
  const visualContext = normalizeVisualContext(input.visualContext, true);
  if (input.role !== 'dan' || !visualContext) throw new TypeError('Invalid visual context');
  return JSON.stringify({ visualContext: persistedVisualContext(visualContext) });
}

function replyNotificationEvidence(
  evidence: Readonly<Record<string, unknown>> | undefined,
  notificationTitle: string | undefined,
): string | null {
  if (evidence === undefined && notificationTitle === undefined) return null;
  return serializeReplyNotificationEvidence({
    ...(evidence ?? {}),
    ...(notificationTitle === undefined ? {} : { notificationTitle }),
  });
}

async function addMessageWithReplyNotification(
  pool: sql.ConnectionPool,
  input: Parameters<ConversationStore['addMessage']>[0],
): Promise<ConversationMessage | null> {
  const delivery = input.replyNotification;
  if (!delivery ||
      input.role !== 'jarvis' ||
      input.attachmentIds?.length ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(delivery.ownerObjectId) ||
      delivery.notificationTitle !== undefined &&
      (typeof delivery.notificationTitle !== 'string' || delivery.notificationTitle.length > 240) ||
      delivery.turnMessageId !== undefined &&
      (!/^[1-9]\d{0,18}$/u.test(delivery.turnMessageId) ||
        BigInt(delivery.turnMessageId) > 9_223_372_036_854_775_807n)) {
    throw new TypeError('Invalid reply notification message');
  }
  const evidenceJson = replyNotificationEvidence(delivery.evidence, delivery.notificationTitle);
  const transaction = new sql.Transaction(pool);
  await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
  try {
    if (delivery.turnMessageId !== undefined) {
      await transaction.request()
        .input('owner', sql.UniqueIdentifier, delivery.ownerObjectId)
        .input('turnMessageId', sql.BigInt, BigInt(delivery.turnMessageId))
        .query<{ lock_result: number }>(`DECLARE @lockResult int;
          DECLARE @resource nvarchar(255) = CONCAT(
            N'jarvis.reply-notification-turn:',
            LOWER(CONVERT(nvarchar(36), @owner)),
            N':',
            CONVERT(nvarchar(20), @turnMessageId)
          );
          EXEC @lockResult = sys.sp_getapplock
            @Resource=@resource, @LockMode='Exclusive',
            @LockOwner='Transaction', @LockTimeout=5000;
          IF @lockResult < 0 THROW 51002, 'Reply notification turn unavailable', 1;
          SELECT @lockResult AS lock_result;`);
    }
    const request = transaction.request()
      .input('owner', sql.UniqueIdentifier, delivery.ownerObjectId)
      .input('turnMessageId', sql.BigInt,
        delivery.turnMessageId === undefined ? null : BigInt(delivery.turnMessageId))
      .input('sessionId', sql.BigInt, BigInt(input.sessionId))
      .input('role', sql.NVarChar(16), input.role)
      .input('text', sql.NVarChar(sql.MAX), input.text)
      .input('model', sql.NVarChar(100), input.model)
      .input('language', sql.NVarChar(8), input.language ?? null)
      .input('interrupted', sql.Bit, input.interrupted ?? false)
      .input('sourceItemId', sql.NVarChar(128), input.sourceItemId ?? null)
      .input('allowEndedSession', sql.Bit, input.allowEndedSession ?? false)
      .input('metadata', sql.NVarChar(sql.MAX), messageMetadata(input))
      .input('preview', sql.NVarChar(160), safeReplyNotificationPreview(input.text))
      .input('evidence', sql.NVarChar(sql.MAX), evidenceJson);
    const write = () => request.query<MessageRow>(`DECLARE @inserted TABLE (
        id bigint NOT NULL, session_id bigint NOT NULL, role nvarchar(16), text nvarchar(max),
        model nvarchar(100), at datetime2(7), metadata nvarchar(max)
      );
      INSERT INTO dbo.messages
        (jarvis_session_id, role, text, model, language, interrupted, source_item_id, metadata)
      OUTPUT CONVERT(bigint, INSERTED.id), CONVERT(bigint, INSERTED.jarvis_session_id),
        INSERTED.role, INSERTED.text, INSERTED.model, INSERTED.at, INSERTED.metadata
      INTO @inserted (id, session_id, role, text, model, at, metadata)
      SELECT id, @role, @text, @model, @language, @interrupted, @sourceItemId, @metadata
      FROM dbo.jarvis_sessions
      WHERE id = @sessionId AND (ended_at IS NULL OR @allowEndedSession = 1);
      DECLARE @messageId bigint = (SELECT TOP (1) id FROM @inserted);
      IF @messageId IS NOT NULL
      BEGIN
        ${insertReplyNotificationDeliveries}
      END;
      SELECT CONVERT(varchar(20), id) AS id, CONVERT(varchar(20), session_id) AS session_id,
        role, text, model, at, metadata
      FROM @inserted;`);
    const result = input.signal ? await execute(request, input.signal, write) : await write();
    const row = result.recordset[0];
    await transaction.commit();
    return row ? messageFromRow(row) : null;
  } catch (error) {
    try { await transaction.rollback(); } catch { /* Preserve the original delivery error. */ }
    throw error;
  }
}

export function createConversationStore(pool: sql.ConnectionPool): ConversationStore {
  let initialized = false;
  let fullTextSearchAvailable = false;
  async function saveWindow(channel: 'voice' | 'chat', owner: string, turnId: string, sourceItemId: string,
    block: Extract<ChatBlock, { type: 'voice-window' | 'view' }>, nativeResult?: NativeResult) {
    if (!validReplyToTurnId(turnId)) return false;
    const trustedBlobHost = trustedBlobHostFromEnvironment();
    if (!isChatBlock(block, trustedBlobHost ? { trustedBlobHost } : {})) throw new TypeError('Invalid conversation window');
    if (nativeResult !== undefined && !isNativeResults([nativeResult], [block])) {
      throw new TypeError('Invalid conversation window native result');
    }
    const result = await pool.request()
      .input('channel', sql.NVarChar(16), channel)
      .input('turnId', sql.BigInt, BigInt(turnId))
      .input('owner', sql.UniqueIdentifier, owner)
      .input('artifactId', sql.UniqueIdentifier, 'view' in block.data && block.data.view.renderer === 'html-app' ? block.data.view.data.artifactId : null)
      .input('requestedVersion', sql.Int, block.artifactVersion ?? null)
      .input('sourceItemId', sql.NVarChar(128), sourceItemId)
      .input('title', sql.NVarChar(200), block.title)
      .input('metadata', sql.NVarChar(sql.MAX), JSON.stringify({
        blocks: [block],
        ...(nativeResult ? { nativeResults: [nativeResult] } : {}),
        ...(channel === 'voice' ? { replyToTurnId: turnId } : {}),
      }))
      .query<{ id: string }>(`IF @artifactId IS NOT NULL
        BEGIN
          DECLARE @version int = (SELECT COALESCE(@requestedVersion, artifact.version_number)
            FROM dbo.workspace_html_artifacts AS artifact WHERE artifact.id = @artifactId AND artifact.owner_object_id = @owner
              AND (@requestedVersion IS NULL OR artifact.version_number = @requestedVersion OR EXISTS (
                SELECT 1 FROM dbo.workspace_html_artifact_versions AS history
                WHERE history.artifact_id = artifact.id AND history.version_number = @requestedVersion)));
          IF @version IS NULL THROW 51000, 'Conversation window artifact unavailable', 1;
          SET @metadata = JSON_MODIFY(@metadata, '$.blocks[0].artifactVersion', @version);
        END;
        MERGE dbo.messages WITH (HOLDLOCK) AS target
        USING (SELECT s.id, s.language FROM dbo.jarvis_sessions s JOIN dbo.messages m ON m.jarvis_session_id = s.id
               WHERE m.id = @turnId AND m.role = N'dan' AND s.channel = @channel) AS source
        ON target.jarvis_session_id = source.id AND target.source_item_id = @sourceItemId AND target.role = N'jarvis'
        WHEN MATCHED THEN UPDATE SET
          text = CASE WHEN @artifactId IS NOT NULL AND @version < COALESCE(TRY_CONVERT(int, JSON_VALUE(target.metadata, '$.blocks[0].artifactVersion')), 0)
            THEN target.text ELSE @title END,
          metadata = CASE
            WHEN @artifactId IS NOT NULL AND @version < COALESCE(TRY_CONVERT(int, JSON_VALUE(target.metadata, '$.blocks[0].artifactVersion')), 0)
              THEN target.metadata
            WHEN JSON_QUERY(@metadata, '$.nativeResults') IS NOT NULL
              THEN JSON_MODIFY(
                JSON_MODIFY(@metadata, '$.blocks[0].id', JSON_VALUE(target.metadata, '$.blocks[0].id')),
                '$.nativeResults[0].blockId', JSON_VALUE(target.metadata, '$.blocks[0].id')
              )
            ELSE JSON_MODIFY(@metadata, '$.blocks[0].id', JSON_VALUE(target.metadata, '$.blocks[0].id'))
          END
        WHEN NOT MATCHED THEN INSERT (jarvis_session_id, role, text, language, interrupted, source_item_id, metadata)
          VALUES (source.id, N'jarvis', @title, source.language, 0, @sourceItemId, @metadata)
        OUTPUT CONVERT(varchar(20), inserted.id) AS id;`);
    return result.recordset.length === 1;
  }
  return {
    async initialize() {
      if (initialized) return;
      const setup = await readFile(conversationSearchSetupPath, 'utf8');
      await pool.request().query(setup);
      const result = await pool.request().query<{ fulltext_search: boolean }>(
        `SELECT CONVERT(bit, CASE WHEN EXISTS (
          SELECT 1 FROM sys.fulltext_indexes WHERE object_id = OBJECT_ID(N'dbo.messages')
        ) THEN 1 ELSE 0 END) AS fulltext_search;`);
      fullTextSearchAvailable = result.recordset[0]?.fulltext_search === true;
      initialized = true;
    },

    async createSession(input) {
      const runtimeTest = parseRuntimeTest(input.runtimeTest);
      if (runtimeTest !== undefined) {
        if (input.channel !== 'chat' || !input.ownerObjectId) throw new TypeError('Runtime test requires an authenticated chat owner');
        const created = await createRuntimeSessionStore(pool).createSession({ ownerObjectId: input.ownerObjectId,
          language: input.language, runtimeTest });
        return { ...created.session, runtimeTest: created.runtimeTest };
      }
      const result = await pool.request()
        .input('channel', sql.NVarChar(16), input.channel)
        .input('language', sql.NVarChar(8), input.language)
        .query<SessionRow>(`INSERT INTO dbo.jarvis_sessions (channel, language)
          OUTPUT CONVERT(varchar(20), INSERTED.id) AS id, INSERTED.channel, INSERTED.language,
            INSERTED.started_at, INSERTED.ended_at
          VALUES (@channel, @language);`);
      const row = result.recordset[0];
      if (!row) throw new Error('Conversation session was not created');
      return sessionFromRow(row);
    },

    async notificationQuestions(owner, id) {
      // The shared Chat submission receipt consumes a question on every device. No second answer ledger.
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner).input('id', sql.UniqueIdentifier, id ?? null)
        .query<{ id: string; sessionId: string; messageId: string; summary: string; options: string; sentAt: Date; expiresAt: Date }>(`
          SELECT TOP (10) LOWER(CONVERT(char(36),p.question_id)) AS id,
            CONVERT(varchar(20),p.session_id) AS sessionId, CONVERT(varchar(20),p.message_id) AS messageId,
            p.message_text AS summary, p.answer_options AS options, p.at AS sentAt, DATEADD(hour,24,p.at) AS expiresAt
          FROM dbo.pi_message p
          JOIN dbo.jarvis_sessions s ON s.id=p.session_id AND s.ended_at IS NULL AND s.channel=N'chat'
          JOIN dbo.messages m ON m.id=p.message_id AND m.jarvis_session_id=p.session_id AND m.role=N'jarvis'
          WHERE p.owner_object_id=@owner AND p.question_id IS NOT NULL AND (@id IS NULL OR p.question_id=@id)
            AND p.at>DATEADD(hour,-24,SYSUTCDATETIME()) AND p.at<=SYSUTCDATETIME()
            AND CONVERT(varbinary(max),m.text)=CONVERT(varbinary(max),p.message_text)
            AND NOT EXISTS (SELECT 1 FROM dbo.conversation_submissions c WHERE c.owner_object_id=@owner AND c.submission_id=p.question_id)
            AND NOT EXISTS (SELECT 1 FROM dbo.session_runtime_tests t WHERE t.jarvis_session_id=s.id)
          ORDER BY p.at DESC,p.id DESC;`);
      return recordset.map(row => ({ ...row, sentAt: row.sentAt.toISOString(), expiresAt: row.expiresAt.toISOString(),
        options: JSON.parse(row.options) as string[] }));
    },
    async getSession(sessionId) {
      const result = await databaseReadRequest(pool)
        .input('sessionId', sql.BigInt, BigInt(sessionId))
        .query<SessionIdRow>(`SELECT CONVERT(varchar(20), s.id) AS id, s.channel, s.language,
          s.started_at, s.ended_at, r.runtime_test
          FROM dbo.jarvis_sessions s LEFT JOIN dbo.session_runtime_tests r ON r.jarvis_session_id = s.id
          WHERE s.id = @sessionId;`);
      const row = result.recordset[0];
      return row ? sessionFromRow(row) : null;
    },

    async endSession(sessionId, voiceUsage) {
      if (voiceUsage?.providerVoiceSeconds !== undefined && (!Number.isFinite(voiceUsage.providerVoiceSeconds) ||
          voiceUsage.providerVoiceSeconds < 0 || voiceUsage.providerVoiceSeconds > 24 * 60 * 60)) {
        throw new RangeError('Provider voice usage is invalid');
      }
      const result = await pool.request()
        .input('sessionId', sql.BigInt, BigInt(sessionId))
        .input(
          'providerVoiceMinutes',
          sql.Decimal(19, 6),
          voiceUsage?.providerVoiceSeconds === undefined ? null : voiceUsage.providerVoiceSeconds / 60,
        )
        .input('allowWallClockFallback', sql.Bit, voiceUsage?.allowWallClockFallback ?? false)
        .query<{ session_exists: number }>(`DECLARE @ended TABLE (
            id bigint NOT NULL,
            channel nvarchar(16) NOT NULL,
            started_at datetime2(7) NOT NULL,
            ended_at datetime2(7) NOT NULL
          );
          BEGIN TRY
            BEGIN TRANSACTION;
            UPDATE dbo.jarvis_sessions
            SET ended_at = SYSUTCDATETIME()
            OUTPUT INSERTED.id, INSERTED.channel, DELETED.started_at, INSERTED.ended_at
              INTO @ended (id, channel, started_at, ended_at)
            WHERE id = @sessionId AND ended_at IS NULL;

            INSERT INTO dbo.usage (jarvis_session_id, source, metric, quantity, source_event_id, at)
            SELECT id, N'voice', N'minutes',
              COALESCE(@providerVoiceMinutes,
                CONVERT(decimal(19,6), DATEDIFF_BIG(MILLISECOND, started_at, ended_at)) / 60000.0),
              CONVERT(nvarchar(300), id), ended_at
            FROM @ended
            WHERE channel = N'voice'
              AND (@providerVoiceMinutes IS NOT NULL OR @allowWallClockFallback = 1);

            DECLARE @session_exists int = CONVERT(int, CASE WHEN EXISTS (
              SELECT 1 FROM dbo.jarvis_sessions WHERE id = @sessionId
            ) THEN 1 ELSE 0 END);
            COMMIT TRANSACTION;
            SELECT @session_exists AS session_exists;
          END TRY
          BEGIN CATCH
            IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
            THROW;
          END CATCH;`);
      return result.recordset[0]?.session_exists === 1;
    },

    async reopenSession(sessionId) {
      const result = await pool.request()
        .input('sessionId', sql.BigInt, BigInt(sessionId))
        .query<{ open: number }>(`UPDATE dbo.jarvis_sessions SET ended_at = NULL
          WHERE id = @sessionId AND channel = N'voice' AND ended_at IS NOT NULL;
          SELECT CONVERT(int, COUNT(*)) AS [open] FROM dbo.jarvis_sessions
          WHERE id = @sessionId AND channel = N'voice' AND ended_at IS NULL;`);
      return result.recordset[0]?.open === 1;
    },

    saveVoiceWindow: (owner, turnId, sourceItemId, block, nativeResult) =>
      saveWindow('voice', owner, turnId, sourceItemId, block, nativeResult),
    saveChatWindow: (owner, turnId, sourceItemId, block, nativeResult) =>
      saveWindow('chat', owner, turnId, sourceItemId, block, nativeResult),

    readDraft: owner => readDraft(pool, owner),
    writeDraft: (owner, text, revision, options) => writeDraft(pool, owner, text, revision, options),
    readSubmission: (owner, id) => readSubmission(pool, owner, id),
    readSubmissionEvidence: (owner, id) => readSubmissionEvidence(pool, owner, id),
    addTypedAnswer: input => addTypedAnswer(pool, input),
    markPressUndispatched: input => markPressUndispatched(pool, input),
    async addMessage(input) {
      if (input.attachmentIds?.length || input.draft || input.submission) return addComposerMessage(pool, input);
      if (input.replyNotification) return addMessageWithReplyNotification(pool, input);
      const request = pool.request()
        .input('sessionId', sql.BigInt, BigInt(input.sessionId))
        .input('role', sql.NVarChar(16), input.role)
        .input('text', sql.NVarChar(sql.MAX), input.text)
        .input('model', sql.NVarChar(100), input.model)
        .input('language', sql.NVarChar(8), input.language ?? null)
        .input('interrupted', sql.Bit, input.interrupted ?? false)
        .input('sourceItemId', sql.NVarChar(128), input.sourceItemId ?? null)
        .input('allowEndedSession', sql.Bit, input.allowEndedSession ?? false)
        .input('metadata', sql.NVarChar(sql.MAX), messageMetadata(input));
      const realtime = input.sourceItemId?.startsWith('realtime-answer:');
      if (input.role === 'jarvis' && (realtime || input.sourceItemId?.startsWith('live-answer:'))) {
        if (!validReplyToTurnId(input.replyToTurnId) || (realtime && input.interrupted) || !input.text.trim()) return null;
        if (realtime ? input.sourceItemId !== `realtime-answer:${input.replyToTurnId}` || !input.model : input.model !== 'pi') return null;
        request.input('requestId', sql.BigInt, BigInt(input.replyToTurnId));
        // A retry can race a late first commit. Lock the key range in the insert itself, then return only an exact match.
        // Never treat a row with a different role, request or payload as the acknowledgement of this write.
        const save = () => request.query<MessageRow & { source_item_id: string; interrupted: boolean }>(`
          INSERT INTO dbo.messages (jarvis_session_id, role, text, model, language, interrupted, source_item_id, metadata)
          SELECT s.id, @role, @text, @model, @language, @interrupted, @sourceItemId, @metadata
          FROM dbo.jarvis_sessions s
          JOIN dbo.messages d ON d.id = @requestId AND d.jarvis_session_id = s.id AND d.role = N'dan'
          WHERE s.id = @sessionId AND s.ended_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM dbo.messages WITH (UPDLOCK, HOLDLOCK)
              WHERE source_item_id = @sourceItemId AND jarvis_session_id = @sessionId
            );
          SELECT TOP (2) CONVERT(varchar(20), m.id) AS id, CONVERT(varchar(20), m.jarvis_session_id) AS session_id,
            m.role, m.text, m.model, m.at, m.metadata, m.source_item_id, m.interrupted
          FROM dbo.messages m
          JOIN dbo.messages d ON d.id = @requestId AND d.jarvis_session_id = m.jarvis_session_id AND d.role = N'dan'
          WHERE m.source_item_id = @sourceItemId AND m.jarvis_session_id = @sessionId;`);
        const saved = input.signal ? await execute(request, input.signal, save) : await save();
        const row = saved.recordset[0];
        if (saved.recordset.length !== 1 || !row || row.source_item_id !== input.sourceItemId || row.role !== input.role ||
            row.session_id !== input.sessionId || row.model !== input.model || row.text !== input.text ||
            row.interrupted !== (input.interrupted ?? false)) return null;
        const message = messageFromRow(row);
        return message.replyToTurnId === input.replyToTurnId ? message : null;
      }
      const write = () => request.query<MessageRow>(`INSERT INTO dbo.messages
            (jarvis_session_id, role, text, model, language, interrupted, source_item_id, metadata)
          OUTPUT CONVERT(varchar(20), INSERTED.id) AS id,
            CONVERT(varchar(20), INSERTED.jarvis_session_id) AS session_id,
            INSERTED.role, INSERTED.text, INSERTED.model, INSERTED.at, INSERTED.metadata
          SELECT id, @role, @text, @model, @language, @interrupted, @sourceItemId, @metadata
          FROM dbo.jarvis_sessions
          WHERE id = @sessionId AND (ended_at IS NULL OR @allowEndedSession = 1)
            AND (@sourceItemId IS NULL OR @sourceItemId NOT LIKE N'screen:chat:%' OR NOT EXISTS (
              SELECT 1 FROM dbo.messages WITH (UPDLOCK, HOLDLOCK)
              WHERE source_item_id = @sourceItemId AND role = N'dan'
            ));`);
      const result = input.signal ? await execute(request, input.signal, write) : await write();
      const row = result.recordset[0];
      return row ? messageFromRow(row) : null;
    },

    async takeInboxReview(owner, token, runId) {
      const request = pool.request().input('owner', sql.UniqueIdentifier, owner).input('run', sql.Char(36), runId ?? null)
        .input('token', sql.UniqueIdentifier, token);
      // A retry after a lost reply must find the same review before considering another pending row.
      const result = await request.query<{ runId: string; trigger: 'scheduled' | 'catchup' }>(fencedPiStatement(request, `
        ;WITH pending AS (SELECT TOP (1) * FROM dbo.pi_message WITH (UPDLOCK, HOLDLOCK)
          WHERE owner_object_id = @owner AND inbox_review IN ('scheduled', 'catchup')
            AND (inbox_review_claim IS NULL OR inbox_review_claim = @token)
            AND ISNULL(inbox_review_deferrals, 0) < 3
            AND (@run IS NULL OR run_id = @run)
          ORDER BY CASE WHEN inbox_review_claim = @token THEN 0 ELSE 1 END, ISNULL(inbox_review_deferrals, 0), id)
        UPDATE pending SET inbox_review_claim = @token
        OUTPUT RTRIM(inserted.run_id) AS runId, inserted.inbox_review AS [trigger];`, owner));
      return result.recordset[0];
    },
    async finishInboxReview(owner, token, runId, deferred = false) {
      const request = pool.request().input('owner', sql.UniqueIdentifier, owner).input('run', sql.Char(36), runId)
        .input('token', sql.UniqueIdentifier, token);
      request.input('deferred', sql.Bit, deferred);
      await request.query(fencedPiStatement(request, `UPDATE dbo.pi_message SET inbox_review_claim = NULL,
          inbox_review = CASE WHEN @deferred = 1 THEN inbox_review END,
          inbox_review_deferrals = CASE WHEN @deferred = 1 THEN ISNULL(inbox_review_deferrals, 0) + 1 END
        WHERE owner_object_id = @owner AND run_id = @run AND inbox_review_claim = @token;`, owner));
    },
    async addProactiveMessage(input): Promise<AddProactiveMessageResult> {
      input.signal?.throwIfAborted();
      // Event labels come from proactive_events.summary (nvarchar(400)). A receipt may
      // cite many records, but a label must never become a second copy of a document.
      if (Array.isArray(input.evidence) && input.evidence.some(entry => entry.label.length > 400)) {
        throw new TypeError('Invalid proactive evidence label');
      }
      // pi_message.run_id is char(36). SQL Server refuses a longer parameter as a malformed request, which says nothing about the
      // cause (#2527), so the store names it before any SQL runs.
      if (input.runId.length < 1 || input.runId.length > 36) throw new TypeError('Invalid proactive run id');
      const delivery = input.replyNotification;
      if (delivery &&
          (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(delivery.ownerObjectId) ||
            delivery.ownerObjectId.toLowerCase() !== input.ownerObjectId.toLowerCase() ||
            delivery.notificationTitle !== undefined &&
              (typeof delivery.notificationTitle !== 'string' || delivery.notificationTitle.length > 240) ||
            delivery.turnMessageId !== undefined &&
              (!/^[1-9]\d{0,18}$/u.test(delivery.turnMessageId) ||
                BigInt(delivery.turnMessageId) > 9_223_372_036_854_775_807n))) {
        throw new TypeError('Invalid proactive reply notification');
      }
      const coverage = input.actionReceipts;
      const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
      // A receipt can only exist for a UUID run, so a message for any other run (an owner subscription) has nothing to cover.
      const coverageIds = coverage && (coverage.claimToken !== undefined || uuid.test(input.runId))
        ? [...new Set(coverage.actionIds.map(id => id.toLowerCase()))] : [];
      if (coverage && coverageIds.length > 0 &&
          (coverageIds.length > 100 || !coverageIds.every(id => uuid.test(id)) || !uuid.test(input.runId) ||
            coverage.claimToken !== undefined && !uuid.test(coverage.claimToken))) {
        throw new TypeError('Invalid proactive action receipts');
      }
      const transaction = new sql.Transaction(pool);
      let activeRequest: sql.Request | undefined;
      const cancel = () => activeRequest?.cancel();
      input.signal?.addEventListener('abort', cancel, { once: true });
      /** Runs inside the message transaction, so the receipts are covered exactly when the message is stored. */
      const coverActionReceipts = async (messageId: string) => {
        if (!coverage || coverageIds.length === 0) return;
        activeRequest = new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, input.ownerObjectId)
          .input('run', sql.Char(36), input.runId.toLowerCase())
          .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(coverageIds))
          .input('expected', sql.Int, coverageIds.length)
          .input('claim', sql.UniqueIdentifier, coverage.claimToken?.toLowerCase() ?? null)
          .input('message', sql.BigInt, BigInt(messageId));
        await activeRequest.query(`UPDATE receipt SET message_id = @message, lease_owner = NULL, lease_until = NULL,
            updated_at = SYSUTCDATETIME()
          FROM dbo.pi_action_receipts AS receipt
          INNER JOIN OPENJSON(@ids) AS selected ON receipt.id = TRY_CONVERT(uniqueidentifier, selected.value)
          WHERE receipt.owner_object_id = @owner AND receipt.run_id = @run AND receipt.message_id IS NULL
            AND (@claim IS NULL OR receipt.lease_owner = @claim);
          -- No credit for an intent, a partial journey, a different change in this wake or a rolled-back message.
          UPDATE e SET processed_at = SYSUTCDATETIME(), claim_id = NULL, claimed_until = NULL, claim_deadline = NULL, batch_id = TRY_CONVERT(uniqueidentifier, @run),
            outcome = CASE WHEN JSON_VALUE(CASE WHEN ISJSON(e.detail_json) = 1 THEN e.detail_json ELSE N'{}' END, '$.digest') = N'true'
              THEN N'digest sent outreach' ELSE N'background_outreach:sent' END
          FROM dbo.pi_action_receipts AS receipt
          INNER JOIN OPENJSON(@ids) AS selected ON receipt.id = TRY_CONVERT(uniqueidentifier, selected.value)
          INNER JOIN dbo.proactive_events AS e ON e.owner_object_id = receipt.owner_object_id AND e.id = receipt.source_event_id
          WHERE receipt.owner_object_id = @owner AND receipt.run_id = @run AND receipt.message_id = @message
            AND receipt.certainty = 'confirmed' AND (e.processed_at IS NULL OR e.outcome = N'report pending');
          -- A recovery write must end with every id inside this message: newly covered, or covered by an earlier write of the same message.
          IF @claim IS NOT NULL AND @expected <> (
            SELECT COUNT(*) FROM dbo.pi_action_receipts AS receipt
            INNER JOIN OPENJSON(@ids) AS selected ON receipt.id = TRY_CONVERT(uniqueidentifier, selected.value)
            WHERE receipt.owner_object_id = @owner AND receipt.run_id = @run AND receipt.message_id = @message
          ) THROW 51003, 'PI action receipts changed before delivery', 1;`);
      };
      try {
        await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
        activeRequest = new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, input.ownerObjectId)
          .input('run', sql.Char(36), input.runId)
          .input('hash', sql.Char(64), input.textHash)
          .input('dayStart', sql.DateTime2, input.dayStart)
          .input('sessionId', sql.BigInt, BigInt(input.sessionId))
          .input('readLimit', sql.Bit, input.dailyLimitFromSettings === true)
          .input('checkDelivery', sql.Bit, !!input.toldCheck);
        const existing = await activeRequest.query<MessageRow>(`DECLARE @lockResult int;
          DECLARE @resource nvarchar(255) =
            CONCAT(N'jarvis.pi.message:', LOWER(CONVERT(nvarchar(36), @owner)));
          EXEC @lockResult = sys.sp_getapplock @Resource = @resource, @LockMode = 'Exclusive',
            @LockOwner = 'Transaction', @LockTimeout = 10000;
          IF @lockResult < 0 THROW 51001, 'Could not acquire PI message admission lock', 1;
          SELECT CONVERT(varchar(20), receipt.message_id) AS id, receipt.evidence_json,
            CONVERT(varchar(20), receipt.session_id) AS session_id,
            message.role, message.text, message.model, message.at, message.metadata
          FROM dbo.pi_message AS receipt
          INNER JOIN dbo.messages AS message ON message.id = receipt.message_id
          WHERE receipt.owner_object_id = @owner
            AND receipt.run_id = @run AND receipt.text_hash = @hash;

          SELECT COUNT(CASE WHEN run_id NOT LIKE N'azure-cost:%' AND run_id NOT LIKE N'tibo-reset:%'
            AND run_id NOT LIKE N'legacy-tasks:%' AND action_receipt = 0 THEN 1 END) AS sent_today,
            MAX(CASE WHEN text_hash = @hash THEN 1 ELSE 0 END) AS duplicate_today
          FROM dbo.pi_message
          WHERE owner_object_id = @owner AND at >= @dayStart;

          SELECT CONVERT(bit, CASE WHEN EXISTS (
            SELECT 1 FROM dbo.jarvis_sessions
            WHERE id = @sessionId
          ) THEN 1 ELSE 0 END) AS session_exists;

          SELECT daily_outreach_limit FROM dbo.proactive_settings WITH (UPDLOCK, HOLDLOCK)
          WHERE owner_object_id = @owner AND @readLimit = 1;

          SELECT CONVERT(varchar(20), message_id) AS message_id, run_id, message_text, evidence_json
          FROM dbo.pi_message
          WHERE owner_object_id = @owner AND @checkDelivery = 1 AND text_hash = @hash
            AND action_receipt = 0 AND message_text IS NOT NULL
          ORDER BY at DESC, message_id DESC;`);
        const existingRecord = existing.recordsets[0] as (MessageRow & { evidence_json: string })[] | undefined;
        if (existingRecord?.[0]) {
          await coverActionReceipts(existingRecord[0].id);
          await fencePiCommit(transaction, input.ownerObjectId);
          input.signal?.throwIfAborted();
          await transaction.commit();
          const row = existingRecord[0];
          return { status: 'existing', message: messageFromRow(row), evidence: storedEvidence(row.evidence_json) };
        }
        const counts = (existing.recordsets[1] as Array<{
          sent_today: number;
          duplicate_today: number | null;
        }> | undefined)?.[0];
        const session = (existing.recordsets[2] as Array<{ session_exists: boolean }> | undefined)?.[0];
        const storedLimit = (existing.recordsets[3] as Array<{ daily_outreach_limit: number | null }> | undefined)?.[0]
          ?.daily_outreach_limit;
        const effectiveMax = input.dailyLimitFromSettings === true && storedLimit !== undefined && storedLimit !== null
          ? effectiveDailyOutreachLimit({ dailyOutreachLimit: storedLimit })
          : input.maxMessages;
        if (!session?.session_exists) {
          input.signal?.throwIfAborted();
          await transaction.commit();
          return { status: 'session_missing', message: null };
        }
        const earlier = input.toldCheck?.covers(((existing.recordsets[4] ?? []) as unknown as ToldRow[]).map(toldFromRow));
        if (earlier) {
          input.signal?.throwIfAborted();
          await transaction.commit();
          return { status: 'already_told', message: null, earlier };
        }
        if ((counts?.duplicate_today ?? 0) === 1) {
          input.signal?.throwIfAborted();
          await transaction.commit();
          return { status: 'duplicate', message: null };
        }
        if (!input.actionReceipt && Number(counts?.sent_today ?? 0) >= effectiveMax) {
          input.signal?.throwIfAborted();
          await transaction.commit();
          return { status: 'daily_limit', message: null, limit: effectiveMax };
        }
        activeRequest = new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, input.ownerObjectId)
          .input('defaultSources', sql.NVarChar(sql.MAX), JSON.stringify(defaultProactiveSettings().sources))
          .input('evidence', sql.NVarChar(sql.MAX), JSON.stringify(input.evidence));
        await activeRequest.query(`IF EXISTS (
            SELECT 1
            FROM OPENJSON(@evidence) AS evidence
            WHERE JSON_VALUE(evidence.value, '$.origin') = N'situation'
              AND NOT EXISTS (
                SELECT 1
                FROM dbo.pi_situational_state AS state WITH (UPDLOCK, HOLDLOCK)
                CROSS APPLY OPENJSON(state.state_json, '$.sources') AS source
                CROSS APPLY OPENJSON(state.state_json, '$.refs') AS ref
                INNER JOIN dbo.pi_situation_ref_authority AS authority
                  WITH (UPDLOCK, HOLDLOCK)
                  ON authority.owner_object_id = state.owner_object_id
                  AND authority.source_id =
                    JSON_VALUE(evidence.value, '$.source') COLLATE Latin1_General_100_BIN2
                  AND authority.ref_id =
                    JSON_VALUE(evidence.value, '$.ref') COLLATE Latin1_General_100_BIN2
                INNER JOIN dbo.proactive_source_status AS status WITH (UPDLOCK, HOLDLOCK)
                  ON status.owner_object_id = state.owner_object_id
                  AND status.source_id = JSON_VALUE(evidence.value, '$.source')
                WHERE state.owner_object_id = @owner
                  AND JSON_VALUE(source.value, '$.id') = JSON_VALUE(evidence.value, '$.source')
                  AND JSON_VALUE(source.value, '$.state') = N'fresh'
                  AND TRY_CONVERT(datetime2(7), JSON_VALUE(source.value, '$.verifiedAt')) =
                    TRY_CONVERT(datetime2(7), JSON_VALUE(evidence.value, '$.verifiedAt'))
                  AND JSON_VALUE(ref.value, '$.source') = JSON_VALUE(evidence.value, '$.source')
                  AND JSON_VALUE(ref.value, '$.id') = JSON_VALUE(evidence.value, '$.ref')
                  AND JSON_VALUE(ref.value, '$.identity') = JSON_VALUE(evidence.value, '$.identity')
                  AND JSON_VALUE(ref.value, '$.observedAt') = JSON_VALUE(evidence.value, '$.observedAt')
                  AND TRY_CONVERT(datetime2(7), JSON_VALUE(ref.value, '$.verifiedAt')) =
                    TRY_CONVERT(datetime2(7), JSON_VALUE(evidence.value, '$.verifiedAt'))
                  AND JSON_VALUE(ref.value, '$.materialHash') =
                    JSON_VALUE(evidence.value, '$.materialHash')
                  AND authority.activated_at IS NOT NULL
                  AND authority.invalidated_at IS NULL
                  AND authority.provider_identity = JSON_VALUE(evidence.value, '$.identity')
                  AND authority.material_hash =
                    JSON_VALUE(evidence.value, '$.materialHash') COLLATE Latin1_General_100_BIN2
                  AND authority.verified_at =
                    TRY_CONVERT(datetime2(7), JSON_VALUE(evidence.value, '$.verifiedAt'))
                  AND status.state = N'ok'
                  AND status.verified_at =
                    TRY_CONVERT(datetime2(7), JSON_VALUE(evidence.value, '$.verifiedAt'))
                  AND (status.invalidated_at IS NULL
                    OR status.verified_at > status.invalidated_at)
              )
          ) THROW 51002, 'Proactive situation evidence generation changed before delivery', 1;
          -- Direct reads are authenticated by the active wake. They can come from outside the
          -- situation sample. Recheck their source permission and last invalidation at delivery.
          IF EXISTS (
            SELECT 1 FROM OPENJSON(@evidence)
              WITH (origin varchar(16), source nvarchar(32), verifiedAt datetime2(7)) AS evidence
            LEFT JOIN dbo.proactive_settings AS settings WITH (UPDLOCK, HOLDLOCK)
              ON settings.owner_object_id = @owner
            LEFT JOIN dbo.proactive_source_status AS status WITH (UPDLOCK, HOLDLOCK)
              ON status.owner_object_id = @owner AND status.source_id = evidence.source
            WHERE evidence.origin = 'direct' AND (
              settings.paused = 1 OR evidence.verifiedAt IS NULL OR status.invalidated_at >= evidence.verifiedAt
              OR NOT EXISTS (
                SELECT 1 FROM OPENJSON(@defaultSources) AS defaults
                LEFT JOIN OPENJSON(settings.sources_json) AS flags ON flags.[key] = defaults.[key]
                WHERE defaults.[key] = evidence.source AND COALESCE(flags.value, defaults.value) = 'true'
              )
            )
          ) THROW 51002, 'Proactive source permission changed before delivery', 1;`);
        activeRequest = new sql.Request(transaction)
          .input('sessionId', sql.BigInt, BigInt(input.sessionId))
          .input('text', sql.NVarChar(sql.MAX), input.text)
          .input('model', sql.NVarChar(100), input.model)
          .input('language', sql.NVarChar(8), input.language)
          .input('at', sql.DateTime2, input.at);
        const inserted = await activeRequest.query<MessageRow>(`INSERT INTO dbo.messages
            (jarvis_session_id, role, text, model, language, interrupted, at)
          OUTPUT CONVERT(varchar(20), INSERTED.id) AS id,
            CONVERT(varchar(20), INSERTED.jarvis_session_id) AS session_id,
            INSERTED.role, INSERTED.text, INSERTED.model, INSERTED.at, INSERTED.metadata
          SELECT @sessionId, N'jarvis', @text, @model, @language, 0, @at
          FROM dbo.jarvis_sessions
          WHERE id = @sessionId;`);
        const message = inserted.recordset[0];
        if (!message) {
          await transaction.commit();
          return { status: 'session_missing', message: null };
        }
        activeRequest = new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, input.ownerObjectId)
          .input('at', sql.DateTime2, input.at)
          .input('run', sql.Char(36), input.runId)
          .input('session', sql.BigInt, BigInt(input.sessionId))
          .input('message', sql.BigInt, BigInt(message.id))
          .input('hash', sql.Char(64), input.textHash)
          .input('text', sql.NVarChar(1500), input.text)
          .input('evidence', sql.NVarChar(sql.MAX), JSON.stringify(input.evidence))
          .input('followUps', sql.NVarChar(sql.MAX), JSON.stringify(input.followUpIds))
          .input('answers', sql.NVarChar(1024), input.questionOptions ? JSON.stringify(input.questionOptions) : null)
          .input('review', sql.VarChar(12), input.reviewAfter ?? null)
          .input('actionReceipt', sql.Bit, input.actionReceipt === true);
        await activeRequest.query(`INSERT dbo.pi_message (
            at, run_id, session_id, message_id, text_hash,
            owner_object_id, message_text, evidence_json, follow_up_ids_json, action_receipt, inbox_review, question_id, answer_options
          ) VALUES (
            @at, @run, @session, @message, @hash,
            @owner, @text, @evidence, @followUps, @actionReceipt, @review, IIF(@answers IS NULL,NULL,NEWID()), @answers
          );`);
        let pushDeliveries: number | undefined;
        if (delivery) {
          if (delivery.turnMessageId !== undefined) {
            activeRequest = new sql.Request(transaction)
              .input('owner', sql.UniqueIdentifier, delivery.ownerObjectId)
              .input('turnMessageId', sql.BigInt, BigInt(delivery.turnMessageId));
            await activeRequest.query(`DECLARE @lockResult int;
              DECLARE @resource nvarchar(255) = CONCAT(
                N'jarvis.reply-notification-turn:',
                LOWER(CONVERT(nvarchar(36), @owner)),
                N':',
                CONVERT(nvarchar(20), @turnMessageId)
              );
              EXEC @lockResult = sys.sp_getapplock
                @Resource=@resource, @LockMode='Exclusive',
                @LockOwner='Transaction', @LockTimeout=5000;
              IF @lockResult < 0 THROW 51002, 'Reply notification turn unavailable', 1;`);
          }
          activeRequest = new sql.Request(transaction)
            .input('owner', sql.UniqueIdentifier, delivery.ownerObjectId)
            .input('turnMessageId', sql.BigInt,
              delivery.turnMessageId === undefined ? null : BigInt(delivery.turnMessageId))
            .input('sessionId', sql.BigInt, BigInt(input.sessionId))
            .input('messageId', sql.BigInt, BigInt(message.id))
            .input('preview', sql.NVarChar(160), safeReplyNotificationPreview(input.text))
            .input('evidence', sql.NVarChar(sql.MAX),
              replyNotificationEvidence(delivery.evidence, delivery.notificationTitle));
          const insertedDeliveries = await activeRequest.query(insertReplyNotificationDeliveries);
          pushDeliveries = insertedDeliveries.rowsAffected[0] ?? 0;
        }
        let outreachId: string | undefined;
        if (input.outreachHistory) {
          const history = input.outreachHistory;
          activeRequest = new sql.Request(transaction)
            .input('owner', sql.UniqueIdentifier, input.ownerObjectId)
            .input('messageId', sql.BigInt, BigInt(message.id))
            .input('run', sql.NVarChar(64), input.runId)
            .input('tier', sql.NVarChar(8), history.tier)
            .input('title', sql.NVarChar(80), history.title.slice(0, 80))
            .input('body', sql.NVarChar(1500), input.text)
            .input('why', sql.NVarChar(400), history.why.slice(0, 400))
            .input('category', sql.NVarChar(32), history.category.slice(0, 32))
            .input('eventIds', sql.NVarChar(sql.MAX), JSON.stringify(history.eventIds))
            .input('at', sql.DateTime2, input.at);
          const insertedOutreach = await activeRequest.query<{ id: string }>(`DECLARE @id uniqueidentifier = NEWID();
            INSERT dbo.proactive_outreach
              (id, owner_object_id, tier, title, body, why, category, event_ids_json, batch_id, created_at, message_id)
            VALUES (@id, @owner, @tier, @title, @body, @why, @category, @eventIds,
              COALESCE(TRY_CONVERT(uniqueidentifier, @run), CONVERT(uniqueidentifier, HASHBYTES('MD5', @run))), @at, @messageId);
            SELECT LOWER(CONVERT(varchar(36), @id)) AS id;`);
          outreachId = insertedOutreach.recordset[0]?.id;
        }
        await coverActionReceipts(message.id);
        await fencePiCommit(transaction, input.ownerObjectId);
        input.signal?.throwIfAborted();
        await transaction.commit();
        return {
          status: 'stored',
          message: messageFromRow(message),
          ...(pushDeliveries === undefined ? {} : { pushDeliveries }),
          ...(outreachId === undefined ? {} : { outreachId }),
        };
      } catch (error) {
        try { await transaction.rollback(); } catch { /* Preserve the message write failure. */ }
        throw error;
      } finally {
        input.signal?.removeEventListener('abort', cancel);
      }
    },

    async hasProactiveRun(ownerObjectId, runId) {
      const result = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, ownerObjectId)
        .input('run', sql.Char(36), runId)
        .query('SELECT TOP (1) 1 AS saved FROM dbo.pi_message WHERE owner_object_id = @owner AND run_id = @run;');
      return result.recordset.length > 0;
    },

    async countProactiveMessagesSince(ownerObjectId, dayStart) {
      const result = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, ownerObjectId)
        .input('dayStart', sql.DateTime2, dayStart)
        .query<{ sent_today: number }>(`SELECT COUNT(CASE WHEN run_id NOT LIKE N'azure-cost:%' AND run_id NOT LIKE N'tibo-reset:%'
            AND run_id NOT LIKE N'legacy-tasks:%' AND action_receipt = 0 THEN 1 END) AS sent_today
          FROM dbo.pi_message
          WHERE owner_object_id = @owner AND at >= @dayStart;`);
      return Number(result.recordset[0]?.sent_today ?? 0);
    },

    async setVisualContext({ sessionId, messageId, visualContext }) {
      const metadata = messageMetadata({ sessionId, role: 'dan', text: '', model: null, visualContext });
      const result = await pool.request()
        .input('sessionId', sql.BigInt, BigInt(sessionId))
        .input('messageId', sql.BigInt, BigInt(messageId))
        .input('metadata', sql.NVarChar(sql.MAX), metadata)
        .query(`UPDATE dbo.messages SET metadata = JSON_MODIFY(COALESCE(metadata, N'{}'), '$.visualContext',
            JSON_QUERY(@metadata, '$.visualContext'))
          WHERE id = @messageId AND jarvis_session_id = @sessionId AND role = N'dan';`);
      return result.rowsAffected[0] === 1;
    },

    async updateMessage({ messageId, sessionId, role, text, replyToTurnId }) {
      if (replyToTurnId !== undefined && (role !== 'jarvis' || !validReplyToTurnId(replyToTurnId))) return null;
      const result = await pool.request()
        .input('replyToTurnId', sql.NVarChar(20), replyToTurnId ?? null)
        .input('messageId', sql.BigInt, BigInt(messageId))
        .input('sessionId', sql.BigInt, BigInt(sessionId))
        .input('role', sql.NVarChar(16), role)
        .input('text', sql.NVarChar(sql.MAX), text)
        .query<MessageRow>(`UPDATE dbo.messages
          SET text = @text,
            metadata = CASE WHEN @replyToTurnId IS NULL THEN metadata
              ELSE JSON_MODIFY(COALESCE(metadata, N'{}'), '$.replyToTurnId', @replyToTurnId) END
          OUTPUT CONVERT(varchar(20), INSERTED.id) AS id,
            CONVERT(varchar(20), INSERTED.jarvis_session_id) AS session_id,
            INSERTED.role, INSERTED.text, INSERTED.model, INSERTED.at, INSERTED.metadata
          WHERE id = @messageId AND jarvis_session_id = @sessionId AND role = @role
            AND (@replyToTurnId IS NULL OR (COALESCE(JSON_VALUE(metadata, '$.replyToTurnId'), @replyToTurnId) = @replyToTurnId
              AND EXISTS (SELECT 1 FROM dbo.messages AS origin WHERE origin.jarvis_session_id = @sessionId
                AND origin.role = N'dan' AND origin.id = TRY_CONVERT(bigint, @replyToTurnId))));`);
      const row = result.recordset[0];
      return row ? messageFromRow(row) : null;
    },

    async getDanMessageIdBySourceItemId(sourceItemId) {
      const result = await databaseReadRequest(pool)
        .input('sourceItemId', sql.NVarChar(128), sourceItemId)
        .query<{ id: string }>(`SELECT TOP (1) CONVERT(varchar(20), m.id) AS id
          FROM dbo.messages AS m
          WHERE m.source_item_id = @sourceItemId AND m.role = N'dan'
          ORDER BY m.id DESC;`);
      return result.recordset[0]?.id ?? null;
    },

    async getMessageSessionId(messageId) {
      const result = await databaseReadRequest(pool)
        .input('messageId', sql.BigInt, BigInt(messageId))
        .query<{ session_id: string }>(`SELECT CONVERT(varchar(20), jarvis_session_id) AS session_id
          FROM dbo.messages WHERE id = @messageId AND role = N'dan';`);
      return result.recordset[0]?.session_id ?? null;
    },

    async getLatestDanMessageText(sessionId) {
      const result = await databaseReadRequest(pool)
        .input('sessionId', sql.BigInt, BigInt(sessionId))
        .query<{ text: string }>(`SELECT TOP (1) text FROM dbo.messages
          WHERE jarvis_session_id = @sessionId AND role = N'dan' ORDER BY id DESC;`);
      return result.recordset[0]?.text ?? null;
    },

    async readDanMessagesSince(since, limit) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new RangeError('Message limit must be an integer from 1 to 100');
      }
      const result = await databaseReadRequest(pool)
        .input('limit', sql.Int, limit)
        .input('since', sql.DateTime2(7), since)
        .query<{ id: string; text: string; at: Date }>(`SELECT TOP (@limit) CONVERT(varchar(20), m.id) AS id, m.text, m.at
          FROM dbo.messages AS m
          INNER JOIN dbo.jarvis_sessions AS s ON s.id = m.jarvis_session_id
          WHERE m.role = N'dan' AND m.at >= @since AND NOT EXISTS (SELECT 1 FROM dbo.session_runtime_tests r WHERE r.jarvis_session_id = s.id) ORDER BY m.id ASC;`);
      return result.recordset.map((row) => ({ id: row.id, text: row.text, at: row.at }));
    },

    async readDanMessagesAfter(messageId, limit) {
      if (!/^(?:0|[1-9][0-9]{0,18})$/u.test(messageId) || BigInt(messageId) > 9_223_372_036_854_775_807n ||
          !Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new RangeError('Reflection cursor or message limit is invalid');
      }
      const result = await databaseReadRequest(pool)
        .input('limit', sql.Int, limit)
        .input('afterId', sql.BigInt, BigInt(messageId))
        .query<{ id: string; text: string; at: Date }>(`IF @afterId=0
          BEGIN
            WITH eligible AS (
              SELECT m.id, m.text, m.at FROM dbo.messages AS m
              INNER JOIN dbo.jarvis_sessions AS s ON s.id=m.jarvis_session_id
              WHERE m.role=N'dan'
                AND NOT EXISTS (SELECT 1 FROM dbo.session_runtime_tests r WHERE r.jarvis_session_id=s.id)
            ), bounded AS (SELECT TOP (@limit) id,text,at FROM eligible ORDER BY id DESC)
            SELECT CONVERT(varchar(20),id) AS id,text,at FROM bounded ORDER BY id ASC;
          END
          ELSE
          BEGIN
            SELECT TOP (@limit) CONVERT(varchar(20),m.id) AS id,m.text,m.at
            FROM dbo.messages AS m INNER JOIN dbo.jarvis_sessions AS s ON s.id=m.jarvis_session_id
            WHERE m.role=N'dan' AND m.id>@afterId
              AND NOT EXISTS (SELECT 1 FROM dbo.session_runtime_tests r WHERE r.jarvis_session_id=s.id)
            ORDER BY m.id ASC;
          END`);
      return result.recordset.map(row => ({ id: row.id, text: row.text, at: row.at }));
    },

    async readRecentUserMessages(limit = 5) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
        throw new RangeError('Recent user message limit must be an integer from 1 to 20');
      }
      const result = await databaseReadRequest(pool)
        .input('limit', sql.Int, limit)
        .query<{ text: string }>(`SELECT TOP (@limit) m.text FROM dbo.messages AS m
          INNER JOIN dbo.jarvis_sessions AS s ON s.id = m.jarvis_session_id
          WHERE m.role = N'dan' AND s.channel = N'chat' ORDER BY m.id DESC;`);
      return result.recordset.map((row) => row.text);
    },

    async getHistory({ limit, before, sessionId, excludeRuntimeTests = false, excludeLiveTranscripts = false, submissionOwner, maxBytes,
      omitBlocks = false }) {
      if (sessionId !== undefined) validateRuntimeSessionId(sessionId);
      const result = await databaseReadRequest(pool)
        .input('take', sql.Int, limit + 1)
        .input('maxBytes', sql.BigInt, maxBytes ?? null)
        .input('omitBlocks', sql.Bit, omitBlocks)
        .input('beforeId', sql.BigInt, before === undefined ? null : BigInt(before))
        .input('sessionId', sql.BigInt, sessionId === undefined ? null : BigInt(sessionId))
        .input('excludeRuntimeTests', sql.Bit, excludeRuntimeTests)
        .input('excludeLiveTranscripts', sql.Bit, excludeLiveTranscripts)
        .input('submissionOwner', sql.UniqueIdentifier, submissionOwner ?? null)
        .query<HistoryRow>(`DECLARE @page TABLE (id bigint NOT NULL PRIMARY KEY, live_transcript bit NOT NULL, bytes bigint NOT NULL);
          -- Choose the rows by id and stored size first, so no text or block of a row left out is read.
          INSERT INTO @page (id, live_transcript, bytes)
          SELECT TOP (@take) m.id, provenance.live_transcript,
            CONVERT(bigint, DATALENGTH(m.text)) + COALESCE(DATALENGTH(m.metadata), 0)
          FROM dbo.messages AS m
          INNER JOIN dbo.jarvis_sessions AS s ON s.id = m.jarvis_session_id
          CROSS APPLY (SELECT ${transcriptProjection}) AS provenance
          WHERE (@beforeId IS NULL OR m.id < @beforeId)
            AND (@excludeLiveTranscripts = 0 OR provenance.live_transcript = 0)
            AND ((@sessionId IS NOT NULL AND s.id = @sessionId) OR
              (@sessionId IS NULL AND (@excludeRuntimeTests = 0 OR NOT EXISTS (
                SELECT 1 FROM dbo.session_runtime_tests r WHERE r.jarvis_session_id = s.id))))
          ORDER BY m.id DESC;

          -- The newest row always stays, so a message is never cut. A NULL limit removes nothing.
          WITH sized AS (SELECT id, SUM(bytes) OVER (ORDER BY id DESC ROWS UNBOUNDED PRECEDING) AS total,
              ROW_NUMBER() OVER (ORDER BY id DESC) AS position FROM @page)
          DELETE FROM @page WHERE id IN (SELECT id FROM sized WHERE position > 1 AND total > @maxBytes);
          DECLARE @trimmed bit = CASE WHEN @@ROWCOUNT > 0 THEN 1 ELSE 0 END;

          DECLARE @history TABLE (
            id bigint NOT NULL PRIMARY KEY,
            session_id bigint NOT NULL,
            channel nvarchar(16) NOT NULL,
            language nvarchar(8) NOT NULL,
            role nvarchar(16) NOT NULL,
            live_transcript bit NOT NULL,
            source_item_id nvarchar(128) NULL,
            text nvarchar(max) NOT NULL,
            model nvarchar(100) NULL,
            interrupted bit NOT NULL,
            voice_minutes decimal(19,6) NULL,
            metadata nvarchar(max) NULL,
            at datetime2(7) NOT NULL
          );
          INSERT INTO @history (id, session_id, channel, language, role, live_transcript, source_item_id, text, model, interrupted, voice_minutes, metadata, at)
          SELECT m.id, m.jarvis_session_id, s.channel, COALESCE(m.language, s.language) AS language,
            m.role, kept.live_transcript, m.source_item_id, m.text, m.model, m.interrupted,
            voice_usage.voice_minutes,
            -- Only the two top-level keys go; a JSON NULL removes a key. Everything else in metadata is kept as stored.
            -- CK_messages_metadata already guarantees JSON, and ISJSON here would parse every large row a second time.
            CASE WHEN @omitBlocks = 1 AND (@excludeLiveTranscripts = 0 OR s.channel <> N'voice')
              THEN JSON_MODIFY(JSON_MODIFY(m.metadata, '$.blocks', NULL), '$.nativeResults', NULL)
              ELSE m.metadata END,
            m.at
          FROM @page AS kept
          INNER JOIN dbo.messages AS m ON m.id = kept.id
          INNER JOIN dbo.jarvis_sessions AS s ON s.id = m.jarvis_session_id
          OUTER APPLY (
            SELECT SUM(u.quantity) AS voice_minutes
            FROM dbo.usage AS u
            WHERE u.jarvis_session_id = s.id AND u.source = N'voice' AND u.metric = N'minutes'
          ) AS voice_usage;

          SELECT CONVERT(varchar(20), h.id) AS id,
            CONVERT(varchar(20), session_id) AS session_id, channel, language, role, text, model,
            interrupted, voice_minutes, metadata, at, live_transcript, source_item_id, @trimmed AS trimmed
          FROM @history AS h
          ORDER BY h.id;

          SELECT CONVERT(varchar(20), tc.id) AS id,
            CONVERT(varchar(20), tc.message_id) AS message_id, tc.tool, tc.outcome,
            CASE WHEN tc.tool = N'draft_message' AND tc.outcome = N'ok' THEN
              JSON_VALUE(CASE WHEN ISJSON(tc.result) = 1 THEN tc.result END, '$.messageDraft') END AS message_draft,
            CONVERT(varchar(20), COALESCE(tc.task_id, created.id)) AS task_id,
            CAST(CASE WHEN tc.outcome IN (N'error', N'ok') AND EXISTS (
              SELECT 1 FROM OPENJSON(CASE WHEN ISJSON(tc.result) = 1 THEN tc.result ELSE N'{}' END)
              WHERE [key] = N'outcomeUnknown' AND [type] = 3 AND [value] = N'true'
            ) THEN 1 ELSE 0 END AS bit) AS outcome_unknown,
            CASE WHEN tc.tool = N'image_generation' AND tc.outcome = N'ok'
              THEN TRY_CONVERT(varchar(36), TRY_CONVERT(uniqueidentifier, JSON_VALUE(tc.result, '$.artifactId')))
              ELSE NULL END AS artifact_id,
            CASE WHEN tc.tool IN (N'browser_do', N'browser_do_shared', N'pc_open') AND tc.outcome = N'ok'
              AND JSON_VALUE(tc.result, '$.status') = N'opened_unverified'
              THEN N'opened_unverified'
              WHEN tc.outcome IN (N'ok', N'error') AND ISJSON(tc.result) = 1 THEN
                CASE COALESCE(JSON_VALUE(tc.result, '$.activityStatus'),
                  CASE WHEN JSON_VALUE(tc.result, '$.redacted') = N'true' THEN JSON_VALUE(tc.result, '$.status') END)
                  WHEN N'partial' THEN N'partial' WHEN N'not_completed' THEN N'not_completed' END
              ELSE NULL END AS status
          FROM dbo.tool_calls AS tc
          INNER JOIN @history AS h ON h.id = tc.message_id
          -- Nothing writes tool_calls.task_id. A confirmed create_task still proves its task: the one it returned, which the
          -- task store saved as created from this same message.
          -- The tool test inside each CASE keeps these parses off every other tool's result, which can be large.
          LEFT JOIN dbo.tasks AS created ON tc.tool = N'create_task' AND tc.outcome = N'ok'
            AND created.origin_message_id = tc.message_id
            AND created.id = TRY_CONVERT(bigint, CASE WHEN tc.tool = N'create_task' THEN
              JSON_VALUE(CASE WHEN ISJSON(tc.result) = 1 THEN tc.result END, '$.task.id') END)
            AND CASE WHEN tc.tool = N'create_task' THEN
              JSON_VALUE(CASE WHEN ISJSON(tc.result) = 1 THEN tc.result END, '$.outcomeUnknown') END IS NULL
          ORDER BY tc.message_id, tc.id;

          SELECT CONVERT(varchar(20), ca.message_id) AS message_id,
            ca.id, ca.file_name AS name, ca.content_type AS contentType, ca.size_bytes AS size
          FROM dbo.conversation_attachments AS ca
          INNER JOIN @history AS h ON h.id = ca.message_id
          ORDER BY ca.message_id, ca.created_at, ca.id;

          SELECT CONVERT(varchar(20), d.message_id) AS message_id
          FROM dbo.reply_notification_deliveries AS d
          INNER JOIN @history AS h ON h.id = d.message_id AND h.role = N'jarvis'
          GROUP BY d.message_id
          HAVING COUNT(*) > 0
            AND SUM(CASE WHEN d.state IN (N'failed', N'expired', N'invalid_token') THEN 0 ELSE 1 END) = 0;

          SELECT CONVERT(varchar(20), c.message_id) AS message_id, CONVERT(varchar(36), c.submission_id) AS submission_id,
            c.kind, CONVERT(varchar(20), c.turn_message_id) AS turn_id,
            CAST(CASE WHEN c.undispatched_at IS NULL THEN 0 ELSE 1 END AS bit) AS undispatched
          FROM dbo.conversation_submissions AS c
          INNER JOIN @history AS h ON h.id = c.message_id AND h.role = N'dan'
          WHERE c.owner_object_id = @submissionOwner;

          -- Automatic continuity only. Keep the same indexed session scope and round trip as the authoritative page.
          IF @excludeLiveTranscripts = 1
            SELECT TOP (2) CONVERT(varchar(20), speech.id) AS id,
              CONVERT(varchar(20), owners.session_id) AS sessionId, speech.at, speech.text, speech.source_item_id AS sourceItemId
            FROM (SELECT session_id, id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY id) AS ordinal
              FROM @history WHERE channel = N'voice' AND role = N'dan') AS owners
            CROSS APPLY (
              SELECT TOP (2) m.id, m.at, m.text, m.source_item_id FROM dbo.messages AS m
              WHERE m.jarvis_session_id = owners.session_id AND m.id > owners.id
                AND (@beforeId IS NULL OR m.id < @beforeId)
                AND m.role = N'jarvis' AND m.source_item_id LIKE N'live-speech:%'
                AND JSON_VALUE(CASE WHEN ISJSON(m.metadata) = 1 THEN m.metadata END, '$.replyToTurnId') IS NULL
              ORDER BY m.id DESC
            ) AS speech
            WHERE owners.ordinal = 2
            ORDER BY speech.id DESC;`);
      const messageRows = (result.recordsets[0] ?? []) as HistoryRow[];
      const toolCallRows = (result.recordsets[1] ?? []) as ToolCallRow[];
      const attachmentRows = (result.recordsets[2] ?? []) as HistoryAttachmentRow[];
      const abandonedPushIds = new Set(((result.recordsets[3] ?? []) as Array<{ message_id: string }>).map((row) => row.message_id));
      const receiptRows = (result.recordsets[4] ?? []) as Array<{
        message_id: string; submission_id: string; kind: SubmissionKind; turn_id: string; undispatched: boolean;
      }>;
      const receiptsByMessage = new Map(receiptRows.map((receipt) => [receipt.message_id, receipt]));
      const quotes = ((result.recordsets[5] ?? []) as LiveSpeechRow[]).flatMap(liveTranscriptQuote);
      // A trimmed page has older rows even when it holds no more than the limit.
      const overLimit = messageRows.length > limit;
      const hasMore = overLimit || messageRows[0]?.trimmed === true;
      const pageRows = overLimit ? messageRows.slice(1) : messageRows;
      const callsByMessage = new Map<string, ConversationToolCall[]>();
      for (const call of toolCallRows) {
        const calls = callsByMessage.get(call.message_id) ?? [];
        const draft = call.tool === 'draft_message' ? messageDraftWords(call.message_draft) : undefined;
        const artifactId = call.artifact_id && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(call.artifact_id)
          ? call.artifact_id
          : undefined;
        calls.push({
          id: call.id,
          tool: call.tool,
          outcome: call.outcome,
          taskId: call.task_id,
          ...(draft ? { itemNames: [draft] } : {}),
          ...(call.outcome_unknown ? { outcomeUnknown: true } : {}),
          ...(artifactId === undefined ? {} : { artifactId }),
          ...(call.status === 'opened_unverified' || call.status === 'not_completed' ||
            call.status === 'partial' ? { status: call.status } : {}),
        });
        callsByMessage.set(call.message_id, calls);
      }
      const messages: ConversationHistoryMessage[] = pageRows.map((row) => {
        const receipt = receiptsByMessage.get(row.id);
        const message = messageFromRow(row);
        return {
          ...message,
          ...(excludeLiveTranscripts && row.channel === 'voice' && isStoredVoiceAnswer(message, row.source_item_id)
            ? { liveAnswer: true as const } : {}),
          ...(excludeLiveTranscripts && row.channel === 'voice' && isRealtimeBookingAnswer(message, row.source_item_id)
            ? { realtimeAnswer: true as const } : {}),
          ...(row.live_transcript ? { provenance: 'live_transcript' as const, text: liveTranscriptText(row.text, row.language) } : {}),
          ...(row.channel === 'voice' && row.role === 'jarvis' && row.source_item_id?.startsWith('live-speech:')
            ? { liveSpeech: true as const } : {}),
          channel: row.channel,
          language: row.language,
          interrupted: row.interrupted,
          voiceMinutes: row.voice_minutes,
          toolCalls: withWorkEvidence(callsByMessage.get(row.id) ?? [],
            submissionOwner && row.role === 'dan' ? row.metadata ?? null : null),
          attachments: attachmentRows.filter((attachment) => attachment.message_id === row.id)
            .map(({ id, name, contentType, size }) => ({ id, name, contentType, size })),
          ...(abandonedPushIds.has(row.id) ? { pushDelivery: 'abandoned' as const } : {}),
          // SQL Server prints a GUID in capitals; the contract is the lowercase form every other submission answer uses.
          ...(receipt ? { submissionId: receipt.submission_id.toLowerCase(), submissionKind: receipt.kind, sourceTurnId: receipt.turn_id } : {}),
          ...(receipt?.kind === 'voice' && receipt.undispatched ? { submissionDispatch: 'undispatched' as const } : {}),
        };
      });
      return {
        messages,
        ...(excludeLiveTranscripts && quotes.length ? { liveTranscriptQuotes: quotes.reverse() } : {}),
        nextCursor: hasMore ? messages[0]?.id ?? null : null,
      } satisfies ConversationHistoryPage;
    },

    async searchMessages(input: ConversationSearchInput, signal: AbortSignal) {
      const query = input.query.trim();
      if (!query || query.length > 500 || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 50 ||
          (input.from && !Number.isFinite(input.from.getTime())) ||
          (input.toExclusive && !Number.isFinite(input.toExclusive.getTime()))) {
        throw new TypeError('Conversation search request is invalid');
      }
      const terms = searchTerms(query);
      if (terms.length === 0) return { results: [], hasMore: false };

      const request = databaseReadRequest(pool)
        .input('take', sql.Int, input.limit + 1)
        .input('source', sql.NVarChar(16), input.source ?? null)
        .input('from', sql.DateTime2(7), input.from ?? null)
        .input('toExclusive', sql.DateTime2(7), input.toExclusive ?? null);
      terms.forEach((term, index) => request.input(`term${index}`, sql.NVarChar(64), term));
      if (fullTextSearchAvailable) {
        request.input('condition', sql.NVarChar(4000), terms.map((term) => `"${term}"`).join(' OR '));
      }

      const snippetPosition = terms.map((_term, index) =>
        `NULLIF(CHARINDEX(@term${index}, m.text COLLATE Latin1_General_100_CI_AI), 0)`,
      ).join(', ');
      const matching = fullTextSearchAvailable
        ? `FROM CONTAINSTABLE(dbo.messages, text, @condition) AS matches
          INNER JOIN dbo.messages AS m ON m.id = matches.[KEY]
          INNER JOIN dbo.jarvis_sessions AS s ON s.id = m.jarvis_session_id`
        : `FROM dbo.messages AS m
          INNER JOIN dbo.jarvis_sessions AS s ON s.id = m.jarvis_session_id`;
      const fallbackTerms = fullTextSearchAvailable
        ? ''
        : `AND (${terms.map((_term, index) => `m.text LIKE N'%' + @term${index} + N'%'`).join(' OR ')})`;
      const rank = fullTextSearchAvailable ? 'matches.[RANK]' : '0';
      const result = await execute(request, signal, () => request.query<{
        message_id: string;
        session_id: string;
        source: ConversationChannel;
        role: ConversationRole;
        at: Date;
        snippet: string;
        language: ConversationLanguage;
        live_transcript: boolean;
      }>(`WITH candidates AS (
          SELECT TOP (@take) m.id, m.jarvis_session_id, s.channel, m.role, m.at, m.text, ${rank} AS search_rank,
            ${transcriptProjection}, COALESCE(m.language, s.language) AS language
          ${matching}
          WHERE (@source IS NULL OR s.channel = @source)
            AND (@from IS NULL OR m.at >= @from)
            AND (@toExclusive IS NULL OR m.at < @toExclusive)
            ${fallbackTerms}
          ORDER BY search_rank DESC, m.at DESC, m.id DESC
        )
        SELECT CONVERT(varchar(20), m.id) AS message_id,
          CONVERT(varchar(20), m.jarvis_session_id) AS session_id,
          m.channel AS source, m.role, m.at, m.language, m.live_transcript,
          CASE WHEN position.match_at = 0 THEN LEFT(m.text, 240)
            ELSE SUBSTRING(m.text, CASE WHEN position.match_at > 80 THEN position.match_at - 80 ELSE 1 END, 240)
          END AS snippet
        FROM candidates AS m
        CROSS APPLY (SELECT COALESCE(${snippetPosition}, 0) AS match_at) AS position
        ORDER BY m.search_rank DESC, m.at DESC, m.id DESC;`));
      const hasMore = result.recordset.length > input.limit;
      return {
        results: result.recordset.slice(0, input.limit).map((row) => ({
          messageId: row.message_id,
          sessionId: row.session_id,
          source: row.source,
          role: row.role,
          at: row.at.toISOString(),
          ...(row.live_transcript
            ? { provenance: 'live_transcript' as const, snippet: liveTranscriptText(row.snippet, row.language).slice(0, 240) }
            : { snippet: row.snippet }),
        })),
        hasMore,
      };
    },

    async getDanMessagesAfter({ sessionId, after, limit }) {
      const result = await databaseReadRequest(pool)
        .input('sessionId', sql.BigInt, BigInt(sessionId))
        .input('afterId', sql.BigInt, BigInt(after))
        .input('take', sql.Int, limit)
        .query<ConversationSteeringMessage>(`SELECT TOP (@take)
            CONVERT(varchar(20), m.id) AS id, m.text, COALESCE(m.language, s.language) AS language
          FROM dbo.messages AS m
          INNER JOIN dbo.jarvis_sessions AS s ON s.id = m.jarvis_session_id
          WHERE m.jarvis_session_id = @sessionId AND m.role = N'dan' AND m.id > @afterId
          ORDER BY m.id;`);
      return result.recordset;
    },
  };
}
