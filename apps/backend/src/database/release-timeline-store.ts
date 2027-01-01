import sql from 'mssql';
import type { FactoryTimelineContents } from '@jarvis/contracts';
import {
  attachDecision, issueCountOf, observationMaxLagMs, observationSignature, observationStep, type ReleaseBaseline,
  type ReleaseTimelineStore, type TimelineMember, type TimelineObservation, type TimelineObservationHeader,
  type TimelinePointRecord, type TimelineScope,
} from '../factory/release-timeline.js';
import type { ReleasePointEvent } from '../factory/release-capture.js';
import { databaseReadRequest } from './wake-retry.js';

/** Pictures no release refers to are dropped after this; a release keeps its own. */
const observationRetentionMs = 90 * 24 * 60 * 60_000;
const headerLimit = 5000;

interface PointRow {
  id: string; kind: TimelinePointRecord['kind']; target: string; outcome: TimelinePointRecord['outcome'];
  delivery: TimelinePointRecord['delivery']; deliveryDetail: string; deliveryChecked: boolean; build: number | null;
  runId: string | null; attempt: number; sha: string; url: string | null; eventAt: Date; recordedAt: Date;
  observation: TimelinePointRecord['observation']; observationId: string | null; observedAt: Date | null;
  issueCount: number | null; contents?: string | null; contentsFinal?: boolean; comparisonVersion?: number;
}

interface HeaderRow { id: string; firstSeenAt: Date; lastSeenAt: Date; complete: boolean }

const pointColumns = (contents: boolean) => `CONVERT(varchar(19), p.id) AS id, p.kind, p.target, p.outcome, p.delivery,
  p.delivery_detail AS deliveryDetail, p.delivery_checked AS deliveryChecked, p.build_number AS build,
  CONVERT(varchar(19), p.run_id) AS runId, p.attempt, p.head_sha AS sha, p.url, p.event_at AS eventAt,
  p.recorded_at AS recordedAt, p.observation_state AS observation, CONVERT(varchar(19), p.observation_id) AS observationId,
  p.observed_at AS observedAt, p.issue_count AS issueCount${
  contents ? ', p.contents, p.contents_final AS contentsFinal, p.comparison_version AS comparisonVersion' : ''}`;

function pointOf(row: PointRow): TimelinePointRecord {
  const { runId, eventAt, recordedAt, observedAt, contents, ...rest } = row;
  return {
    ...rest,
    runId: runId === null ? null : Number(runId),
    eventAt: eventAt.getTime(),
    recordedAt: recordedAt.getTime(),
    observedAt: observedAt?.getTime() ?? null,
    ...(contents === undefined ? {} : { contents: contents === null ? null : JSON.parse(contents) as FactoryTimelineContents }),
  };
}

const headerOf = (row: HeaderRow): TimelineObservationHeader =>
  ({ id: row.id, firstSeenAt: row.firstSeenAt.getTime(), lastSeenAt: row.lastSeenAt.getTime(), complete: row.complete });

/**
 * Writers of one project's release history take turns. Without it their range locks deadlock, and GitHub does not send a
 * failed webhook again by itself. Needs `@projectId` and an open transaction.
 */
const takeTurn = `DECLARE @turn int, @resource nvarchar(255) = CONCAT(N'factory-release-history:', @projectId);
  EXEC @turn = sp_getapplock @Resource = @resource, @LockMode = N'Exclusive', @LockOwner = N'Transaction', @LockTimeout = 15000;
  IF @turn < 0 THROW 51178, N'Factory release history is busy', 1;`;

const forgetComparison = `contents = NULL, contents_final = 0, issue_count = NULL, base_point_id = NULL, base_event_at = NULL,
  comparison_version = later.comparison_version + 1, evidence_attempted_at = NULL`;

/** Release @id changed what it delivered or when: those compared with it, or past where it now stands, are compared again. */
const compareLaterAgain = `UPDATE later SET ${forgetComparison}
  FROM dbo.factory_release_points AS changed
  INNER JOIN dbo.factory_release_points AS later
    ON later.project_id = changed.project_id AND later.repository = changed.repository AND later.id <> changed.id
  WHERE changed.id = @id AND (later.base_point_id = changed.id OR (later.target = changed.target
    AND (later.event_at > changed.event_at OR (later.event_at = changed.event_at AND later.id > changed.id))
    AND (later.base_event_at IS NULL OR later.base_event_at < changed.event_at
      OR (later.base_event_at = changed.event_at AND later.base_point_id < changed.id))));`;

/** Releases of the same target that happened before the one at @eventAt with @id. */
const earlier = (alias: string) => `${alias}.project_id = @projectId AND ${alias}.repository = @repository
  AND ${alias}.target = @target AND (${alias}.event_at < @eventAt OR (${alias}.event_at = @eventAt AND ${alias}.id < @id))`;

/** The recorded workflow runs of one release target. */
const runsOf: Readonly<Record<string, string>> = {
  TestFlight: "w.workflow LIKE N'Upload TestFlight build %'",
  Deploy: "LOWER(w.workflow) IN (N'deploy', N'.github/workflows/deploy.yml')",
  'Runner deploy': "LOWER(w.workflow) IN (N'runner deploy', N'.github/workflows/runner-deploy.yml')",
};

/**
 * Writes the release in the webhook's own transaction, so a redelivery, a retry (a new attempt) and a late event are all
 * decided by the database, never by whether anyone opened the page.
 */
export async function recordReleasePoint(
  transaction: sql.Transaction, repository: string, event: ReleasePointEvent, recordedAt: Date,
): Promise<void> {
  await new sql.Request(transaction)
    .input('repository', sql.NVarChar(140), repository)
    .input('source', sql.VarChar(10), event.source)
    .input('sourceId', sql.BigInt, event.sourceId)
    .input('attempt', sql.Int, event.attempt)
    .input('runId', sql.BigInt, event.runId)
    .input('kind', sql.VarChar(10), event.kind)
    .input('target', sql.NVarChar(40), event.target)
    .input('outcome', sql.VarChar(9), event.outcome)
    .input('delivery', sql.VarChar(11), event.delivery)
    .input('detail', sql.NVarChar(300), event.deliveryDetail)
    .input('checked', sql.Bit, event.deliveryChecked)
    .input('build', sql.Int, event.build)
    .input('sha', sql.Char(40), event.sha)
    .input('url', sql.NVarChar(300), event.url)
    .input('eventAt', sql.DateTime2, new Date(event.eventAt))
    .input('recordedAt', sql.DateTime2, recordedAt)
    .query(`DECLARE @projectId bigint = (SELECT id FROM dbo.projects WHERE repo = @repository);
      DECLARE @id bigint, @echo bit = 0;
      IF @projectId IS NOT NULL
      BEGIN
        ${takeTurn}
      END;
      -- A deployment that only echoes a release run, or belongs to a cancelled one, is not a release of its own. Read for
      -- deployments alone: a run's own webhook would otherwise share-lock the run it is about to write.
      IF @source = 'deployment'
        IF EXISTS (SELECT 1 FROM dbo.factory_release_points
            WHERE project_id = @projectId AND repository = @repository AND source = 'run' AND run_id = @runId)
          OR EXISTS (SELECT 1 FROM dbo.workflow_runs
            WHERE project_id = @projectId AND github_run_id = @runId AND conclusion = N'cancelled')
          SET @echo = 1;
      IF @projectId IS NOT NULL AND @echo = 0
      BEGIN
        IF @source = 'run'
        BEGIN
          UPDATE later SET ${forgetComparison} FROM dbo.factory_release_points AS later
            INNER JOIN dbo.factory_release_points AS echo ON echo.id = later.base_point_id
            WHERE echo.project_id = @projectId AND echo.source = 'deployment' AND echo.run_id = @runId;
          DELETE FROM dbo.factory_release_points WHERE project_id = @projectId AND source = 'deployment' AND run_id = @runId;
        END;
        IF @source = 'deployment'
          UPDATE dbo.factory_release_points SET @id = id, outcome = @outcome, delivery = @delivery, delivery_detail = @detail,
            event_at = @eventAt, recorded_at = @recordedAt, observation_state = 'pending', observation_id = NULL,
            observed_at = NULL, contents = NULL, contents_final = 0, issue_count = NULL, base_point_id = NULL,
            base_event_at = NULL, comparison_version = comparison_version + 1, evidence_attempted_at = NULL
          WHERE project_id = @projectId AND repository = @repository AND source = @source AND source_id = @sourceId
            AND attempt = @attempt AND event_at < @eventAt AND outcome <> @outcome;
        IF NOT EXISTS (SELECT 1 FROM dbo.factory_release_points WITH (UPDLOCK, HOLDLOCK)
          WHERE project_id = @projectId AND source = @source AND source_id = @sourceId AND attempt = @attempt)
        BEGIN
          INSERT INTO dbo.factory_release_points (project_id, repository, source, source_id, attempt, run_id, kind, target,
            outcome, delivery, delivery_detail, delivery_checked, build_number, head_sha, url, event_at, recorded_at)
          VALUES (@projectId, @repository, @source, @sourceId, @attempt, @runId, @kind, @target,
            @outcome, @delivery, @detail, @checked, @build, @sha, @url, @eventAt, @recordedAt);
          SET @id = SCOPE_IDENTITY();
          -- A release that turns up late means pictures taken after it happened may show it, so they are no longer anyone's.
          UPDATE dbo.factory_release_points SET observation_state = 'missed', observation_id = NULL, observed_at = NULL
          WHERE project_id = @projectId AND repository = @repository AND observation_state = 'observed' AND observed_at >= @eventAt
            AND event_at >= DATEADD(MINUTE, -${observationMaxLagMs / 60_000}, @eventAt)
            AND (event_at < @eventAt OR (event_at = @eventAt AND id < @id));
        END;
        IF @id IS NOT NULL
          ${compareLaterAgain}
      END;`);
}

export function createReleaseTimelineStore(pool: sql.ConnectionPool): ReleaseTimelineStore {
  const read = ({ projectId, repository }: TimelineScope) => databaseReadRequest(pool)
    .input('projectId', sql.BigInt, BigInt(projectId)).input('repository', sql.NVarChar(140), repository);
  const inScope = 'project_id = @projectId AND repository = @repository';
  return {
    async historySince(scope) {
      const { recordset } = await read(scope).query<{ since: Date | null }>(
        `SELECT MIN(first_seen_at) AS since FROM dbo.factory_observations WHERE ${inScope};`);
      return recordset[0]?.since?.getTime() ?? null;
    },
    async points(scope, { olderThan, limit, contents = false }) {
      const { recordset } = await read(scope)
        .input('cursor', sql.BigInt, olderThan === undefined ? null : BigInt(olderThan))
        .input('limit', sql.Int, limit)
        .query<PointRow | { unknownCursor: boolean }>(`DECLARE @cursorAt datetime2(3) = (
            SELECT event_at FROM dbo.factory_release_points WHERE ${inScope} AND id = @cursor);
          IF @cursor IS NOT NULL AND @cursorAt IS NULL SELECT CAST(1 AS bit) AS unknownCursor;
          ELSE SELECT TOP (@limit) ${pointColumns(contents)} FROM dbo.factory_release_points AS p
            WHERE p.project_id = @projectId AND p.repository = @repository
              AND (@cursor IS NULL OR p.event_at < @cursorAt OR (p.event_at = @cursorAt AND p.id < @cursor))
            ORDER BY p.event_at DESC, p.id DESC;`);
      return recordset[0] && 'unknownCursor' in recordset[0] ? null : (recordset as PointRow[]).map(pointOf);
    },
    async point(scope, id) {
      const { recordset } = await read(scope).input('id', sql.BigInt, BigInt(id)).query<PointRow>(
        `SELECT ${pointColumns(true)} FROM dbo.factory_release_points AS p
          WHERE p.project_id = @projectId AND p.repository = @repository AND p.id = @id;`);
      return recordset[0] ? pointOf(recordset[0]) : null;
    },
    async headers(scope, from) {
      const columns = 'CONVERT(varchar(19), id) AS id, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt, complete';
      const result = await read(scope).input('from', sql.DateTime2, new Date(from)).query<HeaderRow>(`
        SELECT TOP (${headerLimit}) ${columns} FROM dbo.factory_observations
          WHERE ${inScope} AND last_seen_at >= @from ORDER BY last_seen_at DESC, id DESC;
        SELECT TOP (1) ${columns} FROM dbo.factory_observations
          WHERE ${inScope} AND last_seen_at < @from ORDER BY last_seen_at DESC, id DESC;`);
      const [recent = [], before = []] = result.recordsets as unknown as HeaderRow[][];
      // A cut list must not look like it was continuous back to the older row.
      return [...recent, ...recent.length === headerLimit ? [] : before].map(headerOf);
    },
    async observations(scope, ids) {
      if (ids.length === 0) return new Map();
      const { recordset } = await read(scope).input('ids', sql.NVarChar(sql.MAX), JSON.stringify(ids))
        .query<HeaderRow & { members: string }>(`SELECT CONVERT(varchar(19), o.id) AS id, o.first_seen_at AS firstSeenAt,
            o.last_seen_at AS lastSeenAt, o.complete, o.members
          FROM dbo.factory_observations AS o
          INNER JOIN OPENJSON(@ids) WITH (id bigint '$') AS wanted ON wanted.id = o.id
          WHERE o.project_id = @projectId AND o.repository = @repository;`);
      return new Map(recordset.map((row): [string, TimelineObservation] =>
        [row.id, { ...headerOf(row), members: JSON.parse(row.members) as TimelineMember[] }]));
    },
    async observe(scope, incoming, attach) {
      const transaction = new sql.Transaction(pool);
      // The turn taken below keeps writers apart, so no range locks are needed that readers could deadlock with.
      await transaction.begin(sql.ISOLATION_LEVEL.READ_COMMITTED);
      try {
        const request = () => new sql.Request(transaction).input('projectId', sql.BigInt, BigInt(scope.projectId))
          .input('repository', sql.NVarChar(140), scope.repository);
        await request().query(takeTurn);
        const newest = (await request().query<HeaderRow & { signature: string }>(`SELECT TOP (1) CONVERT(varchar(19), id) AS id,
            first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt, complete, signature
          FROM dbo.factory_observations WHERE ${inScope}
          ORDER BY last_seen_at DESC, id DESC;`)).recordset[0];
        const step = observationStep(newest ? { ...headerOf(newest), signature: newest.signature } : null, incoming);
        if (step === 'ignore') {
          await transaction.commit();
          return null;
        }
        const values = () => request()
          .input('observedAt', sql.DateTime2, new Date(incoming.observedAt))
          .input('complete', sql.Bit, incoming.complete)
          .input('members', sql.NVarChar(sql.MAX), JSON.stringify(incoming.members));
        let id: string;
        if (step === 'extend') {
          id = newest!.id;
          await values().input('id', sql.BigInt, BigInt(id)).query(`UPDATE dbo.factory_observations SET
              last_seen_at = CASE WHEN @observedAt > last_seen_at THEN @observedAt ELSE last_seen_at END,
              members = CASE WHEN @observedAt >= last_seen_at THEN @members ELSE members END
            WHERE ${inScope} AND id = @id;`);
        } else {
          id = (await values()
            .input('signature', sql.Char(64), observationSignature(incoming.members))
            .input('retain', sql.DateTime2, new Date(incoming.observedAt - observationRetentionMs))
            .query<{ id: string }>(`DELETE TOP (50) o FROM dbo.factory_observations AS o
              WHERE o.project_id = @projectId AND o.last_seen_at < @retain
                AND NOT EXISTS (SELECT 1 FROM dbo.factory_release_points AS p WHERE p.observation_id = o.id);
            INSERT INTO dbo.factory_observations
                (project_id, repository, first_seen_at, last_seen_at, signature, complete, members)
              VALUES (@projectId, @repository, @observedAt, @observedAt, @signature, @complete, @members);
            SELECT CONVERT(varchar(19), SCOPE_IDENTITY()) AS id;`)).recordset[0]!.id;
        }
        if (attach) {
          // Only releases within the lag can still take a picture; older waiting ones are told as missed when read.
          const { recordset } = await request()
            .input('since', sql.DateTime2, new Date(incoming.observedAt - observationMaxLagMs))
            .query<{
              id: string; eventAt: Date; recordedAt: Date; observation: TimelinePointRecord['observation']; complete: boolean | null;
            }>(`SELECT CONVERT(varchar(19), p.id) AS id, p.event_at AS eventAt, p.recorded_at AS recordedAt,
                p.observation_state AS observation, o.complete
              FROM dbo.factory_release_points AS p
              LEFT JOIN dbo.factory_observations AS o ON o.id = p.observation_id
              WHERE p.project_id = @projectId AND p.repository = @repository AND p.event_at >= @since;`);
          const releases = recordset.map((row) => ({ ...row, eventAt: row.eventAt.getTime(), recordedAt: row.recordedAt.getTime() }));
          for (const release of releases) {
            // A partial picture is replaced by a complete one while that can still be this release's.
            const upgrade = release.observation === 'observed' && release.complete === false && incoming.complete;
            if (release.observation !== 'pending' && !upgrade) continue;
            const decision = attachDecision(release, releases, incoming);
            if (decision === 'wait' || (decision === 'missed' && upgrade)) continue;
            await request().input('pointId', sql.BigInt, BigInt(release.id))
              .input('state', sql.VarChar(8), decision === 'attach' ? 'observed' : 'missed')
              .input('observationId', sql.BigInt, decision === 'attach' ? BigInt(id) : null)
              .input('observedAt', sql.DateTime2, decision === 'attach' ? new Date(incoming.observedAt) : null)
              .query(`UPDATE dbo.factory_release_points
                SET observation_state = @state, observation_id = @observationId, observed_at = @observedAt
                WHERE project_id = @projectId AND id = @pointId;`);
          }
        }
        await transaction.commit();
        return id;
      } catch (error) {
        await transaction.rollback().catch(() => undefined);
        throw error;
      }
    },
    async hasPending(scope) {
      const { recordset } = await read(scope)
        .input('since', sql.DateTime2, new Date(Date.now() - observationMaxLagMs))
        .query(`SELECT TOP (1) 1 AS pending FROM dbo.factory_release_points
          WHERE ${inScope} AND observation_state = 'pending' AND event_at >= @since;`);
      return recordset.length > 0;
    },
    async unchecked(scope, limit, triedBefore) {
      const { recordset } = await read(scope).input('limit', sql.Int, limit)
        .input('triedBefore', sql.DateTime2, new Date(triedBefore))
        .query<PointRow>(`SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
          SELECT TOP (@limit) ${pointColumns(false)} FROM dbo.factory_release_points AS p
          WHERE p.project_id = @projectId AND p.repository = @repository
            AND (p.evidence_attempted_at IS NULL OR p.evidence_attempted_at <= @triedBefore)
            AND (p.delivery_checked = 0 OR (p.contents_final = 0 AND NOT EXISTS (
              SELECT 1 FROM dbo.factory_release_points AS e
              WHERE e.project_id = p.project_id AND e.repository = p.repository AND e.target = p.target AND e.delivery_checked = 0
                AND (e.event_at < p.event_at OR (e.event_at = p.event_at AND e.id < p.id)))))
          ORDER BY p.evidence_attempted_at, p.event_at, p.id;`);
      return recordset.map(pointOf);
    },
    async saveDelivery(pointId, delivery, detail) {
      await pool.request().input('id', sql.BigInt, BigInt(pointId)).input('delivery', sql.VarChar(11), delivery)
        .input('detail', sql.NVarChar(300), detail)
        // The project is read before the transaction: a pooled connection can still be SERIALIZABLE and would hold that row.
        .query(`SET XACT_ABORT ON;
          DECLARE @projectId bigint = (SELECT project_id FROM dbo.factory_release_points WHERE id = @id);
          BEGIN TRANSACTION;
          ${takeTurn}
          UPDATE dbo.factory_release_points SET delivery = @delivery, delivery_detail = @detail, delivery_checked = 1,
            evidence_attempted_at = NULL WHERE id = @id;
          ${compareLaterAgain}
          COMMIT;`);
    },
    async baseline(scope, point) {
      const runs = runsOf[point.target] ?? '1 = 0';
      const { recordset } = await read(scope)
        .input('target', sql.NVarChar(40), point.target)
        .input('eventAt', sql.DateTime2, new Date(point.eventAt))
        .input('id', sql.BigInt, BigInt(point.id))
        .query<{
          baseId: string | null; baseAt: Date | null; sha: string | null; waiting: boolean; unconfirmed: boolean;
        }>(`
          DECLARE @baseId bigint, @baseAt datetime2(3), @sha char(40);
          SELECT TOP (1) @baseId = p.id, @baseAt = p.event_at, @sha = p.head_sha FROM dbo.factory_release_points AS p
            WHERE ${earlier('p')} AND p.delivery_checked = 1 AND p.delivery IN ('uploaded', 'live')
            ORDER BY p.event_at DESC, p.id DESC;
          SELECT CONVERT(varchar(19), @baseId) AS baseId, @baseAt AS baseAt, @sha AS sha,
            CAST(CASE WHEN EXISTS (SELECT 1 FROM dbo.factory_release_points AS e WHERE ${earlier('e')} AND e.delivery_checked = 0)
              THEN 1 ELSE 0 END AS bit) AS waiting,
            CAST(CASE WHEN EXISTS (SELECT 1 FROM dbo.factory_release_points AS u
                WHERE ${earlier('u')} AND u.outcome = 'success' AND u.delivery = 'unconfirmed'
                  AND (u.event_at > @baseAt OR (u.event_at = @baseAt AND u.id > @baseId)))
              -- A successful run no release was recorded for, as while an older backend was serving.
              OR EXISTS (SELECT 1 FROM dbo.workflow_runs AS w
                WHERE w.project_id = @projectId AND ${runs} AND w.conclusion = N'success'
                  AND w.completed_at > @baseAt AND w.completed_at < @eventAt AND NOT EXISTS (
                    SELECT 1 FROM dbo.factory_release_points AS r WHERE r.project_id = @projectId AND r.run_id = w.github_run_id))
              THEN 1 ELSE 0 END AS bit) AS unconfirmed;`);
      const row = recordset[0]!;
      const result: ReleaseBaseline = row.waiting ? { waiting: true } : {
        waiting: false,
        base: row.baseId && row.baseAt && row.sha ? { id: row.baseId, sha: row.sha, eventAt: row.baseAt.getTime() } : null,
        unconfirmed: row.unconfirmed,
      };
      return result;
    },
    async saveContents(point, contents, { base, final }) {
      // One row by key, so it can wait for a writer but never deadlock with one.
      await pool.request().input('id', sql.BigInt, BigInt(point.id))
        .input('version', sql.Int, point.comparisonVersion ?? 0)
        .input('contents', sql.NVarChar(sql.MAX), JSON.stringify(contents))
        .input('issueCount', sql.Int, issueCountOf(contents))
        .input('final', sql.Bit, final)
        .input('baseId', sql.BigInt, base === null ? null : BigInt(base.id))
        .input('baseAt', sql.DateTime2, base === null ? null : new Date(base.eventAt))
        .query(`UPDATE dbo.factory_release_points SET contents = @contents, issue_count = @issueCount, contents_final = @final,
            base_point_id = @baseId, base_event_at = @baseAt
          WHERE id = @id AND comparison_version = @version;`);
    },
    async deferEvidence(pointId, at) {
      await pool.request().input('id', sql.BigInt, BigInt(pointId)).input('at', sql.DateTime2, new Date(at))
        .query('UPDATE dbo.factory_release_points SET evidence_attempted_at = @at WHERE id = @id;');
    },
  };
}
