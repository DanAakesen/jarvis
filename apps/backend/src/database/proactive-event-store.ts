import { createHash, randomUUID } from 'node:crypto';
import sql from 'mssql';
import { settlementCeiling } from '../core/usage-pricing.js';
import { BRAIN_ROUTE_KEY, parseBrainRoute } from '../pi/brain/route.js';
import { currentPiWorker } from '../proactive/worker-context.js';
import { databaseReadRequest } from './wake-retry.js';
import { messageVoteApplySql } from './proactive-message-vote.js';
import {
  normalizeEvent, mergedNewsSupport,
  digestDecision,
  backgroundOutreachDecision,
  quietOutcomes,
  sentOutcomes,
  UNSCORED_RANK,
  type EventBatchReserveResult,
  type EventQueueStore,
} from '../proactive/events/event-queue.js';
import {
  compareEventsForClaim, EVENT_CLAIM_ORDER_SQL, OWNER_EVENT_SQL_PREDICATE, PROMPT_X_WATCH_EVENT_SQL_PREDICATE,
  type QueuedEvent,
} from '../proactive/events/types.js';
import { digestWindowAliases } from '../proactive/events/digest.js';
import { MAX_HALF_LIVES } from '../proactive/events/priority/scoring.js';
import {
  priorityReasonCodes,
  type EventImportance, type EventPriority, type EventPriorityRecord, type EventSignals, type PriorityReason,
  type ScoreMethod, type TrackRecord,
} from '../proactive/events/priority/types.js';
import {
  PI_SITUATION_SCHEMA_VERSION,
  currentSituationFollowUpActions,
  parsePiSituationState,
  piSituationHash,
  type PiSituationFollowUpAction,
} from '../pi/situation.js';
import { proactiveSettingsFromRow, readDayTotals, type ProactiveSettingsRow } from './proactive-store.js';
import { defaultProactiveSettings } from '../proactive/store.js';
import { dayBudget, effectiveProactiveBudget } from '../proactive/budget.js';
import { effectiveDailyXWatchChecksLimit, proactiveSettingsRevision } from '../proactive/preferences.js';
import { monthKey } from '../proactive/time.js';
import { releasedBy } from '../proactive/pacing.js';
import { LOCATION_FRESHNESS_MS } from '../proactive/sources/location.js';

interface EventRow {
  id: string;
  source: string;
  kind: string;
  dedupe_key: string;
  summary: string;
  detail_json: string;
  occurred_at: Date | string;
  received_at: Date | string;
  attempts: number;
  identity_key: string | null;
  material_hash: string | null;
  not_before_at: Date | string | null;
  /** Only on an unprocessed row: the receipt of the wake that held a message about it and gave it back (`retryLater`). */
  outcome?: string | null;
  /** Only on the rows a claim returns: the lease it wrote. */
  claim_id?: string | null;
  claimed_until?: Date | string | null;
}

function date(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

/** The same columns plus the signals and the score, for the screening reads. `claim` and `peekDue` keep their own lists. */
const PRIORITY_COLUMN_LIST = [
  'id', 'source', 'kind', 'dedupe_key', 'summary', 'detail_json', 'occurred_at', 'received_at', 'attempts',
  'identity_key', 'material_hash', 'not_before_at', 'signal_owner_direct', 'signal_subject_at', 'signal_importance',
  'signal_group', 'priority_context', 'priority_score', 'priority_reasons', 'priority_policy_version', 'priority_method', 'priority_scored_at',
  'burst_count', 'priority_protected', 'outcome',
] as const;
const PRIORITY_OUTPUT_COLUMNS = PRIORITY_COLUMN_LIST.map((name) => `inserted.${name}`).join(', ');

interface PriorityEventRow extends EventRow {
  signal_owner_direct: boolean | null;
  signal_subject_at: Date | string | null;
  signal_importance: EventImportance | null;
  signal_group: string | null;
  priority_context: string | null;
  priority_score: number | null;
  priority_reasons: string | null;
  priority_policy_version: number | null;
  priority_method: ScoreMethod | null;
  priority_scored_at: Date | string | null;
  burst_count: number;
  priority_protected: boolean;
}

function reasonsOf(stored: string | null): PriorityReason[] {
  return (stored ?? '').split(',').filter((code): code is PriorityReason =>
    (priorityReasonCodes as readonly string[]).includes(code));
}

function priorityOf(row: {
  priority_context?: string | null;
  priority_score: number | null; priority_reasons: string | null; priority_policy_version: number | null;
  priority_method: ScoreMethod | null; priority_scored_at: Date | string | null;
}): EventPriority | undefined {
  if (row.priority_score === null || row.priority_policy_version === null || row.priority_method === null ||
      row.priority_scored_at === null) return undefined;
  return {
    ...(row.priority_context ? { contextHash: row.priority_context } : {}),
    score: row.priority_score, reasons: reasonsOf(row.priority_reasons), policyVersion: row.priority_policy_version,
    method: row.priority_method, scoredAt: date(row.priority_scored_at),
  };
}

function mapPriorityRow(row: PriorityEventRow): QueuedEvent {
  const signals: EventSignals = {
    ...(row.signal_owner_direct === null ? {} : { ownerDirect: row.signal_owner_direct }),
    ...(row.signal_subject_at === null ? {} : { subjectAt: date(row.signal_subject_at) }),
    ...(row.signal_importance === null ? {} : { importance: row.signal_importance }),
    ...(row.signal_group === null ? {} : { group: row.signal_group }),
  };
  const priority = priorityOf(row);
  return {
    ...mapRow(row),
    ...(Object.keys(signals).length > 0 ? { signals } : {}),
    ...(priority ? { priority } : {}),
    ...(row.burst_count > 0 ? { collapsedCount: row.burst_count } : {}),
    ...(row.priority_protected ? { priorityProtected: true } : {}),
  };
}

function mapRow(row: EventRow): QueuedEvent {
  let detail: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.detail_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
  } catch { /* A row that cannot be parsed still carries its summary. */ }
  return {
    id: row.id.toLowerCase(), source: row.source, kind: row.kind, dedupeKey: row.dedupe_key, summary: row.summary,
    detail, occurredAt: date(row.occurred_at), receivedAt: date(row.received_at), attempts: row.attempts,
    identity: row.identity_key, materialHash: row.material_hash?.trim() ?? null,
    notBeforeAt: row.not_before_at ? date(row.not_before_at) : null,
    ...(row.outcome ? { heldOutreach: row.outcome } : {}),
    ...(row.claimed_until && row.claim_id ? { claimId: row.claim_id } : {}),
    ...(row.claimed_until ? { leaseToken: date(row.claimed_until) } : {}),
  };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'number' in error &&
    (error.number === 2601 || error.number === 2627);
}

function archivedDedupeKey(key: string, generationId: string): string {
  const archived = `${key}:archived:${generationId}`;
  if (archived.length <= 200) return archived;
  return `sha256:${createHash('sha256').update(archived).digest('hex')}`;
}

function materialDedupeKey(key: string, materialHash: string): string {
  return `${key.slice(0, 175)}:${materialHash.slice(0, 24)}`;
}

async function enqueueInTransaction(
  transaction: sql.Transaction,
  owner: string,
  input: Parameters<EventQueueStore['enqueue']>[0],
  now: Date,
): Promise<{ id: string; inserted: boolean; updated?: boolean }> {
  const event = normalizeEvent(input);
  const id = randomUUID();
  const lock = await new sql.Request(transaction)
    .input('owner', sql.UniqueIdentifier, owner)
    .input('identity', sql.NVarChar(200), event.identity)
    .query<{ id: string; material_hash: string | null; detail_json: string }>(`DECLARE @lockResult int;
      DECLARE @resource nvarchar(255) =
        CONCAT(N'jarvis.proactive.event:', LOWER(CONVERT(nvarchar(36), @owner)), N':', @identity);
      EXEC @lockResult = sys.sp_getapplock @Resource = @resource, @LockMode = 'Exclusive',
        @LockOwner = 'Transaction', @LockTimeout = 10000;
      IF @lockResult < 0 THROW 51001, 'Could not acquire proactive event identity lock', 1;
      SELECT id, material_hash, CASE WHEN source=N'news' THEN detail_json END AS detail_json
        FROM dbo.proactive_events WITH (UPDLOCK, HOLDLOCK)
        WHERE owner_object_id = @owner AND identity_key = @identity AND processed_at IS NULL;`);
  const active = lock.recordset[0];
  if (active?.material_hash?.trim() === event.materialHash) {
    const merged = event.source === 'news' && mergedNewsSupport(JSON.parse(active.detail_json), event);
    if (!merged) return { id: active.id.toLowerCase(), inserted: false };
    await new sql.Request(transaction).input('owner', sql.UniqueIdentifier, owner)
      .input('id', sql.UniqueIdentifier, active.id).input('detail', sql.NVarChar(sql.MAX), JSON.stringify(merged))
      .input('importance', sql.VarChar(16), event.signals?.importance ?? null)
      .input('keepScore', sql.Bit, 'scoreSource' in merged)
      .query(`UPDATE dbo.proactive_events SET detail_json=@detail, signal_importance=@importance,
          priority_context=CASE WHEN @keepScore=1 AND signal_importance=@importance THEN priority_context END
        WHERE owner_object_id=@owner AND id=@id AND processed_at IS NULL;`);
    return { id: active.id.toLowerCase(), inserted: false, updated: true };
  }
  const existing = await new sql.Request(transaction)
    .input('owner', sql.UniqueIdentifier, owner)
    .input('key', sql.NVarChar(200), event.dedupeKey)
    .input('identity', sql.NVarChar(200), event.identity)
    .input('material', sql.Char(64), event.materialHash)
    .query<{
      id: string;
      dedupe_key: string;
      identity_key: string | null;
      material_hash: string | null;
      outcome: string | null;
      reopenable: boolean;
    }>(
      `SELECT TOP (1) id, dedupe_key, identity_key, material_hash, outcome, reopenable
        FROM dbo.proactive_events WITH (UPDLOCK, HOLDLOCK)
        WHERE owner_object_id = @owner
          AND (dedupe_key = @key OR identity_key = @identity AND material_hash = @material)
        ORDER BY CASE WHEN identity_key = @identity AND material_hash = @material THEN 0 ELSE 1 END,
          received_at DESC, id DESC;`,
    );
  const previous = existing.recordset[0];
  // The first threshold crossing owns the day, including events written by earlier releases.
  if (previous && event.source === 'cost' && event.kind === 'spike.daily') {
    return { id: previous.id.toLowerCase(), inserted: false };
  }
  if (previous?.identity_key === event.identity &&
      previous.material_hash?.trim() === event.materialHash &&
      !previous.reopenable) {
    return { id: previous.id.toLowerCase(), inserted: false };
  }
  const reopensPrevious = previous?.identity_key === event.identity &&
    previous.material_hash?.trim() === event.materialHash &&
    previous.reopenable === true;
  if (reopensPrevious) {
    if (active) {
      await new sql.Request(transaction)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('active', sql.UniqueIdentifier, active.id)
        .input('now', sql.DateTime2, now)
        .query(`UPDATE dbo.proactive_events
          SET processed_at = @now, claim_id = NULL, claimed_until = NULL, claim_deadline = NULL, reopenable = 1,
            outcome = N'superseded by material change'
          WHERE owner_object_id = @owner AND id = @active AND processed_at IS NULL;`);
    }
    await new sql.Request(transaction)
      .input('owner', sql.UniqueIdentifier, owner)
      .input('id', sql.UniqueIdentifier, previous.id)
      .input('archivedKey', sql.NVarChar(200), archivedDedupeKey(event.dedupeKey, id))
      .query(`UPDATE dbo.proactive_events
        SET dedupe_key = @archivedKey
        WHERE owner_object_id = @owner AND id = @id;`);
  }
  if (previous && !reopensPrevious && !active && previous.identity_key !== event.identity) {
    return { id: previous.id.toLowerCase(), inserted: false };
  }
  const dedupeKey = active || !reopensPrevious && previous?.dedupe_key === event.dedupeKey
    ? materialDedupeKey(event.dedupeKey, event.materialHash)
    : event.dedupeKey;
  if (active) {
    await new sql.Request(transaction)
      .input('owner', sql.UniqueIdentifier, owner)
      .input('active', sql.UniqueIdentifier, active.id)
      .input('now', sql.DateTime2, now)
      .query(`UPDATE dbo.proactive_events
        SET processed_at = @now, claim_id = NULL, claimed_until = NULL, claim_deadline = NULL, reopenable = 1,
          outcome = N'superseded by material change'
        WHERE owner_object_id = @owner AND id = @active AND processed_at IS NULL;`);
  }
  const { recordset } = await new sql.Request(transaction)
    .input('owner', sql.UniqueIdentifier, owner)
    .input('source', sql.NVarChar(64), event.source)
    .input('kind', sql.NVarChar(96), event.kind)
    .input('id', sql.UniqueIdentifier, id)
    .input('key', sql.NVarChar(200), dedupeKey)
    .input('summary', sql.NVarChar(400), event.summary)
    .input('detail', sql.NVarChar(sql.MAX), JSON.stringify(event.detail))
    .input('occurredAt', sql.DateTime2, event.occurredAt)
    .input('identity', sql.NVarChar(200), event.identity)
    .input('material', sql.Char(64), event.materialHash)
    .input('notBeforeAt', sql.DateTime2, event.notBeforeAt)
    .input('now', sql.DateTime2, now)
    .input('processedAt', sql.DateTime2, event.baseline ? now : null)
    .input('outcome', sql.NVarChar(400), event.baseline ? 'baseline' : null)
    .input('ownerDirect', sql.Bit, event.signals?.ownerDirect ?? null)
    .input('subjectAt', sql.DateTime2, event.signals?.subjectAt ?? null)
    .input('importance', sql.VarChar(16), event.signals?.importance ?? null)
    .input('group', sql.VarChar(64), event.signals?.group ?? null)
    .query<{ id: string }>(`INSERT dbo.proactive_events
        (id, owner_object_id, source, kind, dedupe_key, summary, detail_json, occurred_at, received_at,
          processed_at, outcome, identity_key, material_hash, not_before_at,
          signal_owner_direct, signal_subject_at, signal_importance, signal_group)
      OUTPUT inserted.id
      VALUES (
        @id, @owner, @source, @kind, @key, @summary, @detail, @occurredAt, @now,
        @processedAt, @outcome, @identity, @material, @notBeforeAt,
        @ownerDirect, @subjectAt, @importance, @group
      );`);
  return { id: recordset[0]!.id.toLowerCase(), inserted: true };
}

async function cancelInTransaction(
  transaction: sql.Transaction,
  owner: string,
  identity: string,
  now: Date,
  reason: string,
): Promise<boolean> {
  const identityValue = normalizeEvent({
    source: 'queue', kind: 'cancel', dedupeKey: identity, identity,
    summary: 'cancel', occurredAt: now,
  }).identity;
  const { rowsAffected } = await new sql.Request(transaction)
    .input('owner', sql.UniqueIdentifier, owner)
    .input('identity', sql.NVarChar(200), identityValue)
    .input('now', sql.DateTime2, now)
    .input('outcome', sql.NVarChar(400), reason.slice(0, 400))
    .query(`UPDATE dbo.proactive_events
      SET processed_at = @now, claim_id = NULL, claimed_until = NULL, claim_deadline = NULL, outcome = @outcome, reopenable = 1
      WHERE owner_object_id = @owner AND identity_key = @identity AND processed_at IS NULL;`);
  return (rowsAffected[0] ?? 0) > 0;
}

/** A stored event as it was recorded, whatever happened to it, with what production did with it. */
export interface RecordedEvent {
  readonly event: QueuedEvent;
  readonly processedAt: Date | null;
  readonly outcome: string | null;
}

/**
 * Read-only: the owner's events received in a window, or the named ones, processed or not, oldest first. Only the PI rehearsal
 * reads this; it never claims, settles or rescores anything.
 */
export async function readRecordedEvents(
  pool: sql.ConnectionPool,
  ownerObjectId: string,
  query: { readonly since?: Date; readonly until?: Date; readonly ids?: readonly string[]; readonly limit: number },
): Promise<RecordedEvent[]> {
  const { recordset } = await databaseReadRequest(pool)
    .input('owner', sql.UniqueIdentifier, ownerObjectId.toLowerCase())
    .input('limit', sql.Int, query.limit)
    .input('since', sql.DateTime2, query.since ?? null)
    .input('until', sql.DateTime2, query.until ?? null)
    .input('ids', sql.NVarChar(sql.MAX), query.ids ? JSON.stringify(query.ids) : null)
    .query<PriorityEventRow & { processed_at: Date | string | null; outcome: string | null }>(`SELECT TOP (@limit)
        ${PRIORITY_COLUMN_LIST.join(', ')}, processed_at
      FROM dbo.proactive_events
      WHERE owner_object_id = @owner
        AND (@since IS NULL OR received_at >= @since) AND (@until IS NULL OR received_at < @until)
        AND (@ids IS NULL OR id IN (SELECT TRY_CONVERT(uniqueidentifier, value) FROM OPENJSON(@ids)))
      ORDER BY received_at, id;`);
  return recordset.map((row) => ({
    // The outcome of a processed row is its own field, not a hold the event carries.
    event: mapPriorityRow(row.processed_at ? { ...row, outcome: null } : row),
    processedAt: row.processed_at ? date(row.processed_at) : null,
    outcome: row.outcome ?? null,
  }));
}

export function createProactiveEventStore(pool: sql.ConnectionPool, ownerObjectId: string): EventQueueStore {
  const owner = ownerObjectId.toLowerCase();
  const availableClause = `processed_at IS NULL AND (retry_at IS NULL OR retry_at <= @now)
    AND (claimed_until IS NULL OR claimed_until <= @now)`;
  const dueClause = `${availableClause} AND (not_before_at IS NULL OR not_before_at <= @now)`;
  const dueForReview = (digestBefore?: Date) => digestBefore
        ? `${availableClause} AND (not_before_at IS NULL OR not_before_at <= @digestBefore)
          AND JSON_VALUE(CASE WHEN ISJSON(detail_json) = 1 THEN detail_json ELSE N'{}' END, '$.digest') = N'true'`
        : dueClause;
  return {
    supportsSituationOutbox: true,
    async reconcileSituationOutbox(at, signal) {
      signal.throwIfAborted();
      const transaction = new sql.Transaction(pool);
      let activeRequest: sql.Request | undefined;
      const cancel = () => activeRequest?.cancel();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        await transaction.begin();
        activeRequest = new sql.Request(transaction).input('owner', sql.UniqueIdentifier, owner);
        await activeRequest.query(`DECLARE @lockResult int;
          DECLARE @resource nvarchar(255) =
            CONCAT(N'jarvis.pi.situation-outbox:', LOWER(CONVERT(nvarchar(36), @owner)));
          EXEC @lockResult = sys.sp_getapplock @Resource = @resource, @LockMode = 'Exclusive',
            @LockOwner = 'Transaction', @LockTimeout = 10000;
          IF @lockResult < 0 THROW 51001, 'Could not acquire PI situation outbox lock', 1;`);
        activeRequest = new sql.Request(transaction).input('owner', sql.UniqueIdentifier, owner);
        const settingsRow = await activeRequest.query<ProactiveSettingsRow>(`
          SELECT paused, monthly_budget_dkk, background_turns_per_day,
            daily_outreach_limit, daily_x_watch_checks_limit, sources_json,
            categories_json, suggestion_scope, news_feeds_json, brain_instructions, schedule_json
          FROM dbo.proactive_settings WITH (UPDLOCK, HOLDLOCK)
          WHERE owner_object_id = @owner;`);
        const settings = settingsRow.recordset[0]
          ? proactiveSettingsFromRow(settingsRow.recordset[0])
          : defaultProactiveSettings();
        activeRequest = new sql.Request(transaction).input('owner', sql.UniqueIdentifier, owner);
        const state = await activeRequest.query<{
          schema_version: number;
          revision: string | number;
          state_json: string;
          content_hash: string;
        }>(`
          SELECT schema_version, revision, state_json, content_hash
          FROM dbo.pi_situational_state WITH (UPDLOCK, HOLDLOCK)
          WHERE owner_object_id = @owner;`);
        const currentRevision = state.recordset[0] ? Number(state.recordset[0].revision) : null;
        activeRequest = new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, owner)
          .input('now', sql.DateTime2, at)
          .input('current', sql.BigInt, currentRevision);
        await activeRequest.query(`UPDATE dbo.pi_situation_outbox
          SET applied_at = @now, outcome = CASE
            WHEN @current IS NULL OR situation_revision < @current THEN N'superseded_revision'
            ELSE outcome END
          WHERE owner_object_id = @owner AND applied_at IS NULL
            AND (@current IS NULL OR situation_revision < @current);`);
        if (currentRevision === null) {
          await transaction.commit();
          return { changed: false, pending: false };
        }
        activeRequest = new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, owner)
          .input('revision', sql.BigInt, currentRevision);
        const pending = await activeRequest.query<{ actions_json: string }>(`
          SELECT actions_json FROM dbo.pi_situation_outbox WITH (UPDLOCK, HOLDLOCK)
          WHERE owner_object_id = @owner AND situation_revision = @revision
            AND applied_at IS NULL;`);
        let pendingLater = false;
        if (!pending.recordset[0]) {
          const later = await transaction.request()
            .input('owner', sql.UniqueIdentifier, owner)
            .input('revision', sql.BigInt, currentRevision)
            .query<{ count: number }>(`SELECT COUNT(*) AS count
              FROM dbo.pi_situation_outbox
              WHERE owner_object_id = @owner AND applied_at IS NULL
                AND situation_revision > @revision;`);
          pendingLater = Number(later.recordset[0]?.count ?? 0) > 0;
        }
        const stateValue = parsePiSituationState(JSON.parse(state.recordset[0]!.state_json));
        if (state.recordset[0]!.schema_version !== PI_SITUATION_SCHEMA_VERSION ||
            state.recordset[0]!.content_hash.trim() !== piSituationHash(stateValue)) {
          throw new Error('PI situation outbox state hash is invalid');
        }
        activeRequest = new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, owner);
        const sourceStatuses = await activeRequest.query<{
          source_id: keyof typeof settings.sources;
          state: 'ok' | 'unavailable' | 'stale';
          observed_at: Date | string | null;
          verified_at: Date | string;
          invalidated_at: Date | string | null;
        }>(`SELECT source_id, state, observed_at, verified_at, invalidated_at
          FROM dbo.proactive_source_status
          WHERE owner_object_id = @owner;`);
        const statusBySource = new Map(sourceStatuses.recordset.map((row) =>
          [row.source_id, row] as const));
        const sources = stateValue.sources.map((source) => {
          const status = statusBySource.get(source.id);
          if (!settings.sources[source.id]) return { ...source, state: 'disabled' as const };
          if (!status) return source;
          const observedAt = status.observed_at
            ? (status.observed_at instanceof Date
              ? status.observed_at
              : new Date(status.observed_at))
            : null;
          const verifiedAt = status.verified_at instanceof Date
            ? status.verified_at
            : new Date(status.verified_at);
          const locationStale = source.id === 'location' && observedAt !== null &&
            at.getTime() - observedAt.getTime() > LOCATION_FRESHNESS_MS;
          const invalidated = status.invalidated_at !== null &&
            verifiedAt.getTime() <= (status.invalidated_at instanceof Date
              ? status.invalidated_at
              : new Date(status.invalidated_at)).getTime();
          const generationMismatch = source.verifiedAt !== verifiedAt.toISOString();
          return {
            ...source,
            state: status.state === 'stale' || invalidated || generationMismatch || locationStale ? 'stale' as const
              : status.state === 'ok' && observedAt !== null ? 'fresh' as const
                : 'missing' as const,
            observedAt: observedAt?.toISOString() ?? null,
            verifiedAt: verifiedAt.toISOString(),
          };
        });
        const freshSources = new Set(sources
          .filter(({ state: value }) => value === 'fresh')
          .map(({ id: value }) => value));
        const refs = stateValue.refs.filter((ref) => {
          const status = statusBySource.get(ref.source);
          const invalidatedAt = status?.invalidated_at
            ? (status.invalidated_at instanceof Date
              ? status.invalidated_at
              : new Date(status.invalidated_at))
            : null;
          return freshSources.has(ref.source) &&
            ref.verifiedAt !== undefined &&
            (!invalidatedAt || Date.parse(ref.verifiedAt) > invalidatedAt.getTime()) &&
            (ref.expiresAt === null || Date.parse(ref.expiresAt) > at.getTime());
        });
        const validRefIds = new Set(refs.map(({ id: value }) => value));
        const currentState = {
          ...stateValue,
          sources: sources.map((source) => ({
            ...source,
            refIds: source.refIds.filter((value) => validRefIds.has(value)),
          })),
          refs,
          facts: stateValue.facts.filter(({ source, stale, refIds }) =>
            freshSources.has(source) && !stale &&
            refIds.every((value) => validRefIds.has(value))),
          followUps: stateValue.followUps.filter(({ refIds }) =>
            refIds.every((value) => validRefIds.has(value))),
          summaryRefIds: stateValue.summaryRefIds.every((value) => validRefIds.has(value))
            ? [...stateValue.summaryRefIds]
            : [],
          summary: stateValue.summaryRefIds.every((value) => validRefIds.has(value))
            ? stateValue.summary
            : '',
        };
        const desiredActions = currentSituationFollowUpActions(currentState, settings, at);
        const desiredIdentities = new Set(desiredActions.map((action) =>
          action.operation === 'upsert' ? action.event.identity : action.identity));
        let parsed: unknown;
        if (pending.recordset[0]) {
          try { parsed = JSON.parse(pending.recordset[0].actions_json); }
          catch { throw new Error('PI situation outbox is not valid JSON'); }
        } else parsed = [];
        if (!Array.isArray(parsed) || parsed.length > 32) {
          throw new Error('PI situation outbox actions are invalid');
        }
        let changed = false;
        for (const raw of parsed) {
          signal.throwIfAborted();
          const action = raw as PiSituationFollowUpAction;
          if (!action || typeof action !== 'object' ||
              (action.operation !== 'upsert' && action.operation !== 'cancel')) {
            throw new Error('PI situation outbox action is invalid');
          }
          if (action.operation === 'cancel') {
            changed = await cancelInTransaction(
              transaction,
              owner,
              action.identity,
              at,
              'follow-up cancelled or invalidated',
            ) || changed;
            continue;
          }
          const evidenceSources = Array.isArray(action.event.detail.evidenceSources)
            ? action.event.detail.evidenceSources.filter((value): value is keyof typeof settings.sources =>
              typeof value === 'string' && Object.hasOwn(settings.sources, value))
            : [];
          if (evidenceSources.some((source) => !settings.sources[source])) {
            changed = await cancelInTransaction(
              transaction,
              owner,
              action.event.identity,
              at,
              'follow-up source disabled',
            ) || changed;
            continue;
          }
          const queued = await enqueueInTransaction(transaction, owner, {
            source: action.event.source,
            kind: action.event.kind,
            identity: action.event.identity,
            material: action.event.material,
            dedupeKey: action.event.dedupeKey,
            summary: action.event.summary,
            detail: action.event.detail,
            occurredAt: new Date(action.event.occurredAt),
            notBeforeAt: new Date(action.event.notBeforeAt),
          }, at);
          changed ||= queued.inserted;
        }
        for (const desired of desiredActions) {
          if (desired.operation !== 'upsert') continue;
          const queued = await enqueueInTransaction(transaction, owner, {
            ...desired.event,
            occurredAt: new Date(desired.event.occurredAt),
            notBeforeAt: new Date(desired.event.notBeforeAt),
          }, at);
          changed ||= queued.inserted;
        }
        activeRequest = new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, owner);
        const activeFollowUps = await activeRequest.query<{ id: string; identity_key: string }>(`
          SELECT id, identity_key FROM dbo.proactive_events
          WHERE owner_object_id = @owner AND source = N'followup' AND processed_at IS NULL;`);
        for (const row of activeFollowUps.recordset) {
          if (desiredIdentities.has(row.identity_key)) continue;
          changed = await cancelInTransaction(
            transaction,
            owner,
            row.identity_key,
            at,
            'follow-up no longer in current situation',
          ) || changed;
        }
        activeRequest = new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, owner)
          .input('revision', sql.BigInt, currentRevision)
          .input('now', sql.DateTime2, at);
        await activeRequest.query(`UPDATE dbo.pi_situation_outbox
          SET applied_at = @now, outcome = N'applied'
          WHERE owner_object_id = @owner AND situation_revision = @revision
            AND applied_at IS NULL;`);
        await transaction.commit();
        return { changed, pending: pendingLater };
      } catch (error) {
        try { await transaction.rollback(); } catch { /* Preserve reconciliation error. */ }
        throw error;
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
    async enqueue(input, now) {
      const event = normalizeEvent(input);
      const transaction = new sql.Transaction(pool);
      try {
        await transaction.begin();
        const result = await enqueueInTransaction(transaction, owner, input, now);
        await transaction.commit();
        return result;
      } catch (error) {
        try { await transaction.rollback(); } catch { /* Preserve the enqueue error. */ }
        if (isUniqueViolation(error)) {
          const { recordset } = await pool.request()
            .input('owner', sql.UniqueIdentifier, owner)
            .input('key', sql.NVarChar(200), event.dedupeKey)
            .query<{ id: string }>(`SELECT id FROM dbo.proactive_events
              WHERE owner_object_id = @owner AND dedupe_key = @key;`);
          if (recordset[0]) return { id: recordset[0].id.toLowerCase(), inserted: false };
        }
        throw error;
      }
    },

    async cancel(identity, now, reason) {
      const transaction = new sql.Transaction(pool);
      try {
        await transaction.begin();
        const changed = await cancelInTransaction(transaction, owner, identity, now, reason);
        await transaction.commit();
        return changed;
      } catch (error) {
        try { await transaction.rollback(); } catch { /* Preserve cancel error. */ }
        throw error;
      }
    },

    async closePending(source, now, outcome) {
      const { rowsAffected } = await pool.request()
        .input('owner', sql.UniqueIdentifier, owner)
        .input('source', sql.NVarChar(64), source)
        .input('now', sql.DateTime2, now)
        .input('outcome', sql.NVarChar(400), outcome.slice(0, 400))
        .query(`UPDATE dbo.proactive_events SET processed_at = @now, claim_id = NULL, claimed_until = NULL, claim_deadline = NULL,
            outcome = @outcome, reopenable = 0
          WHERE owner_object_id = @owner AND source = @source AND processed_at IS NULL;`);
      return rowsAffected[0] ?? 0;
    },

    async hasWork(now) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('now', sql.DateTime2, now)
        .query(`SELECT TOP (1) 1 AS due FROM dbo.proactive_events WHERE owner_object_id = @owner AND ${dueClause};`);
      return recordset.length > 0;
    },

    async nextDueAt(only, after) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('after', sql.DateTime2, after ?? null)
        .query<{ due_at: Date | string }>(`SELECT TOP (1) due.due_at
          FROM dbo.proactive_events AS e
          CROSS APPLY (
            SELECT MAX(value) AS due_at FROM (
              VALUES
                (e.received_at),
                (COALESCE(e.not_before_at, e.received_at)),
                (COALESCE(e.retry_at, e.received_at)),
                (COALESCE(e.claimed_until, e.received_at))
            ) AS times(value)
          ) AS due
          WHERE e.owner_object_id = @owner AND e.processed_at IS NULL
            AND (@after IS NULL OR due.due_at > @after)
            ${only === 'owner' ? `AND ${OWNER_EVENT_SQL_PREDICATE}` : ''}
          ORDER BY due.due_at, e.id;`);
      return recordset[0] ? date(recordset[0].due_at) : null;
    },

    async peekDue(now, limit, digestBefore) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner).input('now', sql.DateTime2, now)
        .input('limit', sql.Int, limit).input('digestBefore', sql.DateTime2, digestBefore ?? null)
        .query<EventRow>(`SELECT TOP (@limit) id, source, kind, dedupe_key, summary, detail_json, occurred_at,
          received_at, attempts, identity_key, material_hash, not_before_at, outcome, claimed_until, claim_id FROM dbo.proactive_events
          WHERE owner_object_id = @owner AND ${dueForReview(digestBefore)} ORDER BY ${EVENT_CLAIM_ORDER_SQL};`);
      return recordset.map(mapRow);
    },

    async claim(now, limit, leaseMs, digestBefore) {
      const eligible = dueForReview(digestBefore);
      const transaction = new sql.Transaction(pool);
      try {
        await transaction.begin();
        // The order is computed (owner class first), so the scan reads and locks every due row, not just the first few.
        // One claimer at a time per owner keeps a second worker from skipping all of them and getting an empty batch.
        await new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, owner)
          .query(`DECLARE @lockResult int;
            DECLARE @resource nvarchar(255) =
              CONCAT(N'jarvis.proactive.claim:', LOWER(CONVERT(nvarchar(36), @owner)));
            EXEC @lockResult = sys.sp_getapplock @Resource = @resource, @LockMode = 'Exclusive',
              @LockOwner = 'Transaction', @LockTimeout = 10000;
            IF @lockResult < 0 THROW 51001, 'Could not acquire proactive event claim lock', 1;`);
        const { recordset } = await new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, owner)
          .input('now', sql.DateTime2, now)
          .input('until', sql.DateTime2, new Date(now.getTime() + leaseMs))
          .input('limit', sql.Int, limit)
          .input('digestBefore', sql.DateTime2, digestBefore ?? null)
          .query<EventRow>(`WITH due AS (
              SELECT TOP (@limit) * FROM dbo.proactive_events WITH (UPDLOCK, READPAST, ROWLOCK)
              WHERE owner_object_id = @owner AND ${eligible}
              ORDER BY ${EVENT_CLAIM_ORDER_SQL})
            UPDATE due SET claim_id = NEWID(), claimed_until = @until, claim_deadline = @until, attempts = attempts + 1
            OUTPUT inserted.id, inserted.source, inserted.kind, inserted.dedupe_key, inserted.summary,
              inserted.detail_json, inserted.occurred_at, inserted.received_at, inserted.attempts,
              inserted.identity_key, inserted.material_hash, inserted.not_before_at, inserted.outcome, inserted.claimed_until, inserted.claim_id;`);
        await transaction.commit();
        return recordset.map(mapRow).sort(compareEventsForClaim);
      } catch (error) {
        try { await transaction.rollback(); } catch { /* Preserve the claim error. */ }
        throw error;
      }
    },

    async settle(settlements, now, leases) {
      for (const { id, outcome, batchId, noticeWakeId, reopenable, collapsedInto, collapsedCount } of settlements) {
        const { rowsAffected } = await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .input('id', sql.UniqueIdentifier, id)
          .input('now', sql.DateTime2, now)
          .input('outcome', sql.NVarChar(400), outcome.slice(0, 400))
          .input('batch', sql.UniqueIdentifier, batchId ?? null)
          .input('noticeWake', sql.UniqueIdentifier, noticeWakeId ?? null)
          .input('reopenable', sql.Bit, reopenable === true)
          .input('collapsedInto', sql.UniqueIdentifier, collapsedInto ?? null)
          .input('lease', sql.UniqueIdentifier, leases?.get(id) ?? null)
          .query(`UPDATE dbo.proactive_events SET processed_at = @now, claim_id = CASE WHEN claimed_until > @now THEN @lease END, claimed_until = NULL, claim_deadline = NULL,
              outcome = @outcome, batch_id = @batch, reopenable = @reopenable, collapsed_into = @collapsedInto,
              notice_wake_id = COALESCE(@noticeWake, notice_wake_id)
            WHERE owner_object_id = @owner AND id = @id AND processed_at IS NULL
              AND ((claim_id = @lease AND claimed_until IS NOT NULL) OR (@lease IS NULL AND (claimed_until IS NULL OR claimed_until <= @now)));`);
        if (!collapsedInto || (rowsAffected[0] ?? 0) === 0) continue;
        await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .input('lead', sql.UniqueIdentifier, collapsedInto)
          .input('weight', sql.Int, Math.max(1, collapsedCount ?? 1))
          .query(`UPDATE dbo.proactive_events SET burst_count = burst_count + @weight
            WHERE owner_object_id = @owner AND id = @lead AND processed_at IS NULL;`);
      }
    },

    async sourceReferences(now) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner).input('now', sql.DateTime2, now)
        .query<{ id: string; source: string; kind: string; importance: EventImportance; feeds: string | null;
          versions: string | null; scoreSource: string | null; scored: boolean;
          watches: string | null; revision: string | null; delivery: string | null }>(`SELECT id, source, kind,
            signal_importance AS importance, JSON_QUERY(detail_json,'$.feedKeys') AS feeds,
            JSON_QUERY(detail_json,'$.feedVersions') AS versions, JSON_VALUE(detail_json,'$.scoreSource') AS scoreSource,
            CAST(IIF(priority_context IS NULL, 0, 1) AS bit) AS scored,
            JSON_QUERY(detail_json,'$.watchIds') AS watches, JSON_VALUE(detail_json,'$.watchRevision') AS revision,
            JSON_VALUE(detail_json,'$.delivery') AS delivery
          FROM dbo.proactive_events WHERE owner_object_id = @owner AND ${dueClause}
            AND ((source='news' AND kind='observation.changed') OR (source='x' AND kind='watch.matched'));`);
      return recordset.map(row => ({ id: row.id.toLowerCase(), source: row.source, kind: row.kind,
        signals: { importance: row.importance }, detail: { feedKeys: row.feeds && JSON.parse(row.feeds),
          feedVersions: row.versions && JSON.parse(row.versions), scoreSource: row.scoreSource, scored: row.scored,
          watchIds: row.watches && JSON.parse(row.watches), watchRevision: row.revision, delivery: row.delivery } }));
    },
    async invalidateImportance(changes) {
      if (!changes.length) return;
      await pool.request().input('owner', sql.UniqueIdentifier, owner)
        .input('changes', sql.NVarChar(sql.MAX), JSON.stringify(changes))
        .query(`UPDATE e SET signal_importance = c.importance, priority_context = NULL
          FROM dbo.proactive_events AS e INNER JOIN OPENJSON(@changes) WITH
            (id uniqueidentifier '$.id', importance varchar(16) '$.importance') AS c ON c.id=e.id
          WHERE e.owner_object_id=@owner AND e.processed_at IS NULL;`);
    },
    // The claim order is the decayed score, computed here from the stored score and the two timestamps, so a high score
    // that has aged cannot crowd out a newer event. The shape matches `decayFactor` in priority/scoring.ts; the same
    // elapsed time, half-life and cap apply. Unscored rows rank first so the next screening scores them.
    async peekWindow(now, limit, decay, contextPrefix) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner).input('now', sql.DateTime2, now)
        .input('limit', sql.Int, limit)
        .input('contextPrefix', sql.VarChar(32), contextPrefix)
        .input('target', sql.Float, decay.targetMinutes).input('half', sql.Float, decay.halfLifeMinutes)
        .input('maxHalfLives', sql.Float, MAX_HALF_LIVES)
        .query<PriorityEventRow>(`SELECT TOP (@limit) ${PRIORITY_COLUMN_LIST.map((name) => `e.${name}`).join(', ')}
          FROM dbo.proactive_events AS e
          CROSS APPLY (SELECT
            CASE WHEN DATEDIFF_BIG(second, e.received_at, @now) > 0
              THEN CAST(DATEDIFF_BIG(second, e.received_at, @now) AS float) / 60.0 ELSE CAST(0 AS float) END AS waited,
            CASE WHEN e.signal_subject_at IS NOT NULL AND e.signal_subject_at < @now
              THEN CAST(DATEDIFF_BIG(second, e.signal_subject_at, @now) AS float) / 60.0 ELSE CAST(0 AS float) END AS past
          ) AS age
          CROSS APPLY (SELECT CASE WHEN age.waited > age.past THEN age.waited ELSE age.past END AS elapsed) AS el
          CROSS APPLY (SELECT CASE
            WHEN el.elapsed <= @target THEN CAST(0 AS float)
            WHEN (el.elapsed - @target) / @half > @maxHalfLives THEN @maxHalfLives
            ELSE (el.elapsed - @target) / @half END AS halfLives) AS decayed
          WHERE e.owner_object_id = @owner AND ${dueClause}
          ORDER BY CASE WHEN e.priority_score IS NULL OR @contextPrefix IS NULL OR e.priority_context IS NULL
              -- Match scoreStamp before TOP. A mixed-version writer can leave the old context on a new score.
              OR LEFT(e.priority_context, 32) <> @contextPrefix
              OR RIGHT(e.priority_context, 32) <> LOWER(LEFT(CONVERT(varchar(64), HASHBYTES('SHA2_256', CONCAT(
                DATEDIFF_BIG(millisecond, CAST('19700101' AS datetime2), e.priority_scored_at), '|', e.priority_method, '|',
                e.priority_score, '|', e.priority_policy_version, '|', e.priority_reasons)), 2), 32))
              THEN CAST(${UNSCORED_RANK} AS float)
            ELSE e.priority_score * POWER(CAST(0.5 AS float), decayed.halfLives) END DESC, ${EVENT_CLAIM_ORDER_SQL};`);
      return recordset.map(mapPriorityRow);
    },

    async recordScores(scores) {
      const groups = new Map<number, { at: Date; items: object[] }>();
      for (const { id, priority, importance, fingerprint } of scores) {
        const key = priority.scoredAt.getTime();
        const group = groups.get(key) ?? { at: priority.scoredAt, items: [] };
        group.items.push({
          id, score: Math.min(100, Math.max(0, Math.round(priority.score))), reasons: priority.reasons.join(','),
          version: priority.policyVersion, method: priority.method, picture: priority.contextHash, importance, fingerprint,
        });
        groups.set(key, group);
      }
      for (const { at, items } of groups.values()) {
        await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .input('at', sql.DateTime2, at)
          .input('scores', sql.NVarChar(sql.MAX), JSON.stringify(items))
          .query(`UPDATE e SET signal_importance = COALESCE(s.importance, e.signal_importance), priority_score = s.score, priority_reasons = s.reasons,
              detail_json = CASE WHEN s.fingerprint IS NULL THEN e.detail_json ELSE JSON_MODIFY(e.detail_json, '$.scoreSource', s.fingerprint) END,
              priority_context = s.picture, priority_policy_version = s.version, priority_method = s.method, priority_scored_at = @at
            FROM dbo.proactive_events AS e
            INNER JOIN OPENJSON(@scores) WITH (
              id uniqueidentifier '$.id', score int '$.score', reasons varchar(120) '$.reasons',
              version int '$.version', method varchar(8) '$.method', picture char(64) '$.picture', importance varchar(16) '$.importance',
              fingerprint varchar(32) '$.fingerprint'
            ) AS s ON s.id = e.id
            WHERE e.owner_object_id = @owner AND e.processed_at IS NULL;`);
      }
    },

    async claimIds(now, ids, leaseMs) {
      if (ids.length === 0) return [];
      // The same per-owner claim lock as `claim`, so the two never take rows at the same moment.
      const transaction = new sql.Transaction(pool);
      try {
        await transaction.begin();
        await new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, owner)
          .query(`DECLARE @lockResult int;
            DECLARE @resource nvarchar(255) =
              CONCAT(N'jarvis.proactive.claim:', LOWER(CONVERT(nvarchar(36), @owner)));
            EXEC @lockResult = sys.sp_getapplock @Resource = @resource, @LockMode = 'Exclusive',
              @LockOwner = 'Transaction', @LockTimeout = 10000;
            IF @lockResult < 0 THROW 51001, 'Could not acquire proactive event claim lock', 1;`);
        const { recordset } = await new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, owner)
          .input('now', sql.DateTime2, now)
          .input('until', sql.DateTime2, new Date(now.getTime() + leaseMs))
          .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(ids))
          .query<PriorityEventRow>(`WITH due AS (
              SELECT * FROM dbo.proactive_events WITH (UPDLOCK, READPAST, ROWLOCK)
              WHERE owner_object_id = @owner AND ${dueClause}
                AND id IN (SELECT TRY_CONVERT(uniqueidentifier, value) FROM OPENJSON(@ids)))
            UPDATE due SET claim_id = NEWID(), claimed_until = @until, claim_deadline = @until, attempts = attempts + 1
            OUTPUT ${PRIORITY_OUTPUT_COLUMNS}, inserted.claimed_until, inserted.claim_id;`);
        await transaction.commit();
        const position = new Map(ids.map((id, index) => [id.toLowerCase(), index]));
        return recordset.map(mapPriorityRow)
          .sort((left, right) => (position.get(left.id) ?? 0) - (position.get(right.id) ?? 0));
      } catch (error) {
        try { await transaction.rollback(); } catch { /* Preserve the claim error. */ }
        throw error;
      }
    },

    async outcomeStats(since, route) {
      const sent = sentOutcomes.map((_, index) => `@sent${index}`);
      const quiet = quietOutcomes.map((_, index) => `@quiet${index}`);
      const request = databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner).input('since', sql.DateTime2, since);
      sentOutcomes.forEach((value, index) => request.input(`sent${index}`, sql.NVarChar(400), value));
      quietOutcomes.forEach((value, index) => request.input(`quiet${index}`, sql.NVarChar(400), value));
      // The direct brain can send several messages per wake or deliver a receipt in a later run.
      // A message names the changes it was about: its event citations and, for actions it reports, each receipt's
      // source event. The UNION counts a change once when both name it, and nothing else in the wake shares the vote.
      const { recordset } = await request.query<{
        source: string; kind: string; sent: number; quiet: number; useful: number; wrong: number;
      }>(route === 'direct' ? `WITH rated AS (
          SELECT receipt.message_id, receipt.evidence_json, feedback.rating
          FROM dbo.pi_message AS receipt
          INNER JOIN dbo.messages AS message
            ON message.id = receipt.message_id AND message.jarvis_session_id = receipt.session_id
          ${messageVoteApplySql}
          WHERE receipt.owner_object_id = @owner AND receipt.message_text IS NOT NULL
            AND feedback.rated_at IS NOT NULL AND feedback.rating IN (N'useful', N'wrong')
        ), votes AS (
          SELECT rated.message_id, rated.rating, TRY_CONVERT(uniqueidentifier, evidence.ref) AS event_id
          FROM rated
          CROSS APPLY OPENJSON(CASE WHEN ISJSON(rated.evidence_json) = 1 THEN rated.evidence_json END)
            WITH (origin varchar(16) '$.origin', ref nvarchar(64) '$.ref') AS evidence
          WHERE evidence.origin = 'event' AND DATALENGTH(evidence.ref) = 72
          UNION
          SELECT rated.message_id, rated.rating, action.source_event_id AS event_id
          FROM rated
          INNER JOIN dbo.pi_action_receipts AS action
            ON action.owner_object_id = @owner AND action.message_id = rated.message_id
          WHERE action.source_event_id IS NOT NULL
        )
        SELECT e.source, e.kind,
          COUNT(DISTINCT CASE WHEN e.outcome IN (${sent.join(', ')}) THEN e.id END) AS sent,
          COUNT(DISTINCT CASE WHEN e.outcome IN (${quiet.join(', ')}) THEN e.id END) AS quiet,
          COUNT(DISTINCT CASE WHEN votes.rating = N'useful' THEN votes.message_id END) AS useful,
          COUNT(DISTINCT CASE WHEN votes.rating = N'wrong' THEN votes.message_id END) AS wrong
        FROM dbo.proactive_events AS e
        LEFT JOIN votes ON votes.event_id = e.id
        WHERE e.owner_object_id = @owner AND e.processed_at >= @since
          AND e.outcome IN (${[...sent, ...quiet].join(', ')})
        GROUP BY e.source, e.kind;` : `SELECT e.source, e.kind,
          SUM(CASE WHEN e.outcome IN (${sent.join(', ')}) THEN 1 ELSE 0 END) AS sent,
          SUM(CASE WHEN e.outcome IN (${quiet.join(', ')}) THEN 1 ELSE 0 END) AS quiet,
          SUM(COALESCE(rated.useful, 0)) AS useful, SUM(COALESCE(rated.wrong, 0)) AS wrong
        FROM dbo.proactive_events AS e
        OUTER APPLY (
          SELECT MAX(CASE WHEN feedback.rating = N'useful' THEN 1 ELSE 0 END) AS useful,
            MAX(CASE WHEN feedback.rating = N'wrong' THEN 1 ELSE 0 END) AS wrong
          FROM dbo.pi_message AS receipt
          INNER JOIN dbo.messages AS message
            ON message.id = receipt.message_id AND message.jarvis_session_id = receipt.session_id
          ${messageVoteApplySql}
          WHERE receipt.owner_object_id = e.owner_object_id AND receipt.message_text IS NOT NULL
            AND TRY_CONVERT(uniqueidentifier, receipt.run_id) = e.batch_id
        ) AS rated
        WHERE e.owner_object_id = @owner AND e.processed_at >= @since
          AND e.outcome IN (${[...sent, ...quiet].join(', ')})
        GROUP BY e.source, e.kind;`);
      return new Map(recordset.map((row): [string, TrackRecord] => [`${row.source}:${row.kind}`, {
        sent: Number(row.sent), quiet: Number(row.quiet), useful: Number(row.useful), wrong: Number(row.wrong),
      }]));
    },

    async explain({ eventId, since, limit, reconciliation }) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner).input('limit', sql.Int, limit)
        .input('id', sql.UniqueIdentifier, eventId ?? null).input('since', sql.DateTime2, since ?? null)
        .input('reconciliation', sql.Bit, reconciliation ?? false)
        .query<{
          id: string; source: string; kind: string; occurred_at: Date | string; received_at: Date | string; processed_at: Date | string | null;
          outcome: string | null; priority_context: string | null; priority_score: number | null; priority_reasons: string | null;
          priority_policy_version: number | null; priority_method: ScoreMethod | null;
          priority_scored_at: Date | string | null; burst_count: number; collapsed_into: string | null;
          priority_protected: boolean; signal_subject_at: Date | string | null; signal_owner_direct: boolean | null;
          signal_importance: EventImportance | null; signal_group: string | null; attempts: number;
        }>(`SELECT TOP (@limit) id, source, kind, occurred_at, received_at, processed_at, outcome, priority_context, priority_score, priority_reasons,
            priority_policy_version, priority_method, priority_scored_at, burst_count, collapsed_into, priority_protected,
            signal_subject_at, signal_owner_direct, signal_importance, signal_group, attempts
          FROM dbo.proactive_events
          WHERE owner_object_id = @owner AND (@id IS NULL OR id = @id) AND (@since IS NULL OR received_at >= @since)
            AND (@reconciliation = 0 OR outcome = N'legacy effect needs reconciliation')
          ORDER BY received_at DESC, id;`);
      return recordset.map((row): EventPriorityRecord => ({
        occurredAt: date(row.occurred_at), id: row.id.toLowerCase(), source: row.source, kind: row.kind, receivedAt: date(row.received_at),
        processedAt: row.processed_at ? date(row.processed_at) : null, outcome: row.outcome,
        priority: priorityOf(row) ?? null, collapsedCount: row.burst_count,
        collapsedInto: row.collapsed_into?.toLowerCase() ?? null, protected: row.priority_protected,
        subjectAt: row.signal_subject_at ? date(row.signal_subject_at) : null, ownerDirect: row.signal_owner_direct,
        importance: row.signal_importance, group: row.signal_group, attempts: row.attempts,
      }));
    },

    async retryLater(ids, retryAt, reason, held, noticeWakeId, leases, now) {
      for (const id of ids) {
        await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .input('id', sql.UniqueIdentifier, id)
          .input('retryAt', sql.DateTime2, retryAt).input('deferred', sql.Bit, reason === 'deferred')
          .input('held', sql.NVarChar(400), held?.slice(0, 400) ?? null)
          .input('noticeWake', sql.UniqueIdentifier, noticeWakeId ?? null)
          .input('lease', sql.UniqueIdentifier, leases?.get(id) ?? null)
          .input('now', sql.DateTime2, now ?? null)
          .query(`UPDATE dbo.proactive_events SET attempts = CASE WHEN @deferred=1 AND claimed_until IS NOT NULL AND attempts>0 THEN attempts-1 ELSE attempts END,
            claim_id = NULL, claimed_until = NULL, claim_deadline = NULL, retry_at = @retryAt, outcome = COALESCE(@held, outcome), notice_wake_id = COALESCE(@noticeWake, notice_wake_id)
            WHERE owner_object_id = @owner AND id = @id AND processed_at IS NULL
              AND ((claim_id = @lease AND claimed_until IS NOT NULL) OR (@lease IS NULL AND (claimed_until IS NULL OR claimed_until <= @now)));`);
      }
    },

    async authorizeDispatch({ pin, events, now, run }) {
      const worker = currentPiWorker();
      if (!worker || worker.owner.toLowerCase() !== owner) return 'lost';
      // Commit orders dispatch against cancellation and takeover. A lost reply
      // authorizes nothing. The caller must repeat the entire decision.
      const { recordset } = await pool.request()
        .input('owner', sql.UniqueIdentifier, owner)
        .input('token', sql.UniqueIdentifier, worker.token)
        .input('routeKey', sql.NVarChar(128), BRAIN_ROUTE_KEY)
        .input('run', sql.UniqueIdentifier, run?.id ?? null)
        .input('generation', sql.BigInt, run?.generation ?? null)
        .input('now', sql.DateTime2, now)
        .input('claims', sql.NVarChar(sql.MAX), JSON.stringify(events.map(({ id, claimId }) => ({ id, claimId }))))
        .query<{ stored: string | null; held: number }>(`SET XACT_ABORT ON;
          BEGIN TRY
            BEGIN TRANSACTION;
            DECLARE @stored nvarchar(max), @held int = 0;
            SELECT @stored = value FROM dbo.settings WITH (HOLDLOCK) WHERE scope = N'global' AND [key] = @routeKey;
            IF (@run IS NULL OR EXISTS (
                SELECT 1 FROM dbo.proactive_runs WITH (HOLDLOCK)
                WHERE owner_object_id = @owner AND id = @run AND status = N'running'
                  AND claim_generation = @generation AND lease_until > @now))
              AND NOT EXISTS (
                SELECT 1 FROM OPENJSON(@claims) WITH (id uniqueidentifier, claimId uniqueidentifier) c
                WHERE NOT EXISTS (
                  SELECT 1 FROM dbo.proactive_events e WITH (HOLDLOCK)
                  WHERE e.owner_object_id = @owner AND e.id = c.id AND e.claim_id = c.claimId
                    AND (e.processed_at IS NOT NULL OR e.claimed_until > @now)))
              AND EXISTS (SELECT 1 FROM dbo.pi_worker WITH (HOLDLOCK)
                WHERE owner_object_id = @owner AND token = @token AND lease_until > SYSUTCDATETIME())
              SET @held = 1;
            COMMIT TRANSACTION;
            SELECT @stored AS stored, @held AS held;
          END TRY
          BEGIN CATCH
            IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
            THROW;
          END CATCH;`);
      const result = recordset[0];
      if (!result) throw new Error('Missing dispatch decision');
      const route = parseBrainRoute(result.stored ?? undefined);
      if (route?.route !== pin.route || route.epoch !== pin.epoch) return 'route_changed';
      return result.held === 1 ? 'held' : 'lost';
    },

    async renewClaims(now, leaseMs, held) {
      const renewed = new Map<string, Date | null>();
      const until = new Date(now.getTime() + leaseMs);
      for (const [id, token] of held) {
        const { recordset } = await pool.request()
          .input('owner', sql.UniqueIdentifier, owner)
          .input('id', sql.UniqueIdentifier, id)
          .input('now', sql.DateTime2, now)
          .input('until', sql.DateTime2, until)
          .input('lease', sql.UniqueIdentifier, token)
          .query<{ renewed: number; processed: number }>(`UPDATE dbo.proactive_events SET claimed_until = @until, claim_deadline = @until
              WHERE owner_object_id = @owner AND id = @id AND processed_at IS NULL
                AND claim_id = @lease AND claimed_until > @now;
            DECLARE @renewed int = @@ROWCOUNT;
            SELECT @renewed AS renewed, IIF(processed_at IS NULL, 0, 1) AS processed
              FROM dbo.proactive_events WHERE owner_object_id = @owner AND id = @id AND claim_id = @lease;`);
        if (recordset[0]?.renewed === 1) renewed.set(id, until);
        else if (recordset[0]?.processed === 1) renewed.set(id, null);
      }
      return renewed;
    },

    async startBatch(batchId, now, eventCount, metadata) {
      await pool.request()
        .input('id', sql.UniqueIdentifier, batchId)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('now', sql.DateTime2, now)
        .input('count', sql.Int, eventCount)
        .input('activationType', sql.VarChar(10), metadata?.activationType ?? 'event')
        .query(`INSERT dbo.proactive_event_batches (
            id, owner_object_id, created_at, event_count, activation_type
          ) VALUES (@id, @owner, @now, @count, @activationType);`);
    },

    // The SQL spend store updates actual_dkk and releases this reservation in its write transaction.
    async reconcileBatch() { /* SQL reconciles reservations in spend.record. */ },

    async releaseBatch(batchId, generation) {
      const transaction = new sql.Transaction(pool);
      try {
        await transaction.begin();
        await new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, owner)
          .input('id', sql.UniqueIdentifier, batchId)
          .input('generation', sql.BigInt, generation ?? null)
          .query(`DECLARE @lockResult int;
            DECLARE @resource nvarchar(255) =
              CONCAT(N'jarvis.pi.background:', LOWER(CONVERT(nvarchar(36), @owner)));
            EXEC @lockResult = sys.sp_getapplock @Resource = @resource, @LockMode = 'Exclusive',
              @LockOwner = 'Transaction', @LockTimeout = 10000;
            IF @lockResult < 0 THROW 51001, 'Could not acquire PI background slot lock', 1;
            IF @generation IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM dbo.proactive_runs WITH (UPDLOCK, HOLDLOCK)
              WHERE owner_object_id = @owner AND id = @id AND claim_generation = @generation AND status = N'running'
            ) RETURN;
            DELETE FROM dbo.proactive_event_batches
              WHERE owner_object_id = @owner AND id = @id AND month_key IS NOT NULL AND actual_dkk IS NULL
                AND (@generation IS NOT NULL OR activation_type <> 'scheduled'
                  OR NOT EXISTS (SELECT 1 FROM dbo.proactive_runs WHERE owner_object_id = @owner AND id = @id));`);
        await transaction.commit();
      } catch (error) {
        try { await transaction.rollback(); } catch { /* Preserve the release error. */ }
        throw error;
      }
    },

    async reserveBatch(input) {
      const transaction = new sql.Transaction(pool);
      try {
        await transaction.begin();
        await new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, owner)
          .query(`DECLARE @lockResult int;
            DECLARE @resource nvarchar(255) =
              CONCAT(N'jarvis.pi.background:', LOWER(CONVERT(nvarchar(36), @owner)));
            EXEC @lockResult = sys.sp_getapplock @Resource = @resource, @LockMode = 'Exclusive',
              @LockOwner = 'Transaction', @LockTimeout = 10000;
            IF @lockResult < 0 THROW 51001, 'Could not acquire PI background slot lock', 1;`);
        const sampled = input.sampleTime();
        if (!Number.isFinite(sampled.at.getTime()) || !Number.isFinite(sampled.dayStart.getTime())) {
          throw new RangeError('Invalid PI background reservation time');
        }
        if (!Number.isFinite(input.worstCaseDkk) || input.worstCaseDkk < 0) {
          throw new RangeError('Invalid PI background worst-case cost');
        }
        const policyRow = await new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, owner)
          .query<ProactiveSettingsRow>(`SELECT paused, monthly_budget_dkk, background_turns_per_day,
              daily_outreach_limit, daily_x_watch_checks_limit,
              sources_json, categories_json, suggestion_scope, news_feeds_json, brain_instructions, schedule_json
            FROM dbo.proactive_settings WITH (UPDLOCK, HOLDLOCK)
            WHERE owner_object_id = @owner;`);
        const settings = policyRow.recordset[0]
          ? proactiveSettingsFromRow(policyRow.recordset[0])
          : defaultProactiveSettings();
        const policyMatches = proactiveSettingsRevision(settings) === input.expectedPolicyRevision;
        // The same allowance the statement below settles on: the owner's setting, or the fallback when it is below 1.
        const configuredTurns = Math.min(input.fallbackAllowed, settings.backgroundTurnsPerDay);
        const allowedTurns = configuredTurns < 1 ? input.fallbackAllowed : configuredTurns;
        const released = input.paced ? releasedBy(allowedTurns, sampled.at, input.paced.morning) : null;
        const budgetLimit = effectiveProactiveBudget(settings.monthlyBudgetDkk);
        const xWatchPromptLimit = input.xWatchPromptWake === true
          ? effectiveDailyXWatchChecksLimit(settings)
          : input.xWatchPromptLimit ?? null;
        // Read under the same lock and transaction; a background-only wake is refused once today's spend reaches the allowance.
        const allowanceSpent = input.backgroundOnly === true && input.continuationObservedDkk === undefined && dayBudget(budgetLimit,
          await readDayTotals(new sql.Request(transaction), owner, monthKey(sampled.at), sampled.dayStart), sampled.at).spent;
        const { recordset } = await new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, owner)
          .input('id', sql.UniqueIdentifier, input.batchId)
          .input('generation', sql.BigInt, input.generation ?? null)
          .input('at', sql.DateTime2, sampled.at)
          .input('dayStart', sql.DateTime2, sampled.dayStart)
          .input('count', sql.Int, input.eventCount)
          .input('activationType', sql.VarChar(10), input.activationType)
          .input('minimumGapMs', sql.Int, input.minimumGapMs)
          .input('fallbackAllowed', sql.Int, input.fallbackAllowed)
          .input('allowedTurns', sql.Int, allowedTurns)
          .input('released', sql.Int, released)
          .input('allowanceSpent', sql.Bit, allowanceSpent)
          .input('xWatchPromptWake', sql.Bit, input.xWatchPromptWake === true)
          .input('xWatchPromptLimit', sql.Int, xWatchPromptLimit)
          .input('xWatchTurnReserve', sql.Int, input.xWatchTurnReserve ?? 0)
          .input('urgentBypassKey', sql.NVarChar(128), input.urgentSpacingBypass?.key.slice(0, 128) ?? null)
          .input('urgentBypassReason', sql.NVarChar(64), input.urgentSpacingBypass?.reason ?? null)
          .input('paused', sql.Bit, settings.paused)
          .input('policyMatches', sql.Bit, policyMatches)
          .input('policyRevision', sql.Char(64), input.expectedPolicyRevision)
          .input('budgetLimit', sql.Decimal(9, 4), budgetLimit)
          .input('worstCase', sql.Decimal(9, 4), settlementCeiling(input.worstCaseDkk))
          .input('monthKey', sql.Char(7), monthKey(sampled.at))
          .input('digestWindow', sql.NVarChar(16), input.digestWindow ?? null)
          .input('digestWindowAlt', sql.NVarChar(16), input.digestWindow
            ? digestWindowAliases(input.digestWindow).find((alias) => alias !== input.digestWindow) ?? null
            : null)
          .input('continuation', sql.Bit, input.continuationObservedDkk !== undefined)
          .input('observedDkk', sql.Decimal(9, 4), settlementCeiling(input.continuationObservedDkk ?? 0))
          .query<{
            allowed: boolean;
            reason: EventBatchReserveResult['reason'] | null;
            urgent_bypassed: boolean;
            used: number;
            allowed_turns: number;
            last_at: Date | string | null;
            activation_type: 'event' | 'scheduled' | null;
          }>(`IF @allowedTurns < 1 SET @allowedTurns = @fallbackAllowed;
            IF @allowedTurns > @fallbackAllowed SET @allowedTurns = @fallbackAllowed;

            -- Under the slot lock, hold the live run generation until commit. A preparing
            -- successor can return only its own unused reservation before full re-admission.
            IF @generation IS NOT NULL
            BEGIN
              DECLARE @preparing bit;
              SELECT @preparing = IIF(reason = N'preparing', 1, 0)
                FROM dbo.proactive_runs WITH (UPDLOCK, HOLDLOCK)
                WHERE owner_object_id = @owner AND id = @id AND claim_generation = @generation
                  AND status = N'running' AND lease_until > @at;
              IF @preparing IS NULL SET @policyMatches = 0;
              ELSE IF @preparing = 1 AND @generation > 1 AND @continuation = 0
                DELETE FROM dbo.proactive_event_batches
                  WHERE owner_object_id = @owner AND id = @id AND activation_type = 'scheduled'
                    AND month_key IS NOT NULL AND actual_dkk IS NULL
                    AND NOT EXISTS (SELECT 1 FROM dbo.proactive_spend WHERE owner_object_id = @owner AND run_id = @id);
            END;

            DECLARE @used int = (
              SELECT COUNT(*) FROM dbo.proactive_event_batches WITH (UPDLOCK, HOLDLOCK)
                WHERE owner_object_id = @owner AND created_at >= @dayStart
            );
            DECLARE @xWatchUsed int = CASE WHEN @xWatchPromptWake = 1 AND @xWatchPromptLimit IS NOT NULL THEN (
              SELECT COUNT(DISTINCT b.id)
                FROM dbo.proactive_event_batches AS b WITH (UPDLOCK, HOLDLOCK)
                WHERE b.owner_object_id = @owner
                  AND b.created_at >= @dayStart
                  AND (
                    b.x_watch_prompt_wake = 1
                    OR (
                      b.activation_type = 'event'
                      AND EXISTS (
                        SELECT 1 FROM dbo.proactive_events
                          WHERE owner_object_id = @owner AND processed_at >= @dayStart AND batch_id = b.id AND ${PROMPT_X_WATCH_EVENT_SQL_PREDICATE}
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM dbo.proactive_events
                          WHERE owner_object_id = @owner AND processed_at >= @dayStart AND batch_id = b.id AND ${OWNER_EVENT_SQL_PREDICATE}
                      )
                    )
                  )
            ) ELSE 0 END;
            DECLARE @lastAt datetime2(7);
            DECLARE @lastType varchar(10);
            SELECT TOP (1) @lastAt = created_at, @lastType = activation_type
              FROM dbo.proactive_event_batches WITH (UPDLOCK, HOLDLOCK)
              WHERE owner_object_id = @owner
              ORDER BY created_at DESC, id DESC;
            DECLARE @isSpaced bit = CASE WHEN @lastAt IS NOT NULL
                AND DATEDIFF_BIG(millisecond, @lastAt, @at) < @minimumGapMs THEN 1 ELSE 0 END;
            DECLARE @urgentBypassUsed bit = CASE WHEN @isSpaced = 1 AND @urgentBypassKey IS NOT NULL AND EXISTS (
              SELECT 1 FROM dbo.proactive_event_batches WITH (UPDLOCK, HOLDLOCK)
                WHERE owner_object_id = @owner AND urgent_bypass_key = @urgentBypassKey
            ) THEN 1 ELSE 0 END;
            DECLARE @applyUrgentBypass bit = CASE WHEN @isSpaced = 1 AND @urgentBypassKey IS NOT NULL AND @urgentBypassUsed = 0 THEN 1 ELSE 0 END;
            DECLARE @spent decimal(19,6) = (
              SELECT ISNULL(SUM(COALESCE(b.actual_dkk, s.cap_charge_dkk, s.estimated_dkk)), 0)
              FROM dbo.pi_budget_spend s WITH (UPDLOCK, HOLDLOCK)
              LEFT JOIN dbo.proactive_event_batches b WITH (UPDLOCK, HOLDLOCK)
                ON b.owner_object_id = s.owner_object_id AND b.id = s.run_id
              WHERE s.owner_object_id = @owner AND s.month_key = @monthKey
            );
            DECLARE @reserved decimal(19,4) = (
              SELECT CAST(ISNULL(SUM(reserved_dkk), 0) AS decimal(19,4)) FROM dbo.proactive_event_batches WITH (UPDLOCK, HOLDLOCK)
                WHERE owner_object_id = @owner AND month_key = @monthKey AND actual_dkk IS NULL
            ) + (
              -- An in-flight Home assessment holds its worst case under the same lock until it settles. The row is only
              -- written under this owner's applock, so it is read without hints: a range lock on a missing row would
              -- reach into other owners' keys and deadlock against their Home runs.
              SELECT CAST(ISNULL(SUM(reserved_dkk), 0) AS decimal(19,4)) FROM dbo.home_briefing_generation
                WHERE owner_object_id = @owner AND month_key = @monthKey
            );
            DECLARE @existingPolicy char(64);
            DECLARE @existingBatch bit = 0;
            DECLARE @currentReserved decimal(9,4) = 0;
            DECLARE @currentActual decimal(9,4) = NULL;
            DECLARE @currentMonthKey char(7) = NULL;
            SELECT @existingPolicy = policy_revision FROM dbo.proactive_event_batches
              WHERE owner_object_id = @owner AND id = @id;
            SELECT @existingBatch = 1, @currentReserved = reserved_dkk, @currentActual = actual_dkk,
                @currentMonthKey = month_key
              FROM dbo.proactive_event_batches
              WHERE owner_object_id = @owner AND id = @id;
            DECLARE @reason varchar(16);
            DECLARE @targetReserved decimal(9,4) = @currentReserved;
            IF @observedDkk + @worstCase > @targetReserved
              SET @targetReserved = @observedDkk + @worstCase;

            IF @policyMatches = 0 OR @existingBatch = 1
                AND (@existingPolicy IS NULL OR @existingPolicy <> @policyRevision)
              SET @reason = 'policy_changed';
            ELSE IF @existingBatch = 1 AND @continuation = 0
              SET @reason = NULL;
            ELSE IF @existingBatch = 1 AND @continuation = 1 AND @currentActual IS NOT NULL
              SET @reason = 'budget_exhausted';
            ELSE IF @existingBatch = 1 AND @continuation = 1 AND
                (@currentMonthKey IS NULL OR @currentMonthKey <> @monthKey)
              SET @reason = 'budget_exhausted';
            ELSE IF @existingBatch = 1 AND @continuation = 1 AND @paused = 1
              SET @reason = 'paused';
            ELSE IF @existingBatch = 1 AND @continuation = 1 AND
                @spent + (@reserved - @currentReserved) + @targetReserved > @budgetLimit
              SET @reason = 'budget_exhausted';
            ELSE IF @existingBatch = 1 AND @continuation = 1
            BEGIN
              UPDATE dbo.proactive_event_batches SET reserved_dkk = @targetReserved
                WHERE owner_object_id = @owner AND id = @id AND actual_dkk IS NULL;
              SET @reason = NULL;
            END
            ELSE IF @digestWindow IS NOT NULL AND EXISTS (SELECT 1 FROM dbo.proactive_event_batches
                WHERE owner_object_id = @owner AND (digest_window = @digestWindow OR (@digestWindowAlt IS NOT NULL AND digest_window = @digestWindowAlt)))
              SET @reason = 'digest_reserved';
            ELSE IF @continuation = 1
              SET @reason = 'policy_changed';
            ELSE IF @paused = 1
              SET @reason = 'paused';
            ELSE IF @used >= @allowedTurns
              SET @reason = 'daily_cap';
            ELSE IF @released IS NOT NULL AND @used >= @released
              SET @reason = 'paced';
            ELSE IF @isSpaced = 1 AND @applyUrgentBypass = 0
              SET @reason = 'spaced';
            ELSE IF @spent + @reserved + @worstCase > @budgetLimit
              SET @reason = 'budget_exhausted';
            ELSE IF @allowanceSpent = 1
              SET @reason = 'daily_budget';
            ELSE IF @xWatchPromptWake = 1 AND (
              @allowedTurns - @used <= @xWatchTurnReserve
              OR (@xWatchPromptLimit IS NOT NULL AND @xWatchUsed >= @xWatchPromptLimit)
            )
              SET @reason = 'daily_budget';
            ELSE
            BEGIN
              INSERT dbo.proactive_event_batches (
                id, owner_object_id, created_at, event_count, activation_type,
                policy_revision, month_key, reserved_dkk, digest_window,
                urgent_bypass_key, urgent_bypass_reason, x_watch_prompt_wake
              ) VALUES (
                @id, @owner, @at, @count, @activationType,
                @policyRevision, @monthKey, @worstCase, @digestWindow,
                CASE WHEN @applyUrgentBypass = 1 THEN @urgentBypassKey ELSE NULL END,
                CASE WHEN @applyUrgentBypass = 1 THEN @urgentBypassReason ELSE NULL END,
                @xWatchPromptWake
              );
              SET @used += 1;
              SET @lastAt = @at;
              SET @lastType = @activationType;
            END;

            SELECT CAST(CASE WHEN @reason IS NULL THEN 1 ELSE 0 END AS bit) AS allowed,
              @reason AS reason,
              CAST(CASE WHEN @reason IS NULL AND @applyUrgentBypass = 1 THEN 1 ELSE 0 END AS bit) AS urgent_bypassed,
              @used AS used, @allowedTurns AS allowed_turns,
              @lastAt AS last_at, @lastType AS activation_type;`);
        await transaction.commit();
        const row = recordset[0]!;
        const last = row.last_at ? {
          at: date(row.last_at),
          activationType: row.activation_type!,
        } : null;
        return {
          allowed: row.allowed,
          ...(row.reason ? { reason: row.reason } : {}),
          ...(row.urgent_bypassed && input.urgentSpacingBypass ? { urgentSpacingBypassed: input.urgentSpacingBypass.reason } : {}),
          status: { used: Number(row.used), allowed: Number(row.allowed_turns), last },
        };
      } catch (error) {
        try { await transaction.rollback(); } catch { /* Preserve the reservation error. */ }
        throw error;
      }
    },

    async modelBatchesSince(since) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('since', sql.DateTime2, since)
        .query<{ count: number }>(`SELECT COUNT(*) AS count FROM dbo.proactive_event_batches
          WHERE owner_object_id = @owner AND created_at >= @since;`);
      return recordset[0]?.count ?? 0;
    },

    async xWatchPromptBatchesSince(since) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('since', sql.DateTime2, since)
        .query<{ count: number }>(`SELECT COUNT(DISTINCT b.id) AS count
          FROM dbo.proactive_event_batches AS b
          WHERE b.owner_object_id = @owner
            AND b.created_at >= @since
            AND (
              b.x_watch_prompt_wake = 1
              OR (
                b.activation_type = 'event'
                AND EXISTS (
                  SELECT 1 FROM dbo.proactive_events
                    WHERE owner_object_id = @owner AND processed_at >= @since AND batch_id = b.id AND ${PROMPT_X_WATCH_EVENT_SQL_PREDICATE}
                )
                AND NOT EXISTS (
                  SELECT 1 FROM dbo.proactive_events
                    WHERE owner_object_id = @owner AND processed_at >= @since AND batch_id = b.id AND ${OWNER_EVENT_SQL_PREDICATE}
                )
              )
            );`);
      return recordset[0]?.count ?? 0;
    },

    async lastBatch() {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .query<{ last_at: Date | string; activation_type: 'event' | 'scheduled' }>(
          `SELECT TOP (1) created_at AS last_at, activation_type
            FROM dbo.proactive_event_batches
            WHERE owner_object_id=@owner
            ORDER BY created_at DESC, id DESC;`);
      const row = recordset[0];
      return row ? {
        at: date(row.last_at),
        activationType: row.activation_type,
      } : null;
    },

    async lastUrgentSpacingBypass() {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .query<{ created_at: Date | string; urgent_bypass_reason: string }>(
          `SELECT TOP (1) created_at, urgent_bypass_reason
            FROM dbo.proactive_event_batches
            WHERE owner_object_id = @owner AND urgent_bypass_reason IS NOT NULL
            ORDER BY created_at DESC, id DESC;`);
      const row = recordset[0];
      if (!row) return null;
      const reason = row.urgent_bypass_reason === 'imminent_owner_event' ||
          row.urgent_bypass_reason === 'critical_time_sensitive_development'
        ? row.urgent_bypass_reason : null;
      return reason ? { at: date(row.created_at), reason } : null;
    },

    async recovery(now) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('now', sql.DateTime2, now)
        .query<{ pending: number; leased: number; retrying: number }>(`
          SELECT
            COUNT_BIG(*) AS pending,
            SUM(CASE WHEN claimed_until > @now THEN 1 ELSE 0 END) AS leased,
            SUM(CASE WHEN retry_at > @now THEN 1 ELSE 0 END) AS retrying
          FROM dbo.proactive_events
          WHERE owner_object_id=@owner AND processed_at IS NULL;`);
      return {
        pending: Number(recordset[0]?.pending ?? 0),
        leased: Number(recordset[0]?.leased ?? 0),
        retrying: Number(recordset[0]?.retrying ?? 0),
      };
    },

    async escalatedSince(source, since) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('source', sql.NVarChar(64), source)
        .input('since', sql.DateTime2, since)
        .query<{ count: number }>(`SELECT COUNT(*) AS count FROM dbo.proactive_events
          WHERE owner_object_id = @owner AND source = @source AND batch_id IS NOT NULL AND processed_at >= @since;`);
      return recordset[0]?.count ?? 0;
    },

    async hasSource(source, kind) {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('source', sql.NVarChar(64), source)
        .input('kind', sql.NVarChar(96), kind ?? null)
        .query(`SELECT TOP (1) 1 AS found FROM dbo.proactive_events
          WHERE owner_object_id = @owner AND source = @source AND (@kind IS NULL OR kind = @kind);`);
      return recordset.length > 0;
    },

    async lastDigest() {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .query<{ processed_at: Date | string; outcome: string }>(`SELECT TOP (1) processed_at, outcome
          FROM dbo.proactive_events
          WHERE owner_object_id = @owner AND processed_at IS NOT NULL AND batch_id IS NOT NULL
            AND (outcome IN (N'digest sent outreach', N'digest chose silence', N'digest outreach held')
              OR outcome LIKE N'digest outreach held:%' OR outcome LIKE N'digest chose silence:%')
          ORDER BY processed_at DESC, id DESC;`);
      const result = recordset[0];
      return result ? digestDecision(date(result.processed_at), result.outcome) : null;
    },

    async lastOutreach() {
      const { recordset } = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, owner)
        .query<{ processed_at: Date | string; outcome: string }>(`SELECT TOP (1) processed_at, outcome
          FROM dbo.proactive_events
          WHERE owner_object_id = @owner AND processed_at IS NOT NULL AND batch_id IS NOT NULL
            AND outcome LIKE N'background[_]outreach:%'
          ORDER BY processed_at DESC,
            CASE WHEN outcome = N'background_outreach:sent' THEN 0
                 WHEN outcome LIKE N'background[_]outreach:held:%' THEN 1
                 ELSE 2 END ASC,
            id DESC;`);
      const result = recordset[0];
      return result ? backgroundOutreachDecision(date(result.processed_at), result.outcome) : null;
    },

    async purge(olderThan) {
      const { recordset } = await pool.request()
        .input('owner', sql.UniqueIdentifier, owner)
        .input('before', sql.DateTime2, olderThan)
        .query<{ removed: number }>(`DELETE FROM dbo.proactive_events
          WHERE owner_object_id = @owner AND processed_at < @before;
          SELECT @@ROWCOUNT AS removed;`);
      return recordset[0]?.removed ?? 0;
    },
  };
}
