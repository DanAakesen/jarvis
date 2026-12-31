import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import type { FactoryTestReason, FactoryTestVerdict } from '@jarvis/contracts';
import type { CurrentVerdict } from '../factory/overview.js';
import type { StoredTestVerdict, TestFeedback, TestVerdictStore } from '../factory/test-verdict-store.js';
import { databaseReadRequest } from './wake-retry.js';

interface Row {
  request_id: string; project_id: string; issue_number: number; revision: string; verdict: FactoryTestVerdict; reasons: string;
  note: string | null; build: string | null; fingerprint: string; asked_event: string | null;
  status: StoredTestVerdict['status']; attempts: number; created_at: Date;
}

const columns = `LOWER(CONVERT(char(36), request_id)) AS request_id, CONVERT(varchar(20), project_id) AS project_id, issue_number,
  revision, verdict, reasons, note, build, fingerprint, asked_event, status, attempts, created_at`;
const reasonsOf = (value: string) => JSON.parse(value) as FactoryTestReason[];
const stored = (row: Row): StoredTestVerdict => ({
  requestId: row.request_id, projectId: row.project_id, issue: row.issue_number, revision: row.revision, verdict: row.verdict,
  reasons: reasonsOf(row.reasons), note: row.note, build: row.build, fingerprint: row.fingerprint, asked: row.asked_event,
  status: row.status, attempts: row.attempts, createdAt: row.created_at.getTime(),
});

/** Runs `body` with no other claim, take-over or completion of a verdict under way, in one transaction. */
const alone = (body: string) => `
  SET XACT_ABORT ON;
  BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock = sys.sp_getapplock @Resource = N'jarvis.factory-test-verdict', @LockMode = 'Exclusive',
      @LockOwner = 'Transaction', @LockTimeout = 10000;
    IF @lock < 0 THROW 51002, 'Could not acquire the test verdict lock', 1;
    ${body}
    COMMIT TRANSACTION;
  END TRY
  BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
    THROW;
  END CATCH;`;

/** Another answer for the issue of the row `mine` that was saved no earlier and still stands. */
const newerAnswer = `EXISTS (SELECT 1 FROM dbo.factory_test_verdicts AS newer
  WHERE newer.project_id=mine.project_id AND newer.issue_number=mine.issue_number AND newer.request_id<>mine.request_id
    AND newer.status <> 'rejected' AND newer.created_at >= mine.created_at)`;

export function createTestVerdictStore(pool: sql.ConnectionPool): TestVerdictStore {
  const byRequest = (requestId: string, request = pool.request()) => request.input('request', sql.UniqueIdentifier, requestId);
  const byOwner = (requestId: string, owner: string) => byRequest(requestId).input('owner', sql.UniqueIdentifier, owner);
  const byProject = (projectId: string, request = databaseReadRequest(pool)) => request.input('project', sql.BigInt, projectId);
  return {
    async get(requestId) {
      const { recordset } = await byRequest(requestId, databaseReadRequest(pool))
        .query<Row>(`SELECT ${columns} FROM dbo.factory_test_verdicts WHERE request_id=@request;`);
      return recordset[0] ? stored(recordset[0]) : null;
    },
    async claim(record) {
      try {
        const { recordset } = await byRequest(record.requestId)
          .input('project', sql.BigInt, record.projectId)
          .input('issue', sql.Int, record.issue)
          .input('revision', sql.VarChar(64), record.revision)
          .input('verdict', sql.VarChar(8), record.verdict)
          .input('reasons', sql.NVarChar(200), JSON.stringify(record.reasons))
          .input('note', sql.NVarChar(2000), record.note)
          .input('build', sql.NVarChar(60), record.build)
          .input('fingerprint', sql.Char(64), record.fingerprint)
          .input('asked', sql.VarChar(80), record.asked)
          // Claims are rare; one at a time, so two devices answering at once get one winner instead of a deadlock.
          .query<{ outcome: 'claimed' | 'duplicate' | 'conflict' }>(alone(`
            IF EXISTS (SELECT 1 FROM dbo.factory_test_verdicts WHERE request_id=@request)
              SELECT 'duplicate' AS outcome;
            ELSE IF EXISTS (SELECT 1 FROM dbo.factory_test_verdicts
                WHERE project_id=@project AND issue_number=@issue AND revision=@revision AND status <> 'rejected')
              SELECT 'conflict' AS outcome;
            ELSE
            BEGIN
              INSERT dbo.factory_test_verdicts
                (request_id, project_id, issue_number, revision, verdict, reasons, note, build, fingerprint, asked_event)
                VALUES (@request, @project, @issue, @revision, @verdict, @reasons, @note, @build, @fingerprint, @asked);
              SELECT 'claimed' AS outcome;
            END;`));
        return recordset[0]!.outcome;
      } catch (error) {
        // Two devices answering the same revision at once: the index keeps only one.
        if ([2601, 2627].includes((error as { number?: number }).number ?? 0)) return 'conflict';
        throw error;
      }
    },
    async refuse(record) {
      const { recordset } = await byRequest(record.requestId)
        .input('project', sql.BigInt, record.projectId)
        .input('issue', sql.Int, record.issue)
        .input('revision', sql.VarChar(64), record.revision)
        .input('verdict', sql.VarChar(8), record.verdict)
        .input('fingerprint', sql.Char(64), record.fingerprint)
        .query<Row>(alone(`
          IF NOT EXISTS (SELECT 1 FROM dbo.factory_test_verdicts WHERE request_id=@request)
            INSERT dbo.factory_test_verdicts (request_id, project_id, issue_number, revision, verdict, reasons, fingerprint, status)
              VALUES (@request, @project, @issue, @revision, @verdict, N'[]', @fingerprint, 'rejected');
          SELECT ${columns} FROM dbo.factory_test_verdicts WHERE request_id=@request;`));
      return stored(recordset[0]!);
    },
    async lease(requestId, seconds) {
      const owner = randomUUID();
      const { recordset } = await byRequest(requestId)
        .input('owner', sql.UniqueIdentifier, owner)
        .input('seconds', sql.Int, seconds)
        .query<{ outcome: 'held' | 'busy' | 'superseded' }>(alone(`
          DECLARE @project bigint, @issue int, @now datetime2(3) = SYSUTCDATETIME();
          SELECT @project=project_id, @issue=issue_number FROM dbo.factory_test_verdicts
            WHERE request_id=@request AND status='pending' AND (lease_until IS NULL OR lease_until < @now);
          IF @project IS NULL
            SELECT 'busy' AS outcome;
          ELSE IF EXISTS (SELECT 1 FROM dbo.factory_test_verdicts AS mine WHERE mine.request_id=@request AND ${newerAnswer})
            SELECT 'superseded' AS outcome;
          ELSE IF EXISTS (SELECT 1 FROM dbo.factory_test_verdicts
              WHERE project_id=@project AND issue_number=@issue AND status='pending' AND lease_until >= @now)
            SELECT 'busy' AS outcome;
          ELSE
          BEGIN
            UPDATE dbo.factory_test_verdicts SET lease_owner=@owner, lease_until=DATEADD(second, @seconds, @now)
              WHERE request_id=@request;
            SELECT 'held' AS outcome;
          END;`));
      const outcome = recordset[0]!.outcome;
      return outcome === 'held' ? { owner } : outcome;
    },
    async renew(requestId, owner, seconds) {
      const { rowsAffected } = await byOwner(requestId, owner).input('seconds', sql.Int, seconds).query(`
        UPDATE mine SET lease_until=DATEADD(second, @seconds, SYSUTCDATETIME()) FROM dbo.factory_test_verdicts AS mine
          WHERE mine.request_id=@request AND mine.lease_owner=@owner AND mine.status='pending'
            AND mine.lease_until >= SYSUTCDATETIME() AND NOT ${newerAnswer};`);
      return rowsAffected[0] === 1;
    },
    async release(requestId, owner) {
      await byOwner(requestId, owner).query(`UPDATE dbo.factory_test_verdicts
        SET lease_until=NULL, lease_owner=NULL, attempts=attempts+1
        WHERE request_id=@request AND lease_owner=@owner AND status='pending';`);
    },
    async complete(requestId, owner) {
      // Alone, so a newer answer is either seen here or saved after this one is recorded.
      const { recordset } = await byOwner(requestId, owner).query<{ completed: number }>(alone(`
        UPDATE mine SET status='done', completed_at=SYSUTCDATETIME(), lease_until=NULL, lease_owner=NULL
          FROM dbo.factory_test_verdicts AS mine
          WHERE mine.request_id=@request AND mine.lease_owner=@owner AND mine.status='pending'
            AND mine.lease_until >= SYSUTCDATETIME() AND NOT ${newerAnswer};
        SELECT @@ROWCOUNT AS completed;`));
      return recordset[0]!.completed === 1;
    },
    async discard(requestId, owner) {
      const { rowsAffected } = await byOwner(requestId, owner).query(`DELETE FROM dbo.factory_test_verdicts
        WHERE request_id=@request AND status='pending' AND lease_owner=@owner AND lease_until >= SYSUTCDATETIME();`);
      return rowsAffected[0] === 1;
    },
    async reject(requestId, owner) {
      const { rowsAffected } = await byOwner(requestId, owner).query(`UPDATE dbo.factory_test_verdicts
        SET status='rejected', lease_until=NULL, lease_owner=NULL
        WHERE request_id=@request AND lease_owner=@owner AND status='pending' AND lease_until >= SYSUTCDATETIME();`);
      return rowsAffected[0] === 1;
    },
    async abandon(requestId) {
      const { rowsAffected } = await byRequest(requestId).query(`UPDATE dbo.factory_test_verdicts
        SET status='rejected', lease_until=NULL, lease_owner=NULL
        WHERE request_id=@request AND status='pending' AND (lease_until IS NULL OR lease_until < SYSUTCDATETIME());`);
      return rowsAffected[0] === 1;
    },
    async pending(limit) {
      const { recordset } = await databaseReadRequest(pool).input('limit', sql.Int, limit).query<Row>(`
        SELECT TOP (@limit) ${columns} FROM dbo.factory_test_verdicts
          WHERE status='pending' AND (lease_until IS NULL OR lease_until < SYSUTCDATETIME())
            AND created_at < DATEADD(second, -30, SYSUTCDATETIME())
          ORDER BY created_at;`);
      return recordset.map(stored);
    },
    async current(projectId) {
      const { recordset } = await byProject(projectId).query<{
        issue_number: number; verdict: FactoryTestVerdict; superseded_at: Date | null; completed_at: Date; rounds: number;
        revision: string;
      }>(`SELECT issue_number, verdict, superseded_at, completed_at, rounds, revision FROM (
          SELECT issue_number, verdict, superseded_at, completed_at, revision, COUNT(*) OVER (PARTITION BY issue_number) AS rounds,
            ROW_NUMBER() OVER (PARTITION BY issue_number ORDER BY completed_at DESC, created_at DESC) AS position
          FROM dbo.factory_test_verdicts WHERE project_id=@project AND status='done') AS latest
        WHERE position=1;`);
      return new Map(recordset.map((row): [number, CurrentVerdict] => [row.issue_number, {
        verdict: row.superseded_at ? null : row.verdict, rounds: row.rounds, completedAt: row.completed_at.getTime(),
        revision: row.revision,
      }]));
    },
    async supersede(projectId, issue) {
      await byProject(projectId, pool.request()).input('issue', sql.Int, issue)
        .query(`UPDATE dbo.factory_test_verdicts SET superseded_at=SYSUTCDATETIME()
          WHERE project_id=@project AND issue_number=@issue AND status='done' AND superseded_at IS NULL;`);
    },
    async feedback(projectId, issues) {
      if (issues.length === 0) return new Map();
      const { recordset } = await byProject(projectId).input('issues', sql.NVarChar(sql.MAX), JSON.stringify(issues)).query<{
        issue_number: number; verdict: FactoryTestVerdict; superseded_at: Date | null; reasons: string; note: string | null;
      }>(`SELECT issue_number, verdict, superseded_at, reasons, note FROM (
          SELECT issue_number, verdict, superseded_at, reasons, note,
            ROW_NUMBER() OVER (PARTITION BY issue_number ORDER BY completed_at DESC, created_at DESC) AS position
          FROM dbo.factory_test_verdicts WHERE project_id=@project AND status='done'
            AND issue_number IN (SELECT CONVERT(int, value) FROM OPENJSON(@issues))) AS latest
        WHERE position=1;`);
      return new Map(recordset.filter((row) => row.verdict === 'failed' && !row.superseded_at)
        .map((row): [number, TestFeedback] => [row.issue_number, {
          reasons: reasonsOf(row.reasons), ...(row.note ? { note: row.note } : {}),
        }]));
    },
  };
}
