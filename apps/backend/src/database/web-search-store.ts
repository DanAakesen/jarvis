import sql from 'mssql';
import type { WebSearchUsageStore } from '../core/web-search.js';

export function createWebSearchStore(pool: sql.ConnectionPool): WebSearchUsageStore {
  return {
    async creditsUsedSince(since) {
      const result = await pool.request()
        .input('since', sql.DateTime2(7), since)
        .query<{ credits: number }>('SELECT COALESCE(SUM(credits), 0) AS credits FROM dbo.web_search_calls WHERE at >= @since;');
      return Number(result.recordset[0]?.credits ?? 0);
    },
    async record(call) {
      await pool.request()
        .input('outcome', sql.VarChar(16), call.outcome)
        .input('credits', sql.Int, call.credits)
        .input('results', sql.Int, call.results)
        .input('durationMs', sql.Int, Math.max(0, Math.round(call.durationMs)))
        .query(`INSERT INTO dbo.web_search_calls (outcome, credits, results, duration_ms)
          VALUES (@outcome, @credits, @results, @durationMs);`);
    },
  };
}
