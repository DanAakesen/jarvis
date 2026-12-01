import sql from 'mssql';
import type { SystemStatusEntry } from '@jarvis/contracts';
import type { StatusEvidenceStore, RuntimeService } from '../system-status.js';
import { databaseReadRequest } from './wake-retry.js';

interface EvidenceRow {
  service: RuntimeService;
  status: 'ok' | 'degraded' | 'down';
  checked_at: Date;
  details: string;
}

async function boundedQuery<T>(request: sql.Request, statement: string) {
  const timer = setTimeout(() => request.cancel(), 2_000);
  timer.unref();
  try { return await request.query<T>(statement); }
  finally { clearTimeout(timer); }
}

export function createStatusEvidenceStore(pool: sql.ConnectionPool): StatusEvidenceStore {
  return {
    async read() {
      const result = await boundedQuery<EvidenceRow>(databaseReadRequest(pool),
        'SELECT service, status, checked_at, details FROM dbo.service_status_evidence;');
      return result.recordset.map(row => ({
        id: row.service, status: row.status, checkedAt: row.checked_at.toISOString(),
        details: JSON.parse(row.details) as NonNullable<SystemStatusEntry['details']>,
      }));
    },
    async write(entry) {
      await boundedQuery(pool.request()
        .input('service', sql.VarChar(24), entry.id)
        .input('status', sql.VarChar(8), entry.status)
        .input('checked', sql.DateTime2(3), new Date(entry.checkedAt))
        .input('details', sql.NVarChar(2000), JSON.stringify(entry.details ?? {})), `
        MERGE dbo.service_status_evidence WITH (HOLDLOCK) AS target
        USING (SELECT @service AS service) AS source ON target.service = source.service
        WHEN MATCHED AND @checked >= target.checked_at THEN
          UPDATE SET status = @status, checked_at = @checked, details = @details
        WHEN NOT MATCHED THEN INSERT (service, status, checked_at, details)
          VALUES (@service, @status, @checked, @details);`);
    },
  };
}
