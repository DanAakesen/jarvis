import { VAULT_BRANCH, VAULT_REPOSITORY } from '../vault/github-client.js';

type PullRequestActivity = {
  /** GitHub's own action name: opened, closed, review_requested, synchronize and so on. */
  readonly action: string;
  readonly title: string;
  readonly author: string | null;
  readonly actor: string | null;
  readonly reviewer: string | null;
  readonly updatedAt: string;
  readonly reviewId?: number | undefined;
  readonly reviewUrl?: string | undefined;
  readonly reviewState?: 'approved' | 'changes_requested' | 'commented' | 'dismissed' | undefined;
  readonly reviewExcerpt?: string | undefined;
  readonly commitSha?: string | undefined;
};

type PullRequestMapping = {
  readonly kind: 'pull_request';
  readonly repository: string;
  readonly number: number;
  readonly branch: string;
  readonly headSha: string;
  readonly state: 'open' | 'merged' | 'closed';
  readonly openedAt: string;
  readonly mergedAt: string | null;
  readonly url?: string | undefined;
  /** What the webhook said happened. Absent on the mapping Jarvis builds itself when it opens a pull request. */
  readonly activity?: PullRequestActivity;
}

type CheckRunMapping = {
  readonly kind: 'check_run';
  readonly repository: string;
  readonly headSha: string;
  readonly pullRequestNumbers: readonly number[];
  readonly status: 'queued' | 'in_progress' | 'completed';
  readonly conclusion: 'success' | 'failure' | 'cancelled' | null;
  readonly id: number | null;
  readonly name: string | null;
  readonly branch: string | null;
  readonly defaultBranch: string | null;
  readonly completedAt: string | null;
  readonly url?: string | undefined;
};

type ReleaseMapping = {
  readonly kind: 'release';
  readonly repository: string;
  readonly id: number;
  readonly tag: string;
  readonly name: string | null;
  readonly prerelease: boolean;
  readonly publishedAt: string;
  readonly actor: string | null;
  readonly url?: string | undefined;
};

type IssueMapping = {
  readonly kind: 'issue';
  readonly repository: string;
  readonly action: 'opened' | 'closed' | 'reopened' | 'edited';
  readonly number: number;
  readonly title: string;
  readonly actor: string | null;
  readonly beforeTitle?: string | undefined;
  readonly beforeBody?: string | undefined;
  readonly body?: string | undefined;
  /** When this change happened: creation, closing or reopening. */
  readonly at: string;
  readonly url?: string | undefined;
};

type IssueCommentMapping = {
  readonly kind: 'issue_comment';
  readonly repository: string;
  readonly id: number;
  readonly number: number;
  readonly title: string;
  /** GitHub sends comments on pull requests through the same event. */
  readonly pullRequest: boolean;
  readonly commenter: string | null;
  readonly excerpt: string;
  readonly at: string;
  readonly url?: string | undefined;
};

type WorkflowRunMapping = {
  readonly kind: 'workflow_run';
  readonly repository: string;
  readonly id: number;
  readonly name: string;
  /** The name kept on the run record where it must differ from `name`, so that only a proven upload reads as one. */
  readonly recordedName?: string;
  readonly deploymentWorkflow?: boolean;
  readonly event: string;
  readonly branch: string;
  readonly headSha: string;
  readonly runNumber: number;
  readonly runAttempt?: number;
  readonly pullRequestNumbers: readonly number[];
  readonly status: 'queued' | 'in_progress' | 'completed';
  readonly conclusion: 'success' | 'failure' | 'cancelled' | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly url?: string | undefined;
};

type PushMapping = {
  readonly kind: 'push';
  readonly repository: string;
  readonly ref: string;
  readonly sha: string;
  readonly before?: string | undefined;
  readonly at: string;
  readonly actor: string | null;
  readonly commits: readonly {
    readonly sha: string;
    readonly message: string;
    readonly author: string | null;
    readonly at: string | null;
    readonly url?: string | undefined;
    readonly added: readonly string[];
    readonly modified: readonly string[];
    readonly removed: readonly string[];
  }[];
  readonly url?: string | undefined;
  readonly jarvisPaths?: readonly string[];
};

type DeploymentStatusMapping = {
  readonly kind: 'deployment_status';
  readonly repository: string;
  readonly id: number;
  readonly sha: string;
  readonly environment: string;
  readonly status: 'queued' | 'in_progress' | 'success' | 'failure';
  readonly at: string;
  readonly workflowRunId?: number;
  readonly workflowId?: number;
};

type IssueLabeledMapping = {
  readonly kind: 'issue_labeled';
  readonly repository: string;
  readonly number: number;
  readonly label: 'Jarvis';
};

export type GithubWebhookMapping =
  | PullRequestMapping
  | CheckRunMapping
  | WorkflowRunMapping
  | PushMapping
  | DeploymentStatusMapping
  | IssueLabeledMapping
  | ReleaseMapping
  | IssueMapping
  | IssueCommentMapping;

export function isVaultDefaultBranchPush(
  mapping: GithubWebhookMapping,
): mapping is PushMapping {
  return mapping.kind === 'push' &&
    mapping.repository.toLowerCase() === VAULT_REPOSITORY.toLowerCase() &&
    mapping.ref === `refs/heads/${VAULT_BRANCH}`;
}

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : undefined;
}

function text(value: unknown, maxLength: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
    ? value
    : undefined;
}

/** Free text from a payload: one line, cut to a length, never rejected for being long. */
function clip(value: unknown, maxLength: number): string | undefined {
  return typeof value === 'string'
    ? Array.from(value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()).slice(0, maxLength).join('')
    : undefined;
}

function person(value: unknown): string | null {
  return clip(value, 80) || null;
}

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647
    ? value
    : undefined;
}

function externalId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function timestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined;
}

function sha(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\da-f]{40}$/iu.test(value) ? value.toLowerCase() : undefined;
}

function repository(payload: JsonObject): string | undefined {
  const value = text(object(payload.repository)?.full_name, 140);
  return value && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(value) ? value : undefined;
}

/** A webhook URL is useful evidence only when it points to this exact public GitHub repository. */
function githubHtmlUrl(value: unknown, repo: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    const prefix = `/${repo}/`.toLowerCase();
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.username || url.password ||
        !url.pathname.toLowerCase().startsWith(prefix)) return undefined;
    const anchor = /^#[A-Za-z0-9_-]{1,160}$/u.test(url.hash) ? url.hash : '';
    return `https://github.com${url.pathname}${anchor}`;
  } catch {
    return undefined;
  }
}

function pullRequestNumbers(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 20).flatMap((item) => {
    const parsed = number(object(item)?.number);
    return parsed === undefined ? [] : [parsed];
  });
}

function conclusion(value: unknown): 'success' | 'failure' | 'cancelled' | null | undefined {
  if (value === null || value === undefined) return null;
  if (value === 'success' || value === 'neutral' || value === 'skipped' || value === 'stale') return 'success';
  if (value === 'cancelled') return 'cancelled';
  if (value === 'failure' || value === 'timed_out' || value === 'action_required') return 'failure';
  return undefined;
}

function runStatus(value: unknown): 'queued' | 'in_progress' | 'completed' | undefined {
  return value === 'queued' || value === 'in_progress' || value === 'completed' ? value : undefined;
}

function deploymentState(value: unknown): 'queued' | 'in_progress' | 'success' | 'failure' | undefined {
  if (value === 'queued' || value === 'pending') return 'queued';
  if (value === 'in_progress') return 'in_progress';
  if (value === 'success') return 'success';
  if (value === 'failure' || value === 'error') return 'failure';
  return undefined;
}

// GitHub records workflow jobs that use these environments as deployments; they are not releases (L93).
const NON_RELEASE_ENVIRONMENTS = new Set(['project-board', 'plan-status', 'copilot']);

function workflowRunId(value: unknown, repo: string): number | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    const match = /^\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)(?:\/|$)/u.exec(url.pathname);
    return url.protocol === 'https:' && url.hostname === 'github.com' &&
      match?.[1]?.toLowerCase() === repo.toLowerCase() ? externalId(Number(match[2])) : undefined;
  } catch {
    return undefined;
  }
}

export function mapGithubWebhook(event: string, value: unknown): GithubWebhookMapping | undefined {
  const payload = object(value);
  if (!payload) return undefined;
  const repo = repository(payload);
  if (!repo) return undefined;

  if (event === 'pull_request' || event === 'pull_request_review') {
    const pullRequest = object(payload.pull_request);
    const numberValue = number(pullRequest?.number);
    const branch = text(object(pullRequest?.head)?.ref, 255);
    const headSha = sha(object(pullRequest?.head)?.sha);
    const openedAt = timestamp(pullRequest?.created_at);
    const merged = pullRequest?.merged === true;
    const mergedAt = pullRequest?.merged_at == null ? null : timestamp(pullRequest.merged_at);
    if (numberValue === undefined || !branch || !headSha || !openedAt ||
        (pullRequest?.state !== 'open' && pullRequest?.state !== 'closed') ||
        (mergedAt === undefined) || (merged && !mergedAt)) return undefined;
    const teamSlug = clip(object(payload.requested_team)?.slug, 80);
    const action = clip(payload.action, 32);
    const review = object(payload.review);
    return {
      kind: 'pull_request',
      repository: repo,
      number: numberValue,
      branch,
      headSha,
      state: merged ? 'merged' : pullRequest.state,
      openedAt,
      mergedAt,
      ...(githubHtmlUrl(pullRequest?.html_url, repo) ? { url: githubHtmlUrl(pullRequest?.html_url, repo) } : {}),
      ...(action ? {
        activity: {
          action: event === 'pull_request_review' ? `review_${action ?? 'submitted'}` : action,
          title: clip(pullRequest?.title, 200) ?? '',
          author: person(object(pullRequest?.user)?.login),
          actor: person(object(payload.sender)?.login),
          reviewer: event === 'pull_request_review' ? person(object(object(review)?.user)?.login) :
            person(object(payload.requested_reviewer)?.login) ?? (teamSlug ? `team:${teamSlug}` : null),
          updatedAt: event === 'pull_request_review' ? timestamp(review?.submitted_at) ?? openedAt :
            timestamp(pullRequest?.updated_at) ?? openedAt,
          ...(event === 'pull_request_review' ? {
            ...(externalId(review?.id) ? { reviewId: externalId(review?.id) } : {}),
            ...(githubHtmlUrl(review?.html_url, repo) ? { reviewUrl: githubHtmlUrl(review?.html_url, repo) } : {}),
            ...(['approved', 'changes_requested', 'commented', 'dismissed'].includes(String(review?.state).toLowerCase())
              ? { reviewState: String(review?.state).toLowerCase() as 'approved' | 'changes_requested' | 'commented' | 'dismissed' } : {}),
            ...(clip(review?.body, 220) ? { reviewExcerpt: clip(review?.body, 220) } : {}),
            ...(sha(review?.commit_id) ? { commitSha: sha(review?.commit_id) } : {}),
          } : action === 'synchronize' ? { commitSha: headSha } : {}),
        },
      } : {}),
    };
  }

  if (event === 'check_run') {
    const checkRun = object(payload.check_run);
    const headSha = sha(checkRun?.head_sha);
    const status = runStatus(checkRun?.status);
    const result = conclusion(checkRun?.conclusion);
    if (!headSha || !status || result === undefined) return undefined;
    return {
      kind: 'check_run',
      repository: repo,
      headSha,
      pullRequestNumbers: pullRequestNumbers(checkRun?.pull_requests),
      status,
      conclusion: result,
      id: externalId(checkRun?.id) ?? null,
      name: clip(checkRun?.name, 255) || null,
      branch: clip(object(checkRun?.check_suite)?.head_branch, 255) || null,
      defaultBranch: clip(object(payload.repository)?.default_branch, 255) || null,
      completedAt: timestamp(checkRun?.completed_at) ?? null,
      ...(githubHtmlUrl(checkRun?.html_url, repo) ? { url: githubHtmlUrl(checkRun?.html_url, repo) } : {}),
    };
  }

  if (event === 'workflow_run') {
    const workflowRun = object(payload.workflow_run);
    const id = externalId(workflowRun?.id);
    const name = text(workflowRun?.name, 255);
    const eventName = text(workflowRun?.event, 32);
    const branch = text(workflowRun?.head_branch, 255);
    const headSha = sha(workflowRun?.head_sha);
    const runNumber = number(workflowRun?.run_number);
    const status = runStatus(workflowRun?.status);
    const path = text(workflowRun?.path, 512) ?? '';
    // GitHub calls these successful, but none of them shows that anything was deployed, uploaded or released.
    const delivery = /deploy|\/ios-testflight\.ya?ml/iu.test(path) || name === 'Release';
    const raw = workflowRun?.conclusion;
    const result = delivery && (raw === 'skipped' || raw === 'neutral' || raw === 'stale') ? null
      : delivery && raw === 'startup_failure' ? 'failure' : conclusion(raw);
    const startedAt = workflowRun?.run_started_at == null ? null : timestamp(workflowRun.run_started_at);
    const completionTime = workflowRun?.completed_at ?? (status === 'completed' ? workflowRun?.updated_at : null);
    const completedAt = completionTime == null ? null : timestamp(completionTime);
    if (!id || !name || !eventName || !branch || !headSha || !runNumber || !status || result === undefined ||
        startedAt === undefined || completedAt === undefined) return undefined;
    // ios-testflight.yml titles an upload after its own run number; a receipt check names the older build it reads.
    const uploadTitle = `Upload TestFlight build ${runNumber}`;
    const upload = /^\.github\/workflows\/ios-testflight\.ya?ml(?:@.*)?$/iu.test(path) &&
      eventName === 'workflow_dispatch' && [name, text(workflowRun?.display_title, 255)].includes(uploadTitle);
    const recordedName = upload ? uploadTitle
      : /^Upload TestFlight build \d+$/iu.test(name)
        ? text(object(payload.workflow)?.name, 255) || path || 'Unnamed workflow' : name;
    return {
      kind: 'workflow_run',
      repository: repo,
      id,
      name,
      ...(recordedName !== name ? { recordedName } : {}),
      deploymentWorkflow: /^\.github\/workflows\/deploy[^/]*\.ya?ml(?:@.*)?$/iu.test(path),
      event: eventName,
      branch,
      headSha,
      runNumber,
      runAttempt: number(workflowRun?.run_attempt) ?? 1,
      pullRequestNumbers: pullRequestNumbers(workflowRun?.pull_requests),
      status,
      conclusion: result,
      startedAt,
      completedAt,
      ...(githubHtmlUrl(workflowRun?.html_url, repo) ? { url: githubHtmlUrl(workflowRun?.html_url, repo) } : {}),
    };
  }

  if (event === 'push') {
    const ref = text(payload.ref, 512);
    const after = sha(payload.after);
    const repositoryValue = object(payload.repository);
    const pushedAt = repositoryValue?.pushed_at;
    const at = typeof pushedAt === 'number' && Number.isSafeInteger(pushedAt) && pushedAt >= 0 && pushedAt <= 253402300799
      ? new Date(pushedAt * 1000).toISOString() : timestamp(pushedAt);
    if (!ref || !after || !at || /^0+$/u.test(after)) return undefined;
    const sender = object(payload.sender);
    const head = object(payload.head_commit);
    const commits = Array.isArray(payload.commits) ? payload.commits.slice(-3).flatMap((raw) => {
      const commit = object(raw);
      const id = sha(commit?.id);
      if (!commit || !id) return [];
      const changedPaths = (value: unknown) => Array.isArray(value)
        ? value.slice(0, 4).flatMap((path) => typeof path === 'string' && path.length <= 160 ? [clip(path, 120) ?? ''] : [])
        : [];
      return [{
        sha: id,
        message: clip(commit.message, 180) ?? '',
        author: person(object(commit.author)?.username) ?? person(object(commit.author)?.name),
        at: timestamp(commit.timestamp) ?? null,
        ...(githubHtmlUrl(commit.url, repo) ? { url: githubHtmlUrl(commit.url, repo) } : {}),
        added: changedPaths(commit.added), modified: changedPaths(commit.modified), removed: changedPaths(commit.removed),
      }];
    }) : [];
    // The mirror uses the same installation identity to transport edits from Obsidian.
    const jarvisPaths = sender?.type === 'Bot' && sender.login === 'jarvis-software-factory[bot]' &&
      head?.id === after && head.message !== 'Update vault mirror'
      ? [head.added, head.modified, head.removed].flatMap(paths => (Array.isArray(paths) ? paths.slice(0, 500) : [])
        .filter((path): path is string => typeof path === 'string' && path.length <= 1_024))
      : [];
    const compareUrl = githubHtmlUrl(payload.compare, repo);
    return {
      kind: 'push', repository: repo, ref, sha: after, at, actor: person(sender?.login),
      commits, ...(text(repositoryValue?.default_branch, 255) ? { defaultBranch: text(repositoryValue?.default_branch, 255) } : {}),
      ...(sha(payload.before) ? { before: sha(payload.before) } : {}),
      ...(compareUrl ? { url: compareUrl } : {}),
      ...(jarvisPaths.length ? { jarvisPaths } : {}),
    };
  }

  if (event === 'deployment_status') {
    const deployment = object(payload.deployment);
    const statusPayload = object(payload.deployment_status);
    const id = externalId(deployment?.id);
    const deploymentSha = sha(deployment?.sha);
    const environment = text(deployment?.environment, 255);
    const state = deploymentState(statusPayload?.state);
    const at = timestamp(statusPayload?.created_at);
    if (!id || !deploymentSha || !environment || !state || !at) return undefined;
    if (NON_RELEASE_ENVIRONMENTS.has(environment.toLowerCase())) return undefined;
    if (state === 'failure' && typeof statusPayload?.description === 'string' &&
        /^The deployment was cancel(?:led|ed)\.$/iu.test(statusPayload.description)) return undefined;
    const runId = workflowRunId(statusPayload?.log_url, repo) ?? workflowRunId(statusPayload?.target_url, repo);
    return {
      kind: 'deployment_status',
      repository: repo,
      id,
      sha: deploymentSha,
      environment,
      status: state,
      at,
      ...(runId ? { workflowRunId: runId } : {}),
    };
  }

  if (event === 'issues') {
    const issue = object(payload.issue);
    const numberValue = number(issue?.number);
    const label = object(payload.label);
    if (payload.action === 'labeled' && numberValue &&
      !object(issue?.pull_request) &&
      typeof label?.name === 'string' && label.name.toLowerCase() === 'jarvis') {
      return { kind: 'issue_labeled', repository: repo, number: numberValue, label: 'Jarvis' };
    }
    const action = payload.action;
    const title = clip(issue?.title, 200);
    const changes = object(payload.changes);
    const titleChange = object(changes?.title);
    const bodyChange = object(changes?.body);
    const at = action === 'opened' ? timestamp(issue?.created_at)
      : action === 'closed' ? timestamp(issue?.closed_at) ?? timestamp(issue?.updated_at)
        : action === 'reopened' || action === 'edited' ? timestamp(issue?.updated_at) : undefined;
    const materialEdit = action === 'edited' && (titleChange !== undefined || bodyChange !== undefined);
    if ((action === 'opened' || action === 'closed' || action === 'reopened' || materialEdit) &&
        numberValue && title !== undefined && at && !object(issue?.pull_request)) {
      return {
        kind: 'issue', repository: repo, action: action as IssueMapping['action'], number: numberValue, title,
        actor: person(object(payload.sender)?.login), at,
        ...(action === 'edited' ? {
          ...(titleChange ? { beforeTitle: clip(titleChange.from, 200) ?? '' } : {}),
          ...(bodyChange ? {
            beforeBody: clip(bodyChange.from, 220) ?? '', body: clip(issue?.body, 220) ?? '',
          } : {}),
        } : {}),
        ...(githubHtmlUrl(issue?.html_url, repo) ? { url: githubHtmlUrl(issue?.html_url, repo) } : {}),
      };
    }
  }

  if (event === 'issue_comment') {
    const issue = object(payload.issue);
    const comment = object(payload.comment);
    const id = externalId(comment?.id);
    const numberValue = number(issue?.number);
    const title = clip(issue?.title, 200);
    const at = timestamp(comment?.created_at);
    if (payload.action === 'created' && id && numberValue && title !== undefined && at) {
      return {
        kind: 'issue_comment', repository: repo, id, number: numberValue, title,
        pullRequest: object(issue?.pull_request) !== undefined,
        commenter: person(object(comment?.user)?.login),
        excerpt: clip(comment?.body, 200) ?? '',
        at,
        ...(githubHtmlUrl(comment?.html_url, repo) ? { url: githubHtmlUrl(comment?.html_url, repo) } : {}),
      };
    }
  }

  if (event === 'release') {
    const release = object(payload.release);
    const id = externalId(release?.id);
    const tag = clip(release?.tag_name, 255);
    const publishedAt = timestamp(release?.published_at) ?? timestamp(release?.created_at);
    if (payload.action === 'published' && id && tag && publishedAt) {
      return {
        kind: 'release', repository: repo, id, tag, name: clip(release?.name, 200) || null,
        prerelease: release?.prerelease === true, publishedAt,
        actor: person(object(payload.sender)?.login),
        ...(githubHtmlUrl(release?.html_url, repo) ? { url: githubHtmlUrl(release?.html_url, repo) } : {}),
      };
    }
  }

  return undefined;
}
