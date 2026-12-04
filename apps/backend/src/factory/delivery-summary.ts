import type { FactoryDeliverySummary, FactoryFlowStep } from '@jarvis/contracts';
import type { FastifyInstance } from 'fastify';
import { createGitHubActionsRunClient } from '../github/actions-runs.js';
import type { WorkPullRequest } from './board.js';
import type { TaskRecord } from './task-store.js';

const noCheckGraceMs = 2 * 60 * 1_000;

function verifiedNoChecksRequired(pull: WorkPullRequest, now = Date.now()): boolean {
  if (pull.checksRequired !== false || pull.checksObserved === true || (pull.checkRuns?.length ?? 0) > 0 ||
      pull.checksIncomplete === true || (pull.requiredChecks?.length ?? 0) > 0) return false;
  if (pull.state === 'merged') return true;
  if (pull.rulesVerified !== true) return false;
  const openedAt = pull.openedAt ? Date.parse(pull.openedAt) : Number.NaN;
  return Number.isFinite(openedAt) && now - openedAt >= noCheckGraceMs;
}

export function describePullRequest(pull: WorkPullRequest): string {
  if (pull.state === 'merged') return 'Pull request merged';
  if (pull.state === 'closed') return 'Pull request closed without merging';
  if (pull.draft) return 'Draft pull request';
  if (pull.checksIncomplete) return 'Checks could not be verified';
  if (pull.checks === 'failed') return 'CI needs attention';
  const noChecksRequired = verifiedNoChecksRequired(pull);
  if (pull.checks === 'pending' && !noChecksRequired) return 'Waiting for CI';
  if (pull.mergeQueueRequired && pull.inMergeQueue) return 'In merge queue';
  if (pull.mergeQueueRequired && pull.reviewDecision === 'APPROVED') return 'Review approved · merge queue required';
  if (pull.reviewDecision === 'CHANGES_REQUESTED') return 'Changes requested';
  if (pull.reviewDecision === 'REVIEW_REQUIRED') return 'Waiting for review';
  if (pull.rulesVerified !== true) return 'Branch rules unverified';
  if (noChecksRequired) {
    if (pull.mergeableState === 'clean' && pull.reviewRequired === false) return 'Ready to merge';
    if (pull.mergeableState === 'clean' && pull.reviewRequired === true) return 'Waiting for review';
    if (pull.mergeableState === 'dirty') return 'Pull request has merge conflicts';
    if (pull.mergeableState === 'behind') return 'Branch needs to be updated';
    return 'Pull request open';
  }
  if (pull.mergeableState === 'clean' && pull.reviewRequired === false) return 'Ready to merge';
  return pull.mergeableState === 'clean' ? 'Ready for review and merge' : 'Checks passed · Review pull request';
}

export function pullRequestFlowStep(pull: WorkPullRequest): FactoryFlowStep {
  if (pull.state === 'merged') return 'merged';
  if (pull.state === 'closed' || pull.draft) return 'pull_request';
  if (pull.mergeQueueRequired && pull.inMergeQueue) return 'merge_queue';
  const noChecksRequired = verifiedNoChecksRequired(pull);
  if (pull.checksRequired !== false && (pull.checks !== 'passed' || pull.checksIncomplete) && !noChecksRequired) return 'checks';
  if (pull.checksObserved && pull.checks !== 'passed') return 'checks';
  if (pull.checksRequired === false && !noChecksRequired && pull.checksObserved !== true && !(pull.checkRuns?.length)) return 'checks';
  if (pull.reviewRequired === true || pull.reviewDecision === 'REVIEW_REQUIRED' || pull.reviewDecision === 'CHANGES_REQUESTED') return 'review';
  if (pull.checksRequired === true || pull.checksObserved && pull.checksIncomplete) return 'checks';
  return 'pull_request';
}

export function pullRequestFlowStages(pull: WorkPullRequest): NonNullable<FactoryDeliverySummary['flowStages']> {
  const stages: NonNullable<FactoryDeliverySummary['flowStages']> = [
    { id: 'queued', label: 'Queued', state: 'complete' },
    { id: 'working', label: 'Coding', state: 'complete' },
    { id: 'pull_request', label: 'PR open', state: 'complete', url: pull.url },
  ];
  const checksState = pull.checksIncomplete ? 'unknown' : pull.checks === 'failed' ? 'blocked' :
      pull.checks === 'passed' ? 'complete' : 'current';
  const pendingCheckNames = pull.checkRuns?.filter((run) => run.state === 'pending').slice(0, 3).map((run) => run.name).join(', ');
  const noChecksRequired = verifiedNoChecksRequired(pull);
  const showChecks = !noChecksRequired;
  if (showChecks) stages.push({ id: 'checks', label: 'Checks',
    state: pull.checksIncomplete ? 'unknown' : checksState, ...(pendingCheckNames ? { detail: pendingCheckNames } : {}) });
  const reviewState = pull.reviewDecision === 'CHANGES_REQUESTED' ? 'blocked' :
    pull.reviewDecision === 'APPROVED' ? 'complete' : pull.reviewDecision === 'REVIEW_REQUIRED' ? 'current' :
      pull.reviewRequired === true ? 'current' : pull.reviewRequired === false ? 'complete' : 'unknown';
  const hasReviewEvidence = pull.reviewDecision !== undefined && pull.reviewDecision !== null;
  if (pull.reviewRequired === true || hasReviewEvidence) stages.push({ id: 'review', label: 'Review',
    state: pull.reviewRequired === true || hasReviewEvidence ? reviewState : 'unknown',
    ...(pull.reviewUrl ? { url: pull.reviewUrl } : {}),
    ...(pull.reviewDecision ? { detail: pull.reviewDecision.replaceAll('_', ' ').toLowerCase() } : {}) });
  if (pull.mergeQueueRequired) stages.push({ id: 'merge_queue', label: 'Merge queue',
    state: pull.inMergeQueue ? 'current' : pull.rulesVerified ? 'pending' : 'unknown',
    ...(pull.inMergeQueue ? { detail: 'In queue' } : {}) });
  stages.push({ id: 'merged', label: 'Merged', state: pull.state === 'merged' ? 'complete' : 'pending' });
  return stages;
}

function prePullRequestStages(task: Pick<TaskRecord, 'state' | 'latestSessionEndReason' | 'startedAt' | 'workerFinished'>,
  flowStep: FactoryFlowStep): NonNullable<FactoryDeliverySummary['flowStages']> {
  const workerBlocked = task.state === 'Cancelled' || task.latestSessionEndReason === 'crashed' || task.state === 'NeedsAttention';
  const workerComplete = task.workerFinished || task.latestSessionEndReason === 'done' || task.state === 'Done';
  return [
    { id: 'queued', label: 'Queued', state: flowStep === 'queued' ? 'current' : 'complete' },
    { id: 'working', label: 'Coding', state: workerBlocked ? 'blocked' : workerComplete ? 'complete' : flowStep === 'queued' ? 'pending' : 'current',
      ...(workerBlocked ? { detail: task.state === 'Cancelled' ? 'Cancelled' : 'Worker needs attention' } : {}) },
    { id: 'pull_request', label: 'PR open', state: workerComplete ? 'current' : 'pending' },
    { id: 'merged', label: 'Merged', state: 'pending' },
  ];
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
      .latestDeployment(project.repo, livePull.baseBranch ?? project.default_branch, undefined, livePull.mergeSha)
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
    (livePull.checks === 'passed' || verifiedNoChecksRequired(livePull)) && livePull.mergeableState === 'clean' && livePull.rulesVerified === true &&
    livePull.reviewDecision !== 'REVIEW_REQUIRED' && livePull.reviewDecision !== 'CHANGES_REQUESTED' &&
    (livePull.reviewRequired === false || livePull.reviewDecision === 'APPROVED') && !livePull.mergeQueueRequired;
  const rerunnableConclusions = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure']);
  const runnable = livePull?.state === 'open' && livePull.checksIncomplete !== true && livePull.checks === 'failed' &&
    !pending.length && failed.some((check) => check.runId !== null && rerunnableConclusions.has(check.conclusion ?? ''));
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

  const headline = livePull ? describePullRequest(livePull) : savedPull?.state === 'merged'
    ? 'Pull request merged' : savedPull ? 'Pull request status unavailable' : workerState;
  let explanation = livePull ? null : savedPull ? 'Refresh to check GitHub again.' : task.activity;
  if (livePull?.state === 'open' && !livePull.checksIncomplete) {
    if (failed.length > 0) {
      explanation = pending.length ? 'Other checks are still running.' : canRerun
        ? 'Open the failed check for details or rerun its workflow here.'
        : 'Open the failed check for details and retry options.';
    } else if (pending.length > 0) {
      explanation = pending.slice(0, 3).map((check) => check.name).join(', ');
    } else if (livePull.mergeQueueRequired && livePull.inMergeQueue) {
      explanation = 'The pull request is in the required merge queue.';
    } else if (livePull.mergeQueueRequired && livePull.reviewDecision === 'APPROVED') {
      explanation = 'Review is approved. The pull request is not yet in the required merge queue.';
    } else if (livePull.rulesVerified !== true) {
      explanation = 'Branch rules could not be verified, so merge readiness is unknown.';
    } else if (livePull.reviewDecision === 'CHANGES_REQUESTED') {
      explanation = 'A reviewer requested changes.';
    } else if (livePull.reviewDecision === 'REVIEW_REQUIRED') {
      explanation = 'The pull request is waiting for review.';
    } else if (graphCanMerge) {
      const checkEvidence = verifiedNoChecksRequired(livePull) ? 'No CI is required.' : 'CI passed.';
      explanation = workerFinished ? (livePull.reviewRequired === false ? `${checkEvidence} Ready to merge.` : `${checkEvidence} Review the changes, then merge when ready.`) :
        `${checkEvidence} Jarvis is still verifying the worker finished.`;
    } else if (livePull.checks === 'passed' && livePull.mergeableState === 'behind') {
      explanation = 'The branch needs to be updated before it can merge.';
    } else if (livePull.checks === 'passed' && livePull.mergeableState === 'dirty') {
      explanation = 'The pull request has merge conflicts.';
    }
  }
  const flowStep = livePull ? pullRequestFlowStep(livePull) : savedPull?.state === 'merged' ? 'merged' :
    savedPull ? 'pull_request' : task.state === 'Ready' || !task.startedAt ? 'queued' : 'working';
  return {
    flowStep, flowStages: livePull ? pullRequestFlowStages(livePull) : savedPull?.state === 'merged'
      ? rememberedMergedStages(savedPull.url) : prePullRequestStages(task, flowStep),
    ...(livePull?.baseBranch ? { baseBranch: livePull.baseBranch } : {}),
    ...(livePull?.rulesVerified !== undefined ? { rulesVerified: livePull.rulesVerified } : {}),
    taskId, projectName: project?.name ?? 'Factory', workerState, headline, explanation,
    checkedAt: new Date().toISOString(),
    pullRequest: savedPull ? {
      number: savedPull.number, url: livePull?.url ?? savedPull.url, state: livePull?.state ?? savedPull.state,
      headSha: livePull?.headSha ?? null, checks: livePull?.checksIncomplete ? null : livePull?.checks ?? null, checkRuns,
      ...(livePull?.requiredChecks ? { requiredChecks: livePull.requiredChecks } : {}),
      ...(livePull?.checksRequired !== undefined ? { checksRequired: livePull.checksRequired } : {}),
    } : null,
    deployment,
    canMerge: active && graphCanMerge && workerFinished,
    canRerun: active && canRerun,
  };
}

function rememberedMergedStages(url: string): NonNullable<FactoryDeliverySummary['flowStages']> {
  return [
    { id: 'queued', label: 'Queued', state: 'complete' },
    { id: 'working', label: 'Coding', state: 'complete' },
    { id: 'pull_request', label: 'PR open', state: 'complete', url },
    { id: 'merged', label: 'Merged', state: 'complete' },
  ];
}
