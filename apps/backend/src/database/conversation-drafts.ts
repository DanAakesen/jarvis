import sql from 'mssql';
import { noStoredDraft, sendDraft, type StoredDraft } from '../core/conversation-drafts.js';
import {
  ConversationDraftAlreadySentError,
  type ConversationDraft,
  type DraftProvenance,
  type DraftRemainder,
  type DraftRun,
  type DraftWriteOptions,
} from '../core/conversation-store.js';
import { draftHandoffDigest, draftHandoffPolicy } from '../core/draft-handoff.js';
import { databaseReadRequest } from './wake-retry.js';

const emptyDraft: ConversationDraft = { text: '', revision: 0 };

/** Longest stop id the provenance column holds. A longer one is left out, which reads as "no claim", never as a wrong one. */
const handoffIdLimit = 200;

const draftColumns = `draft_text AS text, revision, handoff_revision AS handoffRevision, handoff_id AS handoffId,
  handoff_start AS handoffStart, handoff_digest AS handoffDigest, handoff_run_revision AS handoffRunRevision,
  handoff_run_base AS handoffRunBase, handoff_run_start AS handoffRunStart, handoff_run_digest AS handoffRunDigest`;

interface DraftRow {
  text: string;
  revision: number;
  handoffRevision: number | null;
  handoffId: string | null;
  handoffStart: number | null;
  handoffDigest: string | null;
  handoffRunRevision: number | null;
  handoffRunBase: number | null;
  handoffRunStart: number | null;
  handoffRunDigest: string | null;
}

/**
 * The run columns belong to the handoff columns only while they were written with the same revision: a write by a backend that
 * does not know them moves `handoff_revision` on and leaves them behind, and then they describe nothing.
 */
function runOf(row: DraftRow): DraftRun | undefined {
  if (row.handoffRunRevision === null || row.handoffRunRevision !== row.handoffRevision) return undefined;
  if (row.handoffRunBase === null || row.handoffRunStart === null || row.handoffRunDigest === null) return undefined;
  return { base: row.handoffRunBase, start: row.handoffRunStart, digest: row.handoffRunDigest };
}

/**
 * The provenance counts only for the revision it was written with: a write that does not carry it (every ordinary edit, any
 * backend, any replica) moves the revision on and leaves the old columns behind, so they can never match again.
 */
function draftOf(row: DraftRow): ConversationDraft {
  const { text, revision } = row;
  if (row.handoffRevision !== revision || row.handoffId === null || row.handoffStart === null || row.handoffDigest === null) {
    return { text, revision };
  }
  const run = runOf(row);
  return { text, revision, handoff: { id: row.handoffId, digest: row.handoffDigest, start: row.handoffStart, ...(run ? { run } : {}) } };
}

function validProvenance(handoff: DraftProvenance | undefined, text: string): handoff is DraftProvenance {
  return handoff !== undefined && handoff.id.length > 0 && handoff.id.length <= handoffIdLimit
    && /^[0-9a-f]{64}$/.test(handoff.digest) && Number.isInteger(handoff.start) && handoff.start >= 0 && handoff.start <= text.length;
}

/**
 * The run that ends at the revision about to be written, from the locked row it follows. The passage continues the previous run
 * only when that row was itself a verified handoff revision and the new text is exactly its text, a blank line and the new passage
 * (so nothing was edited in between); otherwise it starts a run of its own, added to the revision before it.
 */
function runAfterAppend(previous: ConversationDraft, text: string, start: number): DraftRun {
  const carried = draftHandoffPolicy.verifiedRun(previous);
  const continues = carried !== undefined && start === previous.text.length + 2 && text.startsWith(`${previous.text}\n\n`);
  const first = continues ? carried : { base: previous.revision, start };
  return { base: first.base, start: first.start, digest: draftHandoffDigest(text.slice(first.start)) };
}

export async function readDraft(pool: sql.ConnectionPool, owner: string): Promise<ConversationDraft> {
  const result = await databaseReadRequest(pool).input('owner', sql.UniqueIdentifier, owner)
    .query<DraftRow>(`SELECT ${draftColumns} FROM dbo.conversation_drafts WHERE owner_object_id = @owner`);
  const row = result.recordset[0];
  return row ? draftOf(row) : emptyDraft;
}

/** Serialize concurrent phone/web writes, including the first write when the owner has no row yet. */
async function changeDraft(transaction: sql.Transaction, owner: string, text: string, expected: number, options: DraftWriteOptions = {}) {
  const result = await transaction.request().input('owner', sql.UniqueIdentifier, owner)
    .query<DraftRow>(`SELECT ${draftColumns} FROM dbo.conversation_drafts WITH (UPDLOCK, HOLDLOCK)
      WHERE owner_object_id = @owner`);
  const row = result.recordset[0];
  const previous = row ? draftOf(row) : emptyDraft;
  if (previous.revision !== expected) {
    // An exact write never claims another writer's revision: the same words at a later revision are that writer's, not this call's.
    const alreadyApplied = !options.exact && expected < previous.revision && previous.text === text;
    return { applied: alreadyApplied, draft: previous };
  }
  if (!options.exact && text !== '' && previous.text === text) return { applied: true, draft: previous };
  const revision = previous.revision + 1;
  const write = transaction.request().input('owner', sql.UniqueIdentifier, owner)
    .input('text', sql.NVarChar(sql.MAX), text).input('revision', sql.Int, revision);
  const handoff = options.exact && validProvenance(options.handoff, text) ? options.handoff : undefined;
  if (handoff) {
    // The provenance goes in with the revision it describes, so there is no moment, crash or replica in which one exists without the other.
    // So does the run: it is worked out here from the row this transaction holds, never taken from the caller.
    const run = runAfterAppend(previous, text, handoff.start);
    write.input('handoffId', sql.NVarChar(handoffIdLimit), handoff.id).input('handoffStart', sql.Int, handoff.start)
      .input('handoffDigest', sql.Char(64), handoff.digest).input('runBase', sql.Int, run.base)
      .input('runStart', sql.Int, run.start).input('runDigest', sql.Char(64), run.digest);
    if (row) {
      await write.query(`UPDATE dbo.conversation_drafts SET draft_text = @text, revision = @revision, handoff_revision = @revision,
        handoff_id = @handoffId, handoff_start = @handoffStart, handoff_digest = @handoffDigest, handoff_run_revision = @revision,
        handoff_run_base = @runBase, handoff_run_start = @runStart, handoff_run_digest = @runDigest WHERE owner_object_id = @owner`);
    } else {
      await write.query(`INSERT dbo.conversation_drafts (owner_object_id, draft_text, revision, handoff_revision, handoff_id, handoff_start,
        handoff_digest, handoff_run_revision, handoff_run_base, handoff_run_start, handoff_run_digest)
        VALUES (@owner, @text, @revision, @revision, @handoffId, @handoffStart, @handoffDigest, @revision, @runBase, @runStart, @runDigest)`);
    }
    return { applied: true, draft: { text, revision, handoff: { id: handoff.id, digest: handoff.digest, start: handoff.start, run } } };
  }
  if (row) {
    await write.query('UPDATE dbo.conversation_drafts SET draft_text = @text, revision = @revision WHERE owner_object_id = @owner');
  } else {
    await write.query('INSERT dbo.conversation_drafts (owner_object_id, draft_text, revision) VALUES (@owner, @text, @revision)');
  }
  return { applied: true, draft: { text, revision } };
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

interface ConsumeRow extends DraftRow {
  sentRevision: number | null;
  sentMessageId: string | null;
  supersededRevision: number | null;
}

function storedOf(row: ConsumeRow): StoredDraft {
  return {
    ...draftOf(row),
    sentRevision: row.sentRevision,
    sentMessageId: row.sentMessageId,
    ...(row.handoffRevision === null ? {} : {
      handoffRevision: row.handoffRevision,
      handoffBase: Math.min(runOf(row)?.base ?? row.handoffRevision - 1, row.handoffRevision - 1),
    }),
    ...(row.supersededRevision === null ? {} : { supersededRevision: row.supersededRevision }),
  };
}

/**
 * Runs in the transaction that stores the sent message, under the owner's draft row lock, so two sends of one revision, from
 * either route or device, cannot both commit. Throws `ConversationDraftAlreadySentError`; the caller rolls the message back.
 * Everything it decides on, including which revision carried a passage the backend added, is read from that locked row, so a
 * process that never saw the passage and a second replica reach the same answer. Nothing outside the database runs under the lock.
 */
export async function consumeDraft(
  transaction: sql.Transaction,
  draft: { owner: string; revision: number; remainder?: DraftRemainder },
  messageId: string,
) {
  const result = await transaction.request().input('owner', sql.UniqueIdentifier, draft.owner)
    .query<ConsumeRow>(
      `SELECT ${draftColumns}, sent_revision AS sentRevision, CONVERT(varchar(20), sent_message_id) AS sentMessageId,
        superseded_revision AS supersededRevision
      FROM dbo.conversation_drafts WITH (UPDLOCK, HOLDLOCK) WHERE owner_object_id = @owner`);
  const row = result.recordset[0];
  const decision = sendDraft(row ? storedOf(row) : noStoredDraft, draft.revision, messageId, draft.remainder);
  if ('refused' in decision) {
    const { sentRevision, messageId: acceptedId, sentMessageId, currentRevision } = decision.refused;
    const accepted = acceptedId === undefined ? undefined : await acceptedMessage(transaction, acceptedId);
    const sent = sentMessageId === undefined ? undefined : await acceptedMessage(transaction, sentMessageId);
    throw new ConversationDraftAlreadySentError(draft.revision, sentRevision, accepted, {
      ...(sent ? { sent } : {}),
      ...(currentRevision === undefined ? {} : { currentRevision }),
    });
  }
  const next = decision.next;
  if (!next) return;
  // Even an empty draft gets a new revision after send, so an earlier in-flight edit cannot resurrect it.
  const write = transaction.request().input('owner', sql.UniqueIdentifier, draft.owner)
    .input('text', sql.NVarChar(sql.MAX), next.text).input('revision', sql.Int, next.revision)
    .input('sentRevision', sql.Int, next.sentRevision)
    .input('sentMessageId', sql.BigInt, next.sentMessageId === null ? null : BigInt(next.sentMessageId))
    .input('supersededRevision', sql.Int, next.supersededRevision ?? null);
  if (row) {
    await write.query(`UPDATE dbo.conversation_drafts SET draft_text = @text, revision = @revision,
      sent_revision = @sentRevision, sent_message_id = @sentMessageId, superseded_revision = @supersededRevision
      WHERE owner_object_id = @owner`);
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
