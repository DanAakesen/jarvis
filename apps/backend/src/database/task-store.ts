import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';
import type {
  CreateTaskInput,
  RecordTaskEventInput,
  RunningTaskContext,
  TaskDetail,
  TaskEventHub,
  TaskEventMessage,
  TaskEventRecord,
  TaskListFilters,
  TaskModelConfig,
  TaskModelUpdateResult,
  ProactiveTaskSnapshot,
  ProactiveTaskStatus,
  TaskRecord,
  TaskRuntimeVersion,
  TaskStore,
  TaskTransitionResult,
  TaskUsageRecord,
} from '../factory/task-store.js';
import { canTransitionTask, type TaskState } from '../factory/task-lifecycle.js';
import {
  acquireTaskEventArchiveLock,
  type TaskEventArchive,
} from './task-event-archive.js';

interface TaskRow extends Omit<TaskRecord, 'createdAt' | 'startedAt' | 'finishedAt' | 'nextAttemptAt' | 'latestSessionEndedAt'> {
  createdAt: Date | string;
  startedAt: Date | string | null;
  finishedAt: Date | string | null;
  nextAttemptAt: Date | string | null;
  latestSessionEndedAt?: Date | string | null;
}

interface ProactiveTaskRow extends Omit<ProactiveTaskStatus, 'createdAt' | 'startedAt' | 'pullRequestOpenedAt'> {
  createdAt: Date | string;
  startedAt: Date | string | null;
  pullRequestOpenedAt: Date | string | null;
}

interface EventRow extends Omit<TaskEventRecord, 'at' | 'payload'> {
  at: Date | string;
  payload: string | null;
}

interface RunningContextRow {
  id: string;
  projectId: string;
  projectName: string;
  title: string;
  agent: TaskRecord['agent'];
  state: TaskRecord['state'];
  activity: string | null;
  startedAt: Date | string | null;
  eventId: string | null;
  eventType: string | null;
  eventSummary: string | null;
  eventSource: TaskEventRecord['source'] | null;
  eventAt: Date | string | null;
}

const runningContextTaskLimit = 20;
const runningContextEventLimit = 3;
const runningContextSummaryLimit = 400;

interface InsertedEventRow extends Omit<TaskEventRecord, 'at' | 'payload' | 'payloadTruncated'> {
  at: Date | string;
  payload: string | null;
}

interface UsageRow extends Omit<TaskUsageRecord, 'at'> {
  at: Date | string;
}

interface UsageTaskRow {
  projectId: string;
  agent: 'codex' | 'copilot';
}

const maxSqlBigInt = 9_223_372_036_854_775_807n;
const maxPayloadBytes = 1024 * 1024;
const maxPublishedPayloadBytes = 4096;

function taskActivity(table: string): string {
  return `CASE WHEN ${table}.state = N'Running' AND (
    SELECT TOP (1) turn.status FROM dbo.sandbox_turns AS turn
    INNER JOIN dbo.sandbox_sessions AS session ON session.id = turn.sandbox_session_id
    WHERE session.id = (SELECT TOP (1) latest.id FROM dbo.sandbox_sessions AS latest
      WHERE latest.task_id = ${table}.id ORDER BY latest.started_at DESC, latest.id DESC)
    ORDER BY turn.started_at DESC, turn.id DESC
  ) = N'completed' THEN N'Finishing delivery' ELSE ${table}.activity END`;
}

const taskColumns = `CAST(id AS varchar(19)) AS id, CAST(project_id AS varchar(19)) AS projectId,
  issue_number AS issueNumber, CAST(origin_message_id AS varchar(19)) AS originMessageId, title, request, source, agent,
  model_override AS modelOverride, reasoning_override AS reasoningOverride, state, ${taskActivity('dbo.tasks')} AS activity,
  priority, attempt_count AS attemptCount, next_attempt_at AS nextAttemptAt, branch,
  created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt,
  (SELECT TOP (1) session.end_reason FROM dbo.sandbox_sessions AS session
    WHERE session.task_id = dbo.tasks.id ORDER BY session.started_at DESC, session.id DESC) AS latestSessionEndReason,
  (SELECT TOP (1) session.ended_at FROM dbo.sandbox_sessions AS session
    WHERE session.task_id = dbo.tasks.id ORDER BY session.started_at DESC, session.id DESC) AS latestSessionEndedAt`;

const insertedTaskColumns = `CAST(inserted.id AS varchar(19)) AS id,
  CAST(inserted.project_id AS varchar(19)) AS projectId,
  inserted.issue_number AS issueNumber,
  CAST(inserted.origin_message_id AS varchar(19)) AS originMessageId, inserted.title, inserted.request,
  inserted.source, inserted.agent, inserted.model_override AS modelOverride,
  inserted.reasoning_override AS reasoningOverride, inserted.state, inserted.activity,
  inserted.priority, inserted.attempt_count AS attemptCount, inserted.next_attempt_at AS nextAttemptAt,
  inserted.branch, CAST(NULL AS nvarchar(16)) AS latestSessionEndReason,
  CAST(NULL AS datetime2(7)) AS latestSessionEndedAt,
  inserted.created_at AS createdAt, inserted.started_at AS startedAt,
  inserted.finished_at AS finishedAt`;
const sleepSwitchLock = 'jarvis.backend-sleep-switch';

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toTask(row: TaskRow): TaskRecord {
  const { latestSessionEndedAt, ...rest } = row;
  return {
    ...rest,
    createdAt: iso(row.createdAt) as string,
    startedAt: iso(row.startedAt),
    finishedAt: iso(row.finishedAt),
    nextAttemptAt: iso(row.nextAttemptAt),
    ...(latestSessionEndedAt !== undefined ? { latestSessionEndedAt: iso(latestSessionEndedAt) } : {}),
  };
}

function parsePayload(payload: string | null): unknown {
  if (payload === null) return null;
  try { return JSON.parse(payload) as unknown; }
  catch { return null; }
}

function serializePayload(payload: unknown): string | null {
  if (payload === undefined) return null;
  try {
    const serialized = JSON.stringify(payload);
    if (serialized === undefined || Buffer.byteLength(serialized) > maxPayloadBytes) {
      throw new Error();
    }
    return serialized;
  } catch {
    throw new Error('Invalid task event payload');
  }
}

function validateEvent(event: RecordTaskEventInput): string | null {
  if (typeof event.taskId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(event.taskId) ||
    event.taskId !== event.taskId.trim() || BigInt(event.taskId) > maxSqlBigInt ||
    typeof event.type !== 'string' || !/^[a-z][a-z_]{0,63}$/.test(event.type) ||
    event.type !== event.type.trim() ||
    !['runner', 'backend', 'github', 'dan'].includes(event.source) ||
    (event.summary !== undefined && event.summary !== null &&
      (typeof event.summary !== 'string' || event.summary.length > 2000))) {
    throw new Error('Invalid task event');
  }
  return serializePayload(event.payload);
}

function completedRunnerInvocation(event: RecordTaskEventInput): string | null {
  if (event.source !== 'runner' || (event.type !== 'completed' && event.type !== 'session_question') ||
    typeof event.payload !== 'object' || event.payload === null || Array.isArray(event.payload)) return null;
  const invocationId = (event.payload as { invocationId?: unknown }).invocationId;
  return typeof invocationId === 'string' && invocationId.length > 0 && invocationId.length <= 255
    ? invocationId
    : null;
}

function toTaskEvent(row: InsertedEventRow, taskId: string): TaskEventMessage {
  const payloadTruncated = row.payload !== null && Buffer.byteLength(row.payload) > maxPublishedPayloadBytes;
  return {
    ...row,
    taskId,
    payload: payloadTruncated ? null : parsePayload(row.payload),
    payloadTruncated,
    at: iso(row.at) as string,
  };
}

async function insertTaskEvent(
  transaction: sql.Transaction,
  event: RecordTaskEventInput,
  payload: string | null,
): Promise<TaskEventMessage> {
  const inserted = await new sql.Request(transaction)
    .input('taskId', sql.BigInt, BigInt(event.taskId))
    .input('type', sql.NVarChar(64), event.type)
    .input('summary', sql.NVarChar(2000), event.summary ?? null)
    .input('payload', sql.NVarChar(sql.MAX), payload)
    .input('source', sql.NVarChar(16), event.source)
    .query<InsertedEventRow>(`INSERT INTO dbo.task_events (task_id, type, summary, payload, source)
      OUTPUT CAST(inserted.id AS varchar(19)) AS id, inserted.type, inserted.summary, inserted.payload,
        inserted.source, inserted.at
      VALUES (@taskId, @type, @summary, @payload, @source);`);
  const row = inserted.recordset[0];
  if (!row) throw new Error('Task event insert returned no row');

  let title = (event.summary?.trim() || event.type).slice(0, 400);
  if (title.length === 400 && title.charCodeAt(399) >= 0xd800 && title.charCodeAt(399) <= 0xdbff) {
    title = title.slice(0, -1);
  }
  await new sql.Request(transaction)
    .input('kind', sql.NVarChar(64), event.type)
    .input('title', sql.NVarChar(400), title)
    .input('link', sql.NVarChar(100), `task:${event.taskId}`)
    .query(`INSERT INTO dbo.activity (area, kind, title, link)
      VALUES (N'factory', @kind, @title, @link);`);
  return toTaskEvent(row, event.taskId);
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function reportedMetrics(event: RecordTaskEventInput, payload: unknown): {
  sourceEventId: string;
  metrics: { metric: 'input_tokens' | 'output_tokens' | 'premium_requests'; quantity: number }[];
} | null {
  if (event.source !== 'runner') return null;
  const envelope = record(payload);
  const invocationId = envelope?.invocationId;
  const eventIndex = envelope?.eventIndex;
  if (typeof invocationId !== 'string' || invocationId.length === 0 || invocationId.length > 255 ||
    !Number.isSafeInteger(eventIndex) || (eventIndex as number) < 0) return null;
  const data = record(envelope?.data);
  const result = record(data?.result);
  const response = record(result?.response);
  const params = record(data?.params);
  const update = record(params?.update);
  const usage = record(response?.usage) ?? record(result?.usage) ?? record(params?.usage) ?? record(update?.usage);
  if (!usage) return null;

  const metrics: { metric: 'input_tokens' | 'output_tokens' | 'premium_requests'; quantity: number }[] = [];
  for (const [metric, keys] of [
    ['input_tokens', ['input_tokens', 'inputTokens']],
    ['output_tokens', ['output_tokens', 'outputTokens']],
    ['premium_requests', ['premium_requests', 'premiumRequests']],
  ] as const) {
    const quantity = keys.map((key) => usage[key]).find(Number.isSafeInteger);
    if (typeof quantity === 'number' && quantity >= 0) metrics.push({ metric, quantity });
  }
  return { sourceEventId: `${invocationId}:${eventIndex}`, metrics };
}

async function insertUsage(
  transaction: sql.Transaction,
  taskId: string,
  projectId: string,
  source: TaskUsageRecord['source'],
  metric: TaskUsageRecord['metric'],
  quantity: number,
  sourceEventId: string,
): Promise<void> {
  await new sql.Request(transaction)
    .input('taskId', sql.BigInt, BigInt(taskId))
    .input('projectId', sql.BigInt, BigInt(projectId))
    .input('source', sql.NVarChar(16), source)
    .input('metric', sql.NVarChar(32), metric)
    .input('quantity', sql.Decimal(19, 6), quantity)
    .input('sourceEventId', sql.NVarChar(300), sourceEventId)
    .query(`IF NOT EXISTS (SELECT 1 FROM dbo.usage WITH (UPDLOCK, HOLDLOCK)
        WHERE task_id = @taskId AND source = @source AND metric = @metric AND source_event_id = @sourceEventId)
      INSERT dbo.usage (task_id, project_id, source, metric, quantity, source_event_id)
      VALUES (@taskId, @projectId, @source, @metric, @quantity, @sourceEventId);`);
}

async function recordRunnerUsage(
  transaction: sql.Transaction,
  event: RecordTaskEventInput,
  payload: unknown,
): Promise<void> {
  if (event.source !== 'runner') return;
  const envelope = record(payload);
  const invocationId = envelope?.invocationId;
  const eventIndex = envelope?.eventIndex;
  if (typeof invocationId !== 'string' || invocationId.length === 0 || invocationId.length > 255 ||
    !Number.isSafeInteger(eventIndex) || (eventIndex as number) < 0) return;
  const data = record(envelope?.data);
  if (!data) return;
  const isAgentTurn = event.type === 'agent_turn';
  const reported = reportedMetrics(event, payload);
  if (!isAgentTurn && (!reported || reported.metrics.length === 0)) return;
  const taskResult = await new sql.Request(transaction)
    .input('taskId', sql.BigInt, BigInt(event.taskId))
    .query<UsageTaskRow>(`SELECT CAST(project_id AS varchar(19)) AS projectId, agent
      FROM dbo.tasks WHERE id = @taskId;`);
  const task = taskResult.recordset[0];
  if (!task) return;
  if (isAgentTurn && data.agent === task.agent) {
    await insertUsage(
      transaction, event.taskId, task.projectId, task.agent, 'turns', 1, `${invocationId}:turn`,
    );
  }
  if (!reported) return;
  for (const { metric, quantity } of reported.metrics) {
    await insertUsage(
      transaction, event.taskId, task.projectId, task.agent, metric, quantity, reported.sourceEventId,
    );
  }
}

async function taskUsage(executor: sql.ConnectionPool | sql.Transaction, taskId: string): Promise<TaskUsageRecord[]> {
  const request = executor instanceof sql.Transaction ? new sql.Request(executor) : databaseReadRequest(executor);
  const { recordset } = await request
    .input('taskId', sql.BigInt, BigInt(taskId))
    .query<UsageRow>(`SELECT CAST(NULL AS varchar(19)) AS id, source, metric, SUM(quantity) AS quantity,
        SUM(cost_dkk) AS costDkk, CAST(NULL AS varchar(19)) AS sandboxSessionId, MAX(at) AS at,
        CAST(0 AS bit) AS estimated
      FROM dbo.usage WHERE task_id = @taskId AND source <> N'sandbox'
      GROUP BY source, metric
      UNION ALL
      SELECT CAST(id AS varchar(19)) AS id, source, metric, quantity, cost_dkk AS costDkk,
        CAST(sandbox_session_id AS varchar(19)) AS sandboxSessionId, at,
        CAST(CASE WHEN source = N'sandbox' THEN 1 ELSE 0 END AS bit) AS estimated
      FROM dbo.usage WHERE task_id = @taskId AND source = N'sandbox'
      UNION ALL
      SELECT CAST(NULL AS varchar(19)) AS id, N'sandbox' AS source, N'minutes' AS metric,
        CONVERT(decimal(19,6), DATEDIFF_BIG(millisecond, started_at, SYSUTCDATETIME()) / 60000.0) AS quantity,
        CONVERT(decimal(12,4), ROUND(DATEDIFF_BIG(millisecond, started_at, SYSUTCDATETIME()) / 3600000.0 *
          CASE size WHEN N'1x2' THEN 0.8901 ELSE 1.7802 END, 4)) AS costDkk,
        CAST(id AS varchar(19)) AS sandboxSessionId, SYSUTCDATETIME() AS at,
        CAST(1 AS bit) AS estimated
      FROM dbo.sandbox_sessions
      WHERE task_id = @taskId AND status = N'Active' AND ended_at IS NULL
      ORDER BY at, source, metric;`);
  return recordset.map((row) => ({ ...row, at: iso(row.at) as string }));
}

async function rollback(transaction: sql.Transaction): Promise<void> {
  try { await transaction.rollback(); }
  catch { /* The transaction may already have rolled back. */ }
}

async function taskSummaries(
  executor: sql.ConnectionPool | sql.Transaction,
  tasks: TaskRecord[],
): Promise<TaskRecord[]> {
  if (tasks.length === 0) return tasks;
  const request = executor instanceof sql.Transaction ? new sql.Request(executor) : databaseReadRequest(executor);
  const ids = tasks.map((task, index) => {
    request.input(`id${index}`, sql.BigInt, BigInt(task.id));
    return `@id${index}`;
  });
  const { recordset } = await request.query<{
    id: string; repository: string; prNumber: number | null; prState: 'open' | 'closed' | 'merged' | null;
    checks: 'pending' | 'passed' | 'failed' | null; checkConclusion: string | null;
    prEvent: string | null; workerFinished: boolean; usageCount: number; inputTokens: number | null;
    outputTokens: number | null; costDkk: number | null;
  }>(`SELECT CAST(t.id AS varchar(19)) AS id, p.repo AS repository,
      pr.number AS prNumber, pr.state AS prState, pr.checks,
      CASE pr.checks WHEN N'passed' THEN N'success'
        WHEN N'failed' THEN N'failure' ELSE NULL END AS checkConclusion,
      event.payload AS prEvent, CAST(CASE WHEN EXISTS (
        SELECT 1 FROM dbo.task_events AS completion
        WHERE completion.task_id = t.id AND completion.type = N'runner_completion_verified'
          AND completion.source = N'backend'
          AND JSON_VALUE(completion.payload, '$.executionGeneration') = CONVERT(varchar(19), t.execution_generation)
      ) THEN 1 ELSE 0 END AS bit) AS workerFinished, usage.usageCount, usage.inputTokens, usage.outputTokens, usage.costDkk
    FROM dbo.tasks AS t INNER JOIN dbo.projects AS p ON p.id = t.project_id
    OUTER APPLY (
      SELECT TOP (1) id, number, state, checks, head_sha
      FROM dbo.pull_requests WHERE task_id = t.id ORDER BY opened_at DESC, id DESC
    ) AS pr
    OUTER APPLY (
      SELECT TOP (1) payload FROM dbo.task_events
      WHERE task_id = t.id AND type = N'pull_request_opened' AND source = N'backend'
      ORDER BY at DESC, id DESC
    ) AS event
    CROSS APPLY (
      SELECT COUNT_BIG(*) AS usageCount,
        SUM(CASE WHEN metric = N'input_tokens' THEN quantity END) AS inputTokens,
        SUM(CASE WHEN metric = N'output_tokens' THEN quantity END) AS outputTokens,
        SUM(cost_dkk) AS costDkk FROM dbo.usage WHERE task_id = t.id
    ) AS usage
    WHERE t.id IN (${ids.join(', ')});`);
  const summaries = new Map(recordset.map((row) => [row.id, row]));
  return tasks.map((task) => {
    const row = summaries.get(task.id);
    if (!row) return task;
    const opened = record(parsePayload(row.prEvent));
    const eventNumber = opened?.pullRequest;
    const number = row.prNumber ?? (typeof eventNumber === 'number' && Number.isSafeInteger(eventNumber) &&
      eventNumber > 0 && eventNumber <= 2_147_483_647 ? eventNumber : null);
    return {
      ...task,
      pullRequest: number === null ? null : {
        number,
        url: `https://github.com/${row.repository}/pull/${number}`,
        state: row.prNumber === null ? null : row.prState,
      },
      checks: row.checks,
      checkConclusion: row.checkConclusion,
      ...(row.workerFinished ? { workerFinished: true } : {}),
      usageSummary: row.usageCount > 0 ? {
        inputTokens: row.inputTokens, outputTokens: row.outputTokens, costDkk: row.costDkk,
      } : null,
    };
  });
}

async function acquireSleepSwitchLock(transaction: sql.Transaction, mode: 'Shared' | 'Exclusive'): Promise<void> {
  const { recordset } = await new sql.Request(transaction)
    .input('resource', sql.NVarChar(255), sleepSwitchLock)
    .input('mode', sql.NVarChar(16), mode)
    .query<{ result: number }>(`DECLARE @result int;
      EXEC @result = sys.sp_getapplock
        @Resource = @resource, @LockMode = @mode, @LockOwner = N'Transaction', @LockTimeout = 10000;
      SELECT @result AS result;`);
  if ((recordset[0]?.result ?? -1) < 0) throw new Error('Task coordination lock unavailable');
}

export async function readTaskRuntimeVersion(request: sql.Request, taskId: string): Promise<TaskRuntimeVersion | null> {
  const { recordset } = await request
    .input('taskId', sql.BigInt, BigInt(taskId))
    .query<TaskRuntimeVersion>(`SELECT CAST(session.id AS varchar(19)) AS sandboxSessionId,
      session.foundry_session_id AS foundrySessionId, session.status AS sessionStatus,
      CAST(turn.id AS varchar(19)) AS latestTurnId
      FROM dbo.tasks AS task WITH (UPDLOCK, HOLDLOCK)
      OUTER APPLY (
        SELECT TOP (1) id, foundry_session_id, status
        FROM dbo.sandbox_sessions WITH (UPDLOCK, HOLDLOCK)
        WHERE task_id = task.id ORDER BY started_at DESC, id DESC
      ) AS session
      OUTER APPLY (
        SELECT TOP (1) id FROM dbo.sandbox_turns WITH (UPDLOCK, HOLDLOCK)
        WHERE sandbox_session_id = session.id ORDER BY started_at DESC, id DESC
      ) AS turn
      WHERE task.id = @taskId;`);
  return recordset[0] ?? null;
}

export function createTaskStore(
  pool: sql.ConnectionPool,
  eventHub: TaskEventHub,
  eventArchive?: TaskEventArchive,
): TaskStore {
  return {
    async rememberIssueWorker(repository, issueNumber, worker) {
      await pool.request().input('repository', sql.NVarChar(140), repository.toLowerCase())
        .input('issue', sql.Int, issueNumber).input('agent', sql.NVarChar(20), worker.agent)
        .input('model', sql.NVarChar(100), worker.model ?? null).input('reasoning', sql.NVarChar(32), worker.reasoning ?? null)
        .query(`INSERT dbo.factory_issue_workers (repository, issue_number, agent, model, reasoning)
          SELECT @repository, @issue, @agent, @model, @reasoning WHERE NOT EXISTS (
            SELECT 1 FROM dbo.factory_issue_workers WITH (UPDLOCK, HOLDLOCK) WHERE repository = @repository AND issue_number = @issue);`);
    },
    async getIssueWorker(repository, issueNumber, projectId) {
      const { recordset } = await pool.request().input('repository', sql.NVarChar(140), repository.toLowerCase())
        .input('projectId', sql.BigInt, BigInt(projectId)).input('issue', sql.Int, issueNumber).query<{ agent: TaskRecord['agent']; model: string | null; reasoning: string | null }>(
          `SELECT agent, model, reasoning FROM dbo.factory_issue_workers WHERE repository = @repository AND issue_number = @issue
           AND NOT EXISTS (SELECT 1 FROM dbo.tasks WHERE project_id = @projectId AND issue_number = @issue);`);
      const row = recordset[0];
      return row ? { agent: row.agent, ...(row.model ? { model: row.model } : {}), ...(row.reasoning ? { reasoning: row.reasoning } : {}) } : null;
    },
    async rememberIssueOrigin(repository, issueNumber, messageId) {
      await pool.request().input('repository', sql.NVarChar(140), repository.toLowerCase())
        .input('issue', sql.Int, issueNumber).input('messageId', sql.BigInt, BigInt(messageId))
        .query(`INSERT dbo.factory_issue_origins (repository, issue_number, origin_message_id)
          SELECT @repository, @issue, @messageId WHERE NOT EXISTS (
            SELECT 1 FROM dbo.factory_issue_origins WITH (UPDLOCK, HOLDLOCK) WHERE repository = @repository AND issue_number = @issue);`);
    },
    async getIssueOrigin(repository, issueNumber) {
      const { recordset } = await pool.request().input('repository', sql.NVarChar(140), repository.toLowerCase())
        .input('issue', sql.Int, issueNumber).query<{ id: string }>(`SELECT CAST(origin_message_id AS varchar(19)) AS id
          FROM dbo.factory_issue_origins WHERE repository = @repository AND issue_number = @issue;`);
      return recordset[0]?.id ?? null;
    },
    async findByIssueDelivery(deliveryId) {
      const { recordset } = await pool.request().input('deliveryId', sql.NVarChar(100), deliveryId)
        .query<TaskRow>(`SELECT ${taskColumns} FROM dbo.tasks WHERE issue_delivery_id = @deliveryId;`);
      return recordset[0] ? toTask(recordset[0]) : null;
    },
    async readCreation(submissionId) {
      try {
        const { recordset } = await databaseReadRequest(pool)
          .input('submissionId', sql.UniqueIdentifier, submissionId)
          .query<{ fingerprint: string; statusCode: number | null; response: string | null }>(
            `SELECT fingerprint, status_code AS statusCode, response
             FROM dbo.factory_task_submissions
             WHERE submission_id = @submissionId;`);
        const existing = recordset[0];
        return existing
          ? { kind: 'existing', ...existing, response: parsePayload(existing.response) }
          : null;
      } catch {
        throw new Error('Task submission storage unavailable');
      }
    },
    async claimCreation(submissionId, fingerprint) {
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        const { recordset } = await new sql.Request(transaction)
          .input('submissionId', sql.UniqueIdentifier, submissionId)
          .query<{ fingerprint: string; statusCode: number | null; response: string | null }>(
            `SELECT fingerprint, status_code AS statusCode, response
             FROM dbo.factory_task_submissions WITH (UPDLOCK, HOLDLOCK)
             WHERE submission_id = @submissionId;`);
        const existing = recordset[0];
        if (!existing) {
          await new sql.Request(transaction)
            .input('submissionId', sql.UniqueIdentifier, submissionId)
            .input('fingerprint', sql.VarChar(64), fingerprint)
            .query(`INSERT INTO dbo.factory_task_submissions (submission_id, fingerprint)
              VALUES (@submissionId, @fingerprint);`);
        }
        await transaction.commit();
        return existing
          ? { kind: 'existing', ...existing, response: parsePayload(existing.response) }
          : { kind: 'claimed' };
      } catch {
        await rollback(transaction);
        throw new Error('Task submission storage unavailable');
      }
    },
    async completeCreation(submissionId, statusCode, response) {
      await pool.request()
        .input('submissionId', sql.UniqueIdentifier, submissionId)
        .input('statusCode', sql.Int, statusCode)
        .input('response', sql.NVarChar(sql.MAX), serializePayload(response))
        .query(`UPDATE dbo.factory_task_submissions SET status_code = @statusCode, response = @response
          WHERE submission_id = @submissionId AND status_code IS NULL;`);
    },
    async create(input: CreateTaskInput) {
      const source = input.source ?? 'board';
      const originMessageId = input.originMessageId;
      if ((input.issueDeliveryId !== undefined && !/^[A-Za-z0-9_-]{1,100}$/u.test(input.issueDeliveryId)) ||
        (source !== 'board' && source !== 'chat') ||
        (source === 'chat' && originMessageId === undefined) ||
        (source === 'board' && originMessageId !== undefined) ||
        (input.issueNumber !== undefined &&
          (!Number.isSafeInteger(input.issueNumber) || input.issueNumber < 1 || input.issueNumber > 2_147_483_647)) ||
        (originMessageId !== undefined &&
          (!/^[1-9][0-9]{0,18}$/.test(originMessageId) || BigInt(originMessageId) > maxSqlBigInt))) {
        throw new Error('Invalid task input');
      }
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        await acquireSleepSwitchLock(transaction, 'Shared');
        const project = await new sql.Request(transaction)
          .input('projectId', sql.BigInt, BigInt(input.projectId))
          .query<{ defaultAgent: 'codex' | 'copilot' }>(
            'SELECT default_agent AS defaultAgent FROM dbo.projects WITH (UPDLOCK, HOLDLOCK) WHERE id = @projectId AND active = 1');
        const defaultAgent = project.recordset[0]?.defaultAgent;
        if (!defaultAgent) {
          await transaction.rollback();
          return null;
        }
        if (input.issueDeliveryId) {
          const existing = await new sql.Request(transaction).input('deliveryId', sql.NVarChar(100), input.issueDeliveryId)
            .query<TaskRow>(`SELECT ${taskColumns} FROM dbo.tasks WITH (UPDLOCK, HOLDLOCK) WHERE issue_delivery_id = @deliveryId;`);
          if (existing.recordset[0]) {
            await transaction.commit();
            return toTask(existing.recordset[0]);
          }
        }
        const inserted = await new sql.Request(transaction)
          .input('issueDeliveryId', sql.NVarChar(100), input.issueDeliveryId ?? null)
          .input('projectId', sql.BigInt, BigInt(input.projectId))
          .input('originMessageId', sql.BigInt, originMessageId === undefined ? null : BigInt(originMessageId))
          .input('title', sql.NVarChar(200), input.title)
          .input('request', sql.NVarChar(sql.MAX), input.request)
          .input('source', sql.NVarChar(16), source)
          .input('agent', sql.NVarChar(16), input.agent ?? defaultAgent)
          .input('modelOverride', sql.NVarChar(100), input.modelOverride ?? null)
          .input('reasoningOverride', sql.NVarChar(32), input.reasoningOverride ?? null)
          .input('priority', sql.Int, input.priority ?? 0)
          .input('issueNumber', sql.Int, input.issueNumber ?? null)
          .query<TaskRow>(`INSERT INTO dbo.tasks
            (project_id, issue_number, origin_message_id, title, request, source, agent, model_override, reasoning_override, priority, issue_delivery_id)
            OUTPUT ${insertedTaskColumns}
            VALUES (@projectId, @issueNumber, @originMessageId, @title, @request, @source, @agent, @modelOverride, @reasoningOverride, @priority, @issueDeliveryId);`);
        const task = inserted.recordset[0];
        if (!task) throw new Error('Task insert returned no row');
        const event: RecordTaskEventInput = {
          taskId: task.id,
          type: 'created',
          summary: input.issueNumber !== undefined
            ? `Task started from GitHub issue #${input.issueNumber}`
            : source === 'chat' ? 'Task created from chat' : 'Task created from the board',
          payload: { state: 'Ready' },
          source: 'backend',
        };
        const serializedPayload = validateEvent(event);
        const publishedEvent = await insertTaskEvent(transaction, event, serializedPayload);
        await transaction.commit();
        eventHub.publish(publishedEvent);
        return toTask(task);
      } catch {
        await rollback(transaction);
        throw new Error('Task persistence failed');
      }
    },

    async findActiveByIssue(projectId, issueNumber) {
      const { recordset } = await databaseReadRequest(pool)
        .input('projectId', sql.BigInt, BigInt(projectId))
        .input('issueNumber', sql.Int, issueNumber)
        .query<TaskRow>(`SELECT ${taskColumns} FROM dbo.tasks
          WHERE project_id = @projectId AND issue_number = @issueNumber
            AND state <> N'Done' AND state <> N'Cancelled';`);
      return recordset[0] ? toTask(recordset[0]) : null;
    },

    async linkIssueNumberIfUnlinked(taskId, issueNumber) {
      if (!/^[1-9][0-9]{0,18}$/u.test(taskId) || BigInt(taskId) > maxSqlBigInt ||
        !Number.isSafeInteger(issueNumber) || issueNumber < 1 || issueNumber > 2_147_483_647) {
        throw new Error('Invalid task issue link');
      }
      await databaseReadRequest(pool)
        .input('taskId', sql.BigInt, BigInt(taskId))
        .input('issueNumber', sql.Int, issueNumber)
        .query(`UPDATE dbo.tasks SET issue_number = @issueNumber
          WHERE id = @taskId AND issue_number IS NULL;`);
      const { recordset } = await databaseReadRequest(pool)
        .input('taskId', sql.BigInt, BigInt(taskId))
        .query<{ issueNumber: number | null }>(
          'SELECT issue_number AS issueNumber FROM dbo.tasks WHERE id = @taskId;');
      return recordset[0]?.issueNumber ?? null;
    },

    async updateModelConfig(id: string, config: TaskModelConfig): Promise<TaskModelUpdateResult> {
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        const updated = await new sql.Request(transaction)
          .input('taskId', sql.BigInt, BigInt(id))
          .input('agent', sql.NVarChar(16), config.agent)
          .input('modelOverride', sql.NVarChar(100), config.modelOverride)
          .input('reasoningOverride', sql.NVarChar(32), config.reasoningOverride)
          .query<TaskRow>(`UPDATE dbo.tasks WITH (UPDLOCK, ROWLOCK)
            SET agent = @agent, model_override = @modelOverride, reasoning_override = @reasoningOverride
            OUTPUT ${insertedTaskColumns}
            WHERE id = @taskId AND state = N'Ready';`);
        const row = updated.recordset[0];
        if (row) {
          const task = toTask(row);
          const event: RecordTaskEventInput = {
            taskId: task.id,
            type: 'model_changed',
            summary: 'Coding agent settings changed',
            payload: {
              agent: task.agent,
              model: task.modelOverride,
              reasoning: task.reasoningOverride,
            },
            source: 'backend',
          };
          const publishedEvent = await insertTaskEvent(transaction, event, validateEvent(event));
          await transaction.commit();
          eventHub.publish(publishedEvent);
          return { kind: 'ok', task };
        }

        const existing = await new sql.Request(transaction)
          .input('taskId', sql.BigInt, BigInt(id))
          .query<{ id: string }>('SELECT CAST(id AS varchar(19)) AS id FROM dbo.tasks WITH (UPDLOCK, HOLDLOCK) WHERE id = @taskId;');
        await transaction.rollback();
        return existing.recordset.length ? { kind: 'not-ready' } : { kind: 'not-found' };
      } catch {
        await rollback(transaction);
        throw new Error('Task model update failed');
      }
    },

    async withNoActiveTasks<T>(operation: () => Promise<T>) {
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        await acquireSleepSwitchLock(transaction, 'Exclusive');
        const active = await new sql.Request(transaction)
          .query<{ hasActiveTask: boolean }>(`SELECT CONVERT(bit, CASE WHEN EXISTS (
            SELECT 1 FROM dbo.tasks WHERE state IN (N'Ready', N'Running', N'PauseRequested')
          ) THEN 1 ELSE 0 END) AS hasActiveTask;`);
        if (active.recordset[0]?.hasActiveTask) {
          await transaction.rollback();
          return { kind: 'active' as const };
        }
        const value = await operation();
        await transaction.commit();
        return { kind: 'idle' as const, value };
      } catch {
        await rollback(transaction);
        throw new Error('Task persistence failed');
      }
    },

    async list(filters: TaskListFilters) {
      const request = databaseReadRequest(pool)
        .input('limit', sql.Int, filters.limit)
        .input('offset', sql.Int, filters.offset);
      const clauses: string[] = [];
      if (filters.projectId !== undefined) {
        request.input('projectId', sql.BigInt, BigInt(filters.projectId));
        clauses.push('project_id = @projectId');
      }
      if (filters.agent !== undefined) {
        request.input('agent', sql.NVarChar(16), filters.agent);
        clauses.push('agent = @agent');
      }
      if (filters.state !== undefined) {
        request.input('state', sql.NVarChar(32), filters.state);
        clauses.push('state = @state');
      }
      if (filters.createdAfter !== undefined) {
        request.input('createdAfter', sql.DateTime2(7), new Date(filters.createdAfter));
        clauses.push('created_at >= @createdAfter');
      }
      if (filters.createdBefore !== undefined) {
        request.input('createdBefore', sql.DateTime2(7), new Date(filters.createdBefore));
        clauses.push('created_at < @createdBefore');
      }
      if (filters.search !== undefined) {
        request.input('search', sql.NVarChar(100), filters.search);
        clauses.push('(CHARINDEX(@search, title) > 0 OR CHARINDEX(@search, request) > 0)');
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const { recordset } = await request.query<TaskRow>(`SELECT ${taskColumns} FROM dbo.tasks ${where}
        ORDER BY created_at DESC, dbo.tasks.id DESC OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY;`);
      return taskSummaries(pool, recordset.map(toTask));
    },

    async getProactiveSnapshot(): Promise<ProactiveTaskSnapshot> {
      const running = await databaseReadRequest(pool)
        .query<{ runningCount: number }>(`SELECT COUNT(*) AS runningCount
          FROM dbo.tasks WHERE state = N'Running';`);
      const { recordset } = await databaseReadRequest(pool)
        .input('limit', sql.Int, 100)
        .query<ProactiveTaskRow>(`WITH relevant_tasks AS (
          SELECT TOP (@limit) CAST(t.id AS varchar(19)) AS id, p.name AS projectName,
            p.policy AS projectPolicy, t.title, t.state, t.created_at AS createdAt,
            t.started_at AS startedAt, pr.state AS pullRequestState,
            pr.openedAt AS pullRequestOpenedAt, pr.checks,
            (SELECT TOP (1) session.end_reason FROM dbo.sandbox_sessions AS session
              WHERE session.task_id = t.id ORDER BY session.started_at DESC, session.id DESC)
              AS latestSessionEndReason
          FROM dbo.tasks AS t
          INNER JOIN dbo.projects AS p ON p.id = t.project_id
          OUTER APPLY (
            SELECT TOP (1) state, checks, opened_at AS openedAt FROM dbo.pull_requests
            WHERE task_id = t.id ORDER BY opened_at DESC, id DESC
          ) AS pr
          WHERE t.state = N'NeedsAttention'
            OR (p.policy = N'deliver_pr' AND pr.state = N'open')
          ORDER BY COALESCE(t.started_at, t.created_at), t.id
        )
        SELECT tasks.*
        FROM relevant_tasks AS tasks
        ORDER BY COALESCE(tasks.startedAt, tasks.createdAt), tasks.id;`);
      return {
        runningCount: running.recordset[0]?.runningCount ?? 0,
        tasks: recordset.map((task) => ({
          ...task,
          createdAt: iso(task.createdAt) as string,
          startedAt: iso(task.startedAt),
          pullRequestOpenedAt: iso(task.pullRequestOpenedAt),
        })),
      };
    },

    async get(id: string, eventLimit: number, eventOffset: number): Promise<TaskDetail | null> {
      if (!eventArchive || eventLimit === 0) {
        const taskResult = await databaseReadRequest(pool)
          .input('taskId', sql.BigInt, BigInt(id))
          .query<TaskRow>(`SELECT ${taskColumns} FROM dbo.tasks WHERE id = @taskId;`);
        const row = taskResult.recordset[0];
        if (!row) return null;
        if (eventLimit === 0) {
          return { ...(await taskSummaries(pool, [toTask(row)]))[0]!, events: [], usage: await taskUsage(pool, id) };
        }
        const eventsResult = await databaseReadRequest(pool)
          .input('taskId', sql.BigInt, BigInt(id))
          .input('eventLimit', sql.Int, eventLimit)
          .input('eventOffset', sql.Int, eventOffset)
          .query<EventRow>(`SELECT CAST(id AS varchar(19)) AS id, type, summary,
            CASE WHEN DATALENGTH(payload) > 4096 THEN NULL ELSE payload END AS payload,
            CAST(CASE WHEN DATALENGTH(payload) > 4096 THEN 1 ELSE 0 END AS bit) AS payloadTruncated,
            source, at
            FROM dbo.task_events AS e WHERE task_id = @taskId
            ORDER BY e.at ASC, e.id ASC OFFSET @eventOffset ROWS FETCH NEXT @eventLimit ROWS ONLY;`);
        return {
          ...(await taskSummaries(pool, [toTask(row)]))[0]!,
          usage: await taskUsage(pool, id),
          events: eventsResult.recordset.map((event) => ({
            ...event,
            payload: parsePayload(event.payload),
            at: iso(event.at) as string,
          })),
        };
      }

      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        await acquireTaskEventArchiveLock(transaction, 'Shared');
        const taskResult = await new sql.Request(transaction)
          .input('taskId', sql.BigInt, BigInt(id))
          .query<TaskRow>(`SELECT ${taskColumns} FROM dbo.tasks WHERE id = @taskId;`);
        const row = taskResult.recordset[0];
        if (!row) {
          await transaction.rollback();
          return null;
        }

        const archivedPage = await eventArchive.prepareArchivedEvents(transaction, id, eventOffset, eventLimit);
        const usage = await taskUsage(transaction, id);
        const task = (await taskSummaries(transaction, [toTask(row)]))[0]!;
        const remainingLimit = eventLimit - archivedPage.eventCount;
        let activeEvents: TaskEventRecord[] = [];
        if (remainingLimit > 0) {
          const activeOffset = archivedPage.complete ? Math.max(eventOffset - archivedPage.total, 0) : 0;
          const eventsResult = await new sql.Request(transaction)
            .input('taskId', sql.BigInt, BigInt(id))
            .input('eventLimit', sql.Int, remainingLimit)
            .input('eventOffset', sql.Int, activeOffset)
            .query<EventRow>(`SELECT CAST(id AS varchar(19)) AS id, type, summary,
              CASE WHEN DATALENGTH(payload) > 4096 THEN NULL ELSE payload END AS payload,
              CAST(CASE WHEN DATALENGTH(payload) > 4096 THEN 1 ELSE 0 END AS bit) AS payloadTruncated,
              source, at
              FROM dbo.task_events AS e WHERE task_id = @taskId
              ORDER BY e.at ASC, e.id ASC OFFSET @eventOffset ROWS FETCH NEXT @eventLimit ROWS ONLY;`);
          activeEvents = eventsResult.recordset.map((event) => ({
            ...event,
            payload: parsePayload(event.payload),
            at: iso(event.at) as string,
          }));
        }
        await transaction.commit();
        const archivedEvents = await eventArchive.restoreArchivedEvents(archivedPage);
        return { ...task, events: [...archivedEvents, ...activeEvents], usage };
      } catch {
        await rollback(transaction);
        throw new Error('Task detail persistence failed');
      }
    },

    async getActiveRepository(id: string, foundrySessionId: string): Promise<string | null> {
      const result = await pool.request()
        .input('taskId', sql.BigInt, BigInt(id))
        .input('foundrySessionId', sql.NVarChar(255), foundrySessionId)
        .query<{ repo: string }>(`SELECT p.repo
          FROM dbo.tasks AS t
          INNER JOIN dbo.projects AS p ON p.id = t.project_id
          INNER JOIN dbo.sandbox_sessions AS s ON s.task_id = t.id
          WHERE t.id = @taskId AND t.state IN (N'Running', N'PauseRequested')
            AND s.foundry_session_id = @foundrySessionId AND s.status IN (N'Starting', N'Active', N'Idle')
            AND s.ended_at IS NULL;`);
      return result.recordset[0]?.repo ?? null;
    },

    async getEventsAfter(taskId: string, eventId: string, limit: number): Promise<TaskEventMessage[]> {
      const result = await databaseReadRequest(pool)
        .input('taskId', sql.BigInt, BigInt(taskId))
        .input('eventId', sql.BigInt, BigInt(eventId))
        .input('limit', sql.Int, limit)
        .query<EventRow>(`SELECT TOP (@limit) CAST(id AS varchar(19)) AS id, type, summary,
          CASE WHEN DATALENGTH(payload) > 4096 THEN NULL ELSE payload END AS payload,
          CAST(CASE WHEN DATALENGTH(payload) > 4096 THEN 1 ELSE 0 END AS bit) AS payloadTruncated,
          source, at
          FROM dbo.task_events AS e WHERE task_id = @taskId AND e.id > @eventId
          ORDER BY e.id ASC;`);
      return result.recordset.map((event) => ({
        ...event,
        taskId,
        payload: parsePayload(event.payload),
        at: iso(event.at) as string,
      }));
    },

    async getRunningContext() {
      const result = await databaseReadRequest(pool)
        .input('taskLimit', sql.Int, runningContextTaskLimit + 1)
        .input('eventLimit', sql.Int, runningContextEventLimit)
        .query<RunningContextRow>(`WITH running_tasks AS (
            SELECT TOP (@taskLimit) t.id AS task_id, t.project_id, p.name AS project_name,
              t.title, t.agent, t.state, ${taskActivity('t')} AS activity, t.started_at,
              ROW_NUMBER() OVER (ORDER BY t.started_at DESC, t.id DESC) AS task_order
            FROM dbo.tasks AS t
            INNER JOIN dbo.projects AS p ON p.id = t.project_id
            WHERE t.state = N'Running'
            ORDER BY t.started_at DESC, t.id DESC
          )
          SELECT CONVERT(varchar(19), t.task_id) AS id,
            CONVERT(varchar(19), t.project_id) AS projectId, t.project_name AS projectName,
            t.title, t.agent, t.state, t.activity, t.started_at AS startedAt,
            CONVERT(varchar(19), e.id) AS eventId, e.type AS eventType,
            e.summary AS eventSummary, e.source AS eventSource, e.at AS eventAt
          FROM running_tasks AS t
          OUTER APPLY (
            SELECT TOP (@eventLimit) e.id, e.type, e.summary, e.source, e.at
            FROM dbo.task_events AS e
            WHERE e.task_id = t.task_id
            ORDER BY e.at DESC, e.id DESC
          ) AS e
          ORDER BY t.task_order, e.at DESC, e.id DESC;`);
      const tasks = new Map<string, RunningTaskContext>();
      for (const row of result.recordset) {
        let task = tasks.get(row.id);
        if (!task) {
          task = {
            id: row.id,
            projectId: row.projectId,
            projectName: row.projectName,
            title: row.title,
            agent: row.agent,
            state: row.state,
            activity: row.activity,
            startedAt: iso(row.startedAt),
            recentEvents: [],
          };
          tasks.set(row.id, task);
        }
        if (row.eventId !== null && row.eventType !== null && row.eventSource !== null && row.eventAt !== null) {
          const summary = row.eventSummary?.slice(0, runningContextSummaryLimit) ?? null;
          task.recentEvents.push({
            type: row.eventType,
            summary,
            summaryTruncated: row.eventSummary !== null && row.eventSummary.length > runningContextSummaryLimit,
            source: row.eventSource,
            at: iso(row.eventAt) as string,
          });
        }
      }
      const runningTasks = Array.from(tasks.values());
      const truncated = runningTasks.length > runningContextTaskLimit;
      return {
        runningTasks: runningTasks.slice(0, runningContextTaskLimit),
        truncated,
      };
    },

    async retry(id: string): Promise<TaskTransitionResult> {
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        await acquireSleepSwitchLock(transaction, 'Shared');
        const current = await new sql.Request(transaction)
          .input('taskId', sql.BigInt, BigInt(id))
          .query<{ state: TaskState; attemptCount: number; hasHistory: boolean; leased: boolean; startRefused: boolean }>(`
            SELECT state, attempt_count AS attemptCount,
              CAST(CASE WHEN EXISTS (SELECT 1 FROM dbo.sandbox_sessions WHERE task_id = @taskId)
                OR EXISTS (SELECT 1 FROM dbo.task_event_archives WHERE task_id = @taskId)
                OR EXISTS (SELECT 1 FROM dbo.task_events WHERE task_id = @taskId AND
                  (source = N'runner' OR (type = N'state_changed' AND
                    JSON_VALUE(payload, '$.reason') IN
                      (N'session_persistence_failed', N'foundry_start_failed', N'dispatch_lease_expired'))))
                THEN 1 ELSE 0 END AS bit) AS hasHistory,
              CAST(CASE WHEN (SELECT TOP (1) JSON_VALUE(payload, '$.reason')
                FROM dbo.task_events WHERE task_id = @taskId AND type = N'state_changed'
                  AND source = N'backend' ORDER BY at DESC, id DESC)
                IN (N'credential_unavailable', N'foundry_start_rejected')
                THEN 1 ELSE 0 END AS bit) AS startRefused,
              CAST(CASE WHEN lease_until > SYSUTCDATETIME() THEN 1 ELSE 0 END AS bit) AS leased
            FROM dbo.tasks WITH (UPDLOCK, HOLDLOCK) WHERE id = @taskId;`);
        const row = current.recordset[0];
        if (!row || row.state !== 'NeedsAttention' || row.attemptCount === 0 ||
          row.hasHistory || row.leased || !row.startRefused) {
          await transaction.rollback();
          return { kind: row ? 'invalid-transition' : 'not-found' };
        }
        const summary = 'Task queued for another sandbox start attempt';
        const updated = await new sql.Request(transaction)
          .input('taskId', sql.BigInt, BigInt(id))
          .input('summary', sql.NVarChar(2000), summary)
          .query<TaskRow>(`UPDATE dbo.tasks SET state = N'Ready', attempt_count = 0,
            next_attempt_at = NULL, lease_owner = NULL, lease_until = NULL,
            started_at = NULL, finished_at = NULL, activity = @summary
            OUTPUT ${insertedTaskColumns} WHERE id = @taskId;`);
        const task = updated.recordset[0];
        if (!task) throw new Error('Task retry returned no row');
        const event: RecordTaskEventInput = {
          taskId: id, type: 'state_changed', source: 'dan', summary,
          payload: { from: 'NeedsAttention', to: 'Ready', reason: 'start_retry',
            previousAttemptCount: row.attemptCount, attemptCount: 0, nextAttemptAt: null },
        };
        const publishedEvent = await insertTaskEvent(transaction, event, validateEvent(event));
        await transaction.commit();
        eventHub.publish(publishedEvent);
        return { kind: 'ok', task: toTask(task) };
      } catch {
        await rollback(transaction);
        throw new Error('Task retry persistence failed');
      }
    },

    async transition(
      id: string,
      state: TaskState,
      completionVerified = false,
      eventReason?: string,
      eventSummary?: string,
      expectedState?: TaskState,
      expectedRuntime?: TaskRuntimeVersion,
    ): Promise<TaskTransitionResult> {
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        await acquireSleepSwitchLock(transaction, 'Shared');
        if (state === 'Running') {
          const agentResult = await new sql.Request(transaction)
            .input('taskId', sql.BigInt, BigInt(id))
            .query<{ agent: 'codex' | 'copilot' }>('SELECT agent FROM dbo.tasks WHERE id = @taskId;');
          if (agentResult.recordset[0]?.agent === 'codex') {
            const credential = await new sql.Request(transaction)
              .query<{ status: string; renewalActive: boolean }>(`SELECT status,
                CAST(CASE WHEN renewal_lease_until > SYSUTCDATETIME() THEN 1 ELSE 0 END AS bit) AS renewalActive
                FROM dbo.credential_status WITH (UPDLOCK, HOLDLOCK) WHERE name = N'codex-login';`);
            if (credential.recordset[0]?.status === 'failed') {
              await transaction.rollback();
              return { kind: 'credential-unavailable' };
            }
            if (credential.recordset[0]?.renewalActive !== false) {
              await transaction.rollback();
              return { kind: 'renewal-active' };
            }
          }
        }
        const currentResult = await new sql.Request(transaction)
          .input('taskId', sql.BigInt, BigInt(id))
          .query<{ state: TaskState }>('SELECT state FROM dbo.tasks WITH (UPDLOCK, ROWLOCK) WHERE id = @taskId;');
        const current = currentResult.recordset[0]?.state;
        if (!current) {
          await transaction.rollback();
          return { kind: 'not-found' };
        }
        if ((expectedState !== undefined && current !== expectedState) ||
            !canTransitionTask(current, state, completionVerified)) {
          await transaction.rollback();
          return { kind: 'invalid-transition' };
        }
        if (expectedRuntime !== undefined) {
          const runtime = await readTaskRuntimeVersion(new sql.Request(transaction), id);
          if (!runtime || runtime.sandboxSessionId !== expectedRuntime.sandboxSessionId ||
              runtime.foundrySessionId !== expectedRuntime.foundrySessionId ||
              runtime.sessionStatus !== expectedRuntime.sessionStatus ||
              runtime.latestTurnId !== expectedRuntime.latestTurnId) {
            await transaction.rollback();
            return { kind: 'invalid-transition' };
          }
        }
        const releasesLease = ['Paused', 'NeedsAttention', 'Done', 'Cancelled'].includes(state);
        const updated = await new sql.Request(transaction)
          .input('taskId', sql.BigInt, BigInt(id))
          .input('state', sql.NVarChar(32), state)
          .input('releasesLease', sql.Bit, releasesLease)
          .query<TaskRow>(`UPDATE dbo.tasks SET state = @state,
            started_at = CASE WHEN @state = N'Running' THEN COALESCE(started_at, SYSUTCDATETIME()) ELSE started_at END,
            finished_at = CASE WHEN @state IN (N'Done', N'Cancelled') THEN SYSUTCDATETIME() ELSE finished_at END,
            lease_owner = CASE WHEN @releasesLease = 1 THEN NULL ELSE lease_owner END,
            lease_until = CASE WHEN @releasesLease = 1 THEN NULL ELSE lease_until END
            OUTPUT ${insertedTaskColumns}
            WHERE id = @taskId;`);
        const task = updated.recordset[0];
        if (!task) throw new Error('Task update returned no row');
        const pullRequest = ['Done', 'NeedsAttention', 'Cancelled'].includes(state)
          ? await new sql.Request(transaction)
            .input('taskId', sql.BigInt, BigInt(id))
            .query<{ url: string | null }>(`SELECT TOP (1) JSON_VALUE(payload, N'$.url') AS url
              FROM dbo.task_events
              WHERE task_id = @taskId AND type = N'pull_request_opened'
                AND source = N'backend' AND ISJSON(payload) = 1
              ORDER BY id DESC;`)
          : undefined;
        const event: RecordTaskEventInput = {
          taskId: id,
          type: 'state_changed',
          summary: eventSummary ?? 'Task state changed',
          payload: {
            from: current,
            to: state,
            ...(eventReason ? { reason: eventReason } : {}),
            ...(pullRequest?.recordset[0]?.url ? { pullRequestUrl: pullRequest.recordset[0].url } : {}),
          },
          source: 'backend',
        };
        const serializedPayload = validateEvent(event);
        const publishedEvent = await insertTaskEvent(transaction, event, serializedPayload);
        await transaction.commit();
        eventHub.publish(publishedEvent);
        return { kind: 'ok', task: toTask(task) };
      } catch {
        await rollback(transaction);
        throw new Error('Task persistence failed');
      }
    },

    async recordEvent(event: RecordTaskEventInput): Promise<TaskEventMessage> {
      const payload = validateEvent(event);
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        let currentState: TaskState | undefined;
        const isQuestion = event.source === 'runner' && event.type === 'session_question';
        const isPolicyBlocked = event.source === 'backend' && event.type === 'project_policy_blocked';
        if (event.type === 'disk_low' || isQuestion || isPolicyBlocked || event.type === 'state_changed') {
          const task = await new sql.Request(transaction)
            .input('taskId', sql.BigInt, BigInt(event.taskId))
            .query<{ state: TaskState }>(
              'SELECT state FROM dbo.tasks WITH (UPDLOCK, ROWLOCK) WHERE id = @taskId;');
          currentState = task.recordset[0]?.state;
        }
        if (isPolicyBlocked) {
          const latest = await new sql.Request(transaction)
            .input('taskId', sql.BigInt, BigInt(event.taskId))
            .query<InsertedEventRow>(`SELECT TOP (1) CAST(e.id AS varchar(19)) AS id, type,
              summary, payload, source, at FROM dbo.task_events AS e
              WHERE task_id = @taskId AND (type = N'state_changed'
                OR (type = N'project_policy_blocked' AND source = N'backend'))
              ORDER BY e.id DESC;`);
          const previous = latest.recordset[0];
          const reason = record(parsePayload(payload))?.reason;
          if (previous?.type === 'project_policy_blocked' && typeof reason === 'string' &&
              record(parsePayload(previous.payload))?.reason === reason) {
            await transaction.commit();
            return toTaskEvent(previous, event.taskId);
          }
        }
        // The Blob mailbox can redeliver after SQL commits but before deletion.
        // Serialize runner event identities on the task row and return the original.
        const runnerPayload = record(event.payload);
        if (event.source === 'runner' && typeof runnerPayload?.['invocationId'] === 'string' &&
            Number.isSafeInteger(runnerPayload['eventIndex']) && Number(runnerPayload['eventIndex']) >= 0) {
          await new sql.Request(transaction).input('taskId', sql.BigInt, BigInt(event.taskId))
            .query('SELECT id FROM dbo.tasks WITH (UPDLOCK, ROWLOCK) WHERE id = @taskId;');
          const duplicate = await new sql.Request(transaction)
            .input('taskId', sql.BigInt, BigInt(event.taskId))
            .input('invocationId', sql.NVarChar(255), runnerPayload['invocationId'])
            .input('eventIndex', sql.NVarChar(20), String(runnerPayload['eventIndex']))
            .query<InsertedEventRow>(`SELECT TOP (1) CAST(id AS varchar(19)) AS id, type,
              summary, payload, source, at FROM dbo.task_events
              WHERE task_id = @taskId AND source = N'runner' AND ISJSON(payload) = 1
                AND JSON_VALUE(payload, N'$.invocationId') = @invocationId
                AND JSON_VALUE(payload, N'$.eventIndex') = @eventIndex;`);
          if (duplicate.recordset[0]) {
            await transaction.commit();
            return toTaskEvent(duplicate.recordset[0], event.taskId);
          }
        }
        const publishedEvent = await insertTaskEvent(transaction, event, payload);
        await recordRunnerUsage(transaction, event, event.payload);
        const invocationId = completedRunnerInvocation(event);
        if (invocationId) {
          await new sql.Request(transaction)
            .input('taskId', sql.BigInt, BigInt(event.taskId))
            .input('invocationId', sql.NVarChar(255), invocationId)
            .query(`UPDATE turn SET status = N'completed', ended_at = SYSUTCDATETIME()
              FROM dbo.sandbox_turns AS turn
              INNER JOIN dbo.sandbox_sessions AS session ON session.id = turn.sandbox_session_id
              WHERE session.task_id = @taskId AND turn.invocation_id = @invocationId
                AND turn.status = N'running';`);
        }
        let stateChangedEvent: TaskEventMessage | undefined;
        if (((event.type === 'disk_low' || isQuestion) && currentState === 'Running') ||
            (isQuestion && currentState === 'PauseRequested')) {
          await new sql.Request(transaction)
            .input('taskId', sql.BigInt, BigInt(event.taskId))
            .input('currentState', sql.NVarChar(32), currentState)
            .query(`UPDATE dbo.tasks SET state = N'NeedsAttention', lease_owner = NULL, lease_until = NULL
              WHERE id = @taskId AND state = @currentState;`);
          const pullRequest = await new sql.Request(transaction)
            .input('taskId', sql.BigInt, BigInt(event.taskId))
            .query<{ url: string | null }>(`SELECT TOP (1) JSON_VALUE(payload, N'$.url') AS url
              FROM dbo.task_events
              WHERE task_id = @taskId AND type = N'pull_request_opened'
                AND source = N'backend' AND ISJSON(payload) = 1
              ORDER BY id DESC;`);
          const stateChanged: RecordTaskEventInput = {
            taskId: event.taskId,
            type: 'state_changed',
            summary: isQuestion ? 'Agent needs input; task needs attention' : 'Low sandbox disk; task needs attention',
            payload: {
              from: currentState,
              to: 'NeedsAttention',
              reason: isQuestion ? 'session_question' : 'disk_low',
              ...(pullRequest.recordset[0]?.url ? { pullRequestUrl: pullRequest.recordset[0].url } : {}),
            },
            source: 'backend',
          };
          stateChangedEvent = await insertTaskEvent(
            transaction,
            stateChanged,
            validateEvent(stateChanged),
          );
        }
        await transaction.commit();
        eventHub.publish(publishedEvent);
        if (stateChangedEvent) eventHub.publish(stateChangedEvent);
        return publishedEvent;
      } catch {
        await rollback(transaction);
        throw new Error('Task event persistence failed');
      }
    },
  };
}
