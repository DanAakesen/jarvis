import sql from 'mssql';
import { noStoredDraft, sendDraft } from '../core/conversation-drafts.js';
import { ConversationDraftAlreadySentError, type ConversationDraft, type DraftRemainder, type DraftWriteOptions } from '../core/conversation-store.js';
import { databaseReadRequest } from './wake-retry.js';

const emptyDraft: ConversationDraft = { text: '', revision: 0 };

export async function readDraft(pool: sql.ConnectionPool, owner: string): Promise<ConversationDraft> {
  const result = await databaseReadRequest(pool).input('owner', sql.UniqueIdentifier, owner)
    .query<ConversationDraft>('SELECT draft_text AS text, revision FROM dbo.conversation_drafts WHERE owner_object_id = @owner');
  return result.recordset[0] ?? emptyDraft;
}

/** Serialize concurrent phone/web writes, including the first write when the owner has no row yet. */
async function changeDraft(transaction: sql.Transaction, owner: string, text: string, expected: number, options: DraftWriteOptions = {}) {
  const result = await transaction.request().input('owner', sql.UniqueIdentifier, owner)
    .query<ConversationDraft>(`SELECT draft_text AS text, revision FROM dbo.conversation_drafts WITH (UPDLOCK, HOLDLOCK)
      WHERE owner_object_id = @owner`);
  const previous = result.recordset[0] ?? emptyDraft;
  if (previous.revision !== expected) {
    // An exact write never claims another writer's revision: the same words at a later revision are that writer's, not this call's.
    const alreadyApplied = !options.exact && expected < previous.revision && previous.text === text;
    return { applied: alreadyApplied, draft: previous };
  }
  if (!options.exact && text !== '' && previous.text === text) return { applied: true, draft: previous };
  const draft = { text, revision: previous.revision + 1 };
  const write = transaction.request().input('owner', sql.UniqueIdentifier, owner)
    .input('text', sql.NVarChar(sql.MAX), text).input('revision', sql.Int, draft.revision);
  if (result.recordset.length) {
    await write.query('UPDATE dbo.conversation_drafts SET draft_text = @text, revision = @revision WHERE owner_object_id = @owner');
  } else {
    await write.query('INSERT dbo.conversation_drafts (owner_object_id, draft_text, revision) VALUES (@owner, @text, @revision)');
  }
  return { applied: true, draft };
}

export async function writeDraft(pool: sql.ConnectionPool, owner: string, text: string, expected: number, options?: DraftWriteOptions) {
  const transaction = new sql.Transaction(pool);
  await transaction.begin();
  try {
    const result = await changeDraft(transaction, owner, text, expected, options);
    await transaction.commit();
    return result;
  } catch (error) {
    try { await transaction.rollback(); } catch { /* Preserve the original failure. */ }
    throw error;
  }
}

/**
 * Runs in the transaction that stores the sent message, under the owner's draft row lock, so two sends of one revision, from
 * either route or device, cannot both commit. Throws `ConversationDraftAlreadySentError`; the caller rolls the message back.
 */
export async function consumeDraft(
  transaction: sql.Transaction,
  draft: { owner: string; revision: number; remainder?: DraftRemainder },
  messageId: string,
) {
  const result = await transaction.request().input('owner', sql.UniqueIdentifier, draft.owner)
    .query<{ text: string; revision: number; sentRevision: number | null; sentMessageId: string | null }>(
      `SELECT draft_text AS text, revision, sent_revision AS sentRevision, CONVERT(varchar(20), sent_message_id) AS sentMessageId
      FROM dbo.conversation_drafts WITH (UPDLOCK, HOLDLOCK) WHERE owner_object_id = @owner`);
  const row = result.recordset[0];
  const decision = sendDraft(row ?? noStoredDraft, draft.revision, messageId, draft.remainder);
  if ('refused' in decision) {
    const { sentRevision, messageId: acceptedId } = decision.refused;
    const accepted = acceptedId === undefined ? undefined : await acceptedMessage(transaction, acceptedId);
    throw new ConversationDraftAlreadySentError(draft.revision, sentRevision, accepted);
  }
  const next = decision.next;
  if (!next) return;
  // Even an empty draft gets a new revision after send, so an earlier in-flight edit cannot resurrect it.
  const write = transaction.request().input('owner', sql.UniqueIdentifier, draft.owner)
    .input('text', sql.NVarChar(sql.MAX), next.text).input('revision', sql.Int, next.revision)
    .input('sentRevision', sql.Int, next.sentRevision)
    .input('sentMessageId', sql.BigInt, next.sentMessageId === null ? null : BigInt(next.sentMessageId));
  if (row) {
    await write.query(`UPDATE dbo.conversation_drafts SET draft_text = @text, revision = @revision,
      sent_revision = @sentRevision, sent_message_id = @sentMessageId WHERE owner_object_id = @owner`);
  } else {
    await write.query(`INSERT dbo.conversation_drafts (owner_object_id, draft_text, revision, sent_revision, sent_message_id)
      VALUES (@owner, @text, @revision, @sentRevision, @sentMessageId)`);
  }
}

async function acceptedMessage(transaction: sql.Transaction, messageId: string) {
  const result = await transaction.request().input('id', sql.BigInt, BigInt(messageId))
    .query<{ sessionId: string }>('SELECT CONVERT(varchar(20), jarvis_session_id) AS sessionId FROM dbo.messages WHERE id = @id');
  const sessionId = result.recordset[0]?.sessionId;
  return sessionId === undefined ? { messageId } : { messageId, sessionId };
}
