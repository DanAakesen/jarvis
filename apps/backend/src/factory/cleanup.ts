import type {
  FactoryBoard,
  FactoryCleanupItem,
  FactoryCleanupProjectError,
  FactoryCleanupResponse,
  FactoryGitHubActionKind,
} from '@jarvis/contracts';
import { isFactoryBoard } from '@jarvis/contracts';
import type { FastifyInstance } from 'fastify';
import type { GitHubAppTokenIssuer } from '../github-app.js';
import type { CachedFactoryBoardSourceSummary, FactoryBoardPullRequestSource } from './board.js';
import { createFactoryBoard } from './board.js';
import { FactoryBoardReadError } from './board-errors.js';
import {
  findNewerNonTerminalIssueTask,
  isTaskStoppedForGitHubActions,
  isTrulyExpiredSession,
} from './delivery-summary.js';
import type { Project } from './projects.js';
import type { PullRequestRecord } from './release-view.js';
import type { TaskRecord } from './task-store.js';

const closedIssueWindowMs = 14 * 24 * 60 * 60 * 1000;

function isSqlBigInt(value: string): boolean {
  return /^[1-9][0-9]{0,18}$/u.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n;
}

export function sourceSummaryFromBoard(board: FactoryBoard): CachedFactoryBoardSourceSummary {
  const openIssueNumbers = new Set<number>();
  const openPullRequests: FactoryBoardPullRequestSource[] = [];
  const seenPrs = new Set<number>();
  for (const column of board.columns) {
    for (const card of column.cards) {
      if (card.issue.state === 'open') openIssueNumbers.add(card.issue.number);
      if (card.pr && !seenPrs.has(card.pr.number)) {
        seenPrs.add(card.pr.number);
        const headBranch = card.task?.branch ?? null;
        openPullRequests.push({
          number: card.pr.number,
          url: card.pr.url,
          draft: card.pr.draft,
          body: null,
          ...(headBranch ? { headBranch } : {}),
        });
      }
    }
  }
  return { openIssueNumbers, openPullRequests };
}

function hasPotentialLeftovers(task: TaskRecord, defaultBranch: string): boolean {
  const hasNonDefaultBranch = Boolean(task.branch && task.branch !== defaultBranch);
  return task.issueNumber != null || task.pullRequest != null || hasNonDefaultBranch;
}

function isCleanupCandidate(
  task: TaskRecord,
  defaultBranch: string,
  allProjectTasks: readonly TaskRecord[],
  releasePrByNumber: ReadonlyMap<number, PullRequestRecord>,
  releasePrByTaskId: ReadonlyMap<string, PullRequestRecord>,
): boolean {
  if (!hasPotentialLeftovers(task, defaultBranch)) return false;
  if (task.state === 'Ready' || task.state === 'Done') return false;
  if (findNewerNonTerminalIssueTask(task, allProjectTasks) !== null) return false;
  const releasePr = (task.pullRequest ? releasePrByNumber.get(task.pullRequest.number) : undefined) ??
    releasePrByTaskId.get(task.id);
  if (task.pullRequest?.state === 'merged' || releasePr?.state === 'merged') return false;
  if (task.state === 'Cancelled') return true;
  if (task.pullRequest?.state === 'closed' || releasePr?.state === 'closed') return true;
  if (task.state === 'NeedsAttention' && !task.pullRequest &&
      (task.workerFinished === true || task.latestSessionEndReason === 'done')) {
    return true;
  }
  const hasRememberedOpenPr = task.pullRequest?.state === 'open' || releasePr?.state === 'open';
  return (task.state === 'Running' || task.state === 'NeedsAttention') &&
    task.latestSessionEndReason === 'idle_expired' &&
    !hasRememberedOpenPr;
}

export function buildProjectCleanupItems(
  project: Pick<Project, 'id' | 'name' | 'repo' | 'default_branch'>,
  taskRecords: readonly TaskRecord[],
  releasePullRequests: readonly PullRequestRecord[],
  source: CachedFactoryBoardSourceSummary,
  existingBranches: ReadonlySet<string>,
  allProjectTasks: readonly TaskRecord[] = taskRecords,
): FactoryCleanupItem[] {
  const openPullsByNumber = new Map<number, FactoryBoardPullRequestSource>();
  const openPullsByHeadBranch = new Map<string, FactoryBoardPullRequestSource>();
  for (const pullRequest of source.openPullRequests) {
    openPullsByNumber.set(pullRequest.number, pullRequest);
    if (pullRequest.headBranch && !openPullsByHeadBranch.has(pullRequest.headBranch)) {
      openPullsByHeadBranch.set(pullRequest.headBranch, pullRequest);
    }
  }
  const releasePrByNumber = new Map<number, PullRequestRecord>();
  const releasePrByTaskId = new Map<string, PullRequestRecord>();
  for (const pullRequest of releasePullRequests) {
    if (!releasePrByNumber.has(pullRequest.number)) releasePrByNumber.set(pullRequest.number, pullRequest);
    if (pullRequest.taskId && !releasePrByTaskId.has(pullRequest.taskId)) {
      releasePrByTaskId.set(pullRequest.taskId, pullRequest);
    }
  }

  const items: FactoryCleanupItem[] = [];
  for (const task of taskRecords) {
    if (task.state === 'Ready' || task.state === 'Done') continue;
    if (findNewerNonTerminalIssueTask(task, allProjectTasks) !== null) continue;

    const issueNumber = task.issueNumber ?? null;
    const issueOpen = issueNumber !== null && source.openIssueNumbers.has(issueNumber);
    const issue = issueNumber === null
      ? null
      : { number: issueNumber, url: `https://github.com/${project.repo}/issues/${issueNumber}` };

    const taskPr = task.pullRequest ?? null;
    const releasePr = (taskPr ? releasePrByNumber.get(taskPr.number) : undefined) ??
      releasePrByTaskId.get(task.id) ?? null;
    const liveOpenPrByNumber = taskPr
      ? openPullsByNumber.get(taskPr.number)
      : releasePr
        ? openPullsByNumber.get(releasePr.number)
        : undefined;
    const isDefaultBranch = Boolean(task.branch && task.branch === project.default_branch);
    const liveOpenPrOnBranch = task.branch && !isDefaultBranch
      ? openPullsByHeadBranch.get(task.branch)
      : undefined;
    const liveOpenPr = liveOpenPrByNumber ?? liveOpenPrOnBranch ?? null;
    const pullRequestOpen = liveOpenPr !== null;

    const prState: 'open' | 'closed' | 'merged' | null = liveOpenPr
      ? 'open'
      : taskPr?.state === 'merged' || releasePr?.state === 'merged'
        ? 'merged'
        : taskPr?.state === 'closed' || releasePr?.state === 'closed'
          ? 'closed'
          : null;
    if (prState === 'merged') continue;

    const pullRequest = liveOpenPr
      ? { number: liveOpenPr.number, url: liveOpenPr.url, state: 'open' as const }
      : taskPr
        ? { number: taskPr.number, url: taskPr.url, state: prState }
        : releasePr
          ? { number: releasePr.number, url: `https://github.com/${project.repo}/pull/${releasePr.number}`, state: prState }
          : null;

    const hasClosedUnmergedPr = !pullRequestOpen && prState === 'closed';
    const stoppedWithoutPr = task.state === 'NeedsAttention' && !taskPr && !pullRequestOpen &&
      (task.workerFinished === true || task.latestSessionEndReason === 'done');
    const sessionExpired = !pullRequestOpen && (
      isTrulyExpiredSession(task, { hasOpenPullRequest: false, hasMergedPullRequest: false }) ||
      (task.state === 'NeedsAttention' && task.latestSessionEndReason === 'idle_expired')
    );

    const stoppedReason = task.state === 'Cancelled'
      ? 'Cancelled'
      : hasClosedUnmergedPr
        ? 'Pull request closed without merging'
        : stoppedWithoutPr
          ? 'Agent stopped without a pull request'
          : sessionExpired
            ? 'Session expired'
            : null;
    if (!stoppedReason) continue;

    const branchExists = Boolean(task.branch && !isDefaultBranch && existingBranches.has(task.branch));
    if (!issueOpen && !pullRequestOpen && !branchExists) continue;

    const taskStoppedForGitHubActions = isTaskStoppedForGitHubActions(task, {
      hasOpenPullRequest: pullRequestOpen,
      hasMergedPullRequest: false,
    });
    const githubActions: FactoryGitHubActionKind[] = [];
    if (issueNumber !== null) {
      if (issueOpen) {
        if (taskStoppedForGitHubActions) githubActions.push('close_issue_done', 'close_issue_not_planned');
      } else {
        githubActions.push('reopen_issue');
      }
    }
    if (taskPr !== null) {
      if (liveOpenPrByNumber) {
        if (taskStoppedForGitHubActions) githubActions.push('close_pull_request');
      } else if (prState === 'closed' && branchExists) {
        githubActions.push('reopen_pull_request');
      }
    }
    if (branchExists && !pullRequestOpen && taskStoppedForGitHubActions) {
      githubActions.push('delete_branch');
    }

    items.push({
      taskId: task.id,
      projectId: project.id,
      projectName: project.name,
      repo: project.repo,
      title: task.title,
      state: task.state,
      stoppedReason,
      stoppedAt: task.finishedAt ?? task.latestSessionEndedAt ?? task.startedAt ?? task.createdAt,
      issueOpen,
      pullRequestOpen,
      branchExists,
      issue,
      pullRequest,
      branch: task.branch,
      githubActions,
    });
  }

  return items;
}

export function registerFactoryCleanupRoute(app: FastifyInstance): void {
  app.get<{ Querystring: { project?: string } }>('/factory/cleanup', {
    schema: {
      querystring: {
        type: 'object',
        properties: { project: { type: 'string', pattern: '^[1-9][0-9]{0,18}$', maxLength: 19 } },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const projects = app.projectStore;
    const tasks = app.taskStore;
    const releases = app.releaseViewStore;
    const tokenIssuer: GitHubAppTokenIssuer | null = app.githubAppTokenIssuer;
    if (request.query.project !== undefined && !isSqlBigInt(request.query.project)) {
      return reply.code(400).send({ error: 'Invalid project ID' });
    }
    if (!projects || !tasks || !releases || !tokenIssuer) {
      return reply.code(503).send({ error: 'Factory cleanup service unavailable' });
    }

    let activeProjects: Project[];
    try {
      activeProjects = (await projects.list()).filter((candidate) => candidate.active);
    } catch {
      return reply.code(503).send({ error: 'Factory cleanup service unavailable' });
    }

    let selectedProjects: Project[];
    if (request.query.project !== undefined) {
      const match = activeProjects.find((candidate) => candidate.id === request.query.project);
      if (!match) return reply.code(404).send({ error: 'Project not found' });
      selectedProjects = [match];
    } else {
      selectedProjects = activeProjects;
    }

    const items: FactoryCleanupItem[] = [];
    const incompleteProjects: FactoryCleanupProjectError[] = [];
    let stale = false;
    let partial = false;

    for (const project of selectedProjects) {
      try {
        const [taskRecords, releaseRecords] = await Promise.all([
          tasks.list({ projectId: project.id, limit: 1000, offset: 0 }),
          releases.read(project.id),
        ]);
        const releasePrByNumber = new Map<number, PullRequestRecord>();
        const releasePrByTaskId = new Map<string, PullRequestRecord>();
        for (const pullRequest of releaseRecords.pullRequests) {
          if (!releasePrByNumber.has(pullRequest.number)) releasePrByNumber.set(pullRequest.number, pullRequest);
          if (pullRequest.taskId && !releasePrByTaskId.has(pullRequest.taskId)) {
            releasePrByTaskId.set(pullRequest.taskId, pullRequest);
          }
        }
        const candidates = taskRecords.filter((task) =>
          isCleanupCandidate(task, project.default_branch, taskRecords, releasePrByNumber, releasePrByTaskId));
        if (candidates.length === 0) continue;

        let tokenPromise: Promise<string> | null = null;
        const getToken = () => {
          tokenPromise ??= tokenIssuer.issueForRepositoryRead(project.repo);
          return tokenPromise;
        };

        let sourceSummary = app.factoryBoardCache.getCachedSource(project.id);
        if (!sourceSummary) {
          const cachedBoard = await app.factoryBoardCache.get(project.id, async () => {
            const now = Date.now();
            const closedSince = new Date(now - closedIssueWindowMs).toISOString();
            const token = await getToken();
            // This load may replace one a change overtook, so it cannot use the records read above.
            const [source, currentTasks, currentReleases] = await Promise.all([
              app.factoryBoardReader.read(project.repo, token, closedSince),
              tasks.list({ projectId: project.id, limit: 1000, offset: 0 }),
              releases.read(project.id),
            ]);
            app.factoryBoardCache.recordSource(project.id, source);
            const board = createFactoryBoard(
              project.id,
              project.repo,
              source,
              currentTasks,
              currentReleases.pullRequests,
              now,
            );
            if (!isFactoryBoard(board)) throw new Error('Invalid factory board response');
            return board;
          });
          const refreshedSource = cachedBoard.source
            ? { ...cachedBoard.source, stale: cachedBoard.stale }
            : app.factoryBoardCache.getCachedSource(project.id, { allowStale: true });
          sourceSummary = refreshedSource
            ? { ...refreshedSource, stale: refreshedSource.stale || cachedBoard.stale }
            : { ...sourceSummaryFromBoard(cachedBoard.board), stale: cachedBoard.stale };
        }
        stale = stale || sourceSummary.stale;

        let existingBranches: ReadonlySet<string> = new Set();
        const needsBranchCheck = candidates.some((task) => task.branch && task.branch !== project.default_branch);
        if (needsBranchCheck && app.factoryBoardReader.listBranches) {
          try {
            const branchSnapshot = await app.factoryBoardCache.getBranches(
              project.id,
              async () => app.factoryBoardReader.listBranches!(project.repo, await getToken()),
            );
            stale = stale || branchSnapshot.stale;
            existingBranches = branchSnapshot.branches;
          } catch (branchError) {
            partial = true;
            const branchReason = branchError instanceof FactoryBoardReadError && branchError.reason === 'result_limit'
              ? 'Repository has more than 1,000 branches; branch clean-up could not be verified.'
              : 'GitHub branch list is unavailable; branch clean-up could not be verified.';
            request.log.warn(
              { reqId: request.id, projectId: project.id, err: branchError },
              'factory.cleanup_branches_failed',
            );
            incompleteProjects.push({
              projectId: project.id,
              projectName: project.name,
              repo: project.repo,
              reason: branchReason,
            });
          }
        }

        items.push(...buildProjectCleanupItems(
          project,
          candidates,
          releaseRecords.pullRequests,
          sourceSummary,
          existingBranches,
          taskRecords,
        ));
      } catch (error) {
        partial = true;
        request.log.warn(
          { reqId: request.id, projectId: project.id, err: error },
          'factory.cleanup_project_failed',
        );
        incompleteProjects.push({
          projectId: project.id,
          projectName: project.name,
          repo: project.repo,
          reason: 'Could not refresh GitHub state for this project.',
        });
      }
    }

    items.sort((left, right) =>
      Date.parse(right.stoppedAt) - Date.parse(left.stoppedAt) || right.taskId.localeCompare(left.taskId));
    const response: FactoryCleanupResponse = {
      fetchedAt: new Date().toISOString(),
      stale,
      partial,
      incompleteProjects,
      items,
    };
    return reply.header('Cache-Control', 'no-store').send(response);
  });
}
