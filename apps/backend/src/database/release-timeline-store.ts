import sql from 'mssql';
import type { FactoryTimelineContents } from '@jarvis/contracts';
import {
  attachDecision, issueCountOf, observationMaxLagMs, observationSignature, observationStep, type ReleaseTimelineStore,
  type TimelineMember, type TimelineObservation, type TimelineObservationHeader, type TimelinePointRecord,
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
  issueCount: number | null; contents?: string | null;
}

interface HeaderRow { id: string; firstSeenAt: Date; lastSeenAt: Date; complete: boolean }

const pointColumns = (contents: boolean) => `CONVERT(varchar(19), p.id) AS id, p.kind, p.target, p.outcome, p.delivery,
  p.delivery_detail AS deliveryDetail, p.delivery_checked AS deliveryChecked, p.build_number AS build,
  CONVERT(varchar(19), p.run_id) AS runId, p.attempt, p.head_sha AS sha, p.url, p.event_at AS eventAt,
  p.recorded_at AS recordedAt, p.observation_state AS observation, CONVERT(varchar(19), p.observation_id) AS observationId,
  p.observed_at AS observedAt, p.issue_count AS issueCount${contents ? ', p.contents' : ''}`;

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
      -- A deployment that only echoes a release run, or belongs to a cancelled one, is not a release of its own.
      IF @projectId IS NOT NULL AND NOT (@source = 'deployment' AND (EXISTS (
          SELECT 1 FROM dbo.factory_release_points WHERE project_id = @projectId AND source = 'run' AND run_id = @runId)
        OR EXISTS (SELECT 1 FROM dbo.workflow_runs
          WHERE project_id = @projectId AND github_run_id = @runId AND conclusion = N'cancelled')))
      BEGIN
        IF @source = 'run'
          DELETE FROM dbo.factory_release_points WHERE project_id = @projectId AND source = 'deployment' AND run_id = @runId;
        IF @source = 'deployment'
          UPDATE dbo.factory_release_points SET outcome = @outcome, delivery = @delivery, delivery_detail = @detail,
            event_at = @eventAt, recorded_at = @recordedAt, observation_state = 'pending', observation_id = NULL, observed_at = NULL
          WHERE project_id = @projectId AND source = @source AND source_id = @sourceId AND attempt = @attempt
            AND event_at < @eventAt AND outcome <> @outcome;
        IF NOT EXISTS (SELECT 1 FROM dbo.factory_release_points WITH (UPDLOCK, HOLDLOCK)
          WHERE project_id = @projectId AND source = @source AND source_id = @sourceId AND attempt = @attempt)
        BEGIN
          INSERT INTO dbo.factory_release_points (project_id, source, source_id, attempt, run_id, kind, target, outcome,
            delivery, delivery_detail, delivery_checked, build_number, head_sha, url, event_at, recorded_at)
          VALUES (@projectId, @source, @sourceId, @attempt, @runId, @kind, @target, @outcome,
            @delivery, @detail, @checked, @build, @sha, @url, @eventAt, @recordedAt);
          DECLARE @id bigint = SCOPE_IDENTITY();
          -- A release that turns up late means pictures taken after it happened may show it, so they are no longer anyone's.
          UPDATE dbo.factory_release_points SET observation_state = 'missed', observation_id = NULL, observed_at = NULL
          WHERE project_id = @projectId AND observation_state = 'observed' AND observed_at >= @eventAt
            AND event_at >= DATEADD(MINUTE, -${observationMaxLagMs / 60_000}, @eventAt)
            AND (event_at < @eventAt OR (event_at = @eventAt AND id < @id));
        END;
      END;`);
}

export function createReleaseTimelineStore(pool: sql.ConnectionPool): ReleaseTimelineStore {
  const read = (projectId: string) => databaseReadRequest(pool).input('projectId', sql.BigInt, BigInt(projectId));
  return {
    async historySince(projectId) {
      const { recordset } = await read(projectId).query<{ since: Date | null }>(
        'SELECT MIN(first_seen_at) AS since FROM dbo.factory_observations WHERE project_id = @projectId;');
      return recordset[0]?.since?.getTime() ?? null;
    },
    async points(projectId, { olderThan, limit, contents = false }) {
      const { recordset } = await read(projectId)
        .input('cursor', sql.BigInt, olderThan === undefined ? null : BigInt(olderThan))
        .input('limit', sql.Int, limit)
        .query<PointRow | { unknownCursor: boolean }>(`DECLARE @cursorAt datetime2(3) = (
            SELECT event_at FROM dbo.factory_release_points WHERE project_id = @projectId AND id = @cursor);
          IF @cursor IS NOT NULL AND @cursorAt IS NULL SELECT CAST(1 AS bit) AS unknownCursor;
          ELSE SELECT TOP (@limit) ${pointColumns(contents)} FROM dbo.factory_release_points AS p
            WHERE p.project_id = @projectId
              AND (@cursor IS NULL OR p.event_at < @cursorAt OR (p.event_at = @cursorAt AND p.id < @cursor))
            ORDER BY p.event_at DESC, p.id DESC;`);
      return recordset[0] && 'unknownCursor' in recordset[0] ? null : (recordset as PointRow[]).map(pointOf);
    },
    async point(projectId, id) {
      const { recordset } = await read(projectId).input('id', sql.BigInt, BigInt(id)).query<PointRow>(
        `SELECT ${pointColumns(true)} FROM dbo.factory_release_points AS p WHERE p.project_id = @projectId AND p.id = @id;`);
      return recordset[0] ? pointOf(recordset[0]) : null;
    },
    async headers(projectId, from) {
      const columns = 'CONVERT(varchar(19), id) AS id, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt, complete';
      const result = await read(projectId).input('from', sql.DateTime2, new Date(from)).query<HeaderRow>(`
        SELECT TOP (${headerLimit}) ${columns} FROM dbo.factory_observations
          WHERE project_id = @projectId AND last_seen_at >= @from ORDER BY last_seen_at DESC, id DESC;
        SELECT TOP (1) ${columns} FROM dbo.factory_observations
          WHERE project_id = @projectId AND last_seen_at < @from ORDER BY last_seen_at DESC, id DESC;`);
      const [recent = [], before = []] = result.recordsets as unknown as HeaderRow[][];
      // A cut list must not look like it was continuous back to the older row.
      return [...recent, ...recent.length === headerLimit ? [] : before].map(headerOf);
    },
    async observations(projectId, ids) {
      if (ids.length === 0) return new Map();
      const { recordset } = await read(projectId).input('ids', sql.NVarChar(sql.MAX), JSON.stringify(ids))
        .query<HeaderRow & { members: string }>(`SELECT CONVERT(varchar(19), o.id) AS id, o.first_seen_at AS firstSeenAt,
            o.last_seen_at AS lastSeenAt, o.complete, o.members
          FROM dbo.factory_observations AS o
          INNER JOIN OPENJSON(@ids) WITH (id bigint '$') AS wanted ON wanted.id = o.id
          WHERE o.project_id = @projectId;`);
      return new Map(recordset.map((row): [string, TimelineObservation] =>
        [row.id, { ...headerOf(row), members: JSON.parse(row.members) as TimelineMember[] }]));
    },
    async observe(projectId, incoming, attach) {
      const transaction = new sql.Transaction(pool);
      await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
      try {
        const request = () => new sql.Request(transaction).input('projectId', sql.BigInt, BigInt(projectId));
        const newest = (await request().query<HeaderRow & { signature: string }>(`SELECT TOP (1) CONVERT(varchar(19), id) AS id,
            first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt, complete, signature
          FROM dbo.factory_observations WITH (UPDLOCK, HOLDLOCK) WHERE project_id = @projectId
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
              complete = CASE WHEN complete = 1 THEN 1 ELSE @complete END,
              members = CASE WHEN @observedAt >= last_seen_at THEN @members ELSE members END
            WHERE project_id = @projectId AND id = @id;`);
        } else {
          id = (await values()
            .input('signature', sql.Char(64), observationSignature(incoming.members))
            .input('retain', sql.DateTime2, new Date(incoming.observedAt - observationRetentionMs))
            .query<{ id: string }>(`DELETE TOP (50) o FROM dbo.factory_observations AS o
              WHERE o.project_id = @projectId AND o.last_seen_at < @retain
                AND NOT EXISTS (SELECT 1 FROM dbo.factory_release_points AS p WHERE p.observation_id = o.id);
            INSERT INTO dbo.factory_observations (project_id, first_seen_at, last_seen_at, signature, complete, members)
              VALUES (@projectId, @observedAt, @observedAt, @signature, @complete, @members);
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
              FROM dbo.factory_release_points AS p WITH (UPDLOCK, HOLDLOCK)
              LEFT JOIN dbo.factory_observations AS o ON o.id = p.observation_id
              WHERE p.project_id = @projectId AND p.event_at >= @since;`);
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
    async hasPending(projectId) {
      const { recordset } = await read(projectId)
        .input('since', sql.DateTime2, new Date(Date.now() - observationMaxLagMs))
        .query(`SELECT TOP (1) 1 AS pending FROM dbo.factory_release_points
          WHERE project_id = @projectId AND observation_state = 'pending' AND event_at >= @since;`);
      return recordset.length > 0;
    },
    async unchecked(projectId, limit) {
      const { recordset } = await read(projectId).input('limit', sql.Int, limit).query<PointRow>(
        `SELECT TOP (@limit) ${pointColumns(true)} FROM dbo.factory_release_points AS p
          WHERE p.project_id = @projectId AND (p.delivery_checked = 0 OR p.contents IS NULL)
          ORDER BY p.event_at DESC, p.id DESC;`);
      return recordset.map(pointOf);
    },
    async saveDelivery(pointId, delivery, detail) {
      await pool.request().input('id', sql.BigInt, BigInt(pointId)).input('delivery', sql.VarChar(11), delivery)
        .input('detail', sql.NVarChar(300), detail)
        .query(`UPDATE dbo.factory_release_points SET delivery = @delivery, delivery_detail = @detail, delivery_checked = 1
          WHERE id = @id;`);
    },
    async saveContents(pointId, contents) {
      await pool.request().input('id', sql.BigInt, BigInt(pointId))
        .input('contents', sql.NVarChar(sql.MAX), JSON.stringify(contents))
        .input('issueCount', sql.Int, issueCountOf(contents))
        .query('UPDATE dbo.factory_release_points SET contents = @contents, issue_count = @issueCount WHERE id = @id;');
    },
    async previousDelivered(projectId, point) {
      // Before recording began, the stored workflow runs still name the source of an earlier release.
      const workflows = point.target === 'TestFlight' ? "w.workflow LIKE N'Upload TestFlight build %'"
        : point.target === 'Deploy' ? "LOWER(w.workflow) IN (N'deploy', N'.github/workflows/deploy.yml')"
          : point.target === 'Runner deploy' ? "LOWER(w.workflow) IN (N'runner deploy', N'.github/workflows/runner-deploy.yml')"
            : '1 = 0';
      const { recordset } = await read(projectId)
        .input('target', sql.NVarChar(40), point.target)
        .input('eventAt', sql.DateTime2, new Date(point.eventAt))
        .query<{ sha: string }>(`SELECT TOP (1) sha FROM (
            SELECT 0 AS preference, p.head_sha AS sha, p.event_at AS finished FROM dbo.factory_release_points AS p
              WHERE p.project_id = @projectId AND p.target = @target AND p.event_at < @eventAt
                AND (p.delivery IN ('uploaded', 'live') OR (p.outcome = 'success' AND p.delivery = 'unconfirmed'))
            UNION ALL
            SELECT 1, w.head_sha, w.completed_at FROM dbo.workflow_runs AS w
              WHERE w.project_id = @projectId AND ${workflows} AND w.conclusion = N'success' AND w.completed_at < @eventAt
                AND NOT EXISTS (SELECT 1 FROM dbo.factory_release_points AS p
                  WHERE p.project_id = @projectId AND p.run_id = w.github_run_id)
          ) AS earlier ORDER BY preference, finished DESC;`);
      return recordset[0]?.sha ?? null;
    },
  };
}
