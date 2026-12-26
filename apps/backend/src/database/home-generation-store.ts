import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';
import {
  idleRun, nilRevision, type HomeBackend, type HomeLedger, type HomeOutcome, type HomeRun, type HomeSettings, type HomeSpend, type HomeTx,
} from '../home/generation.js';
import { effectiveProactiveBudget } from '../proactive/budget.js';
import { defaultProactiveSettings } from '../proactive/store.js';

type RunRow = {
  run_id: string | null; run_trigger: HomeRun['trigger']; lease_until: Date | null; reserved_dkk: number; month_key: string | null;
  attempted_at: Date | null; outcome: HomeOutcome | null; outcome_at: Date | null; failures: number; retry_at: Date | null;
  failed_basis: string | null; day_key: string | null; runs_today: number;
};
const runColumns = `run_id, run_trigger, lease_until, reserved_dkk, month_key, attempted_at, outcome, outcome_at, failures,
  retry_at, failed_basis, day_key, runs_today`;
const ms = (value: Date | null) => value === null ? null : value.getTime();
const date = (value: number | null) => value === null ? null : new Date(value);
const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function runFromRow(row: RunRow | undefined): HomeRun {
  if (!row) return idleRun;
  return {
    runId: row.run_id?.toLowerCase() ?? null, trigger: row.run_trigger, leaseUntil: ms(row.lease_until),
    reservedDkk: Number(row.reserved_dkk), monthKey: row.month_key, attemptedAt: ms(row.attempted_at), outcome: row.outcome,
    outcomeAt: ms(row.outcome_at), failures: row.failures, retryAt: ms(row.retry_at), failedBasis: row.failed_basis?.trim() ?? null,
    dayKey: row.day_key, runsToday: row.runs_today,
  };
}

const settingsQuery = 'SELECT revision, monthly_ceiling_dkk FROM dbo.home_briefing_settings WHERE owner_object_id = @owner;';
const settingsFromRow = (row: { revision: string; monthly_ceiling_dkk: number | null } | undefined): HomeSettings => row
  ? { revision: row.revision.toLowerCase(), monthlyCeilingDkk: row.monthly_ceiling_dkk === null ? null : Number(row.monthly_ceiling_dkk) }
  : { revision: nilRevision, monthlyCeilingDkk: null };

/**
 * The month's figures. Inside the transaction the tables are read under the same hints wake admission uses, so a wake
 * and a Home run cannot both pass the cap on stale totals. The statements run in the order PI wake admission locks
 * the same tables (settings, batches, spend), because two owners' range locks on neighbouring keys can otherwise
 * deadlock against each other. Keep this order in step with `reserveBatch`.
 */
const ledgerQuery = (locked: boolean) => {
  const hint = locked ? ' WITH (UPDLOCK, HOLDLOCK)' : '';
  return `SELECT paused, monthly_budget_dkk FROM dbo.proactive_settings${hint} WHERE owner_object_id = @owner;
  SELECT ISNULL(SUM(COALESCE(b.actual_dkk, s.cap_charge_dkk, s.estimated_dkk)), 0) AS shared
    FROM dbo.proactive_spend s${hint}
    LEFT JOIN dbo.proactive_event_batches b${hint} ON b.owner_object_id = s.owner_object_id AND b.id = s.run_id
    WHERE s.owner_object_id = @owner AND s.month_key = @month;
  SELECT ISNULL(SUM(reserved_dkk), 0) AS other FROM dbo.proactive_event_batches${hint}
    WHERE owner_object_id = @owner AND month_key = @month AND actual_dkk IS NULL;
  SELECT ISNULL(SUM(estimated_dkk), 0) AS home,
      ISNULL(SUM(CASE WHEN input_tokens = 0 AND output_tokens = 0 THEN estimated_dkk ELSE 0 END), 0) AS held
    FROM dbo.proactive_spend${hint}
    WHERE owner_object_id = @owner AND month_key = @month AND kind = 'home';`;
};
async function readLedger(request: sql.Request, owner: string, month: string, locked: boolean): Promise<HomeLedger> {
  const result = await request.input('owner', sql.UniqueIdentifier, owner).input('month', sql.Char(7), month)
    .query(ledgerQuery(locked));
  const sets = result.recordsets as unknown as Record<string, number | boolean>[][];
  const policy = sets[0]?.[0] as { paused: boolean; monthly_budget_dkk: number } | undefined;
  const defaults = defaultProactiveSettings();
  return {
    budgetLimitDkk: effectiveProactiveBudget(policy?.monthly_budget_dkk ?? defaults.monthlyBudgetDkk),
    paused: policy?.paused ?? defaults.paused,
    sharedSpentDkk: Number(sets[1]?.[0]?.shared ?? 0), homeSpentDkk: Number(sets[3]?.[0]?.home ?? 0),
    homeHeldDkk: Number(sets[3]?.[0]?.held ?? 0),
    otherReservedDkk: Number(sets[2]?.[0]?.other ?? 0),
  };
}

/** Home's run row and settings, with admission under the owner's background applock, the lock PI wakes reserve under. */
export function createSqlHomeBackend(pool: sql.ConnectionPool, ownerObjectId: string): HomeBackend {
  const owner = ownerObjectId.toLowerCase();
  const read = (request: sql.Request) => request.input('owner', sql.UniqueIdentifier, owner);
  return {
    async transact(work, signal) {
      signal.throwIfAborted();
      const transaction = new sql.Transaction(pool);
      const cancel = () => { try { transaction.rollback().catch(() => undefined); } catch { /* already finished */ } };
      try {
        await transaction.begin();
        signal.addEventListener('abort', cancel, { once: true });
        const request = () => new sql.Request(transaction).input('owner', sql.UniqueIdentifier, owner);
        await request().query(`DECLARE @lockResult int;
          DECLARE @resource nvarchar(255) = CONCAT(N'jarvis.pi.background:', LOWER(CONVERT(nvarchar(36), @owner)));
          EXEC @lockResult = sys.sp_getapplock @Resource = @resource, @LockMode = 'Exclusive',
            @LockOwner = 'Transaction', @LockTimeout = 10000;
          IF @lockResult < 0 THROW 51001, 'Could not acquire PI background slot lock', 1;`);
        const tx: HomeTx = {
          // No lock hints on the run row: every writer of it holds this owner's applock, and a range lock on a row that
          // does not exist yet would reach into other owners' keys and deadlock against their wake admission.
          async run() {
            const { recordset } = await request().query<RunRow>(
              `SELECT ${runColumns} FROM dbo.home_briefing_generation WHERE owner_object_id = @owner;`);
            return runFromRow(recordset[0]);
          },
          async saveRun(run) {
            await request()
              .input('runId', sql.UniqueIdentifier, run.runId)
              .input('trigger', sql.VarChar(16), run.trigger)
              .input('lease', sql.DateTime2, date(run.leaseUntil))
              .input('reserved', sql.Decimal(9, 4), run.reservedDkk)
              .input('month', sql.Char(7), run.monthKey)
              .input('attempted', sql.DateTime2, date(run.attemptedAt))
              .input('outcome', sql.VarChar(16), run.outcome)
              .input('outcomeAt', sql.DateTime2, date(run.outcomeAt))
              .input('failures', sql.Int, run.failures)
              .input('retry', sql.DateTime2, date(run.retryAt))
              .input('basis', sql.Char(64), run.failedBasis)
              .input('day', sql.Char(10), run.dayKey)
              .input('runs', sql.Int, run.runsToday)
              .query(`UPDATE dbo.home_briefing_generation SET run_id = @runId, run_trigger = @trigger, lease_until = @lease,
                  reserved_dkk = @reserved, month_key = @month, attempted_at = @attempted, outcome = @outcome,
                  outcome_at = @outcomeAt, failures = @failures, retry_at = @retry, failed_basis = @basis, day_key = @day,
                  runs_today = @runs
                WHERE owner_object_id = @owner;
                IF @@ROWCOUNT = 0
                  INSERT dbo.home_briefing_generation (owner_object_id, run_id, run_trigger, lease_until, reserved_dkk, month_key,
                    attempted_at, outcome, outcome_at, failures, retry_at, failed_basis, day_key, runs_today)
                  VALUES (@owner, @runId, @trigger, @lease, @reserved, @month, @attempted, @outcome, @outcomeAt, @failures,
                    @retry, @basis, @day, @runs);`);
          },
          async settings() {
            const { recordset } = await request().query<{ revision: string; monthly_ceiling_dkk: number | null }>(
              settingsQuery.replace('dbo.home_briefing_settings', 'dbo.home_briefing_settings WITH (UPDLOCK, HOLDLOCK)'));
            return settingsFromRow(recordset[0]);
          },
          ledger: month => readLedger(new sql.Request(transaction), owner, month, true),
          async recordSpend(spend: HomeSpend) {
            await request()
              .input('id', sql.UniqueIdentifier, spend.runId)
              .input('month', sql.Char(7), spend.month)
              .input('inputTokens', sql.Int, spend.inputTokens)
              .input('outputTokens', sql.Int, spend.outputTokens)
              .input('estimated', sql.Decimal(9, 4), spend.estimatedDkk)
              .input('createdAt', sql.DateTime2, spend.createdAt)
              // One row per run: a replayed settle or a reclaim after settle never charges twice.
              .query(`IF NOT EXISTS (
                  SELECT 1 FROM dbo.proactive_spend WITH (UPDLOCK, HOLDLOCK) WHERE owner_object_id = @owner AND run_id = @id
                )
                INSERT dbo.proactive_spend (id, owner_object_id, run_id, month_key, input_tokens, output_tokens, estimated_dkk, created_at, kind)
                  VALUES (NEWID(), @owner, @id, @month, @inputTokens, @outputTokens, @estimated, @createdAt, 'home');`);
          },
        };
        const result = await work(tx);
        signal.throwIfAborted();
        await transaction.commit();
        return result;
      } catch (error) {
        try { await transaction.rollback(); } catch { /* Preserve the original failure. */ }
        throw error;
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
    async peek(month, signal) {
      signal.throwIfAborted();
      const [run, settings, ledger] = await Promise.all([
        read(databaseReadRequest(pool)).query<RunRow>(
          `SELECT ${runColumns} FROM dbo.home_briefing_generation WHERE owner_object_id = @owner;`),
        read(databaseReadRequest(pool)).query<{ revision: string; monthly_ceiling_dkk: number | null }>(settingsQuery),
        readLedger(databaseReadRequest(pool), owner, month, false),
      ]);
      return { run: runFromRow(run.recordset[0]), settings: settingsFromRow(settings.recordset[0]), ledger };
    },
    async patchSettings(expectedRevision, monthlyCeilingDkk, signal) {
      signal.throwIfAborted();
      if (!guid.test(expectedRevision)) return 'conflict';
      const request = read(pool.request())
        .input('expected', sql.UniqueIdentifier, expectedRevision)
        .input('ceiling', sql.Decimal(9, 4), monthlyCeilingDkk)
        .input('now', sql.DateTime2, new Date());
      const { recordset } = await request.query<{ revision: string; monthly_ceiling_dkk: number | null }>(
        expectedRevision.toLowerCase() === nilRevision
          ? `INSERT dbo.home_briefing_settings (owner_object_id, revision, monthly_ceiling_dkk, updated_at)
              OUTPUT inserted.revision, inserted.monthly_ceiling_dkk
              SELECT @owner, NEWID(), @ceiling, @now
              WHERE NOT EXISTS (SELECT 1 FROM dbo.home_briefing_settings WITH (UPDLOCK, HOLDLOCK) WHERE owner_object_id = @owner);`
          : `UPDATE dbo.home_briefing_settings SET revision = NEWID(), monthly_ceiling_dkk = @ceiling, updated_at = @now
              OUTPUT inserted.revision, inserted.monthly_ceiling_dkk
              WHERE owner_object_id = @owner AND revision = @expected;`);
      return recordset[0] ? settingsFromRow(recordset[0]) : 'conflict';
    },
  };
}
