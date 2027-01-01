import sql from 'mssql';
import {
  MAX_PROACTIVE_VOTES, piTurnCostStatus, voteSources,
  type PiConversationRow, type PiProactiveMessageContext, type PiProactiveVote, type PiStore, type PiStoredTurn, type PiTurnKind,
} from '../pi/store.js';
import { databaseReadRequest } from './wake-retry.js';
import { messageVoteApplySql, writeFindingVoteSql, writeMessageVoteSql } from './proactive-message-vote.js';
import { itemPolicySql } from './proactive-store.js';
import { eventSourceSwitches } from '../proactive/events/types.js';
import { sourceIds, type ProactiveSettings } from '../proactive/types.js';

export const brainSwitchSelect = 'SELECT brain, updated_at FROM dbo.pi_switch WHERE owner_object_id=@owner;';

async function query<T>(request: sql.Request, statement: string, signal: AbortSignal): Promise<sql.IResult<T>> {
  signal.throwIfAborted();
  const cancel = () => { request.cancel(); };
  signal.addEventListener('abort', cancel, { once: true });
  try { return await request.query<T>(statement); }
  finally { signal.removeEventListener('abort', cancel); }
}

export function proactiveEvidence(value: unknown): value is PiProactiveMessageContext['evidence'][number] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.source === 'string' &&
    (entry.ref === null || typeof entry.ref === 'string') &&
    (entry.identity === null || typeof entry.identity === 'string') &&
    typeof entry.label === 'string' &&
    (entry.observedAt === null || typeof entry.observedAt === 'string') &&
    typeof entry.verifiedAt === 'string' &&
    Number.isFinite(Date.parse(entry.verifiedAt));
}

interface ConversationRecord {
  agent_name: string;
  conversation_id: string;
  warmed_at: Date | null;
  context_hash: string | null;
}

interface TurnRecord {
  at: Date; kind: PiTurnKind; message_id: string | null; model: string; input_tokens: number; cached_tokens: number;
  output_tokens: number; cost_dkk: number; first_text_ms: number | null; total_ms: number; outcome: PiStoredTurn['outcome'];
  activation_id: string | null; activation_type: PiStoredTurn['activationType'] | null;
  activation_source: string | null; slot_key: string | null; state_revision: string | number | null;
  stale_source_count: number; tool_count: number; action_count: number; push_count: number;
  activation_result: PiStoredTurn['activationResult'] | null;
}

const toTurn = (row: TurnRecord): PiStoredTurn => {
  const costDkk = Number(row.cost_dkk);
  return {
    at: row.at, kind: row.kind, messageId: row.message_id, model: row.model, inputTokens: row.input_tokens,
    cachedTokens: row.cached_tokens, outputTokens: row.output_tokens, costDkk,
    costStatus: piTurnCostStatus({ costDkk, inputTokens: row.input_tokens, outputTokens: row.output_tokens }),
    firstTextMs: row.first_text_ms, totalMs: row.total_ms, outcome: row.outcome,
    ...(row.activation_id ? { activationId: row.activation_id.toLowerCase() } : {}),
    ...(row.activation_type ? { activationType: row.activation_type } : {}),
    activationSource: row.activation_source,
    slotKey: row.slot_key,
    stateRevision: row.state_revision === null ? null : Number(row.state_revision),
    staleSourceCount: Number(row.stale_source_count),
    toolCount: Number(row.tool_count),
    actionCount: Number(row.action_count),
    pushCount: Number(row.push_count),
    ...(row.activation_result ? { activationResult: row.activation_result } : {}),
  };
};

const toRow = (row: ConversationRecord): PiConversationRow => ({
  agentName: row.agent_name, conversationId: row.conversation_id, warmedAt: row.warmed_at, contextHash: row.context_hash,
});

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

interface VoteRecord {
  messageId: string; text: string; rating: PiProactiveVote['rating']; note: string | null; at: Date; title: string | null;
  evidence_json: string | null; follow_up_ids_json: string | null; events_json: string | null;
}

/** A stored JSON list and whether it could be read; a damaged one may hide a source that is off. */
function jsonList(text: string | null): { items: unknown[]; damaged: boolean } {
  if (text === null) return { items: [], damaged: false };
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? { items: value, damaged: false } : { items: [], damaged: true };
  } catch { return { items: [], damaged: true }; }
}

/** A cited or acted-on record; one whose row is gone carries its id alone. */
interface VoteCitation {
  id?: string; source?: string; summary?: string; content?: string; evidenceSources?: unknown;
}

/** A cited record names every source it rests on: at least one, and no declared one this server does not know. */
function attributed({ source, evidenceSources }: VoteCitation): boolean {
  const declared = evidenceSources === undefined || (Array.isArray(evidenceSources) &&
    evidenceSources.every(item => (sourceIds as readonly unknown[]).includes(item)));
  return declared && eventSourceSwitches({ source: source!, detail: { evidenceSources } }).length > 0;
}

function toVote({ evidence_json, follow_up_ids_json, events_json, ...vote }: VoteRecord): PiProactiveVote {
  const stored = jsonList(evidence_json);
  const followUps = jsonList(follow_up_ids_json);
  const rows = jsonList(events_json);
  const evidence = stored.items.filter(proactiveEvidence);
  const cited = rows.items.filter((row): row is VoteCitation => row !== null && typeof row === 'object');
  const origin = voteSources(evidence, followUps.items.length);
  const events = cited.filter(row => row.source !== undefined);
  const found = new Set(events.map(event => event.id?.toLowerCase()));
  const retained = evidence.filter(entry => entry.origin !== 'direct' && !found.has(entry.ref?.toLowerCase()));
  const labelled = new Set(evidence.map(entry => entry.ref?.toLowerCase()));
  // Every part must be read: a dropped or unattributed one could rest on a source that is off.
  const damaged = stored.damaged || followUps.damaged || rows.damaged || evidence.length !== stored.items.length ||
    cited.length !== rows.items.length || followUps.items.some(id => typeof id !== 'string');
  return {
    ...vote,
    // Cited records carry the source's own words; a citation whose row is gone keeps its stored label. Direct reads are
    // labelled generically ("Gmail message"), so they describe no subject.
    about: [
      ...events.map(event => ({ summary: String(event.summary ?? ''), content: typeof event.content === 'string' ? event.content : null })),
      ...[...new Set(retained.map(entry => entry.label))].map(summary => ({ summary, content: null })),
    ],
    sources: [...new Set([
      ...origin.sources,
      ...events.flatMap(event => eventSourceSwitches({ source: event.source!, detail: { evidenceSources: event.evidenceSources } })),
    ])],
    originUnknown: damaged || origin.unproven || (evidence.length === 0 && cited.length === 0) || !events.every(attributed) ||
      cited.some(row => row.source === undefined && !(row.id && labelled.has(row.id.toLowerCase()))),
  };
}

/**
 * Azure SQL implementation of the PI conversation binding and turn ledger (migration 0086). `readSettings` gates the linked
 * finding a message vote mirrors onto; without it a vote never writes a finding.
 */
export function createPiStore(pool: sql.ConnectionPool, readSettings?: () => Promise<ProactiveSettings>): PiStore {
  return {
    async getConversation(owner, signal) {
      const result = await query<ConversationRecord>(
        databaseReadRequest(pool).input('owner', sql.UniqueIdentifier, owner),
        `SELECT agent_name, conversation_id, warmed_at, context_hash FROM dbo.pi_conversation WHERE owner_object_id=@owner;`,
        signal);
      return result.recordset[0] ? toRow(result.recordset[0]) : null;
    },
    async bindConversation(owner, agentName, conversationId, signal) {
      const result = await query<ConversationRecord>(pool.request()
        .input('owner', sql.UniqueIdentifier, owner)
        .input('agent', sql.VarChar(128), agentName)
        .input('conversation', sql.NVarChar(512), conversationId), `
        SET XACT_ABORT ON;
        BEGIN TRY
          BEGIN TRANSACTION;
          IF NOT EXISTS (SELECT 1 FROM dbo.pi_conversation WITH (UPDLOCK, HOLDLOCK) WHERE owner_object_id=@owner)
            INSERT dbo.pi_conversation (owner_object_id, agent_name, conversation_id) VALUES (@owner, @agent, @conversation);
          ELSE
            UPDATE dbo.pi_conversation SET agent_name=@agent, conversation_id=@conversation, warmed_at=NULL, context_hash=NULL,
              created_at=SYSUTCDATETIME()
              WHERE owner_object_id=@owner AND agent_name<>@agent;
          SELECT agent_name, conversation_id, warmed_at, context_hash FROM dbo.pi_conversation WHERE owner_object_id=@owner;
          COMMIT TRANSACTION;
        END TRY
        BEGIN CATCH
          IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
          THROW;
        END CATCH;`, signal);
      return toRow(result.recordset[0]!);
    },
    async dropConversation(owner, signal) {
      await query(pool.request().input('owner', sql.UniqueIdentifier, owner),
        `DELETE FROM dbo.pi_conversation WHERE owner_object_id=@owner;`, signal);
    },
    async markWarm(owner, contextHash, at, signal) {
      await query(pool.request().input('owner', sql.UniqueIdentifier, owner)
        .input('hash', sql.Char(64), contextHash).input('at', sql.DateTime2, at),
      `UPDATE dbo.pi_conversation SET warmed_at=@at, context_hash=@hash WHERE owner_object_id=@owner;`, signal);
    },
    async recordTurn(turn, signal) {
      await query(pool.request()
        .input('kind', sql.VarChar(8), turn.kind)
        .input('message', sql.BigInt, turn.messageId)
        .input('model', sql.VarChar(128), turn.model)
        .input('input', sql.Int, turn.inputTokens).input('cached', sql.Int, turn.cachedTokens)
        .input('output', sql.Int, turn.outputTokens).input('cost', sql.Decimal(12, 6), turn.costDkk)
        .input('first', sql.Int, turn.firstTextMs).input('total', sql.Int, turn.totalMs)
        .input('outcome', sql.VarChar(12), turn.outcome)
        .input('activationId', sql.UniqueIdentifier, turn.activationId ?? null)
        .input('activationType', sql.VarChar(10), turn.activationType ?? null)
        .input('activationSource', sql.NVarChar(64), turn.activationSource ?? null)
        .input('slotKey', sql.NVarChar(32), turn.slotKey ?? null)
        .input('stateRevision', sql.BigInt, turn.stateRevision ?? null)
        .input('staleSources', sql.Int, turn.staleSourceCount ?? 0)
        .input('toolCount', sql.Int, turn.toolCount ?? 0)
        .input('actionCount', sql.Int, turn.actionCount ?? 0)
        .input('pushCount', sql.Int, turn.pushCount ?? 0)
        .input('activationResult', sql.VarChar(8), turn.activationResult ?? null),
      `INSERT dbo.pi_turn (
          kind, message_id, model, input_tokens, cached_tokens, output_tokens, cost_dkk, first_text_ms, total_ms, outcome,
          activation_id, activation_type, activation_source, slot_key, state_revision, stale_source_count,
          tool_count, action_count, push_count, activation_result
        ) VALUES (
          @kind, @message, @model, @input, @cached, @output, @cost, @first, @total, @outcome,
          @activationId, @activationType, @activationSource, @slotKey, @stateRevision, @staleSources,
          @toolCount, @actionCount, @pushCount, @activationResult
        );`, signal);
    },
    async recordTurnDelivery(activationId, addedPushes, signal) {
      if (!Number.isInteger(addedPushes) || addedPushes <= 0 || !uuidPattern.test(activationId)) return;
      await query(pool.request()
        .input('activationId', sql.UniqueIdentifier, activationId)
        .input('added', sql.Int, addedPushes),
      `UPDATE dbo.pi_turn
          SET push_count = push_count + @added,
              activation_result = CASE WHEN outcome = 'ok' THEN 'push' ELSE activation_result END
        WHERE activation_id = @activationId;`, signal);
    },
    async spendSince(from, kinds, signal) {
      const result = await query<{
        cost: number | null;
        turns: number;
        unverified_turns: number | null;
        unverified_input_tokens: number | null;
        unverified_output_tokens: number | null;
      }>(
        databaseReadRequest(pool).input('from', sql.DateTime2, from).input('kinds', sql.VarChar(64), kinds.join(',')),
        `SELECT COALESCE(SUM(cost_dkk), 0) AS cost,
                COUNT(*) AS turns,
                COALESCE(SUM(CASE WHEN cost_dkk = 0 AND (input_tokens > 0 OR output_tokens > 0) THEN 1 ELSE 0 END), 0) AS unverified_turns,
                COALESCE(SUM(CASE WHEN cost_dkk = 0 AND (input_tokens > 0 OR output_tokens > 0) THEN input_tokens ELSE 0 END), 0) AS unverified_input_tokens,
                COALESCE(SUM(CASE WHEN cost_dkk = 0 AND (input_tokens > 0 OR output_tokens > 0) THEN output_tokens ELSE 0 END), 0) AS unverified_output_tokens
           FROM dbo.pi_turn
          WHERE at >= @from AND kind IN (SELECT value FROM STRING_SPLIT(@kinds, ','));`, signal);
      const row = result.recordset[0];
      const unverifiedTurns = Number(row?.unverified_turns ?? 0);
      return {
        costDkk: Number(row?.cost ?? 0),
        turns: Number(row?.turns ?? 0),
        ...(unverifiedTurns > 0 ? {
          unverifiedTurns,
          unverifiedInputTokens: Number(row?.unverified_input_tokens ?? 0),
          unverifiedOutputTokens: Number(row?.unverified_output_tokens ?? 0),
        } : {}),
      };
    },
    async recentTurns(limit, kinds, signal) {
      const result = await query<TurnRecord>(databaseReadRequest(pool).input('limit', sql.Int, limit).input('kinds', sql.VarChar(64), kinds.join(',')),
        `SELECT TOP (@limit) at, kind, CONVERT(varchar(19), message_id) AS message_id, model, input_tokens, cached_tokens,
          output_tokens, cost_dkk, first_text_ms, total_ms, outcome, CONVERT(varchar(36), activation_id) AS activation_id,
          activation_type, activation_source, slot_key, CONVERT(varchar(19), state_revision) AS state_revision,
          stale_source_count, tool_count, action_count, push_count, activation_result FROM dbo.pi_turn
          WHERE kind IN (SELECT value FROM STRING_SPLIT(@kinds, ',')) ORDER BY id DESC;`, signal);
      return result.recordset.map(toTurn);
    },
    async lastTurn(kinds, signal) {
      const result = await query<TurnRecord>(databaseReadRequest(pool).input('kinds', sql.VarChar(64), kinds.join(',')), `SELECT TOP (1) at, kind,
        CONVERT(varchar(19), message_id) AS message_id, model, input_tokens, cached_tokens, output_tokens, cost_dkk,
      first_text_ms, total_ms, outcome, CONVERT(varchar(36), activation_id) AS activation_id,
      activation_type, activation_source, slot_key, CONVERT(varchar(19), state_revision) AS state_revision,
      stale_source_count, tool_count, action_count, push_count, activation_result
      FROM dbo.pi_turn WHERE kind IN (SELECT value FROM STRING_SPLIT(@kinds, ',')) ORDER BY id DESC;`, signal);
      const row = result.recordset[0];
      return row ? toTurn(row) : null;
    },
    async readBrainSwitch(owner, signal) {
      const result = await query<{ brain: boolean; updated_at: Date }>(databaseReadRequest(pool).input('owner', sql.UniqueIdentifier, owner),
        brainSwitchSelect, signal);
      const row = result.recordset[0];
      return { enabled: row?.brain === true, updatedAt: row?.updated_at ?? null };
    },
    async writeBrainSwitch(owner, enabled, at, signal) {
      await query(pool.request().input('owner', sql.UniqueIdentifier, owner).input('brain', sql.Bit, enabled).input('at', sql.DateTime2, at), `
        MERGE dbo.pi_switch WITH (HOLDLOCK) AS target USING (SELECT @owner AS owner_object_id) AS source ON target.owner_object_id = source.owner_object_id
        WHEN MATCHED THEN UPDATE SET brain=@brain, updated_at=@at
        WHEN NOT MATCHED THEN INSERT (owner_object_id, brain, updated_at) VALUES (@owner, @brain, @at);`, signal);
    },
    async recordMessage(message, at, signal) {
      await query(pool.request().input('at', sql.DateTime2, at).input('run', sql.Char(36), message.runId)
        .input('owner', sql.UniqueIdentifier, message.ownerObjectId ?? null)
        .input('session', sql.BigInt, message.sessionId).input('message', sql.BigInt, message.messageId)
        .input('hash', sql.Char(64), message.textHash)
        .input('text', sql.NVarChar(1500), message.text ?? null)
        .input('evidence', sql.NVarChar(sql.MAX), JSON.stringify(message.evidence ?? []))
        .input('followUps', sql.NVarChar(sql.MAX), JSON.stringify(message.followUpIds ?? [])),
      `INSERT dbo.pi_message (
          at, run_id, session_id, message_id, text_hash, owner_object_id, message_text, evidence_json, follow_up_ids_json
        ) VALUES (
          @at, @run, @session, @message, @hash, @owner, @text, @evidence, @followUps
        );`, signal);
    },
    async recordProactiveMessageFeedback(owner, messageId, rating, at, signal) {
      const request = pool.request()
        .input('owner', sql.UniqueIdentifier, owner)
        .input('message', sql.BigInt, BigInt(messageId))
        .input('messageRating', sql.NVarChar(8), rating)
        .input('outreachRating', sql.NVarChar(8), rating === 'useful' ? 'up' : 'down')
        .input('at', sql.DateTime2, at);
      // The linked finding is written under the owner's settings, as `rate` does. Without a settings reader the finding is
      // left alone rather than written unchecked, so a hidden finding is never touched.
      const settings = await readSettings?.();
      const findingSql = settings
        ? `IF @item IS NOT NULL AND EXISTS (SELECT 1 FROM @voted WHERE id = @latest) ${writeFindingVoteSql(itemPolicySql(request, settings))}`
        : '';
      const result = await query<{ changed: number }>(request,
      // One transaction. The finding's newest linked Outreach row is locked first (the order `rate` and `rateByItem` use), so a
      // concurrent vote from either device waits and the stores end on the same vote. The same rating keeps the Outreach note
      // and time; a changed one drops the note. Only the newest linked row speaks for the finding, so a vote on a message whose
      // row is older never replaces the current finding feedback. READ COMMITTED is set because a pooled connection keeps the
      // SERIALIZABLE level of an earlier transaction, and the pre-read's shared locks would then deadlock with another vote.
      `SET XACT_ABORT ON;
        SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
        BEGIN TRANSACTION;
        DECLARE @voteAt datetime2(7) = @at, @item uniqueidentifier, @latest uniqueidentifier;
        DECLARE @voted TABLE (id uniqueidentifier, rated_at datetime2(7));
        SELECT TOP (1) @item = outreach.item_id FROM dbo.proactive_outreach AS outreach
          WHERE outreach.owner_object_id = @owner AND outreach.message_id = @message AND EXISTS (
            SELECT 1 FROM dbo.messages AS message
            INNER JOIN dbo.pi_message AS receipt ON receipt.message_id = message.id AND receipt.session_id = message.jarvis_session_id
            WHERE message.id = @message AND receipt.owner_object_id = @owner AND receipt.message_text IS NOT NULL
          ) ORDER BY outreach.created_at DESC;
        IF @item IS NOT NULL
          SELECT TOP (1) @latest = id FROM dbo.proactive_outreach WITH (UPDLOCK, HOLDLOCK)
            WHERE owner_object_id = @owner AND item_id = @item ORDER BY created_at DESC;
        UPDATE outreach SET
          rated_at = CASE WHEN outreach.rating = @outreachRating THEN COALESCE(outreach.rated_at, @at) ELSE @at END,
          rating_note = CASE WHEN outreach.rating = @outreachRating THEN outreach.rating_note ELSE NULL END,
          rating = @outreachRating
        OUTPUT inserted.id, inserted.rated_at INTO @voted
        FROM dbo.proactive_outreach AS outreach
        WHERE outreach.owner_object_id = @owner AND outreach.message_id = @message AND EXISTS (
          SELECT 1 FROM dbo.messages AS message
          INNER JOIN dbo.pi_message AS receipt ON receipt.message_id = message.id AND receipt.session_id = message.jarvis_session_id
          WHERE message.id = @message AND receipt.owner_object_id = @owner AND receipt.message_text IS NOT NULL
        );
        SET @voteAt = COALESCE((SELECT MAX(rated_at) FROM @voted), @at);
        ${findingSql}
        ${writeMessageVoteSql}
        DECLARE @changed int = @@ROWCOUNT;
        COMMIT TRANSACTION;
        SELECT @changed AS changed;`, signal);
      return result.recordset[0]?.changed === 1;
    },
    async recentMorningCheckIns(owner, before, signal) {
      const result = await query<{ text: string }>(databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner).input('before', sql.DateTime2, before),
      `SELECT TOP (5) LEFT(receipt.message_text, 450) AS text
        FROM dbo.pi_message AS receipt
        INNER JOIN dbo.proactive_runs AS run
          ON run.id = TRY_CONVERT(uniqueidentifier, receipt.run_id) AND run.owner_object_id = receipt.owner_object_id
        WHERE receipt.owner_object_id = @owner AND receipt.message_text IS NOT NULL
          AND receipt.at BETWEEN DATEADD(day, -7, @before) AND @before
          AND (RIGHT(run.slot_key, 6) = N'T07:00' OR RIGHT(run.slot_key, 5) = N'#morn')
        ORDER BY receipt.at DESC, receipt.id DESC;`, signal);
      return result.recordset.map(row => row.text);
    },
    async recentOutreach(owner, before, signal) {
      const result = await query<{ at: Date; text: string }>(databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner).input('before', sql.DateTime2, before),
      `SELECT TOP (8) receipt.at, LEFT(receipt.message_text, 240) AS text
        FROM dbo.pi_message AS receipt
        WHERE receipt.owner_object_id = @owner AND receipt.message_text IS NOT NULL
          AND receipt.at BETWEEN DATEADD(day, -3, @before) AND @before
        ORDER BY receipt.at DESC, receipt.id DESC;`, signal);
      return result.recordset.map(row => ({ at: row.at, text: row.text }));
    },
    async proactiveMessageVotes(owner, signal) {
      const result = await query<VoteRecord>(databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('limit', sql.Int, MAX_PROACTIVE_VOTES),
      // The rated messages are picked first, so their cited records are read for those alone.
      `SELECT CONVERT(varchar(19), rated.message_id) AS messageId, rated.text, rated.rating, rated.note, rated.rated_at AS at,
          sent.title, rated.evidence_json, rated.follow_up_ids_json, cited.events_json
        FROM (
          SELECT TOP (@limit) receipt.id, receipt.owner_object_id, receipt.message_id, receipt.message_text AS text,
            receipt.evidence_json, receipt.follow_up_ids_json, feedback.rating, feedback.note, feedback.rated_at
          FROM dbo.pi_message AS receipt
          INNER JOIN dbo.messages AS message ON message.id = receipt.message_id AND message.jarvis_session_id = receipt.session_id
          ${messageVoteApplySql}
          WHERE receipt.owner_object_id = @owner AND receipt.message_text IS NOT NULL
            AND feedback.rated_at IS NOT NULL AND feedback.rating IN (N'useful', N'wrong')
          ORDER BY feedback.rated_at DESC, receipt.id DESC
        ) AS rated
        OUTER APPLY (
          SELECT TOP (1) outreach.title FROM dbo.proactive_outreach AS outreach
          WHERE outreach.owner_object_id = rated.owner_object_id AND outreach.message_id = rated.message_id
        ) AS sent
        OUTER APPLY (
          -- The changes the message cited, and those an action report's receipts acted on (an action report cites none).
          -- One whose row is gone, or a receipt with no source event, stays as a bare entry: its origin is unknown.
          SELECT (
            SELECT LOWER(CONVERT(varchar(36), cites.id)) AS id, change.source, change.summary,
              JSON_VALUE(change.detail_json, '$.content') AS content,
              JSON_QUERY(change.detail_json, '$.evidenceSources') AS evidenceSources
            FROM (
              SELECT TRY_CONVERT(uniqueidentifier, cite.ref) AS id
                FROM OPENJSON(CASE WHEN ISJSON(rated.evidence_json) = 1 THEN rated.evidence_json END)
                  WITH (origin varchar(16) '$.origin', ref nvarchar(64) '$.ref') AS cite
                WHERE cite.origin = 'event' AND TRY_CONVERT(uniqueidentifier, cite.ref) IS NOT NULL
              UNION
              SELECT action.source_event_id FROM dbo.pi_action_receipts AS action
                WHERE action.owner_object_id = rated.owner_object_id AND action.message_id = rated.message_id
            ) AS cites
            LEFT JOIN dbo.proactive_events AS change
              ON change.id = cites.id AND change.owner_object_id = rated.owner_object_id
            ORDER BY change.occurred_at, cites.id
            FOR JSON PATH
          ) AS events_json
        ) AS cited
        ORDER BY rated.rated_at DESC, rated.id DESC;`, signal);
      return result.recordset.map(toVote);
    },
    async recordLook(watch, runId, at, signal) {
      await query(pool.request().input('watch', sql.NVarChar(120), watch).input('run', sql.Char(36), runId).input('at', sql.DateTime2, at),
        `INSERT dbo.pi_watch_look (at, watch, run_id) VALUES (@at, @watch, @run);`, signal);
    },
    async allocateRunCost(runId, perLookDkk, signal) {
      await query(pool.request().input('run', sql.Char(36), runId).input('cost', sql.Decimal(12, 6), perLookDkk),
        `UPDATE dbo.pi_watch_look SET cost_dkk=@cost WHERE run_id=@run;`, signal);
    },
    async watchActivity(from, signal) {
      const result = await query<{ watch: string; looks: number; cost: number; last: Date }>(databaseReadRequest(pool).input('from', sql.DateTime2, from),
        `SELECT watch, COUNT(*) AS looks, COALESCE(SUM(cost_dkk), 0) AS cost, MAX(at) AS last FROM dbo.pi_watch_look WHERE at >= @from GROUP BY watch;`, signal);
      return result.recordset.map(row => ({ watch: row.watch, looks: Number(row.looks), costDkk: Number(row.cost), lastLookAt: row.last }));
    },
    async messagesSince(from, signal, ownerObjectId) {
      const result = await query<{ text_hash: string }>(databaseReadRequest(pool)
        .input('from', sql.DateTime2, from)
        .input('owner', sql.UniqueIdentifier, ownerObjectId ?? null),
        `SELECT text_hash FROM dbo.pi_message
          WHERE at >= @from AND (@owner IS NULL OR owner_object_id = @owner);`
          , signal);
      return { count: result.recordset.length, textHashes: result.recordset.map(row => row.text_hash.trim()) };
    },
    async recentProactiveMessages(owner, since, limit, signal) {
      const bounded = Math.max(1, Math.min(8, Math.trunc(limit)));
      const result = await query<{
        run_id: string; session_id: string | number; message_id: string | number; text_hash: string;
        message_text: string | null; evidence_json: string; follow_up_ids_json: string; at: Date;
      }>(databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('since', sql.DateTime2, since)
        .input('limit', sql.Int, bounded),
      `SELECT TOP (@limit) run_id, CONVERT(varchar(19), session_id) AS session_id,
          CONVERT(varchar(19), message_id) AS message_id, text_hash, message_text, evidence_json,
          follow_up_ids_json, at
        FROM dbo.pi_message
        WHERE owner_object_id = @owner AND at >= @since
        ORDER BY at DESC, id DESC;`, signal);
      return result.recordset.map((row) => {
        let evidence: unknown = [];
        let followUpIds: unknown = [];
        try { evidence = JSON.parse(row.evidence_json); } catch { /* Invalid JSON cannot make a delivery current. */ }
        try { followUpIds = JSON.parse(row.follow_up_ids_json); } catch { /* Same for follow-up identities. */ }
        return {
          ownerObjectId: owner.toLowerCase(),
          runId: row.run_id.trim(),
          sessionId: String(row.session_id),
          messageId: String(row.message_id),
          textHash: row.text_hash.trim(),
          text: row.message_text ?? '',
          evidence: Array.isArray(evidence)
            ? evidence.filter(proactiveEvidence)
            : [],
          followUpIds: Array.isArray(followUpIds)
            ? followUpIds.filter((value): value is string => typeof value === 'string').slice(0, 16)
            : [],
          at: row.at,
        };
      });
    },
    async latestProactiveMessage(owner, since, signal) {
      const rows = await this.recentProactiveMessages!(owner, since, 1, signal);
      return rows[0];
    },
    async recentAzureCostReceipts(owner, since, signal) {
      const result = await query<{ run_id: string; evidence_json: string; at: Date }>(databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('since', sql.DateTime2, since),
      `SELECT TOP (64) run_id, evidence_json, at
        FROM dbo.pi_message
        WHERE owner_object_id = @owner AND at >= @since AND run_id LIKE 'azure-cost:%'
        ORDER BY at DESC, id DESC;`, signal);
      return result.recordset.map((row) => {
        let evidence: unknown = [];
        try { evidence = JSON.parse(row.evidence_json); } catch { /* Invalid JSON cannot supply cost evidence. */ }
        return {
          runId: row.run_id.trim(),
          evidence: Array.isArray(evidence) ? evidence.filter(proactiveEvidence) : [],
          at: row.at,
        };
      });
    },
  };
}
