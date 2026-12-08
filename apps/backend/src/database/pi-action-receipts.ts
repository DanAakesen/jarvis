import sql from 'mssql';

export interface PiActionReceipt {
  readonly id: string;
  readonly runId: string;
  readonly tool: string;
  readonly certainty: 'confirmed' | 'reported';
  readonly confirmation: string;
}

export interface ClaimedPiActionReceiptGroup {
  readonly runId: string;
  readonly claimToken: string;
  readonly actions: readonly PiActionReceipt[];
}

export interface PiActionReceiptStore {
  record(action: PiActionReceipt): Promise<void>;
  ready(owner: string, runId: string): Promise<void>;
  touch(owner: string, runId: string): Promise<void>;
  covered(owner: string, runId: string, actionIds: readonly string[], messageId: string): Promise<void>;
  claimReady(owner: string, now: Date, claimToken: string, leaseUntil: Date): Promise<ClaimedPiActionReceiptGroup | null>;
  delivered(owner: string, runId: string, claimToken: string, messageId: string): Promise<void>;
  release(owner: string, runId: string, claimToken: string): Promise<void>;
}

interface ActionRow { id: string; run_id: string; tool: string; certainty: 'confirmed' | 'reported'; confirmation: string; }

const validUuid = (value: string): boolean =>
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(value);
const validRunId = (value: string): boolean => validUuid(value);

export function createPiActionReceiptStore(pool: sql.ConnectionPool, owner: string): PiActionReceiptStore {
  if (!validUuid(owner)) throw new TypeError('Invalid PI action receipt owner');
  const ownerId = owner.toLowerCase();
  return {
    async record(action) {
      if (!validUuid(action.id) || !validRunId(action.runId) || !/^[a-z][a-z0-9_]{0,127}$/u.test(action.tool) ||
          !['confirmed', 'reported'].includes(action.certainty) || !action.confirmation.trim() || action.confirmation.length > 1500) {
        throw new TypeError('Invalid PI action receipt');
      }
      await pool.request()
        .input('id', sql.UniqueIdentifier, action.id)
        .input('owner', sql.UniqueIdentifier, ownerId)
        .input('run', sql.Char(36), action.runId)
        .input('tool', sql.VarChar(128), action.tool)
        .input('certainty', sql.VarChar(12), action.certainty)
        .input('confirmation', sql.NVarChar(1500), action.confirmation)
        .query(`IF NOT EXISTS (SELECT 1 FROM dbo.pi_action_receipts WITH (UPDLOCK, HOLDLOCK) WHERE id = @id)
          INSERT dbo.pi_action_receipts (id, owner_object_id, run_id, tool, certainty, confirmation)
          VALUES (@id, @owner, @run, @tool, @certainty, @confirmation);`);
    },
    async ready(ownerInput, runId) {
      if (ownerInput.toLowerCase() !== ownerId || !validRunId(runId)) throw new TypeError('Invalid PI action receipt run');
      await pool.request().input('owner', sql.UniqueIdentifier, ownerId).input('run', sql.Char(36), runId)
        .query(`UPDATE dbo.pi_action_receipts SET ready_at = COALESCE(ready_at, SYSUTCDATETIME()),
          updated_at = SYSUTCDATETIME() WHERE owner_object_id = @owner AND run_id = @run AND message_id IS NULL;`);
    },
    async touch(ownerInput, runId) {
      if (ownerInput.toLowerCase() !== ownerId || !validRunId(runId)) throw new TypeError('Invalid PI action receipt run');
      await pool.request().input('owner', sql.UniqueIdentifier, ownerId).input('run', sql.Char(36), runId)
        .query(`UPDATE dbo.pi_action_receipts SET updated_at = SYSUTCDATETIME()
          WHERE owner_object_id = @owner AND run_id = @run AND message_id IS NULL AND ready_at IS NULL;`);
    },
    async covered(ownerInput, runId, actionIds, messageId) {
      if (ownerInput.toLowerCase() !== ownerId || !validRunId(runId) || !/^[1-9]\d{0,18}$/u.test(messageId) ||
          BigInt(messageId) > 9_223_372_036_854_775_807n || actionIds.length > 100 || actionIds.some(id => !validUuid(id))) {
        throw new TypeError('Invalid PI action receipt coverage');
      }
      if (!actionIds.length) return;
      await pool.request().input('owner', sql.UniqueIdentifier, ownerId).input('run', sql.Char(36), runId)
        .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(actionIds)).input('message', sql.BigInt, BigInt(messageId))
        .query(`UPDATE receipt SET message_id = @message, lease_owner = NULL, lease_until = NULL,
          updated_at = SYSUTCDATETIME()
          FROM dbo.pi_action_receipts AS receipt
          INNER JOIN OPENJSON(@ids) AS selected ON receipt.id = TRY_CONVERT(uniqueidentifier, selected.value)
          WHERE receipt.owner_object_id = @owner AND receipt.run_id = @run AND receipt.message_id IS NULL;`);
    },
    async claimReady(ownerInput, now, claimToken, leaseUntil) {
      if (ownerInput.toLowerCase() !== ownerId || !validUuid(claimToken)) throw new TypeError('Invalid PI action receipt claim');
      const transaction = new sql.Transaction(pool);
      await transaction.begin(sql.ISOLATION_LEVEL.READ_COMMITTED);
      try {
        const request = new sql.Request(transaction)
          .input('owner', sql.UniqueIdentifier, ownerId)
          .input('now', sql.DateTime2, now)
          .input('claim', sql.UniqueIdentifier, claimToken)
          .input('lease', sql.DateTime2, leaseUntil);
        const result = await request.query<{ run_id: string } & ActionRow>(`DECLARE @run char(36);
          DECLARE @lockResult int;
          DECLARE @resource nvarchar(255) = CONCAT(N'jarvis.pi.action-receipts:', LOWER(CONVERT(nvarchar(36), @owner)));
          EXEC @lockResult = sys.sp_getapplock @Resource = @resource, @LockMode = 'Exclusive',
            @LockOwner = 'Transaction', @LockTimeout = 10000;
          IF @lockResult < 0 THROW 51001, 'Could not acquire PI action receipt lock', 1;
          SELECT TOP (1) @run = run_id FROM dbo.pi_action_receipts WITH (UPDLOCK, READPAST, ROWLOCK)
          WHERE owner_object_id = @owner AND message_id IS NULL
            AND (ready_at IS NOT NULL OR updated_at <= DATEADD(minute, -6, @now))
            AND (lease_until IS NULL OR lease_until <= @now)
          ORDER BY COALESCE(ready_at, updated_at), created_at;
          IF @run IS NOT NULL
          BEGIN
            UPDATE dbo.pi_action_receipts SET lease_owner = @claim, lease_until = @lease
            WHERE owner_object_id = @owner AND run_id = @run AND message_id IS NULL
              AND (lease_until IS NULL OR lease_until <= @now);
            SELECT CONVERT(varchar(36), id) AS id, run_id, tool, certainty, confirmation
            FROM dbo.pi_action_receipts WHERE owner_object_id = @owner AND run_id = @run
              AND message_id IS NULL AND lease_owner = @claim ORDER BY created_at, id;
          END`);
        const rows = result.recordset ?? [];
        await transaction.commit();
        if (!rows.length) return null;
        return { runId: rows[0]!.run_id.trim(), claimToken,
          actions: rows.map(row => ({ id: row.id, runId: row.run_id.trim(), tool: row.tool,
            certainty: row.certainty, confirmation: row.confirmation })) };
      } catch (error) {
        await transaction.rollback().catch(() => undefined);
        throw error;
      }
    },
    async delivered(ownerInput, runId, claimToken, messageId) {
      if (ownerInput.toLowerCase() !== ownerId || !validRunId(runId) || !validUuid(claimToken) ||
          !/^[1-9]\d{0,18}$/u.test(messageId) || BigInt(messageId) > 9_223_372_036_854_775_807n) {
        throw new TypeError('Invalid PI action receipt delivery');
      }
      await pool.request().input('owner', sql.UniqueIdentifier, ownerId).input('run', sql.Char(36), runId)
        .input('claim', sql.UniqueIdentifier, claimToken).input('message', sql.BigInt, BigInt(messageId))
        .query(`UPDATE dbo.pi_action_receipts SET message_id = @message, lease_owner = NULL, lease_until = NULL,
          updated_at = SYSUTCDATETIME() WHERE owner_object_id = @owner AND run_id = @run
            AND message_id IS NULL AND lease_owner = @claim;`);
    },
    async release(ownerInput, runId, claimToken) {
      if (ownerInput.toLowerCase() !== ownerId || !validRunId(runId) || !validUuid(claimToken)) return;
      await pool.request().input('owner', sql.UniqueIdentifier, ownerId).input('run', sql.Char(36), runId)
        .input('claim', sql.UniqueIdentifier, claimToken)
        .query(`UPDATE dbo.pi_action_receipts SET lease_owner = NULL, lease_until = NULL,
          updated_at = SYSUTCDATETIME() WHERE owner_object_id = @owner AND run_id = @run
            AND message_id IS NULL AND lease_owner = @claim;`);
    },
  };
}
