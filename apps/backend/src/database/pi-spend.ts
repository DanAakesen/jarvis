import sql from 'mssql';
import { spendCeiling } from '../core/usage-pricing.js';
import type { ProactiveSpendStore, StandaloneSpend } from '../proactive/store.js';

// Same lock and order as live batch admission, Home and settlement.
const lock = `DECLARE @result int, @slot nvarchar(255) = CONCAT(N'jarvis.pi.background:', LOWER(CONVERT(nvarchar(36), @owner)));
  EXEC @result = sys.sp_getapplock @Resource = @slot, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 10000;
  IF @result < 0 THROW 51001, 'Could not acquire PI background slot lock', 1;`;

async function locked(pool: sql.ConnectionPool, owner: string, runId: string, work: (request: sql.Request) => Promise<boolean>) {
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const result = await work(new sql.Request(tx).input('owner', sql.UniqueIdentifier, owner).input('run', sql.UniqueIdentifier, runId));
    await tx.commit();
    return result;
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}

export function standaloneSpend(pool: sql.ConnectionPool, owner: string) {
  const request = (id: string) => pool.request().input('owner', sql.UniqueIdentifier, owner).input('run', sql.UniqueIdentifier, id);
  async function releaseSpend(id: string) {
    await request(id).query('DELETE FROM dbo.pi_spend_pending WHERE owner_object_id = @owner AND run_id = @run AND estimated_dkk IS NULL;');
  }
  async function reserveSpend(input: StandaloneSpend) {
    if (!Number.isFinite(input.amount) || input.amount < 0 || !Number.isFinite(input.limit) || input.limit <= 0) return false;
    return locked(pool, owner, input.runId, async req => {
      const result = await req.input('month', sql.Char(7), input.month).input('kind', sql.VarChar(16), input.kind)
        .input('amount', sql.Decimal(12, 6), spendCeiling(input.amount)).input('limit', sql.Decimal(12, 6), input.limit)
        .input('at', sql.DateTime2, input.createdAt)
        .query<{ allowed: number }>(`${lock}
          DECLARE @spent decimal(19,6) = (
            -- SQL Server widens SUM to decimal(38,s). Narrow before adding, or it drops fractional digits.
            SELECT CAST(ISNULL(SUM(COALESCE(b.actual_dkk, s.cap_charge_dkk, s.estimated_dkk)), 0) AS decimal(19,6))
            FROM dbo.pi_budget_spend s LEFT JOIN dbo.proactive_event_batches b
              ON b.owner_object_id = s.owner_object_id AND b.id = s.run_id
            WHERE s.owner_object_id = @owner AND s.month_key = @month AND s.run_id <> @run
          ) + (SELECT CAST(ISNULL(SUM(reserved_dkk),0) AS decimal(19,6)) FROM dbo.proactive_event_batches
            WHERE owner_object_id = @owner AND month_key = @month AND actual_dkk IS NULL)
            + (SELECT CAST(ISNULL(SUM(reserved_dkk),0) AS decimal(19,6)) FROM dbo.home_briefing_generation
              WHERE owner_object_id = @owner AND month_key = @month);
          IF @spent + @amount > @limit OR EXISTS (
            SELECT 1 FROM dbo.pi_budget_spend WHERE owner_object_id = @owner AND run_id = @run
              AND (estimated_dkk IS NOT NULL OR month_key <> @month OR kind <> @kind))
            SELECT 0 AS allowed;
          ELSE BEGIN
            UPDATE dbo.pi_spend_pending SET cap_charge_dkk = @amount
              WHERE owner_object_id = @owner AND run_id = @run AND estimated_dkk IS NULL;
            IF @@ROWCOUNT = 0 INSERT dbo.pi_spend_pending(owner_object_id,run_id,month_key,kind,created_at,cap_charge_dkk)
              VALUES (@owner,@run,@month,@kind,@at,@amount);
            SELECT 1 AS allowed;
          END;`);
      return result.recordset[0]?.allowed === 1;
    });
  }

  // Posting and releasing the hold are inseparable. If the INSERT fails, the exact
  // charge still participates in admission and reporting, including after restart.
  async function post(id: string) {
    return locked(pool, owner, id, async req => {
      await req.query(`${lock}
        IF EXISTS (SELECT 1 FROM dbo.pi_spend_pending WHERE owner_object_id = @owner AND run_id = @run AND estimated_dkk IS NOT NULL)
        BEGIN
          INSERT dbo.proactive_spend (id, owner_object_id, run_id, month_key, kind, created_at, estimated_dkk, cap_charge_dkk,
            input_tokens, output_tokens, cached_tokens, cache_write_tokens, estimated_input)
          SELECT NEWID(), owner_object_id, run_id, month_key, kind, created_at, estimated_dkk,
            CASE WHEN cap_charge_dkk <> estimated_dkk THEN cap_charge_dkk END,
            input_tokens, output_tokens, cached_tokens, cache_write_tokens, estimated_input
          FROM dbo.pi_spend_pending WHERE owner_object_id = @owner AND run_id = @run;
          DELETE dbo.pi_spend_pending WHERE owner_object_id = @owner AND run_id = @run;
        END;`);
      return true;
    });
  }
  async function recoverSpend() {
    const { recordset } = await pool.request().input('owner', sql.UniqueIdentifier, owner)
      .query<{ id: string }>('SELECT run_id AS id FROM dbo.pi_spend_pending WHERE owner_object_id = @owner AND estimated_dkk IS NOT NULL;');
    for (const { id } of recordset) await post(id);
  }
  async function settle(input: Parameters<ProactiveSpendStore['record']>[0]) {
    const id = input.runId;
    const save = () => request(id).input('estimated', sql.Decimal(9, 4), input.estimatedDkk)
      .input('charge', sql.Decimal(12, 6), input.capAccountedDkk !== input.estimatedDkk ? input.capAccountedDkk ?? null : null)
      .input('inputs', sql.Int, input.inputTokens).input('outputs', sql.Int, input.outputTokens)
      .input('cached', sql.Int, input.cache?.cachedTokens ?? null).input('writes', sql.Int, input.cache?.cacheWriteTokens ?? null)
      .input('estimatedInput', sql.Bit, input.estimatedInput ?? (input.cache ? false : null))
      .query(`UPDATE dbo.pi_spend_pending SET estimated_dkk = @estimated, cap_charge_dkk = COALESCE(@charge, @estimated),
        input_tokens = @inputs, output_tokens = @outputs, cached_tokens = @cached, cache_write_tokens = @writes,
        estimated_input = @estimatedInput
        WHERE owner_object_id = @owner AND run_id = @run AND estimated_dkk IS NULL;`);
    const recorded = async () => (await request(id).query(`SELECT 1 FROM dbo.pi_budget_spend
      WHERE owner_object_id = @owner AND run_id = @run AND estimated_dkk IS NOT NULL;`)).recordset.length === 1;
    try {
      const result = await save().catch(save);
      if (!result.rowsAffected[0] && !await recorded()) return false;
    } catch (error) {
      // The update may have committed even if both responses were lost.
      if (!await recorded()) throw error;
    }
    try { await post(id); } catch (error) {
      if (!await recorded()) throw error;
    }
    return true;
  }
  async function rehearsalTotals(ids: readonly string[]) {
    const { recordset } = await pool.request().input('owner', sql.UniqueIdentifier, owner)
      .input('ids', sql.NVarChar(sql.MAX), JSON.stringify(ids))
      .query<{ costDkk: number; capAccountedDkk: number; heldDkk: number; holds: number }>(`
        SELECT ISNULL(SUM(estimated_dkk),0) AS costDkk,
          ISNULL(SUM(COALESCE(cap_charge_dkk,estimated_dkk)),0) AS capAccountedDkk,
          ISNULL(SUM(CASE WHEN estimated_dkk IS NULL THEN cap_charge_dkk END),0) AS heldDkk,
          COUNT(*) - COUNT(estimated_dkk) AS holds
        FROM dbo.pi_budget_spend WITH (HOLDLOCK)
        WHERE owner_object_id = @owner AND kind = 'rehearsal'
          AND run_id IN (SELECT CONVERT(uniqueidentifier, value) FROM OPENJSON(@ids));`);
    return recordset[0]!;
  }
  return { reserveSpend, releaseSpend, recoverSpend, settle, rehearsalTotals };
}
