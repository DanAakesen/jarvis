import type {
  FactoryBoard,
  FactoryCleanupItem,
  FactoryCleanupResponse,
  FactoryGitHubActionKind,
} from '@jarvis/contracts';
import { isFactoryBoard } from '@jarvis/contracts';
import type { FastifyInstance } from 'fastify';
import type { GitHubAppTokenIssuer } from '../github-app.js';
import type { CachedFactoryBoardSourceSummary, FactoryBoardPullRequestSource } from './board.js';
import { createFactoryBoard } from './board.js';
import type { Project } from './projects.js';
import type { PullRequestRecord } from './release-view.js';
import type { TaskRecord } from './task-store.js';

const closedIssueWindowMs = 14 * 24 * 60 * 60 * 1000;

function isSqlBigInt(value: string): boolean {
  return /^[1-9][0-9]{0,18}$/u.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n;
}

function sourceSummaryFromBoard(board: FactoryBoard): CachedFactoryBoardSourceSummary {
  const openIssueNumbers = new Set<number>();
  const openPullRequests: FactoryBoardPullRequestSource[] = [];
  const seenPrs = new Set<number>();
  for (const column of board.columns) {
    for (const card of column.cards) {
      if (card.issue.state === 'open') openIssueNumbers.add(card.issue.number);
      if (card.pr && !seenPrs.has(card.pr.number)) {
        seenPrs.add(card.pr.number);
        openPullRequests.push({
          number: card.pr.number,
          url: card.pr.url,
          draft: card.pr.draft,
          body: null,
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
  releasePrByNumber: ReadonlyMap<number, PullRequestRecord>,
  releasePrByTaskId: ReadonlyMap<string, PullRequestRecord>,
): boolean {
  if (!hasPotentialLeftovers(task, defaultBranch)) return false;
  if (task.state === 'Ready') return false;
  if (task.state === 'Cancelled') return true;
  if (task.latestSessionEndReason === 'idle_expired') return true;
  if (task.state === 'NeedsAttention' && !task.pullRequest &&
      (task.workerFinished === true || task.latestSessionEndReason === 'done')) {
    return true;
  }
  const releasePr = (task.pullRequest ? releasePrByNumber.get(task.pullRequest.number) : undefined) ??
    releasePrByTaskId.get(task.id);
  return task.pullRequest?.state === 'closed' || releasePr?.state === 'closed';
}

export function buildProjectCleanupItems(
  project: Pick<Project, 'id' | 'name' | 'repo' | 'default_branch'>,
  taskRecords: readonly TaskRecord[],
  releasePullRequests: readonly PullRequestRecord[],
  source: CachedFactoryBoardSourceSummary,
  existingBranches: ReadonlySet<string>,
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
    if (task.state === 'Ready') continue;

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

    const stoppedReason = task.state === 'Cancelled'
      ? 'Cancelled'
      : task.latestSessionEndReason === 'idle_expired'
        ? 'Session expired'
        : hasClosedUnmergedPr
          ? 'Pull request closed without merging'
          : stoppedWithoutPr
            ? 'Agent stopped without a pull request'
            : null;
    if (!stoppedReason) continue;

    const branchExists = Boolean(task.branch && !isDefaultBranch && existingBranches.has(task.branch));
    if (!issueOpen && !pullRequestOpen && !branchExists) continue;

    const githubActions: FactoryGitHubActionKind[] = [];
    if (issueNumber !== null) {
      if (issueOpen) githubActions.push('close_issue_done', 'close_issue_not_planned');
      else githubActions.push('reopen_issue');
    }
    if (taskPr !== null) {
      if (liveOpenPrByNumber) githubActions.push('close_pull_request');
      else if (prState === 'closed') githubActions.push('reopen_pull_request');
    }
    if (branchExists && !pullRequestOpen) {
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
    let stale = false;
    try {
      for (const project of selectedProjects) {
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
          isCleanupCandidate(task, project.default_branch, releasePrByNumber, releasePrByTaskId));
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
            const source = await app.factoryBoardReader.read(project.repo, token, closedSince);
            app.factoryBoardCache.recordSource(project.id, source);
            const board = createFactoryBoard(
              project.id,
              project.repo,
              source,
              taskRecords,
              releaseRecords.pullRequests,
              now,
            );
            if (!isFactoryBoard(board)) throw new Error('Invalid factory board response');
            return board;
          });
          stale = stale || cachedBoard.stale;
          const refreshedSource = app.factoryBoardCache.getCachedSource(project.id, { allowStale: true });
          sourceSummary = refreshedSource
            ? { ...refreshedSource, stale: refreshedSource.stale || cachedBoard.stale }
            : { ...sourceSummaryFromBoard(cachedBoard.board), stale: cachedBoard.stale };
        }
        stale = stale || sourceSummary.stale;

        let existingBranches: ReadonlySet<string> = new Set();
        const needsBranchCheck = candidates.some((task) => task.branch && task.branch !== project.default_branch);
        if (needsBranchCheck && app.factoryBoardReader.listBranches) {
          const branchSnapshot = await app.factoryBoardCache.getBranches(
            project.id,
            async () => app.factoryBoardReader.listBranches!(project.repo, await getToken()),
          );
          stale = stale || branchSnapshot.stale;
          existingBranches = branchSnapshot.branches;
        }

        items.push(...buildProjectCleanupItems(
          project,
          candidates,
          releaseRecords.pullRequests,
          sourceSummary,
          existingBranches,
        ));
      }
    } catch (error) {
      request.log.warn({ reqId: request.id, err: error }, 'factory.cleanup_read_failed');
      return reply.code(502).send({ error: 'Factory cleanup unavailable' });
    }

    items.sort((left, right) =>
      Date.parse(right.stoppedAt) - Date.parse(left.stoppedAt) || right.taskId.localeCompare(left.taskId));
    const response: FactoryCleanupResponse = {
      fetchedAt: new Date().toISOString(),
      stale,
      items,
    };
    return reply.header('Cache-Control', 'no-store').send(response);
  });
}
