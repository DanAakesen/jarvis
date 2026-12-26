import type { FactoryDeliverySummary, FactoryFlowStep, FactoryGitHubActionKind } from '@jarvis/contracts';
import type { FastifyInstance } from 'fastify';
import { createGitHubActionsRunClient } from '../github/actions-runs.js';
import type { WorkBranch, WorkIssue, WorkPullRequest } from './board.js';
import type { TaskRecord } from './task-store.js';

const noCheckGraceMs = 2 * 60 * 1_000;

// Skipped and neutral jobs have a conclusion even though the three-state client cannot count them as passed.
function unfinishedChecks(pull: WorkPullRequest) {
  return pull.checkRuns?.filter(run => run.state === 'pending' && run.conclusion === null) ?? [];
}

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
  if (pull.checks === 'pending' && !noChecksRequired) {
    if (pull.checkRuns?.length && pull.checkRuns.every(run => run.conclusion === 'skipped' || run.conclusion === 'neutral')) {
      return 'No successful checks';
    }
    return 'Waiting for CI';
  }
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
  if (pull.state === 'closed') {
    return [
      { id: 'queued', label: 'Queued', state: 'complete' },
      { id: 'working', label: 'Coding', state: 'complete' },
      { id: 'pull_request', label: 'PR closed', state: 'blocked', url: pull.url, detail: 'Closed without merging' },
      { id: 'merged', label: 'Merged', state: 'pending' },
    ];
  }
  const stages: NonNullable<FactoryDeliverySummary['flowStages']> = [
    { id: 'queued', label: 'Queued', state: 'complete' },
    { id: 'working', label: 'Coding', state: 'complete' },
    { id: 'pull_request', label: 'PR open', state: 'complete', url: pull.url },
  ];
  const checksState = pull.checksIncomplete ? 'unknown' : pull.checks === 'failed' ? 'blocked' :
      pull.checks === 'passed' ? 'complete' : 'current';
  const pendingCheckNames = unfinishedChecks(pull).slice(0, 3).map((run) => run.name).join(', ');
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

function isStoppedWithoutPullRequest(
  task: Pick<TaskRecord, 'state' | 'latestSessionEndReason' | 'workerFinished' | 'pullRequest'>,
): boolean {
  return task.state === 'NeedsAttention' && !task.pullRequest &&
    (task.workerFinished === true || task.latestSessionEndReason === 'done');
}

const terminalTaskStates = new Set<TaskRecord['state']>(['Done', 'Cancelled']);

export function isNonTerminalTaskState(state: TaskRecord['state']): boolean {
  return !terminalTaskStates.has(state);
}

export function isNewerTask(
  candidate: Pick<TaskRecord, 'id' | 'createdAt'>,
  than: Pick<TaskRecord, 'id' | 'createdAt'>,
): boolean {
  if (candidate.id === than.id) return false;
  const candidateTime = Date.parse(candidate.createdAt);
  const thanTime = Date.parse(than.createdAt);
  if (Number.isFinite(candidateTime) && Number.isFinite(thanTime) && candidateTime !== thanTime) {
    return candidateTime > thanTime;
  }
  if (/^\d+$/u.test(candidate.id) && /^\d+$/u.test(than.id)) {
    return BigInt(candidate.id) > BigInt(than.id);
  }
  return candidate.id > than.id;
}

export function findNewerNonTerminalIssueTask(
  task: Pick<TaskRecord, 'id' | 'projectId' | 'issueNumber' | 'createdAt'>,
  projectTasks: readonly Pick<TaskRecord, 'id' | 'projectId' | 'issueNumber' | 'state' | 'branch' | 'createdAt'>[],
): Pick<TaskRecord, 'id' | 'projectId' | 'issueNumber' | 'state' | 'branch' | 'createdAt'> | null {
  if (task.issueNumber == null) return null;
  for (const candidate of projectTasks) {
    if (candidate.projectId !== task.projectId || candidate.issueNumber !== task.issueNumber) continue;
    if (!isNonTerminalTaskState(candidate.state)) continue;
    if (isNewerTask(candidate, task)) return candidate;
  }
  return null;
}

export function isTrulyExpiredSession(
  task: Pick<TaskRecord, 'state' | 'latestSessionEndReason'>,
  context: { hasOpenPullRequest: boolean; hasMergedPullRequest: boolean },
): boolean {
  return task.state === 'Running' &&
    task.latestSessionEndReason === 'idle_expired' &&
    !context.hasOpenPullRequest &&
    !context.hasMergedPullRequest;
}

export function isTaskStoppedForGitHubActions(
  task: Pick<TaskRecord, 'state' | 'latestSessionEndReason'>,
  context: { hasOpenPullRequest: boolean; hasMergedPullRequest: boolean },
): boolean {
  if (task.state === 'Cancelled' || task.state === 'NeedsAttention' || task.state === 'Done') {
    return true;
  }
  return isTrulyExpiredSession(task, context);
}

function prePullRequestStages(
  task: Pick<TaskRecord, 'state' | 'latestSessionEndReason' | 'startedAt' | 'workerFinished' | 'pullRequest'>,
  flowStep: FactoryFlowStep,
): NonNullable<FactoryDeliverySummary['flowStages']> {
  const stoppedWithoutPr = isStoppedWithoutPullRequest(task);
  const expired = task.state !== 'Cancelled' && task.state !== 'Done' && task.latestSessionEndReason === 'idle_expired';
  const workerBlocked = task.state === 'Cancelled' || task.latestSessionEndReason === 'crashed' ||
    task.state === 'NeedsAttention' || expired;
  const workerComplete = !workerBlocked &&
    (task.workerFinished || task.latestSessionEndReason === 'done' || task.state === 'Done');
  const blockedDetail = task.state === 'Cancelled'
    ? 'Cancelled'
    : stoppedWithoutPr
      ? 'Agent stopped without a pull request'
      : expired
        ? 'Session expired'
        : 'Worker needs attention';
  return [
    { id: 'queued', label: 'Queued', state: flowStep === 'queued' ? 'current' : 'complete' },
    { id: 'working', label: 'Coding', state: workerBlocked ? 'blocked' : workerComplete ? 'complete' : flowStep === 'queued' ? 'pending' : 'current',
      ...(workerBlocked ? { detail: blockedDetail } : {}) },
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
  const issueNumber = typeof task.issueNumber === 'number' && Number.isSafeInteger(task.issueNumber) && task.issueNumber > 0
    ? task.issueNumber
    : null;
  const branchName = typeof task.branch === 'string' && task.branch.length > 0 ? task.branch : null;
  const issuer = app.githubAppTokenIssuer;
  let livePull: WorkPullRequest | null = null;
  let liveIssue: WorkIssue | null = null;
  let liveBranch: WorkBranch | null = null;
  let livePullHeadBranch: WorkBranch | null = null;
  const canReadPull = Boolean(savedPull && app.factoryBoardReader.readPullRequest);
  const canReadIssue = Boolean(issueNumber !== null && app.factoryBoardReader.readIssue);
  const canReadBranch = Boolean(branchName && app.factoryBoardReader.readBranch);
  if (project && issuer && (canReadPull || canReadIssue || canReadBranch)) {
    try {
      const readToken = await issuer.issueForRepositoryRead(project.repo);
      [livePull, liveIssue, liveBranch] = await Promise.all([
        canReadPull
          ? app.factoryBoardReader.readPullRequest!(project.repo, readToken, savedPull!.number).catch(() => null)
          : Promise.resolve(null),
        canReadIssue
          ? app.factoryBoardReader.readIssue!(project.repo, readToken, issueNumber!).catch(() => null)
          : Promise.resolve(null),
        canReadBranch
          ? app.factoryBoardReader.readBranch!(project.repo, readToken, branchName!).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (livePull?.state === 'closed' && livePull.headBranch && livePull.headBranch !== branchName &&
          app.factoryBoardReader.readBranch) {
        livePullHeadBranch = await app.factoryBoardReader.readBranch(project.repo, readToken, livePull.headBranch)
          .catch(() => null);
      }
    } catch { /* The saved task details remain available while GitHub recovers. */ }
  }

  let newerLiveIssueTask = false;
  if (issueNumber !== null && typeof app.taskStore?.list === 'function') {
    const projectTasks = await app.taskStore.list({ projectId: task.projectId, limit: 1000, offset: 0 })
      .catch(() => null);
    if (projectTasks) {
      newerLiveIssueTask = findNewerNonTerminalIssueTask(task, projectTasks) !== null;
    }
  }

  let deployment: FactoryDeliverySummary['deployment'] = null;
  if (livePull?.state === 'merged' && livePull.mergeSha && project && issuer) {
    // A run on another branch is not delivery.
    const run = (livePull.baseBranch ?? project.default_branch) === project.default_branch
      ? await createGitHubActionsRunClient(issuer)
        .latestDeployment(project.repo, project.default_branch, undefined, livePull.mergeSha)
        .catch(() => null)
      : null;
    deployment = {
      status: !run ? 'unknown' : run.status !== 'completed' ? 'pending' :
        run.conclusion === 'success' ? 'verified' : run.conclusion === 'skipped' ? 'unknown' : 'failed',
      url: run?.url ?? null,
    };
  }

  const checkRuns = livePull?.checkRuns ?? [];
  const failed = checkRuns.filter((check) => check.state === 'failed');
  const pending = livePull ? unfinishedChecks(livePull) : [];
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
  const pullIsOpen = livePull ? livePull.state === 'open' : savedPull ? savedPull.state === 'open' : false;
  const pullIsMerged = livePull ? livePull.state === 'merged' : savedPull ? savedPull.state === 'merged' : false;
  const sessionExpired = isTrulyExpiredSession(task, {
    hasOpenPullRequest: pullIsOpen,
    hasMergedPullRequest: pullIsMerged,
  });
  const active = project?.active === true && task.state !== 'Cancelled';
  const stoppedWithoutPr = isStoppedWithoutPullRequest(task);
  const workerFinished = task.state !== 'Cancelled' && !stoppedWithoutPr &&
    (task.workerFinished || task.latestSessionEndReason === 'done' || task.state === 'Done' ||
      (task.latestSessionEndReason === 'idle_expired' && (pullIsOpen || pullIsMerged)));
  const workerState = task.state === 'Cancelled' ? 'Cancelled' :
    stoppedWithoutPr ? 'Needs attention' :
    workerFinished ? 'Finished' :
    task.latestSessionEndReason === 'crashed' ? 'Crashed' :
    sessionExpired ? 'Session expired' :
    task.state === 'NeedsAttention' ? 'Needs attention' :
    task.state === 'PauseRequested' ? 'Pausing' : task.state;

  const headline = livePull ? describePullRequest(livePull) :
    savedPull?.state === 'merged' ? 'Pull request merged' :
    savedPull?.state === 'closed' ? 'Pull request closed without merging' :
    savedPull ? 'Pull request status unavailable' :
    stoppedWithoutPr ? 'Agent stopped without a pull request' : workerState;
  let explanation = livePull ? null :
    savedPull?.state === 'closed' ? 'The pull request was closed without merging.' :
    savedPull ? 'Refresh to check GitHub again.' :
    stoppedWithoutPr ? (task.activity || 'The agent finished its run without opening a pull request.') :
    task.state === 'Cancelled' ? (task.activity || 'Run cancelled. GitHub issue and branch were left untouched.') :
    task.activity;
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
  } else if (livePull?.state === 'closed') {
    explanation = 'The pull request was closed without merging.';
  }
  const flowStep = livePull ? pullRequestFlowStep(livePull) :
    savedPull?.state === 'merged' ? 'merged' :
    savedPull ? 'pull_request' :
    task.state === 'Ready' || !task.startedAt ? 'queued' : 'working';

  const isDefaultBranch = Boolean(branchName && project?.default_branch && branchName === project.default_branch);
  const taskStoppedForGitHubActions = isTaskStoppedForGitHubActions(task, {
    hasOpenPullRequest: pullIsOpen,
    hasMergedPullRequest: pullIsMerged,
  });
  const pullHeadBranch = livePull?.headBranch && livePull.headBranch !== branchName
    ? livePullHeadBranch
    : liveBranch;
  const pullHeadBranchExists = app.factoryBoardReader.readBranch
    ? pullHeadBranch?.exists === true
    : pullHeadBranch?.exists !== false;
  const githubActions: FactoryGitHubActionKind[] = [];
  if (project?.active === true) {
    if (liveIssue?.state === 'open') {
      if (taskStoppedForGitHubActions && !newerLiveIssueTask) {
        githubActions.push('close_issue_done', 'close_issue_not_planned');
      }
    } else if (liveIssue?.state === 'closed') {
      githubActions.push('reopen_issue');
    }
    if (livePull?.state === 'open') {
      if (taskStoppedForGitHubActions) {
        githubActions.push('close_pull_request');
      }
    } else if (livePull?.state === 'closed' && pullHeadBranchExists) {
      githubActions.push('reopen_pull_request');
    }
    if (branchName && liveBranch?.exists === true && !isDefaultBranch && !pullIsOpen &&
        taskStoppedForGitHubActions && !newerLiveIssueTask) {
      githubActions.push('delete_branch');
    }
  }
  const branchAvailableForRestart = canReadBranch
    ? liveBranch?.exists === true
    : liveBranch?.exists !== false;
  const canStartAgain = Boolean(
    project?.active === true &&
    stoppedWithoutPr &&
    branchName &&
    branchAvailableForRestart &&
    liveIssue?.state !== 'closed',
  );

  return {
    flowStep, flowStages: livePull ? pullRequestFlowStages(livePull) :
      savedPull?.state === 'merged' ? rememberedMergedStages(savedPull.url) :
      savedPull?.state === 'closed' ? rememberedClosedStages(savedPull.url) :
      prePullRequestStages(task, flowStep),
    ...(livePull?.baseBranch ? { baseBranch: livePull.baseBranch } : {}),
    ...(livePull?.rulesVerified !== undefined ? { rulesVerified: livePull.rulesVerified } : {}),
    taskId, projectName: project?.name ?? 'Factory', workerState, headline, explanation,
    checkedAt: new Date().toISOString(),
    issue: issueNumber !== null && project ? {
      number: issueNumber,
      url: liveIssue?.url ?? `https://github.com/${project.repo}/issues/${issueNumber}`,
      state: liveIssue?.state ?? null,
      stateReason: liveIssue?.stateReason ?? null,
    } : null,
    branch: branchName ? {
      name: branchName,
      exists: liveBranch ? liveBranch.exists : null,
      isDefault: isDefaultBranch,
      hasOpenPullRequest: livePull ? livePull.state === 'open' : savedPull ? savedPull.state === 'open' : null,
    } : null,
    pullRequest: savedPull ? {
      number: savedPull.number, url: livePull?.url ?? savedPull.url, state: livePull?.state ?? savedPull.state,
      headSha: livePull?.headSha ?? null, checks: livePull?.checksIncomplete ? null : livePull?.checks ?? null, checkRuns,
      ...(livePull?.requiredChecks ? { requiredChecks: livePull.requiredChecks } : {}),
      ...(livePull?.checksRequired !== undefined ? { checksRequired: livePull.checksRequired } : {}),
    } : null,
    deployment,
    canMerge: active && graphCanMerge && workerFinished,
    canRerun: active && canRerun,
    canStartAgain,
    githubActions,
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

function rememberedClosedStages(url: string): NonNullable<FactoryDeliverySummary['flowStages']> {
  return [
    { id: 'queued', label: 'Queued', state: 'complete' },
    { id: 'working', label: 'Coding', state: 'complete' },
    { id: 'pull_request', label: 'PR closed', state: 'blocked', url, detail: 'Closed without merging' },
    { id: 'merged', label: 'Merged', state: 'pending' },
  ];
}
