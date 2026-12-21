import sql from 'mssql';
import {
  decideSubmission, decideVoiceJoin, typedAnswerSourceItemId, type SubmissionEvidence, type SubmissionReceipt,
} from '../core/conversation-submissions.js';
import {
  ConversationSubmissionConflictError,
  ConversationSubmissionJoinError,
  ConversationSubmissionReceivedError,
  type ConversationStore,
} from '../core/conversation-store.js';
import { databaseReadRequest } from './wake-retry.js';

type Submission = NonNullable<Parameters<ConversationStore['addMessage']>[0]['submission']>;

const receiptColumns = `kind, payload_hash AS payloadHash, CONVERT(varchar(20), session_id) AS sessionId,
  CONVERT(varchar(20), message_id) AS messageId, CONVERT(varchar(20), turn_message_id) AS turnId,
  CAST(CASE WHEN undispatched_at IS NULL THEN 0 ELSE 1 END AS bit) AS undispatched`;

export async function readSubmission(pool: sql.ConnectionPool, owner: string, id: string): Promise<SubmissionReceipt | null> {
  const result = await databaseReadRequest(pool)
    .input('owner', sql.UniqueIdentifier, owner).input('id', sql.UniqueIdentifier, id)
    .query<SubmissionReceipt>(`SELECT ${receiptColumns} FROM dbo.conversation_submissions
      WHERE owner_object_id = @owner AND submission_id = @id`);
  return result.recordset[0] ?? null;
}

/**
 * Serializes one owner's receipt writers: every claim of a client ID and every typed Voice answer takes it first. Each of them reads
 * the owner's receipts under range locks, and on a small table SQL Server reads them in key order, so two requests that hold or
 * want different keys can wait on each other, for instance a joined correction against an answer to the press it names, or a
 * Chat Send against either. One lock, taken before any key, gives every request the same order. It is released with the
 * transaction, which holds only the message write, the draft and the receipt.
 */
export async function lockOwnerReceipts(transaction: sql.Transaction, owner: string): Promise<void> {
  await transaction.request().input('owner', sql.UniqueIdentifier, owner)
    .query<{ lock_result: number }>(`DECLARE @lockResult int;
      DECLARE @resource nvarchar(255) = CONCAT(N'jarvis.conversation-receipts:', LOWER(CONVERT(nvarchar(36), @owner)));
      EXEC @lockResult = sys.sp_getapplock
        @Resource=@resource, @LockMode='Exclusive',
        @LockOwner='Transaction', @LockTimeout=5000;
      IF @lockResult < 0 THROW 51002, 'Conversation receipts unavailable', 1;
      SELECT @lockResult AS lock_result;`);
}

/**
 * One owner's receipt by its ID with the channel of the conversation it lives in and the ID of the Jarvis answer stored for its turn,
 * in one read, however old the receipt is. A runtime-test conversation is never reported. The answer is found by its own link and
 * never by comparing words: a typed Voice press by the `typed-answer:` key of its own message (a correction has none), and a Chat
 * turn or steer by the `replyToTurnId` the reply was stored with, so a reply stored before that link existed is simply not found.
 */
export async function readSubmissionEvidence(pool: sql.ConnectionPool, owner: string, id: string): Promise<SubmissionEvidence | null> {
  const result = await databaseReadRequest(pool)
    .input('owner', sql.UniqueIdentifier, owner).input('id', sql.UniqueIdentifier, id)
    .input('answerPrefix', sql.NVarChar(32), typedAnswerSourceItemId(''))
    .query<SubmissionEvidence & { answerMessageId: string | null }>(`SELECT r.kind, CONVERT(varchar(20), r.session_id) AS sessionId,
        s.channel, CONVERT(varchar(20), r.message_id) AS messageId, CONVERT(varchar(20), r.turn_message_id) AS turnId,
        CAST(CASE WHEN r.undispatched_at IS NULL THEN 0 ELSE 1 END AS bit) AS undispatched,
        CONVERT(varchar(20), COALESCE(voiceAnswer.id, chatAnswer.id)) AS answerMessageId
      FROM dbo.conversation_submissions AS r
      INNER JOIN dbo.jarvis_sessions AS s ON s.id = r.session_id
      OUTER APPLY (SELECT TOP (1) m.id FROM dbo.messages AS m
        WHERE r.kind = N'voice' AND r.turn_message_id = r.message_id AND m.jarvis_session_id = r.session_id AND m.role = N'jarvis'
          AND m.source_item_id = @answerPrefix + CONVERT(nvarchar(20), r.turn_message_id) ORDER BY m.id) AS voiceAnswer
      OUTER APPLY (SELECT TOP (1) m.id FROM dbo.messages AS m
        WHERE r.kind <> N'voice' AND m.jarvis_session_id = r.session_id AND m.role = N'jarvis' AND m.id > r.turn_message_id
          AND JSON_VALUE(m.metadata, N'$.replyToTurnId') = CONVERT(nvarchar(20), r.turn_message_id) ORDER BY m.id) AS chatAnswer
      WHERE r.owner_object_id = @owner AND r.submission_id = @id
        AND NOT EXISTS (SELECT 1 FROM dbo.session_runtime_tests AS t WHERE t.jarvis_session_id = r.session_id)`);
  const row = result.recordset[0];
  if (!row) return null;
  const { answerMessageId, undispatched, ...stored } = row;
  return { ...stored, ...(undispatched ? { undispatched: true } : {}), ...(answerMessageId ? { answerMessageId } : {}) };
}

/**
 * The owner's receipt for one stored message, under the key's range lock. It is the only owner evidence a message has: a session
 * carries no owner of its own. Callers take `lockOwnerReceipts` first.
 */
export async function lockMessageReceipt(
  transaction: sql.Transaction,
  owner: string,
  messageId: string,
): Promise<SubmissionReceipt | undefined> {
  const result = await transaction.request()
    .input('owner', sql.UniqueIdentifier, owner).input('messageId', sql.BigInt, BigInt(messageId))
    .query<SubmissionReceipt>(`SELECT ${receiptColumns} FROM dbo.conversation_submissions WITH (UPDLOCK, HOLDLOCK)
      WHERE owner_object_id = @owner AND message_id = @messageId`);
  return result.recordset[0];
}

/** Whether the typed answer to a press is already stored, under the answer key's range lock. */
export async function lockTypedAnswer(
  transaction: sql.Transaction,
  sessionId: string,
  requestMessageId: string,
): Promise<string | undefined> {
  const result = await transaction.request()
    .input('sessionId', sql.BigInt, BigInt(sessionId))
    .input('answerKey', sql.NVarChar(128), typedAnswerSourceItemId(requestMessageId))
    .query<{ id: string }>(`SELECT CONVERT(varchar(20), id) AS id FROM dbo.messages WITH (UPDLOCK, HOLDLOCK)
      WHERE source_item_id = @answerKey AND jarvis_session_id = @sessionId AND role = N'jarvis'`);
  return result.recordset[0]?.id;
}

/**
 * Runs first in the transaction that stores the message, under the key's range lock, so two requests with one ID, from either
 * route or device, cannot both pass. An ID that was already accepted stores nothing: `ConversationSubmissionReceivedError` for the
 * same payload, `ConversationSubmissionConflictError` for different words, attachments, Voice context, kind, conversation or, for
 * a typed Voice press, a different press than the one it first joined. A typed Voice correction naming a running press is then
 * checked against that press, so the receipt never claims a join that the owner's own unanswered press in this conversation
 * does not back.
 */
export async function claimSubmission(transaction: sql.Transaction, submission: Submission, sessionId: string): Promise<void> {
  const turnId = submission.kind === 'voice' ? submission.turnId : undefined;
  await lockOwnerReceipts(transaction, submission.owner);
  const result = await transaction.request()
    .input('owner', sql.UniqueIdentifier, submission.owner).input('id', sql.UniqueIdentifier, submission.id)
    .query<SubmissionReceipt>(`SELECT ${receiptColumns} FROM dbo.conversation_submissions WITH (UPDLOCK, HOLDLOCK)
      WHERE owner_object_id = @owner AND submission_id = @id`);
  const decision = decideSubmission(result.recordset[0], submission.payloadHash, submission.kind === 'voice'
    ? { sessionId, ...(submission.turnId === undefined ? {} : { joins: submission.turnId }) } : undefined);
  if ('replay' in decision) throw new ConversationSubmissionReceivedError(decision.replay);
  if ('conflict' in decision) throw new ConversationSubmissionConflictError(decision.reason);
  if (turnId === undefined) return;
  const root = await lockMessageReceipt(transaction, submission.owner, turnId);
  const answered = root !== undefined && await lockTypedAnswer(transaction, sessionId, turnId) !== undefined;
  const refusal = decideVoiceJoin(root, sessionId, answered);
  if (refusal) throw new ConversationSubmissionJoinError(refusal);
}

/** Last write of the message transaction: a draft refusal or any failure before it rolls the message back with no receipt. */
export async function recordSubmission(
  transaction: sql.Transaction,
  submission: Submission,
  message: { readonly id: string; readonly sessionId: string },
): Promise<void> {
  await transaction.request()
    .input('owner', sql.UniqueIdentifier, submission.owner).input('id', sql.UniqueIdentifier, submission.id)
    .input('hash', sql.Char(64), submission.payloadHash).input('kind', sql.VarChar(8), submission.kind)
    .input('sessionId', sql.BigInt, BigInt(message.sessionId)).input('messageId', sql.BigInt, BigInt(message.id))
    .input('turnId', sql.BigInt, BigInt(submission.turnId ?? message.id))
    .query(`INSERT dbo.conversation_submissions
        (owner_object_id, submission_id, payload_hash, kind, session_id, message_id, turn_message_id)
      VALUES (@owner, @id, @hash, @kind, @sessionId, @messageId, @turnId)`);
}
