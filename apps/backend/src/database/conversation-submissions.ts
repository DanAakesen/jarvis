import sql from 'mssql';
import {
  decideSubmission, decideVoiceJoin, typedAnswerSourceItemId, type SubmissionReceipt,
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
 * The owner's receipt for one stored message, under the key's range lock. It is the only owner evidence a message has: a session
 * carries no owner of its own.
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
  const result = await transaction.request()
    .input('owner', sql.UniqueIdentifier, submission.owner).input('id', sql.UniqueIdentifier, submission.id)
    .query<SubmissionReceipt>(`SELECT ${receiptColumns} FROM dbo.conversation_submissions WITH (UPDLOCK, HOLDLOCK)
      WHERE owner_object_id = @owner AND submission_id = @id`);
  const decision = decideSubmission(result.recordset[0], submission.payloadHash, submission.kind === 'voice'
    ? { sessionId, ...(submission.turnId === undefined ? {} : { joins: submission.turnId }) } : undefined);
  if ('replay' in decision) throw new ConversationSubmissionReceivedError(decision.replay);
  if ('conflict' in decision) throw new ConversationSubmissionConflictError(decision.reason);
  if (submission.kind !== 'voice' || submission.turnId === undefined) return;
  const root = await lockMessageReceipt(transaction, submission.owner, submission.turnId);
  const answered = root !== undefined && await lockTypedAnswer(transaction, sessionId, submission.turnId) !== undefined;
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
