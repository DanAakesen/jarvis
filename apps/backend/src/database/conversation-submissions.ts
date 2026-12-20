import sql from 'mssql';
import { decideSubmission, type SubmissionReceipt } from '../core/conversation-submissions.js';
import {
  ConversationSubmissionConflictError,
  ConversationSubmissionReceivedError,
  type ConversationStore,
} from '../core/conversation-store.js';
import { databaseReadRequest } from './wake-retry.js';

type Submission = NonNullable<Parameters<ConversationStore['addMessage']>[0]['submission']>;

const receiptColumns = `kind, payload_hash AS payloadHash, CONVERT(varchar(20), session_id) AS sessionId,
  CONVERT(varchar(20), message_id) AS messageId, CONVERT(varchar(20), turn_message_id) AS turnId`;

export async function readSubmission(pool: sql.ConnectionPool, owner: string, id: string): Promise<SubmissionReceipt | null> {
  const result = await databaseReadRequest(pool)
    .input('owner', sql.UniqueIdentifier, owner).input('id', sql.UniqueIdentifier, id)
    .query<SubmissionReceipt>(`SELECT ${receiptColumns} FROM dbo.conversation_submissions
      WHERE owner_object_id = @owner AND submission_id = @id`);
  return result.recordset[0] ?? null;
}

/**
 * Runs first in the transaction that stores the message, under the key's range lock, so two requests with one ID, from either
 * route or device, cannot both pass. An ID that was already accepted stores nothing: `ConversationSubmissionReceivedError` for the
 * same payload, `ConversationSubmissionConflictError` for different words or attachments.
 */
export async function claimSubmission(transaction: sql.Transaction, submission: Submission): Promise<void> {
  const result = await transaction.request()
    .input('owner', sql.UniqueIdentifier, submission.owner).input('id', sql.UniqueIdentifier, submission.id)
    .query<SubmissionReceipt>(`SELECT ${receiptColumns} FROM dbo.conversation_submissions WITH (UPDLOCK, HOLDLOCK)
      WHERE owner_object_id = @owner AND submission_id = @id`);
  const decision = decideSubmission(result.recordset[0], submission.payloadHash);
  if ('replay' in decision) throw new ConversationSubmissionReceivedError(decision.replay);
  if ('conflict' in decision) throw new ConversationSubmissionConflictError();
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
