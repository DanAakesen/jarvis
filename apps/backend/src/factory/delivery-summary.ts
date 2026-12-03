import type { FactoryDeliverySummary, FactoryFlowStep } from '@jarvis/contracts';
import type { FastifyInstance } from 'fastify';
import { createGitHubActionsRunClient } from '../github/actions-runs.js';
import type { WorkPullRequest } from './board.js';

export function describePullRequest(pull: WorkPullRequest): string {
  if (pull.state === 'merged') return 'Pull request merged';
  if (pull.state === 'closed') return 'Pull request closed without merging';
  if (pull.draft) return 'Draft pull request';
  if (pull.checksIncomplete) return 'Checks could not be verified';
  if (pull.checks === 'failed') return 'CI needs attention';
  if (pull.checks === 'pending') return 'Waiting for CI';
  return pull.mergeableState === 'clean' ? 'Ready for review and merge' : 'Checks passed · Review pull request';
}

export function pullRequestFlowStep(pull: WorkPullRequest): FactoryFlowStep {
  if (pull.state === 'merged') return 'merged';
  if (pull.state === 'closed' || pull.draft) return 'pull_request';
  return pull.checks === 'passed' && !pull.checksIncomplete ? 'review' : 'checks';
}

export async function readFactoryDelivery(
  app: Pick<FastifyInstance, 'taskStore' | 'projectStore' | 'githubAppTokenIssuer' | 'factoryBoardReader'>,
  taskId: string,
): Promise<FactoryDeliverySummary | null> {
  const task = await app.taskStore?.get(taskId, 0, 0);
  if (!task) return null;
  const project = (await app.projectStore?.list())?.find((item) => item.id === task.projectId);
  const savedPull = task.pullRequest;
  const issuer = app.githubAppTokenIssuer;
  let livePull: WorkPullRequest | null = null;
  if (savedPull && project && issuer && app.factoryBoardReader.readPullRequest) {
    try {
      const token = await issuer.issueForRepositoryRead(project.repo);
      livePull = await app.factoryBoardReader.readPullRequest(project.repo, token, savedPull.number);
    } catch { /* The linked PR remains available while GitHub recovers. */ }
  }

  let deployment: FactoryDeliverySummary['deployment'] = null;
  if (livePull?.state === 'merged' && livePull.mergeSha && project && issuer) {
    const run = await createGitHubActionsRunClient(issuer)
      .latestDeployment(project.repo, project.default_branch, undefined, livePull.mergeSha)
      .catch(() => null);
    deployment = {
      status: !run ? 'unknown' : run.status !== 'completed' ? 'pending' :
        run.conclusion === 'success' ? 'verified' : run.conclusion === 'skipped' ? 'unknown' : 'failed',
      url: run?.url ?? null,
    };
  }

  const checkRuns = livePull?.checkRuns ?? [];
  const failed = checkRuns.filter((check) => check.state === 'failed');
  const pending = checkRuns.filter((check) => check.state === 'pending');
  const graphCanMerge = livePull?.state === 'open' && !livePull.draft && !livePull.checksIncomplete &&
    livePull.checks === 'passed' && livePull.mergeableState === 'clean';
  const runnable = livePull?.state === 'open' && !pending.length && failed.some((check) => check.runId !== null);
  const canRerun = runnable && project && issuer?.readInstallationPermissions
    ? (await issuer.readInstallationPermissions(project.repo).catch(() => null))?.actions === 'write'
    : false;
  const active = project?.active === true && task.state !== 'Cancelled';
  const workerFinished = task.workerFinished || task.latestSessionEndReason === 'done' || task.state === 'Done';
  const workerState = workerFinished ? 'Finished' :
    task.latestSessionEndReason === 'crashed' ? 'Crashed' :
    task.latestSessionEndReason === 'idle_expired' ? 'Session expired' :
    task.state === 'NeedsAttention' ? 'Needs attention' :
    task.state === 'PauseRequested' ? 'Pausing' : task.state;

  let headline = livePull ? describePullRequest(livePull) : savedPull ? 'Pull request status unavailable' : workerState;
  let explanation = livePull ? null : savedPull ? 'Refresh to check GitHub again.' : task.activity;
  if (livePull?.state === 'open' && !livePull.checksIncomplete) {
    if (failed.length > 0) {
      explanation = pending.length ? 'Other checks are still running.' : canRerun
        ? 'Open the failed check for details or rerun its workflow here.'
        : 'Open the failed check for details and retry options.';
    } else if (pending.length > 0) {
      explanation = pending.slice(0, 3).map((check) => check.name).join(', ');
    } else if (graphCanMerge) {
      explanation = workerFinished ? 'CI passed. Review the changes, then merge when ready.' :
        'CI passed. Jarvis is still verifying the worker finished.';
    } else if (livePull.checks === 'passed' && livePull.mergeableState === 'behind') {
      explanation = 'The branch needs to be updated before it can merge.';
    } else if (livePull.checks === 'passed' && livePull.mergeableState === 'dirty') {
      explanation = 'The pull request has merge conflicts.';
    }
  }
  if (deployment) {
    headline = { verified: 'Deployed', failed: 'Deployment failed', pending: 'Deploying', unknown: 'Merged · deploy unverified' }[deployment.status];
  }

  const flowStep = livePull ? pullRequestFlowStep(livePull) : savedPull?.state === 'merged' ? 'merged' :
    savedPull ? 'pull_request' : task.state === 'Ready' || !task.startedAt ? 'queued' : 'working';
  return {
    flowStep, taskId, projectName: project?.name ?? 'Factory', workerState, headline, explanation,
    checkedAt: new Date().toISOString(),
    pullRequest: savedPull ? {
      number: savedPull.number, url: livePull?.url ?? savedPull.url, state: livePull?.state ?? savedPull.state,
      headSha: livePull?.headSha ?? null, checks: livePull?.checksIncomplete ? null : livePull?.checks ?? null, checkRuns,
    } : null,
    deployment,
    canMerge: active && graphCanMerge && workerFinished,
    canRerun: active && canRerun,
  };
}
