import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';
import { applyLiveObservation, summarizeLiveUsage, type LiveCallObservation, type LiveCallRow } from '../core/live-usage.js';
import type { LiveUsage } from '@jarvis/contracts';

interface LiveCallRecord {
  providerSessionId: string;
  jarvisSessionId: string;
  epoch: number | null;
  startedAt: Date;
  endedAt: Date | null;
  elapsedSeconds: number | null;
  providerSeconds: number | null;
  providerSecondsFinal: boolean;
  closure: 'confirmed' | 'unconfirmed';
}

const columns = `provider_session_id AS providerSessionId, jarvis_session_id AS jarvisSessionId, epoch, started_at AS startedAt,
  ended_at AS endedAt, elapsed_seconds AS elapsedSeconds, provider_seconds AS providerSeconds,
  provider_seconds_final AS providerSecondsFinal, closure`;

const rowOf = (record: LiveCallRecord): LiveCallRow => ({
  ...record,
  elapsedSeconds: record.elapsedSeconds === null ? null : Number(record.elapsedSeconds),
  providerSeconds: record.providerSeconds === null ? null : Number(record.providerSeconds),
});

export function createLiveUsageStore(pool: sql.ConnectionPool) {
  return {
    /** Folds one observation into the provider session's row under a serializable lock, so concurrent or replayed writes converge. */
    async recordLiveCall(observation: LiveCallObservation): Promise<void> {
      const transaction = new sql.Transaction(pool);
      try {
        await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
        const key = (request: sql.Request) => request.input('provider', sql.NVarChar(128), observation.providerSessionId);
        const { recordset } = await key(transaction.request())
          .query<LiveCallRecord>(`SELECT ${columns} FROM dbo.live_voice_calls WITH (UPDLOCK, HOLDLOCK)
            WHERE provider_session_id = @provider;`);
        const previous = recordset[0] ? rowOf(recordset[0]) : undefined;
        const next = applyLiveObservation(previous, observation);
        await key(transaction.request())
          .input('session', sql.NVarChar(64), next.jarvisSessionId)
          .input('epoch', sql.Int, next.epoch)
          .input('startedAt', sql.DateTime2, next.startedAt)
          .input('endedAt', sql.DateTime2, next.endedAt)
          .input('elapsed', sql.Decimal(12, 3), next.elapsedSeconds)
          .input('provider_seconds', sql.Decimal(12, 3), next.providerSeconds)
          .input('final', sql.Bit, next.providerSecondsFinal)
          .input('closure', sql.VarChar(12), next.closure)
          .input('at', sql.DateTime2, observation.at)
          .query(previous
            ? `UPDATE dbo.live_voice_calls SET jarvis_session_id = @session, epoch = @epoch, started_at = @startedAt,
                ended_at = @endedAt, elapsed_seconds = @elapsed, provider_seconds = @provider_seconds,
                provider_seconds_final = @final, closure = @closure, updated_at = @at
              WHERE provider_session_id = @provider;`
            : `INSERT INTO dbo.live_voice_calls (provider_session_id, jarvis_session_id, epoch, started_at, ended_at,
                elapsed_seconds, provider_seconds, provider_seconds_final, closure, updated_at)
              VALUES (@provider, @session, @epoch, @startedAt, @endedAt, @elapsed, @provider_seconds, @final, @closure, @at);`);
        await transaction.commit();
      } catch {
        try { await transaction.rollback(); } catch { /* Preserve the stable persistence error. */ }
        throw new Error('Live usage could not be recorded');
      }
    },
    /** The calls that started in [from, to), newest first, summarized for the Usage report. */
    async liveUsage(from: Date | null, to: Date): Promise<LiveUsage | undefined> {
      const { recordset } = await databaseReadRequest(pool)
        .input('from', sql.DateTime2, from)
        .input('to', sql.DateTime2, to)
        .query<LiveCallRecord>(`SELECT TOP (10000) ${columns} FROM dbo.live_voice_calls
          WHERE started_at < @to AND (@from IS NULL OR started_at >= @from)
          ORDER BY started_at DESC, provider_session_id DESC;`);
      return summarizeLiveUsage(recordset.map(rowOf));
    },
  };
}
