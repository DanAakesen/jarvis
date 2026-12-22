import type { FactoryOverviewRollout } from '@jarvis/contracts';
import type { GitHubActionsDeploymentRun } from '../github/actions-runs.js';
import type { DeploymentRecord, ReleaseRecord, ReleaseViewRecords } from './release-view.js';

/** How long a merge may sit without a deployment trigger before "nothing to deploy" is considered. */
export const rolloutGraceMs = 30 * 60 * 1000;
/** A deployment still running this long after the merge is not "in progress" any more: it is shown as unconfirmed so a stuck run is never hidden. */
export const rolloutStuckMs = 3 * 60 * 60 * 1000;
const deployWorkflows = new Set(['deploy', 'deploy.yml', '.github/workflows/deploy.yml']);

export interface RolloutInput {
  readonly mergeSha: string;
  /** When the merge happened; the closing time of the linked issue is a close proxy. */
  readonly mergedAt: number;
  readonly now: number;
  readonly records: ReleaseViewRecords;
  /** GitHub Actions answer for this commit: `undefined` = not asked, `null` = asked and no Deploy run exists. */
  readonly actionsRun?: GitHubActionsDeploymentRun | null;
}

export interface RolloutResolution extends FactoryOverviewRollout {
  /** True when only a GitHub Actions lookup can tell "nothing was deployed" from "the event was lost". */
  readonly needsActionsLookup: boolean;
}

function answer(
  status: FactoryOverviewRollout['status'],
  basis: FactoryOverviewRollout['basis'],
  sha: string | null,
  detail: string,
  needsActionsLookup = false,
): RolloutResolution {
  return { status, basis, sha, detail, needsActionsLookup };
}

function latestProduction(deployments: readonly DeploymentRecord[], release: ReleaseRecord): DeploymentRecord | undefined {
  return deployments
    .filter((item) => item.releaseId === release.id && item.environment.toLowerCase() === 'production')
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at) || right.id.localeCompare(left.id))[0];
}

/**
 * Decides whether a merged commit is live. Main is linear, so a later release that is live contains the commit
 * even when its own Deploy run was cancelled in favour of the newer one.
 */
export function resolveRollout(input: RolloutInput): RolloutResolution {
  const sha = input.mergeSha.toLowerCase();
  const { releases, deployments, workflowRuns } = input.records;
  const isLive = (release: ReleaseRecord) =>
    release.status === 'released' && latestProduction(deployments, release)?.status === 'success';
  const byCreation = [...releases].sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
  const exact = byCreation.filter((release) => release.sha.toLowerCase() === sha).at(-1);
  if (exact && isLive(exact)) return answer('verified', 'exact', exact.sha, 'Live in production');

  const anchor = exact ? Date.parse(exact.createdAt) : input.mergedAt;
  const stalled = input.now - anchor > rolloutStuckMs;
  const rolling = (basis: FactoryOverviewRollout['basis'], rolloutSha: string | null, detail: string) => stalled
    ? answer('unknown', basis, rolloutSha, 'The deployment has not finished three hours after the merge')
    : answer('pending', basis, rolloutSha, detail);
  const later = byCreation.find((release) => release !== exact && Date.parse(release.createdAt) > anchor && isLive(release));
  if (later) return answer('verified', 'later_release', later.sha, 'Live in a later production release');

  const runs = workflowRuns.filter((run) =>
    deployWorkflows.has(run.workflow.toLowerCase()) && run.headSha.toLowerCase() === sha);
  const exactDeployment = exact ? latestProduction(deployments, exact) : undefined;
  if (exact?.status === 'failed' || exactDeployment?.status === 'failure' ||
      runs.some((run) => run.status === 'completed' && run.conclusion === 'failure')) {
    return answer('failed', 'exact', sha, 'The production deployment of this merge failed');
  }
  if (runs.some((run) => run.status !== 'completed') || exact?.status === 'deploying' ||
      exactDeployment?.status === 'queued' || exactDeployment?.status === 'in_progress') {
    return rolling('exact', sha, 'Deploying to production');
  }

  if (runs.some((run) => run.status === 'completed' && run.conclusion === 'cancelled')) {
    const newerRuns = workflowRuns
      .filter((run) => deployWorkflows.has(run.workflow.toLowerCase()) && run.headSha.toLowerCase() !== sha &&
        Date.parse(run.startedAt ?? run.completedAt ?? '') > anchor)
      .sort((left, right) => Date.parse(right.startedAt ?? right.completedAt ?? '') -
        Date.parse(left.startedAt ?? left.completedAt ?? ''));
    if (newerRuns.some((run) => run.status !== 'completed')) {
      return rolling('later_release', null, 'A newer deployment includes this merge and is still running');
    }
    if (newerRuns[0]?.conclusion === 'failure') {
      return answer('failed', 'later_release', null, 'The newer deployment that replaced this one failed');
    }
  }

  const age = input.now - anchor;
  const lookedUp = input.actionsRun;
  if (runs.some((run) => run.status === 'completed' && run.conclusion === 'success')) {
    if (age < rolloutGraceMs) {
      return answer('pending', 'exact', sha, 'The Deploy workflow finished; waiting for production confirmation');
    }
    // A lost deployment event leaves a green run without a production record; ask GitHub once.
    if (lookedUp === undefined) {
      return answer('unknown', 'exact', sha, 'The Deploy workflow finished; confirming production with GitHub', true);
    }
    return lookedUp?.status === 'completed' && lookedUp.conclusion === 'success'
      ? answer('verified', 'exact', sha, 'The Deploy workflow succeeded')
      : answer('unknown', 'exact', sha, 'The Deploy workflow finished but production confirmation is missing');
  }

  if (age < rolloutGraceMs) return answer('pending', 'none', sha, 'Waiting for the deployment to start');
  if (lookedUp === undefined) {
    return answer('unknown', 'no_deploy_run', sha, 'Checking whether this merge needed a deployment', true);
  }
  if (lookedUp === null) return answer('not_required', 'no_deploy_run', sha, 'This merge did not trigger a deployment');
  if (lookedUp.status === 'completed') {
    if (lookedUp.conclusion === 'success') return answer('verified', 'exact', sha, 'The Deploy workflow succeeded');
    if (lookedUp.conclusion === 'failure') return answer('failed', 'exact', sha, 'The Deploy workflow failed');
    return answer('unknown', 'exact', sha, 'The Deploy run did not complete');
  }
  return rolling('exact', sha, 'Deploying to production');
}
