import sql from 'mssql';
import { fencePiCommit } from './pi-worker.js';

/**
 * `confirmed`: the tool's own result showed the change. `reported`: a remote server said it succeeded and Jarvis cannot verify it.
 * `unconfirmed`: the intent was recorded before the write and the outcome was never confirmed (a crash, a timeout, a partial result).
 * `failed`: the tool returned a definite failure before or without completing the change.
 */
export type PiActionCertainty = 'confirmed' | 'reported' | 'unconfirmed' | 'failed';

export interface PiActionReceipt {
  readonly id: string;
  readonly runId: string;
  readonly jobKey?: string;
  readonly taskDigest?: string;
  readonly eventRef?: string;
  readonly tool: string;
  readonly certainty: PiActionCertainty;
  readonly confirmation: string;
  readonly undoTarget?: string;
  /** SHA-256 of the tool and its exact arguments: what an autonomous wake set out to do. */
  readonly operationKey?: string;
  /** What that wake was judging: claimed event ids and stable source hashes. */
  readonly sources?: readonly string[];
}

/** An earlier attempt at the same work: what it showed or could not show. */
export interface EarlierPiAction extends Pick<PiActionReceipt, 'certainty' | 'confirmation'> {
  readonly legacyEvents?: readonly string[];
  readonly match?: 'same' | 'legacy';
  /** Every matching receipt, this one first, so a refusal can name them. */
  readonly all?: readonly { readonly id: string; readonly confirmation: string }[];
}

/** How to judge an action against earlier ones. */
export interface PiActionCheck {
  /** Each successful call is a new effect (`additiveTools`). */
  readonly additive: boolean;
  /** Receipts of the current attempt. */
  readonly except: readonly string[];
}

export interface ClaimedPiActionReceiptGroup {
  readonly runId: string;
  readonly claimToken: string;
  /** How many delivery attempts of this group have failed before this claim. */
  readonly attempts: number;
  readonly actions: readonly PiActionReceipt[];
}

/** A failed delivery: when to try again, or that the group is given up. A given-up group stays in the table with `abandoned_at` set. */
export interface PiActionReceiptFailure {
  readonly retryAt: Date;
  readonly abandon: boolean;
}

export interface DeliveredPiActionReceipt {
  readonly certainty: PiActionCertainty;
  readonly confirmation: string;
  readonly createdAt: Date;
}

/**
 * What a receipt repeats: the same job, or else the same exact operation. Another booking can fail in the same words,
 * so wording never makes two actions one.
 */
export function deliveredActionKey(action: { readonly tool: string; readonly jobKey?: string; readonly operationKey?: string }): string {
  const identity = action.jobKey ?? action.operationKey;
  return identity ? `${action.tool}\n${identity}` : action.tool;
}

/**
 * A receipt is written ahead of the external write (`record`, certainty `unconfirmed`) and then settled (`settle`) or removed
 * (`discard`) when the write is known to have changed or not changed anything. A crash in between leaves the `unconfirmed` row, which
 * is delivered honestly as an action that may have happened.
 *
 * A receipt group is claimed, then delivered by `ConversationStore.addProactiveMessage`, which stores the Chat message, the reply
 * outbox and the receipt coverage in one transaction. A receipt is therefore either still pending or already inside a stored message;
 * there is no state in which a notification went out but the receipt still looks undelivered.
 */
export interface PiActionReceiptStore {
  /**
   * Writes the intent ahead of the external write. With `check`, an earlier effect on the same work is returned instead and
   * nothing is written; the check and the write are one step, so two workers cannot both pass it.
   */
  record(action: PiActionReceipt & { readonly check?: PiActionCheck }): Promise<EarlierPiAction | undefined>;
  settle(owner: string, id: string, outcome: Pick<PiActionReceipt, 'certainty' | 'confirmation' | 'eventRef' | 'undoTarget'>): Promise<void>;
  discard(owner: string, id: string, claimToken?: string): Promise<void>;
  ready(owner: string, runId: string): Promise<void>;
  touch(owner: string, runId: string): Promise<void>;
  claimReady(owner: string, now: Date, claimToken: string, leaseUntil: Date): Promise<ClaimedPiActionReceiptGroup | null>;
  release(owner: string, runId: string, claimToken: string, failure?: PiActionReceiptFailure): Promise<void>;
  /**
   * An earlier attempt at this operation on any of these sources that changed something or may have, delivered or not.
   * `except` are the receipts of the current attempt. A confirmed or reported attempt wins over an unconfirmed one. With
   * `check`, matches are those `record` would refuse.
   */
  earlierAttempt?(owner: string, operationKey: string, sources: readonly string[], except: readonly string[],
    check?: Omit<PiActionCheck, 'except'> & { readonly tool: string; readonly runId: string }): Promise<EarlierPiAction | undefined>;
  /** The newest delivered receipt of each recent action of these tools, keyed by `deliveredActionKey`. */
  latestDelivered?(owner: string, tools: readonly string[]): Promise<ReadonlyMap<string, DeliveredPiActionReceipt>>;
  hasRecentSucceeded?(owner: string, since: Date): Promise<boolean>;
  wasTaskAdded?(jobKey: string, digest?: string): Promise<boolean>;
}

interface ActionRow {
  id: string; run_id: string; tool: string; certainty: PiActionCertainty; confirmation: string; delivery_attempts: number;
  job_key?: string | null; operation_key?: string | null;
}

const identityOf = (row: Pick<ActionRow, 'job_key' | 'operation_key'>) => ({
  ...(row.job_key ? { jobKey: row.job_key } : {}), ...(row.operation_key ? { operationKey: row.operation_key } : {}),
});

const certainties: readonly PiActionCertainty[] = ['confirmed', 'reported', 'unconfirmed', 'failed'];
const validUuid = (value: string): boolean =>
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(value);
const validRunId = (value: string): boolean => validUuid(value);
const validOperationKey = (value: string): boolean => /^[0-9a-f]{64}$/u.test(value);
const validSource = (value: string): boolean => validUuid(value) || validOperationKey(value);
const validConfirmation = (value: string): boolean => value.trim().length > 0 && value.length <= 1500;
/** SQL Server prints a uniqueidentifier in uppercase, the domain uses lowercase. Every UUID crosses the store boundary normalised. */
const canonical = (value: string): string => value.toLowerCase();

/** Serialises the owner's receipt claims and checked writes. */
const ownerLock = `DECLARE @lockResult int;
  DECLARE @resource nvarchar(255) = CONCAT(N'jarvis.pi.action-receipts:', LOWER(CONVERT(nvarchar(36), @owner)));
  EXEC @lockResult = sys.sp_getapplock @Resource = @resource, @LockMode = 'Exclusive',
    @LockOwner = 'Transaction', @LockTimeout = 10000;
  IF @lockResult < 0 THROW 51001, 'Could not acquire PI action receipt lock', 1;`;

/** Effects that stand in the way of one with @operation on @sources; same rules as the memory twin in brain.testkit. */
const matchQuery = `SELECT CONVERT(varchar(36), id) AS id, certainty, confirmation, match_kind, legacy_refs FROM (
  SELECT id, certainty, confirmation, created_at, legacy_refs, CASE
      WHEN operation_key IS NULL AND (run_id = @run OR legacy_refs <> N'[]') THEN 'legacy'
      WHEN operation_key = @operation AND linked = 1 THEN 'same'
    END AS match_kind
  FROM (
    SELECT id, run_id, certainty, confirmation, created_at, operation_key, source_events,
      -- A receipt delivered to Chat still describes an effect. Old binaries had no operation key.
      -- Include deferred rows (attempts can be zero) but never hold a newer event for an old unrelated write.
      CASE WHEN operation_key IS NULL THEN (
        SELECT LOWER(CONVERT(varchar(36), e.id)) AS id FROM OPENJSON(@sources) AS wanted
        INNER JOIN dbo.proactive_events AS e ON e.id = TRY_CONVERT(uniqueidentifier, wanted.value)
        WHERE e.owner_object_id = @owner AND e.processed_at IS NULL
          AND (e.id = receipt.source_event_id OR (receipt.source_event_id IS NULL AND e.received_at <= receipt.created_at
            AND (e.not_before_at IS NULL OR e.not_before_at <= receipt.created_at
              OR JSON_VALUE(CASE WHEN ISJSON(e.detail_json) = 1 THEN e.detail_json ELSE N'{}' END, '$.digest') = N'true')))
        FOR JSON PATH
      ) END AS legacy_refs,
      CASE WHEN run_id = @run OR EXISTS (SELECT 1 FROM OPENJSON(source_events) AS stored
        INNER JOIN OPENJSON(@sources) AS wanted ON wanted.value = stored.value
        WHERE LEN(stored.value) = 64 OR NOT EXISTS (SELECT 1 FROM OPENJSON(source_events) WHERE LEN(value) = 64)
          OR NOT EXISTS (SELECT 1 FROM OPENJSON(@sources) WHERE LEN(value) = 64)) THEN 1 ELSE 0 END AS linked
    FROM dbo.pi_action_receipts AS receipt
    WHERE owner_object_id = @owner AND tool = @tool AND certainty <> 'failed'
      AND id NOT IN (SELECT TRY_CONVERT(uniqueidentifier, value) FROM OPENJSON(@except))
  ) AS candidates
) AS matches
WHERE match_kind IS NOT NULL
ORDER BY CASE WHEN match_kind = 'legacy' THEN -1 WHEN match_kind = 'same' THEN 0 ELSE 1 END, CASE WHEN certainty = 'unconfirmed' THEN 1 ELSE 0 END,
  created_at DESC, id DESC;`;

interface MatchRow {
  legacy_refs?: string | null;
  id: string; certainty: PiActionCertainty; confirmation: string; match_kind: NonNullable<EarlierPiAction['match']>;
}

const earlierMatch = (rows: readonly MatchRow[] | undefined): EarlierPiAction | undefined => {
  const first = rows?.[0];
  return first && { certainty: first.certainty, confirmation: first.confirmation, match: first.match_kind,
    ...(first.match_kind === 'legacy' ? { legacyEvents: rows!.flatMap(row =>
      (JSON.parse(row.legacy_refs ?? '[]') as { id: string }[]).map(event => event.id)) } : {}),
    all: rows!.map(row => ({ id: canonical(row.id), confirmation: row.confirmation })) };
};

export function createPiActionReceiptStore(pool: sql.ConnectionPool, owner: string): PiActionReceiptStore {
  if (!validUuid(owner)) throw new TypeError('Invalid PI action receipt owner');
  const ownerId = canonical(owner);
  const ownReceipt = (ownerInput: string, id: string) => {
    if (canonical(ownerInput) !== ownerId || !validUuid(id)) throw new TypeError('Invalid PI action receipt');
  };
  const insert = (request: sql.Request, action: PiActionReceipt) => request
    .input('id', sql.UniqueIdentifier, canonical(action.id))
    .input('owner', sql.UniqueIdentifier, ownerId)
    .input('run', sql.Char(36), canonical(action.runId))
    .input('tool', sql.VarChar(128), action.tool)
    .input('certainty', sql.VarChar(12), action.certainty)
    .input('job', sql.Char(64), action.jobKey ?? null)
    .input('digest', sql.Char(64), action.taskDigest ?? null)
    .input('confirmation', sql.NVarChar(1500), action.confirmation)
    .input('operation', sql.Char(64), action.operationKey ?? null)
    .input('sources', sql.NVarChar(sql.MAX), action.sources?.length ? JSON.stringify(action.sources.map(canonical)) : null)
    .query(`IF NOT EXISTS (SELECT 1 FROM dbo.pi_action_receipts WITH (UPDLOCK, HOLDLOCK) WHERE id = @id)
      INSERT dbo.pi_action_receipts (id, owner_object_id, run_id, tool, certainty, confirmation, job_key, task_digest,
        operation_key, source_events)
      VALUES (@id, @owner, @run, @tool, @certainty, @confirmation, @job, @digest, @operation, @sources);`);
  const matchRequest = (request: sql.Request, query: { operationKey: string; runId: string; tool: string;
    sources: readonly string[] } & PiActionCheck) => request
    .input('owner', sql.UniqueIdentifier, ownerId)
    .input('tool', sql.VarChar(128), query.tool)
    .input('run', sql.Char(36), canonical(query.runId))
    .input('operation', sql.Char(64), query.operationKey)
    .input('sources', sql.NVarChar(sql.MAX), JSON.stringify(query.sources.map(canonical)))
    .input('except', sql.NVarChar(sql.MAX), JSON.stringify(query.except.map(canonical)));
  return {
    async record(action) {
      const check = action.check;
      if (!validUuid(action.id) || !validRunId(action.runId) || !/^[a-z][a-z0-9_]{0,127}$/u.test(action.tool) ||
          !certainties.includes(action.certainty) || !validConfirmation(action.confirmation) ||
          (action.operationKey !== undefined && !validOperationKey(action.operationKey)) || action.sources?.every(validSource) === false ||
          (check && (action.operationKey === undefined || !check.except.every(validUuid)))) {
        throw new TypeError('Invalid PI action receipt');
      }
      if (!check) {
        await insert(pool.request(), action);
        return undefined;
      }
      const transaction = new sql.Transaction(pool);
      await transaction.begin(sql.ISOLATION_LEVEL.READ_COMMITTED);
      try {
        const found = await matchRequest(new sql.Request(transaction), { ...check, operationKey: action.operationKey!,
          runId: action.runId, tool: action.tool, sources: action.sources ?? [] }).query<MatchRow>(`${ownerLock}\n${matchQuery}`);
        if (!found.recordset?.length) await insert(new sql.Request(transaction), action);
        await fencePiCommit(transaction, owner);
        await transaction.commit();
        return earlierMatch(found.recordset);
      } catch (error) {
        await transaction.rollback().catch(() => undefined);
        throw error;
      }
    },
    async earlierAttempt(ownerInput, operationKey, sources, except, check) {
      if (canonical(ownerInput) !== ownerId || !validOperationKey(operationKey) || !sources.every(validSource) ||
          !except.every(validUuid) || (check && !validRunId(check.runId))) {
        throw new TypeError('Invalid PI action receipt lookup');
      }
      if (check) {
        const found = await matchRequest(pool.request(), { ...check, operationKey, sources, except }).query<MatchRow>(matchQuery);
        return earlierMatch(found.recordset);
      }
      if (sources.length === 0) return undefined;
      const result = await pool.request()
        .input('owner', sql.UniqueIdentifier, ownerId)
        .input('operation', sql.Char(64), operationKey)
        .input('sources', sql.NVarChar(sql.MAX), JSON.stringify(sources.map(canonical)))
        .input('except', sql.NVarChar(sql.MAX), JSON.stringify(except.map(canonical)))
        .query<EarlierPiAction>(`SELECT TOP (1) certainty, confirmation FROM dbo.pi_action_receipts
          WHERE owner_object_id = @owner AND operation_key = @operation AND certainty <> 'failed'
            AND id NOT IN (SELECT TRY_CONVERT(uniqueidentifier, value) FROM OPENJSON(@except))
            AND EXISTS (SELECT 1 FROM OPENJSON(source_events) AS stored INNER JOIN OPENJSON(@sources) AS wanted
              ON wanted.value = stored.value)
          ORDER BY CASE WHEN certainty = 'unconfirmed' THEN 1 ELSE 0 END, created_at DESC, id DESC;`);
      return result.recordset?.[0];
    },
    async settle(ownerInput, id, outcome) {
      ownReceipt(ownerInput, id);
      if (!certainties.includes(outcome.certainty) || !validConfirmation(outcome.confirmation)) {
        throw new TypeError('Invalid PI action receipt');
      }
      await pool.request()
        .input('id', sql.UniqueIdentifier, canonical(id))
        .input('owner', sql.UniqueIdentifier, ownerId)
        .input('certainty', sql.VarChar(12), outcome.certainty)
        .input('source', sql.UniqueIdentifier, outcome.eventRef ?? null)
        .input('undoTarget', sql.Char(64), outcome.certainty === 'confirmed' ? outcome.undoTarget ?? null : null)
        .input('confirmation', sql.NVarChar(1500), outcome.confirmation)
        .query(`UPDATE dbo.pi_action_receipts SET certainty = @certainty, confirmation = @confirmation, source_event_id = @source,
          undo_target = @undoTarget,
          updated_at = SYSUTCDATETIME() WHERE id = @id AND owner_object_id = @owner AND message_id IS NULL;`);
    },
    async discard(ownerInput, id, claimToken) {
      ownReceipt(ownerInput, id);
      if (claimToken !== undefined && !validUuid(claimToken)) throw new TypeError('Invalid PI action receipt claim');
      await pool.request()
        .input('id', sql.UniqueIdentifier, canonical(id))
        .input('owner', sql.UniqueIdentifier, ownerId)
        .input('claim', sql.UniqueIdentifier, claimToken === undefined ? null : canonical(claimToken))
        .query(`DELETE dbo.pi_action_receipts WHERE id = @id AND owner_object_id = @owner AND message_id IS NULL
          AND ((@claim IS NULL AND lease_owner IS NULL) OR (@claim IS NOT NULL AND lease_owner = @claim));`);
    },

    async latestDelivered(ownerInput, tools) {
      if (canonical(ownerInput) !== ownerId) throw new TypeError('Invalid PI action receipt owner');
      const uniqueTools = [...new Set(tools.filter(tool => /^[a-z][a-z0-9_]{0,127}$/u.test(tool)))].slice(0, 50);
      if (uniqueTools.length === 0) return new Map();
      const request = pool.request().input('owner', sql.UniqueIdentifier, ownerId);
      const placeholders = uniqueTools.map((tool, index) => {
        request.input(`tool${index}`, sql.VarChar(128), tool);
        return `@tool${index}`;
      });
      // Only recent rows matter to the 24-hour merge, so the per-action list stays bounded.
      const result = await request.query<Pick<ActionRow, 'tool' | 'certainty' | 'confirmation' | 'job_key' | 'operation_key'> &
        { created_at: Date | string }>(`WITH latest AS (
        SELECT tool, job_key, operation_key, certainty, confirmation, created_at,
          ROW_NUMBER() OVER (PARTITION BY tool, COALESCE(job_key, operation_key) ORDER BY created_at DESC, id DESC) AS rn
        FROM dbo.pi_action_receipts
        WHERE owner_object_id = @owner AND message_id IS NOT NULL AND tool IN (${placeholders.join(', ')})
          AND created_at > DATEADD(hour, -48, SYSUTCDATETIME())
      )
      SELECT tool, job_key, operation_key, certainty, confirmation, created_at FROM latest WHERE rn = 1;`);
      const out = new Map<string, DeliveredPiActionReceipt>();
      for (const row of result.recordset ?? []) {
        const createdAt = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
        out.set(deliveredActionKey({ tool: row.tool, ...identityOf(row) }),
          { certainty: row.certainty, confirmation: row.confirmation, createdAt });
      }
      return out;
    },

    async wasTaskAdded(jobKey, digest) {
      const result = await pool.request()
        .input('owner', sql.UniqueIdentifier, ownerId)
        .input('job', sql.Char(64), jobKey)
        .input('digest', sql.Char(64), digest ?? null)
        .query(`SELECT TOP (1) 1 FROM dbo.pi_action_receipts
          WHERE owner_object_id = @owner AND tool = 'vault_task_create' AND certainty = 'confirmed'
            AND (job_key = @job OR task_digest = @digest);`);
      return result.recordset.length !== 0;
    },

    async hasRecentSucceeded(ownerInput, since) {
      if (canonical(ownerInput) !== ownerId) throw new TypeError('Invalid PI action receipt owner');
      const result = await pool.request()
        .input('owner', sql.UniqueIdentifier, ownerId)
        .input('since', sql.DateTime2, since)
        .query<{ ok: number }>(`SELECT TOP (1) 1 AS ok
          FROM dbo.pi_action_receipts
          WHERE owner_object_id = @owner AND message_id IS NOT NULL
            AND certainty IN ('confirmed', 'reported') AND created_at > @since;`);
      return (result.recordset?.length ?? 0) > 0;
    },

    async ready(ownerInput, runId) {
      if (canonical(ownerInput) !== ownerId || !validRunId(runId)) throw new TypeError('Invalid PI action receipt run');
      await pool.request().input('owner', sql.UniqueIdentifier, ownerId).input('run', sql.Char(36), canonical(runId))
        .query(`UPDATE dbo.pi_action_receipts SET ready_at = COALESCE(ready_at, SYSUTCDATETIME()),
          updated_at = SYSUTCDATETIME() WHERE owner_object_id = @owner AND run_id = @run AND message_id IS NULL;`);
    },
    async touch(ownerInput, runId) {
      if (canonical(ownerInput) !== ownerId || !validRunId(runId)) throw new TypeError('Invalid PI action receipt run');
      await pool.request().input('owner', sql.UniqueIdentifier, ownerId).input('run', sql.Char(36), canonical(runId))
        .query(`UPDATE dbo.pi_action_receipts SET updated_at = SYSUTCDATETIME()
          WHERE owner_object_id = @owner AND run_id = @run AND message_id IS NULL AND ready_at IS NULL;`);
    },
    async claimReady(ownerInput, now, claimToken, leaseUntil) {
      if (canonical(ownerInput) !== ownerId || !validUuid(claimToken)) throw new TypeError('Invalid PI action receipt claim');
      const transaction = new sql.Transaction(pool);
      await transaction.begin(sql.ISOLATION_LEVEL.READ_COMMITTED);
      try {
        const request = new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, ownerId)
          .input('now', sql.DateTime2, now)
          .input('claim', sql.UniqueIdentifier, canonical(claimToken))
          .input('lease', sql.DateTime2, leaseUntil);
        const result = await request.query<{ run_id: string } & ActionRow>(`DECLARE @run char(36);
          ${ownerLock}
          SELECT TOP (1) @run = run_id FROM dbo.pi_action_receipts WITH (UPDLOCK, READPAST, ROWLOCK)
          WHERE owner_object_id = @owner AND message_id IS NULL AND abandoned_at IS NULL
            AND (retry_after IS NULL OR retry_after <= @now)
            AND (ready_at IS NOT NULL OR updated_at <= DATEADD(minute, -6, @now))
            AND (lease_until IS NULL OR lease_until <= @now)
          ORDER BY COALESCE(ready_at, updated_at), created_at;
          IF @run IS NOT NULL
          BEGIN
            UPDATE dbo.pi_action_receipts SET lease_owner = @claim, lease_until = @lease
            WHERE owner_object_id = @owner AND run_id = @run AND message_id IS NULL AND abandoned_at IS NULL
              AND (lease_until IS NULL OR lease_until <= @now);
            SELECT CONVERT(varchar(36), id) AS id, run_id, tool, certainty, confirmation, delivery_attempts, job_key, operation_key
            FROM dbo.pi_action_receipts WHERE owner_object_id = @owner AND run_id = @run
              AND message_id IS NULL AND lease_owner = @claim ORDER BY created_at, id;
          END`);
        const rows = result.recordset ?? [];
        await transaction.commit();
        if (!rows.length) return null;
        return { runId: canonical(rows[0]!.run_id.trim()), claimToken,
          attempts: Math.max(...rows.map(row => row.delivery_attempts)),
          actions: rows.map(row => ({ id: canonical(row.id), runId: canonical(row.run_id.trim()), tool: row.tool,
            certainty: row.certainty, confirmation: row.confirmation, ...identityOf(row) })) };
      } catch (error) {
        await transaction.rollback().catch(() => undefined);
        throw error;
      }
    },
    async release(ownerInput, runId, claimToken, failure) {
      if (canonical(ownerInput) !== ownerId || !validRunId(runId) || !validUuid(claimToken)) return;
      await pool.request().input('owner', sql.UniqueIdentifier, ownerId).input('run', sql.Char(36), canonical(runId))
        .input('claim', sql.UniqueIdentifier, canonical(claimToken))
        .input('failed', sql.Bit, failure !== undefined)
        .input('retryAt', sql.DateTime2, failure?.retryAt ?? null)
        .input('abandon', sql.Bit, failure?.abandon === true)
        .query(`UPDATE dbo.pi_action_receipts SET lease_owner = NULL, lease_until = NULL,
          updated_at = SYSUTCDATETIME(),
          delivery_attempts = delivery_attempts + CASE WHEN @failed = 1 THEN 1 ELSE 0 END,
          retry_after = CASE WHEN @failed = 1 THEN @retryAt ELSE retry_after END,
          abandoned_at = CASE WHEN @abandon = 1 THEN SYSUTCDATETIME() ELSE abandoned_at END
          WHERE owner_object_id = @owner AND run_id = @run AND message_id IS NULL AND lease_owner = @claim;`);
    },
  };
}
