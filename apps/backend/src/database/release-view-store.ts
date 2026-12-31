import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';
import { RELEASE_LIST_LIMIT } from '../factory/release-view.js';
import type {
  DeploymentRecord, PullRequestRecord, ReleaseRecord, ReleaseViewStore, WorkflowRunRecord,
} from '../factory/release-view.js';

interface ReleaseRow extends Omit<ReleaseRecord, 'createdAt' | 'releasedAt'> {
  createdAt: Date;
  releasedAt: Date | null;
}

interface PullRequestRow extends PullRequestRecord {
  taskId: string | null;
}

interface WorkflowRunRow extends Omit<WorkflowRunRecord, 'startedAt' | 'completedAt'> {
  startedAt: Date | null;
  completedAt: Date | null;
}

interface DeploymentRow extends Omit<DeploymentRecord, 'at'> {
  at: Date;
}

function iso(value: Date | null): string | null {
  return value?.toISOString() ?? null;
}

export function createReleaseViewStore(pool: sql.ConnectionPool): ReleaseViewStore {
  return {
    async projectForRelease(releaseId) {
      const { recordset } = await databaseReadRequest(pool)
        .input('releaseId', sql.BigInt, BigInt(releaseId))
        .query<{ projectId: string }>(`SELECT CONVERT(varchar(19), p.id) AS projectId
          FROM dbo.releases AS r
          INNER JOIN dbo.projects AS p ON p.id = r.project_id
          WHERE r.id = @releaseId AND p.active = 1;`);
      return recordset[0]?.projectId ?? null;
    },
    async read(projectId) {
      // Deployment evidence of the listed releases is read even when newer runs have pushed it past the latest 100.
      const listed = `SELECT TOP (${RELEASE_LIST_LIMIT}) id FROM dbo.releases
          WHERE project_id = @projectId ORDER BY created_at DESC, id DESC`;
      // One batch on one connection: four parallel queries took most of the small pool from concurrent Factory reads.
      const result = await databaseReadRequest(pool).input('projectId', sql.BigInt, BigInt(projectId)).query(`
        SELECT TOP (${RELEASE_LIST_LIMIT}) CONVERT(varchar(19), r.id) AS id, version, sha, status,
          created_at AS createdAt, released_at AS releasedAt
          FROM dbo.releases AS r WHERE r.project_id = @projectId ORDER BY r.created_at DESC, r.id DESC;
        SELECT TOP (100) CONVERT(varchar(19), pr.id) AS id, pr.number,
          pr.branch, pr.head_sha AS headSha, pr.state, pr.checks,
          CONVERT(varchar(19), pr.task_id) AS taskId
          FROM dbo.pull_requests AS pr
          WHERE pr.project_id = @projectId ORDER BY pr.opened_at DESC, pr.id DESC;
        SELECT CONVERT(varchar(19), wr.github_run_id) AS id,
          wr.workflow, wr.[trigger] AS [trigger], wr.head_sha AS headSha, wr.status, wr.conclusion,
          wr.started_at AS startedAt, wr.completed_at AS completedAt,
          CONVERT(varchar(19), wr.release_id) AS releaseId, pr.number AS pullRequestNumber,
          CONVERT(varchar(19), pr.task_id) AS taskId
          FROM dbo.workflow_runs AS wr
          LEFT JOIN dbo.pull_requests AS pr ON pr.id = wr.pull_request_id
          WHERE wr.id IN (
            SELECT id FROM (SELECT TOP (100) id FROM dbo.workflow_runs WHERE project_id = @projectId
              ORDER BY COALESCE(started_at, completed_at) DESC, github_run_id DESC) AS recent
            UNION
            SELECT id FROM dbo.workflow_runs WHERE project_id = @projectId AND release_id IN (${listed})
              AND (workflow LIKE N'%deploy%' OR workflow LIKE N'Upload TestFlight build %' OR workflow = N'Release'))
          ORDER BY COALESCE(wr.started_at, wr.completed_at) DESC, wr.github_run_id DESC;
        SELECT TOP (200) CONVERT(varchar(19), d.github_deployment_id) AS id,
          CONVERT(varchar(19), d.release_id) AS releaseId, d.environment, d.status, d.at
          FROM dbo.deployments AS d
          WHERE d.release_id IN (${listed}) ORDER BY d.at DESC, d.github_deployment_id DESC;`);
      const [releases, pullRequests, workflowRuns, deployments] = result.recordsets as unknown as
        [ReleaseRow[], PullRequestRow[], WorkflowRunRow[], DeploymentRow[]];

      return {
        releases: releases.map((release) => ({
          ...release,
          createdAt: release.createdAt.toISOString(),
          releasedAt: iso(release.releasedAt),
        })),
        pullRequests,
        workflowRuns: workflowRuns.map((run) => ({
          ...run,
          startedAt: iso(run.startedAt),
          completedAt: iso(run.completedAt),
        })),
        deployments: deployments.map((deployment) => ({
          ...deployment,
          at: deployment.at.toISOString(),
        })),
      };
    },
  };
}
