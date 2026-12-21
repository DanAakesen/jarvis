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
import { draftHandoffDigest, draftHandoffPolicy, parseDraftRun, serializeDraftRun, spansOf, splitRun } from '../core/draft-handoff.js';
import { databaseReadRequest } from './wake-retry.js';

const emptyDraft: ConversationDraft = { text: '', revision: 0 };

/** Longest stop id the provenance column holds. A longer one is left out, which reads as "no claim", never as a wrong one. */
const handoffIdLimit = 200;

/** How many entries of chains before the newest one a stored run keeps, so the column stays small however long Dan edits and adds. */
const draftRunHistory = 32;

const draftColumns = `draft_text AS text, revision, handoff_revision AS handoffRevision, handoff_id AS handoffId,
  handoff_start AS handoffStart, handoff_digest AS handoffDigest, handoff_run AS handoffRun`;

interface DraftRow {
  text: string;
  revision: number;
  handoffRevision: number | null;
  handoffId: string | null;
  handoffStart: number | null;
  handoffDigest: string | null;
  handoffRun: string | null;
}

/**
 * The run belongs to the handoff columns only while its last entry is what they say: a write by a backend that does not know the
 * run moves `handoff_revision` (and the rest) on and leaves the run behind, and then it describes nothing. Revisions are never
 * reused, so the last entry cannot match a later handoff by accident.
 */
function runOf(row: DraftRow): DraftRun | undefined {
  const run = parseDraftRun(row.handoffRun);
  const last = run?.[run.length - 1];
  const holds = last !== undefined && last.revision === row.handoffRevision && last.start === row.handoffStart
    && last.digest === row.handoffDigest;
  return holds ? run : undefined;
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
 * The run that ends at the revision about to be written, from the locked row it follows. The passage continues the newest chain
 * only when that row was itself a verified handoff revision and the new text is exactly its text, a blank line and the new passage
 * (so nothing was edited in between); then the chain is carried over, verified, with the chains before it. Otherwise it starts a
 * chain of its own: the revisions in between (Dan's edit, or a send) are the jump that separates it, and the stored entries stay
 * in front of it as the evidence of which of their revisions were composites. An entry for the revision just before is dropped,
 * so a chain is never joined to a write that is not the text before it plus a passage. A passage an older backend wrote, which
 * has no run, is the first entry. The new entry's digest is worked out from the locked text, never taken from the caller.
 * The chains before the newest keep their latest `draftRunHistory` entries, the oldest go first, and nothing about them is text.
 */
function runAfterAppend(previous: ConversationDraft, stored: DraftRun | undefined, revision: number, text: string, start: number): DraftRun {
  const added = { revision, start, digest: draftHandoffDigest(text.slice(start)) };
  const known = stored ?? [];
  const carried = draftHandoffPolicy.verifiedRun(previous);
  if (carried !== undefined && start === previous.text.length + 2 && text.startsWith(`${previous.text}\n\n`)) {
    return [...splitRun(known).earlier.slice(-draftRunHistory), ...carried, added];
  }
  return [...known.filter(item => item.revision < revision - 1).slice(-draftRunHistory), added];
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
    const run = runAfterAppend(previous, row ? runOf(row) : undefined, revision, text, handoff.start);
    write.input('handoffId', sql.NVarChar(handoffIdLimit), handoff.id).input('handoffStart', sql.Int, handoff.start)
      .input('handoffDigest', sql.Char(64), handoff.digest).input('handoffRun', sql.NVarChar(sql.MAX), serializeDraftRun(run));
    if (row) {
      await write.query(`UPDATE dbo.conversation_drafts SET draft_text = @text, revision = @revision, handoff_revision = @revision,
        handoff_id = @handoffId, handoff_start = @handoffStart, handoff_digest = @handoffDigest, handoff_run = @handoffRun
        WHERE owner_object_id = @owner`);
    } else {
      await write.query(`INSERT dbo.conversation_drafts (owner_object_id, draft_text, revision, handoff_revision, handoff_id, handoff_start,
        handoff_digest, handoff_run)
        VALUES (@owner, @text, @revision, @revision, @handoffId, @handoffStart, @handoffDigest, @handoffRun)`);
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
  const spans = spansOf(runOf(row) ?? []);
  const newest = spans[spans.length - 1];
  return {
    ...draftOf(row),
    sentRevision: row.sentRevision,
    sentMessageId: row.sentMessageId,
    ...(row.handoffRevision === null ? {} : {
      handoffRevision: row.handoffRevision,
      // Without a run (an older backend wrote the handoff) only the revision before the passage is known.
      handoffBase: newest?.base ?? (row.handoffStart === 0 ? row.handoffRevision : row.handoffRevision - 1),
      ...(spans.length > 1 ? { earlierHandoffs: spans.slice(0, -1) } : {}),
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
