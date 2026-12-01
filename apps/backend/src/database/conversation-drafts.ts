import sql from 'mssql';
import type { ConversationDraft } from '../core/conversation-store.js';
import { databaseReadRequest } from './wake-retry.js';

const emptyDraft: ConversationDraft = { text: '', revision: 0 };

export async function readDraft(pool: sql.ConnectionPool, owner: string): Promise<ConversationDraft> {
  const result = await databaseReadRequest(pool).input('owner', sql.UniqueIdentifier, owner)
    .query<ConversationDraft>('SELECT draft_text AS text, revision FROM dbo.conversation_drafts WHERE owner_object_id = @owner');
  return result.recordset[0] ?? emptyDraft;
}

/** Serialize concurrent phone/web writes, including the first write when the owner has no row yet. */
async function changeDraft(transaction: sql.Transaction, owner: string, text: string, expected: number, sending: boolean) {
  const result = await transaction.request().input('owner', sql.UniqueIdentifier, owner)
    .query<ConversationDraft>(`SELECT draft_text AS text, revision FROM dbo.conversation_drafts WITH (UPDLOCK, HOLDLOCK)
      WHERE owner_object_id = @owner`);
  const previous = result.recordset[0] ?? emptyDraft;
  if (previous.revision !== expected) {
    const alreadyApplied = !sending && expected < previous.revision && previous.text === text;
    return { applied: alreadyApplied, draft: previous };
  }
  if (text !== '' && previous.text === text) return { applied: true, draft: previous };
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

export async function writeDraft(pool: sql.ConnectionPool, owner: string, text: string, expected: number) {
  const transaction = new sql.Transaction(pool);
  await transaction.begin();
  try {
    const result = await changeDraft(transaction, owner, text, expected, false);
    await transaction.commit();
    return result;
  } catch (error) {
    try { await transaction.rollback(); } catch { /* Preserve the original failure. */ }
    throw error;
  }
}

export async function consumeDraft(transaction: sql.Transaction, draft: { owner: string; revision: number }) {
  // Even an empty draft gets a new revision after send, so an earlier in-flight edit cannot resurrect it.
  await changeDraft(transaction, draft.owner, '', draft.revision, true);
}
