import sql from 'mssql';
import { insertFactoryChatMessage } from './task-status-notification-store.js';
import { insertActivityAlert } from './alert-store.js';

export interface FailedCheckRun {
  readonly repository: string;
  readonly runId: number;
  readonly workflow: string;
  readonly pullRequestNumber: number;
  readonly taskId: string;
  readonly taskState: string;
  readonly failedRunCount: number;
  readonly logArtifact: string | null;
  readonly conclusion: 'failure' | 'cancelled';
  readonly attempt: number | null;
  readonly notified: boolean;
}

export type ChecksLoopEventType =
  | 'checks_retry_started'
  | 'checks_retry_failed'
  | 'checks_attempts_exhausted'
  | 'checks_cancelled'
  | 'steered';

export interface ChecksLoopStore {
  getFailedRun(repository: string, runId: number): Promise<FailedCheckRun | null>;
  listPendingFailedRuns(limit: number): Promise<FailedCheckRun[]>;
  hasEvent(taskId: string, runId: number, type: ChecksLoopEventType, attempt?: number): Promise<boolean>;
  notify(run: FailedCheckRun, message: string, alertTitle: string): Promise<void>;
  setLogArtifact(repository: string, runId: number, name: string): Promise<void>;
}

interface FailedCheckRunRow {
  repository: string;
  runId: string;
  workflow: string;
  pullRequestNumber: number;
  taskId: string;
  taskState: string;
  failedRunCount: number;
  logArtifact: string | null;
  conclusion: FailedCheckRun['conclusion'];
  attempt: number | null;
  notified: boolean;
}

const candidateQuery = `SELECT TOP (@limit)
    project.repo AS repository,
    CAST(run.github_run_id AS varchar(20)) AS runId,
    run.workflow,
    pullRequest.number AS pullRequestNumber,
    CAST(task.id AS varchar(19)) AS taskId,
    task.state AS taskState,
    CAST((
      SELECT COUNT(DISTINCT failedRun.id)
      FROM dbo.workflow_runs AS failedRun
      INNER JOIN dbo.pull_requests AS failedPullRequest
        ON failedPullRequest.id = failedRun.pull_request_id
      WHERE failedPullRequest.task_id = task.id
        AND failedPullRequest.state = N'open'
        AND failedRun.[trigger] = N'pull_request'
        AND failedRun.status = N'completed'
        AND failedRun.conclusion = N'failure'
    ) AS int) AS failedRunCount,
    run.log_artifact AS logArtifact, run.conclusion, run.run_attempt AS attempt,
    CAST(CASE WHEN run.notified_attempt = run.run_attempt THEN 1 ELSE 0 END AS bit) AS notified
  FROM dbo.workflow_runs AS run
  INNER JOIN dbo.projects AS project ON project.id = run.project_id
  INNER JOIN dbo.pull_requests AS pullRequest ON pullRequest.id = run.pull_request_id
  INNER JOIN dbo.tasks AS task ON task.id = pullRequest.task_id
  WHERE project.active = 1 AND run.[trigger] = N'pull_request'
    AND run.status = N'completed'
    AND (run.conclusion = N'failure' OR (run.conclusion = N'cancelled' AND run.run_attempt IS NOT NULL))
    AND pullRequest.state = N'open' AND pullRequest.head_sha = run.head_sha
    AND task.state <> N'Cancelled'
    AND (@runId IS NULL OR run.github_run_id = @runId)
    AND (@repository IS NULL OR project.repo = @repository)
    AND (@pendingOnly = 0 OR (run.run_attempt IS NOT NULL AND
      ISNULL(run.notified_attempt, 0) < run.run_attempt) OR (run.conclusion = N'failure' AND
      run.log_artifact IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM dbo.task_events AS failedEvent
        WHERE failedEvent.task_id = task.id
          AND (failedEvent.type = N'checks_retry_failed' OR (
            failedEvent.type = N'checks_cancelled'
            AND TRY_CONVERT(int, JSON_VALUE(failedEvent.payload, '$.workflowAttempt')) = ISNULL(run.run_attempt, 1)
          ))
          AND JSON_VALUE(failedEvent.payload, '$.checkRunId') = CONVERT(nvarchar(20), run.github_run_id)
      )
    ))
  ORDER BY run.completed_at, run.id;`;

const validEventTypes = new Set<ChecksLoopEventType>([
  'checks_retry_started',
  'checks_retry_failed',
  'checks_attempts_exhausted',
  'checks_cancelled',
  'steered',
]);

function mapRun(row: FailedCheckRunRow): FailedCheckRun {
  const runId = Number(row.runId);
  if (!Number.isSafeInteger(runId) || runId <= 0 ||
    !Number.isSafeInteger(row.failedRunCount) || row.failedRunCount < 0) {
    throw new Error('Failed workflow run record is invalid');
  }
  return {
    repository: row.repository,
    runId,
    workflow: row.workflow,
    pullRequestNumber: row.pullRequestNumber,
    taskId: row.taskId,
    taskState: row.taskState,
    failedRunCount: row.failedRunCount,
    logArtifact: row.logArtifact,
    conclusion: row.conclusion,
    attempt: row.attempt,
    notified: row.notified,
  };
}

async function selectRuns(
  pool: sql.ConnectionPool,
  options: { limit: number; repository?: string; runId?: number; pendingOnly: boolean },
): Promise<FailedCheckRun[]> {
  if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 100) {
    throw new Error('Failed workflow run limit is invalid');
  }
  const request = pool.request()
    .input('limit', sql.Int, options.limit)
    .input('repository', sql.NVarChar(140), options.repository ?? null)
    .input('runId', sql.BigInt, options.runId ?? null)
    .input('pendingOnly', sql.Bit, options.pendingOnly);
  const result = await request.query<FailedCheckRunRow>(candidateQuery);
  return result.recordset.map(mapRun);
}

export function createChecksLoopStore(pool: sql.ConnectionPool, announce?: () => void, pushOwner?: string): ChecksLoopStore {
  return {
    async getFailedRun(repository, runId) {
      return (await selectRuns(pool, { limit: 1, repository, runId, pendingOnly: false }))[0] ?? null;
    },
    async listPendingFailedRuns(limit) {
      return selectRuns(pool, { limit, pendingOnly: true });
    },
    async hasEvent(taskId, runId, type, attempt) {
      if (!validEventTypes.has(type)) throw new Error('Checks loop event type is invalid');
      const marker = `JARVIS_CHECK_RUN_ID=${runId}`;
      const result = await pool.request()
        .input('taskId', sql.BigInt, BigInt(taskId))
        .input('runId', sql.NVarChar(20), String(runId))
        .input('eventType', sql.NVarChar(64), type)
        .input('marker', sql.NVarChar(64), marker)
        .input('attempt', sql.Int, attempt ?? null)
        .query<{ found: boolean }>(`SELECT CAST(CASE WHEN EXISTS (
          SELECT 1 FROM dbo.task_events
          WHERE task_id = @taskId AND type = @eventType
            AND (@attempt IS NULL OR TRY_CONVERT(int, JSON_VALUE(payload, '$.workflowAttempt')) = @attempt)
            AND ((@eventType = N'steered' AND CHARINDEX(@marker, CONVERT(nvarchar(max), payload)) > 0)
              OR (@eventType <> N'steered' AND JSON_VALUE(payload, '$.checkRunId') = @runId))
        ) THEN 1 ELSE 0 END AS bit) AS found;`);
      return result.recordset[0]?.found === true;
    },
    async notify(run, message, alertTitle) {
      if (run.attempt === null || run.notified) return;
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        const { recordset } = await new sql.Request(transaction)
          .input('repository', sql.NVarChar(140), run.repository)
          .input('runId', sql.BigInt, run.runId)
          .input('attempt', sql.Int, run.attempt)
          .input('taskId', sql.BigInt, BigInt(run.taskId))
          .query<{ sessionId: string | null }>(`UPDATE run SET notified_attempt = @attempt
            FROM dbo.workflow_runs AS run
            INNER JOIN dbo.projects AS project ON project.id = run.project_id
            INNER JOIN dbo.pull_requests AS pr ON pr.id = run.pull_request_id
            INNER JOIN dbo.tasks AS task ON task.id = pr.task_id
            WHERE project.active = 1 AND project.repo = @repository AND run.github_run_id = @runId
              AND task.id = @taskId AND task.state <> N'Cancelled'
              AND pr.state = N'open' AND pr.head_sha = run.head_sha
              AND run.status = N'completed' AND run.conclusion IN (N'failure', N'cancelled')
              AND run.run_attempt = @attempt AND ISNULL(run.notified_attempt, 0) < @attempt;
            IF @@ROWCOUNT = 0 RETURN;
            SELECT CONVERT(varchar(20), original.jarvis_session_id) AS sessionId
            FROM dbo.tasks AS task
            LEFT JOIN dbo.messages AS original ON original.id = task.origin_message_id
            WHERE task.id = @taskId;`);
        if (recordset?.[0]?.sessionId) {
          await insertFactoryChatMessage(transaction, { sessionId: recordset[0].sessionId, text: message, language: 'en' }, pushOwner);
        } else if (recordset?.length) {
          await insertActivityAlert(transaction, {
            type: 'factory_workflow_failure',
            dedupeKey: `factory-ci:${run.repository}:${run.runId}:${run.attempt}`,
            title: alertTitle,
            link: `task:${run.taskId}`,
          });
        }
        await transaction.commit();
        if (recordset?.length) {
          try { announce?.(); } catch { /* The notice is saved for the next refresh. */ }
        }
      } catch (error) {
        await transaction.rollback().catch(() => undefined);
        throw error;
      }
    },
    async setLogArtifact(repository, runId, name) {
      if (name.length === 0 || name.length > 1024) throw new Error('Check log artifact name is invalid');
      const result = await pool.request()
        .input('repository', sql.NVarChar(140), repository)
        .input('runId', sql.BigInt, runId)
        .input('name', sql.NVarChar(1024), name)
        .query(`UPDATE run SET log_artifact = @name
          FROM dbo.workflow_runs AS run
          INNER JOIN dbo.projects AS project ON project.id = run.project_id
          WHERE project.repo = @repository AND run.github_run_id = @runId
            AND (run.log_artifact IS NULL OR run.log_artifact = @name);`);
      if ((result.rowsAffected[0] ?? 0) !== 1) throw new Error('Check log reference could not be saved');
    },
  };
}
