import { describePullRequest, pullRequestFlowStages, pullRequestFlowStep } from './delivery-summary.js';
import type { FastifyInstance } from 'fastify';
import type { WorkStatus, WorkStatusInput } from '@jarvis/contracts';
import type { GitHubIssue } from '../github/issues.js';
import { createGitHubActionsRunClient, type GitHubActionsDeploymentRun } from '../github/actions-runs.js';
import { resolveRollout } from './rollout.js';
import { serverProvesDelivery } from './overview.js';
import { documentationOnly } from './test-handoff.js';
import type { DeployNeed } from './deploy-need.js';
import type { TaskRecord } from './task-store.js';
import { activelyWorked, awaitsDanDecision, awaitsDanTest, blockedReason, parkedReason, testVerdictOf, type WorkPullRequest } from './board.js';
import type { Project } from './projects.js';
import { ToolRefusal } from '../core/tool-registry.js';
import { projectSelectorSchema, resolveProjectFromList } from './project-context.js';

const taskCode = (title: string) => /\bP\d{1,2}-\d{2,3}\b/u.exec(title)?.[0];
function sameWork(left: string, right: string): boolean {
  return left.trim() === right.trim() || Boolean(taskCode(left) && taskCode(left) === taskCode(right));
}

export const workStatusSchema = {
  type: 'object',
  properties: {
    issueNumber: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
    taskId: { type: 'string', pattern: '^[1-9][0-9]{0,18}$', maxLength: 19 },
    query: { type: 'string', minLength: 1, maxLength: 100 },
    project: { ...projectSelectorSchema },
  },
  additionalProperties: false,
};

/** The first of these that is more than documentation. One that cannot be read is not passed over. */
async function firstCodeChange(
  newestFirst: readonly WorkPullRequest[], changesCode: (number: number) => Promise<boolean | null>,
): Promise<WorkPullRequest | null> {
  for (const pull of newestFirst) {
    const code = await changesCode(pull.number);
    if (code === null) return null;
    if (code) return pull;
  }
  return null;
}

/**
 * The newest pull request that only refers to an issue, as the Factory overview reads it for an approval: an open one newer
 * than every merge, else the latest merge into the default branch when nothing closes the issue. Documentation alone is
 * neither.
 */
async function referringPull(
  referring: readonly WorkPullRequest[], own: readonly WorkPullRequest[], defaultBranch: string,
  changesCode: (number: number) => Promise<boolean | null>,
): Promise<WorkPullRequest | null> {
  const closing = Math.max(0, ...own.filter((pull) => pull.state === 'merged').map((pull) => pull.number));
  const open = await firstCodeChange(
    referring.filter((pull) => pull.state === 'open').sort((left, right) => right.number - left.number), changesCode);
  const merged = await firstCodeChange(referring
    .filter((pull) => pull.state === 'merged' && (pull.baseBranch ?? defaultBranch) === defaultBranch)
    .sort((left, right) => Date.parse(right.mergedAt ?? '') - Date.parse(left.mergedAt ?? '') || right.number - left.number),
  changesCode);
  if (open && open.number > Math.max(closing, merged?.number ?? 0)) return open;
  return closing ? null : merged;
}

/** Reads whose `waiting` only means that no agent is executing. */
const idleWork = new WeakSet<WorkStatus>();

export async function getWorkStatus(app: FastifyInstance, input: WorkStatusInput,
  signal: AbortSignal = AbortSignal.timeout(60_000)): Promise<WorkStatus> {
  const status = await readWorkStatus(app, input, signal);
  app.systemHealthDiagnostics.recordWork(status, idleWork.has(status));
  return status;
}

async function readWorkStatus(app: FastifyInstance, input: WorkStatusInput,
  signal: AbortSignal = AbortSignal.timeout(60_000)): Promise<WorkStatus> {
  signal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  const warnings: string[] = [];
  const result: WorkStatus = { verdict: 'unconfirmed', project: null, issue: null, tasks: [],
    pullRequests: [], deployments: [], warnings, partial: false };
  const warn = (warning: string) => { warnings.push(warning); result.partial = true; };
  async function read<T>(operation: () => Promise<T>, warning: string): Promise<T | null> {
    try {
      signal.throwIfAborted();
      let abort: (() => void) | undefined;
      try {
        return await Promise.race([operation(), new Promise<never>((_resolve, reject) => {
          abort = () => reject(new Error('Work status deadline exceeded'));
          signal.addEventListener('abort', abort, { once: true });
        })]);
      } finally {
        if (abort) signal.removeEventListener('abort', abort);
      }
    } catch { if (!warnings.includes(warning)) warn(warning); return null; }
  }
  if (Object.keys(input).some((key) => !['issueNumber', 'taskId', 'query', 'project'].includes(key)) ||
      [input.issueNumber, input.taskId, input.query].filter((value) => value !== undefined).length !== 1 ||
      (input.query !== undefined && (!input.query.trim() || input.query.length > 100)) ||
      (input.issueNumber !== undefined && (!Number.isSafeInteger(input.issueNumber) ||
        input.issueNumber < 1 || input.issueNumber > 2_147_483_647)) ||
      (input.taskId !== undefined && (!/^[1-9][0-9]{0,18}$/u.test(input.taskId) ||
        BigInt(input.taskId) > 9_223_372_036_854_775_807n))) {
    warn('Invalid work selector.'); return result;
  }
  const selectedTask = input.taskId ? await read(() => app.taskStore!.get(input.taskId!, 1, 0),
    'Task lookup unavailable.') : null;
  if (input.taskId && !selectedTask) {
    warn('Task not found or unavailable.'); return result;
  }
  const projects = await read(() => app.projectStore!.list(), 'Project lookup unavailable.');
  if (!projects) return result;
  let project: Project | undefined;
  if (input.project) {
    try {
      project = resolveProjectFromList(input.project, projects);
    } catch (error) {
      warn(error instanceof ToolRefusal ? error.message : 'Project lookup unavailable.');
      return result;
    }
  } else {
    const candidates = projects.filter((candidate) =>
      candidate.active && (!selectedTask || candidate.id === selectedTask.projectId));
    if (candidates.length !== 1) {
      warn(candidates.length ? 'Ambiguous project; supply a project selector.' : 'Project not found or inactive.');
      return result;
    }
    project = candidates[0]!;
  }
  if (!project || (selectedTask && project.id !== selectedTask.projectId)) {
    warn('The project selector does not match the selected task.');
    return result;
  }
  result.project = { id: project.id, name: project.name, repo: project.repo };
  // Enumerate a bounded project snapshot, not a fuzzy search that could miss linked peers.
  const allTasks: TaskRecord[] = [];
  for (let page = 0; page < 10; page++) {
    const tasks = await read(() => app.taskStore!.list({ projectId: project.id, limit: 100, offset: page * 100 }),
      'Task list unavailable or incomplete.');
    if (!tasks) break;
    allTasks.push(...tasks.filter((task) => task.projectId === project.id));
    if (tasks.length < 100) break;
    if (page === 9) warn('Task result limit reached; peers may be missing.');
  }
  if (selectedTask && !allTasks.some(({ id }) => id === selectedTask.id)) allTasks.push(selectedTask);
  let token: string | null = null;
  async function repositoryToken() {
    token ??= await app.githubAppTokenIssuer!.issueForRepositoryRead(project!.repo);
    return token;
  }
  let issueNumber = input.issueNumber ?? selectedTask?.issueNumber ?? undefined;
  let matched: TaskRecord[] = selectedTask ? [selectedTask] : [];
  if (input.query) {
    matched = allTasks.filter((task) => sameWork(task.title, input.query!));
    const numbers = [...new Set(matched.flatMap((task) => task.issueNumber ? [task.issueNumber] : []))];
    if (numbers.length === 1) issueNumber = numbers[0];
    else if (numbers.length > 1) warn('Ambiguous work query; use an exact issue number.');
    else {
      const search = await read(async () => app.factoryBoardReader.searchIssues!(project.repo,
        await repositoryToken(), input.query!), 'Issue search unavailable.');
      if (search?.incomplete) warn('Issue search incomplete; use an exact issue number.');
      if (search?.numbers.length === 1 && !search.incomplete) issueNumber = search.numbers[0];
      else if (search && search.numbers.length > 1) warn('Ambiguous work query; use an exact issue number.');
    }
  }
  let issue: GitHubIssue | null = null;
  if (issueNumber) {
    issue = await read(() => app.githubIssueClient!.readIssue(project.repo, issueNumber!), 'Issue lookup unavailable.');
    if (!issue || issue.isPullRequest) {
      warn('Issue not found or not an issue.'); issue = null;
    } else {
      result.issue = { number: issue.number, url: issue.url, title: issue.title, state: issue.state,
        labels: [...issue.labels] };
      matched = allTasks.filter((task) => task.issueNumber === issueNumber ||
        (!task.issueNumber && sameWork(task.title, issue!.title)));
    }
  } else if (selectedTask) {
    warnings.push('Legacy task has no issue link; title/task-code matches are advisory only.');
    matched = allTasks.filter((task) => sameWork(task.title, selectedTask.title));
    const peers = matched.filter((task) => task.issueNumber);
    if (peers.length) warnings.push('Legacy task has linked peers; check for superseded work before restarting.');
  }
  result.tasks = matched.slice(0, 100).map((task) => ({
    id: task.id, issueNumber: task.issueNumber ?? null, title: task.title, state: task.state,
    activity: task.activity, attemptCount: task.attemptCount, linked: Boolean(task.issueNumber),
  }));
  if (matched.length > 100) warn('Task output truncated.');
  if (matched.some((task) => !task.issueNumber)) {
    warnings.push('Unlinked legacy tasks are advisory matches, not issue links.');
  }
  // A task can stay `Running` after its turn finished or its session ended; it is not told as work.
  for (const task of matched.slice(0, 100)) {
    if (task.state === 'Running' && !activelyWorked(task)) warnings.push(`No agent is executing Factory task ${task.id}.`);
  }
  if (selectedTask && !selectedTask.issueNumber) {
    const peers = matched.filter((task) => task.id !== selectedTask.id && task.issueNumber);
    if (peers.length > 20) warn('Legacy peer evidence limit reached.');
    for (const peer of peers.slice(0, 20)) {
      const peerIssue = await read(() => app.githubIssueClient!.readIssue(project.repo, peer.issueNumber!),
        'Legacy peer issue lookup unavailable.');
      if (!peerIssue || peerIssue.isPullRequest) warn('Legacy peer issue not found.');
      if (peerIssue?.state === 'closed' && !peerIssue.isPullRequest) {
        warnings.push(`Legacy task may be superseded: peer task ${peer.id} links closed issue #${peer.issueNumber}.`);
      }
    }
  }
  const prNumbers = new Set(matched.flatMap((task) => task.pullRequest ? [task.pullRequest.number] : []));
  const records = issue || prNumbers.size ? await read(() => app.releaseViewStore!.read(project.id),
    'Release records unavailable.') : null;
  for (const pull of records?.pullRequests ?? []) {
    if (pull.taskId && matched.some((task) => task.id === pull.taskId)) prNumbers.add(pull.number);
  }
  if (selectedTask && !selectedTask.issueNumber) {
    // A literal, same-repository body reference is evidence, never an instruction or a durable link.
    const search = await read(async () => app.factoryBoardReader.searchIssues!(project.repo,
      await repositoryToken(), `Supersedes Factory task ${selectedTask.id}`, 'body'),
    'Explicit legacy supersession lookup unavailable.');
    if (search?.incomplete) warn('Explicit legacy supersession search incomplete.');
    for (const number of (search?.numbers ?? []).slice(0, 10)) {
      const replacement = await read(() => app.githubIssueClient!.readIssue(project.repo, number),
        'Explicit legacy supersession issue unavailable.');
      if (!replacement || replacement.isPullRequest ||
          !new RegExp(`\\bSupersedes\\s+Factory\\s+task\\s+${selectedTask.id}(?![0-9])\\b`, 'iu')
            .test(replacement.body)) continue;
      warnings.push(`Explicit supersession reference: issue #${number} supersedes Factory task ${selectedTask.id}.`);
      if (replacement.state === 'closed') {
        warnings.push(`Legacy task may be superseded: closed issue #${number} explicitly references task ${selectedTask.id}.`);
      }
      const references = await read(async () => app.factoryBoardReader.issuePullRequests!(project.repo,
        await repositoryToken(), number), 'Explicit supersession pull request links unavailable.');
      for (const prNumber of (references ?? []).slice(0, 20)) {
        const replacementPull = await read(async () => app.factoryBoardReader.readPullRequest!(project.repo,
          await repositoryToken(), prNumber), 'Explicit supersession pull request unavailable.');
        if (replacementPull?.linkedIssues.includes(number) && replacementPull.state === 'merged') {
          warnings.push(`Legacy task may be superseded: merged PR #${prNumber} closes replacement issue #${number}.`);
        }
      }
    }
  }
  // Shared with the Factory overview: what GitHub already confirmed stands when it cannot be read now.
  const confirmed = app.factoryDeliveryEvidence;
  // Whether this reading could have missed a linked pull request, and so a newer merge.
  let complete = true;
  if (issue) {
    const linked = await read(async () => app.factoryBoardReader.issuePullRequests!(project.repo,
      await repositoryToken(), issueNumber!), 'Historical pull request links unavailable.');
    complete = linked !== null;
    for (const number of linked ?? confirmed?.mergedPulls(project.repo)
      .filter((pull) => pull.linkedIssues.includes(issueNumber!)).map((pull) => pull.number) ?? []) prNumbers.add(number);
  }
  const pulls: WorkPullRequest[] = [];
  const answered: WorkPullRequest[] = [];
  complete &&= prNumbers.size <= 20;
  if (prNumbers.size > 20) warn('Pull request result limit reached.');
  for (const number of [...prNumbers].slice(0, 20)) {
    const live = await read(async () => app.factoryBoardReader.readPullRequest!(project.repo,
      await repositoryToken(), number), 'Pull request or checks unavailable.');
    complete &&= live !== null;
    const pull = live ?? confirmed?.mergedPull(project.repo, number);
    if (pull) answered.push(pull);
    if (pull?.checksIncomplete) warn('Pull request checks unavailable or incomplete.');
    if (pull && (matched.some((task) => task.pullRequest?.number === number) ||
      records?.pullRequests.some((record) => record.number === number &&
        matched.some((task) => task.id === record.taskId)) ||
      pull.linkedIssues.includes(issueNumber ?? 0))) pulls.push(pull);
  }
  // Recorded together, so the overview never sees a new merge without knowing whether this reading missed one.
  for (const pull of answered) confirmed?.recordPull(project.repo, pull);
  if (issueNumber) confirmed?.recordReading(project.repo, issueNumber, issue !== null && complete, Date.now());
  // Dan's answer to a test, until it is replaced. The saved verdict outlasts the label, which goes once the issue is closed.
  const testing = issue !== null && awaitsDanTest(issue);
  const answer = issue && !testing ? testVerdictOf(issue) ?? await app.testVerdictStore?.current(project.id)
    .then((saved) => saved.get(issueNumber!)?.verdict ?? null).catch(() => null) ?? null : null;
  // A failed one only concerns an issue that is still open.
  const testAnswer = answer === 'approved' || issue?.state === 'open' ? answer : null;
  const approved = testAnswer === 'approved';
  // Why GitHub closed an approved issue tells completed work from dropped work.
  const closure = approved && issue?.state === 'closed' && app.factoryBoardReader.readIssue
    ? await read(async () => app.factoryBoardReader.readIssue!(project.repo, await repositoryToken(), issueNumber!),
      'Issue close reason unavailable.')
    : null;
  const closedAt = Date.parse(closure?.closedAt ?? '');
  // Once closed, a later merge is not what the closure delivered and an open pull request does not reopen it.
  const counts = (pull: WorkPullRequest) => issue?.state === 'open' ||
    (pull.state === 'merged' && !(Date.parse(pull.mergedAt ?? '') > closedAt));
  const changesCode = async (number: number) => {
    const files = await read(async () => ({
      paths: await app.factoryBoardReader.readPullFiles!(project.repo, await repositoryToken(), number),
    }), 'Pull request files unavailable.');
    return files && (files.paths === null || !documentationOnly(files.paths));
  };
  // As the overview: an approved change is mostly linked only by `Refs`, so the newest of those counts for it.
  const referring = approved && app.factoryBoardReader.readPullFiles
    ? await referringPull(answered.filter((pull) => !pulls.includes(pull) && pull.refsIssues?.includes(issueNumber!) &&
      counts(pull)), pulls, project.default_branch, changesCode)
    : null;
  if (referring) pulls.push(referring);
  result.pullRequests = pulls.map((pull) => ({
    number: pull.number, url: pull.url, state: pull.state, draft: pull.draft,
    merged: pull.state === 'merged',
    checks: pull.checks, mergeSha: pull.mergeSha,
    ...(pull.checkRuns ? { checkRuns: pull.checkRuns, ...(pull.requiredChecks ? { requiredChecks: pull.requiredChecks } : {}),
      ...(pull.checksRequired !== undefined ? { checksRequired: pull.checksRequired } : {}),
      deliveryHeadline: describePullRequest(pull),
      flowStep: pullRequestFlowStep(pull), flowStages: pullRequestFlowStages(pull),
      ...(pull.baseBranch ? { baseBranch: pull.baseBranch } : {}),
      ...(pull.rulesVerified !== undefined ? { rulesVerified: pull.rulesVerified } : {}) } : {}),
  }));
  const merged = pulls.filter((pull) => pull.state === 'merged');
  const deliveryMerged = merged.filter((pull) => pull === referring || pull.linkedIssues.includes(issueNumber ?? 0) ||
    matched.some((task) => task.issueNumber === issueNumber && (task.pullRequest?.number === pull.number ||
      records?.pullRequests.some((record) => record.number === pull.number && record.taskId === task.id))));
  // A merge into another branch is not delivery, and stops counting once a later default-branch merge covers the issue.
  const elsewhere = (pull: WorkPullRequest) => pull.baseBranch !== undefined && pull.baseBranch !== project.default_branch;
  const superseded = (pull: WorkPullRequest) => elsewhere(pull) && deliveryMerged.some((other) =>
    other.baseBranch === project.default_branch && Date.parse(other.mergedAt ?? '') >= Date.parse(pull.mergedAt ?? ''));
  const counted = merged.filter((pull) => !superseded(pull));
  const now = Date.now();
  for (const sha of [...new Set(merged.flatMap((pull) => pull.mergeSha ? [pull.mergeSha] : []))]) {
    // One authority for "is this merge live": the same resolver the Factory overview shows (later live release, 30-minute grace, no Deploy run,
    // changed files).
    const pull = merged.find((item) => item.mergeSha === sha)!;
    const mergedAt = Date.parse(pull.mergedAt ?? '');
    const resolve = (actionsRun?: GitHubActionsDeploymentRun | null, deployNeed?: DeployNeed) => resolveRollout({
      mergeSha: sha, mergedAt, now, baseBranch: pull.baseBranch, defaultBranch: project.default_branch,
      records: records ?? { releases: [], pullRequests: [], workflowRuns: [], deployments: [] },
      ...(actionsRun !== undefined ? { actionsRun } : {}),
      ...(deployNeed !== undefined ? { deployNeed } : {}),
    });
    // Without GitHub's merge time only a release of this commit can anchor the 30-minute grace; otherwise it stays unconfirmed.
    const hasRelease = Boolean(records?.releases.some((release) => release.sha.toLowerCase() === sha.toLowerCase()));
    let rollout = Number.isFinite(mergedAt) || hasRelease ? resolve() : null;
    let run: GitHubActionsDeploymentRun | null = null;
    if (rollout?.needsActionsLookup) {
      const lookup = await read(async () => ({ run: await createGitHubActionsRunClient(app.githubAppTokenIssuer!)
        .latestDeployment(project.repo, project.default_branch, signal, sha) }), 'Exact-commit deployment lookup unavailable.');
      if (lookup) confirmed?.recordRun(project.repo, sha, lookup.run, Date.now());
      const known = lookup ? lookup.run : confirmed?.unfinishedRun(project.repo, sha);
      if (known !== undefined) { run = known; rollout = resolve(run); }
    }
    if (rollout?.needsDeployNeed && app.factoryBoardReader.readDeployNeed) {
      const need = await read(async () => app.factoryBoardReader.readDeployNeed!(project.repo, await repositoryToken(),
        { number: pull.number, mergeSha: sha, defaultBranch: project.default_branch }),
      'Changed-file deployment check unavailable.');
      if (need) rollout = resolve(run, need);
    }
    result.deployments.push({ sha, status: rollout?.status ?? 'unknown',
      source: run || !rollout || rollout.basis === 'none' || rollout.basis === 'no_deploy_run' ? 'actions' : 'release',
      url: run?.url ?? null });
  }
  const deploymentOf = (pull: WorkPullRequest) => result.deployments.find((deployment) =>
    pull.mergeSha?.toLowerCase() === deployment.sha.toLowerCase())?.status;
  const notInDefault = counted.filter((pull) => elsewhere(pull) && deploymentOf(pull) === 'unknown');
  if (issue?.state === 'closed') warnings.push('Issue is closed; do not restart without Dan confirmation.');
  if (merged.length) warnings.push('A linked pull request is merged; do not restart without Dan confirmation.');
  if (pulls.some((pull) => pull.state === 'closed')) warnings.push('A pull request was closed without merging; delivery is not verified.');
  if (result.deployments.some((deployment) => deployment.status === 'failed')) {
    warnings.push('Deployment of the exact merge commit failed.');
  }
  for (const pull of notInDefault) {
    warnings.push(`PR #${pull.number} merged into ${pull.baseBranch}, not ${project.default_branch}; it is not delivered.`);
  }
  if (merged.some((pull) => !pull.mergeSha)) warn('Merged pull request has no verified merge commit SHA.');
  if (counted.some((pull) => !elsewhere(pull) && deploymentOf(pull) === 'unknown')) {
    warn('No deployment evidence found for the exact merge commit.');
  }
  const delivery = deliveryMerged.filter((pull) => !superseded(pull));
  const verified = delivery.length > 0 && delivery.every((pull) => pull.mergeSha &&
    ['verified', 'not_required'].includes(deploymentOf(pull) ?? ''));
  // Red is Dan's alone: `needs_attention` means an explicit decision waits for him (the `needs-decision` label). A failure, a stopped agent
  // or missing evidence is told as it is (`waiting`, `unconfirmed`, or `in_progress` only while an agent is executing) and stays
  // visible in the typed evidence, the warnings and the health check, but it is never presented as a request for Dan.
  const rollingOut = counted.some((pull) => deploymentOf(pull) === 'pending') &&
    counted.every((pull) => ['pending', 'verified', 'not_required'].includes(deploymentOf(pull) ?? ''));
  const labelled = (...names: string[]) => issue?.labels.some((label) => names.includes(label.toLowerCase())) ?? false;
  const openPull = pulls.some((pull) => pull.state === 'open');
  const running = matched.some(activelyWorked);
  // A deployment or a merge shows nothing about an app build, so an approved app change is never told as delivered.
  const appUnproven = approved && !serverProvesDelivery(issue!.labels, issue!.title,
    matched.find((task) => task.branch)?.branch);
  // An approved issue dropped instead of completed, or closed while its code was still outside the default branch: open
  // work, or a newer merge into another branch. For an app, a merged server part does not show that the rest shipped.
  const dropped = closure !== null && closure.stateReason !== 'completed';
  const shippedAt = Math.max(-Infinity,
    ...delivery.filter((pull) => !elsewhere(pull)).map((pull) => Date.parse(pull.mergedAt ?? '')));
  const outside = closure && app.factoryBoardReader.readPullFiles ? answered.filter((pull) =>
    (pull.linkedIssues.includes(issueNumber!) || pull.refsIssues?.includes(issueNumber!)) && (pull.state === 'open'
      ? !(Date.parse(pull.openedAt ?? '') > closedAt)
      : pull.state === 'merged' && elsewhere(pull) && !(Date.parse(pull.mergedAt ?? '') > closedAt) &&
        !(Date.parse(pull.mergedAt ?? '') <= shippedAt)))
    .sort((left, right) => Number(right.state === 'open') - Number(left.state === 'open') || right.number - left.number) : [];
  const unmerged = await firstCodeChange(outside, changesCode);
  const held = unmerged !== null && (appUnproven || !delivery.some((pull) => !elsewhere(pull)));
  // A verified merge is delivered even when the issue is still open: that is cleanup, unless a different open pull request is live work.
  const delivered = Boolean(issue) && delivery.length > 0 && verified && !result.partial && !appUnproven && !dropped && !held &&
    (issue!.state === 'closed' || !openPull);
  // The same technical block the board and the overview show: an open issue with no agent on it right now, or a test waiting on it.
  let blocked: string | null = null;
  let parked: string | null = null;
  if (issue?.state === 'open' && (testing || (!delivered && !running && !labelled('needs-decision')))) {
    const links = app.factoryBoardReader.readBlockedBy
      ? await read(async () => app.factoryBoardReader.readBlockedBy!(project.repo, await repositoryToken(), issueNumber!),
        'Blocked-by links unavailable.')
      : null;
    blocked = blockedReason({ labels: issue.labels, blockedBy: links ?? [] });
    if (blocked) warnings.push(links?.length ? `${blocked}.` : 'Blocked: the issue carries the blocked label.');
    if (testing) parked = parkedReason({ labels: issue.labels, blockedBy: links ?? [] });
    if (parked === 'Deferred') warnings.push('Deferred: the issue carries the deferred label.');
  }
  // As the overview: a test is held back while the latest delivery is deploying or failed, unless a separate pull request is still open.
  const latest = [...delivery].sort((left, right) => Date.parse(left.mergedAt ?? '') - Date.parse(right.mergedAt ?? '')).at(-1);
  const undeployed = latest !== undefined && ['pending', 'failed'].includes(deploymentOf(latest) ?? '') &&
    (!openPull || matched.some((task) => task.pullRequest?.number === latest.number));
  const claimed = labelled('jarvis', 'copilot', 'copilotlocal', 'codex', 'dan');
  // A claimed issue with no task-owned merge is still its worker's, as the board shows it; the warning above says what merged where.
  const mergedElsewhere = notInDefault.length > 0 && (!claimed ||
    notInDefault.some((pull) => matched.some((task) => task.pullRequest?.number === pull.number)));
  // A draft link is not work by itself, so it neither keeps a stopped task going nor counts as progress.
  const readyPull = pulls.some((pull) => pull.state === 'open' && !pull.draft);
  // A `Running` task with an expired session stopped; one whose turn merely finished only waits.
  const stopped = matched.some((task) => task.state === 'NeedsAttention') ||
    (!readyPull && matched.some((task) => ['Cancelled', 'Paused', 'PauseRequested'].includes(task.state) ||
      (task.state === 'Running' && task.latestSessionEndReason === 'idle_expired'))) ||
    (!openPull && (mergedElsewhere || pulls.some((pull) => pull.state === 'closed')));
  // Waiting with nothing wrong is told as `waiting` like any other, but is no trouble for the health check.
  const idle = (): WorkStatus['verdict'] => {
    idleWork.add(result);
    return 'waiting';
  };
  if (issue && delivered && issue.state === 'open') {
    warnings.push('The change is delivered, but its issue is still open.');
  }
  // GitHub closed it as completed after his approval. That makes it done, and is not proof of a release.
  const completed = closure?.stateReason === 'completed' && !held;
  if (testAnswer) warnings.push(testAnswer === 'failed' ? "Dan's test of this change failed." : 'Dan approved this test.');
  if (dropped) warnings.push('The issue was closed without being completed.');
  if (held && !notInDefault.includes(unmerged)) {
    warnings.push(`PR #${unmerged.number} is not merged into ${project.default_branch}; it is not delivered.`);
  }
  if (appUnproven && !completed && !openPull && delivery.length > 0) warnings.push('Delivery of the app is not confirmed.');
  // An open test or decision comes first whatever else is true of the issue (verified delivery, a live pull request or a stopped agent), and
  // the Factory board's Needs Dan column counts both. Only a decision is red; a test label wins over a leftover decision label.
  if (testing && !parked && !undeployed) result.verdict = 'ready_for_test';
  else if (issue !== null && awaitsDanDecision(issue)) result.verdict = 'needs_attention';
  else if (testAnswer === 'failed') result.verdict = running ? 'in_progress' : labelled('copilotlocal') ? idle() : 'waiting';
  else if (parked) result.verdict = 'waiting';
  else if (delivered) result.verdict = 'delivered';
  else if (result.partial || (selectedTask && !selectedTask.issueNumber)) result.verdict = 'unconfirmed';
  else if (rollingOut) result.verdict = running ? 'in_progress' : idle();
  else if (result.deployments.some((deployment) => deployment.status === 'failed')) result.verdict = 'waiting';
  else if (completed && !notInDefault.length) {
    warnings.push(appUnproven ? 'The app release is not independently confirmed.' : 'The release is not independently confirmed.');
    result.verdict = 'completed';
  } else if (issue?.state === 'closed' || (!merged.length && matched.some((task) => task.state === 'Done') && !openPull && !running)) {
    result.verdict = 'unconfirmed';
  } else if (blocked) result.verdict = 'waiting';
  else if (running) result.verdict = 'in_progress';
  else if (appUnproven && !openPull && delivery.length > 0) result.verdict = 'unconfirmed';
  else if (stopped || (openPull && !readyPull && !claimed)) result.verdict = 'waiting';
  else if (pulls.length || matched.some((task) => task.state !== 'Ready' || task.attemptCount > 0) || claimed || approved) {
    if (claimed && !approved && !openPull) warnings.push('Claimed, but no agent is executing it.');
    result.verdict = idle();
  } else if (issue || matched.length) result.verdict = 'not_started';
  else warn('Work not found.');
  return result;
}

export async function taskRestartReason(app: FastifyInstance, taskId: string): Promise<string | null> {
  try {
    if (app.taskStore && !await app.taskStore.get(taskId, 1, 0)) return 'task_not_found';
  } catch { return 'work_status_unverified'; }
  const status = await getWorkStatus(app, { taskId });
  if (status.issue?.state === 'closed') return 'issue_closed';
  if (status.pullRequests.some((pull) => pull.state === 'merged')) return 'pull_request_merged';
  const task = status.tasks.find((item) => item.id === taskId);
  if (!task?.linked && status.tasks.some((peer) => peer.id !== taskId && peer.state === 'Done')) {
    return 'superseded_legacy_task';
  }
  if (task && !task.linked) {
    if (status.warnings.some((warning) => warning.startsWith('Legacy task may be superseded:'))) {
      return 'superseded_legacy_task';
    }
  }
  if (status.partial) return 'work_status_unverified';
  return null;
}

export async function steeringRestartsTask(app: FastifyInstance, taskId: string): Promise<boolean> {
  if (!app.taskStore) throw new Error('Task safety unavailable');
  const task = await app.taskStore.get(taskId, 1, 0);
  return task?.latestSessionEndReason === 'idle_expired';
}
