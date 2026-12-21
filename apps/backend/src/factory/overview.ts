import type {
  BoardCard, FactoryBoard, FactoryOverview, FactoryOverviewDrift, FactoryOverviewItem, FactoryOverviewRollout,
  FactoryOverviewStep, FactoryOverviewStepId, FactoryOverviewTone,
} from '@jarvis/contracts';
import type { GitHubActionsDeploymentRun } from '../github/actions-runs.js';
import type { ReleaseViewRecords } from './release-view.js';
import type { TaskRecord } from './task-store.js';
import { resolveRollout } from './rollout.js';

export const overviewDoneWindowMs = 48 * 60 * 60 * 1000;
/** Evidence older than two reconcile intervals is shown as stale, never as current. */
export const overviewStaleAfterMs = 30 * 60 * 1000;
export const overviewMaxItems = 150;

const stepIds: readonly FactoryOverviewStepId[] = ['queued', 'coding', 'pull_request', 'checks', 'review', 'merged', 'released'];
const toneRank: Record<FactoryOverviewTone, number> = { needs_dan: 0, working: 1, queued: 2, done: 3 };
const priorityRank = { high: 0, normal: 1, low: 3 } as const;
const unrankedPriorityRank = 2;
const areaKeywords: readonly (readonly [RegExp, string])[] = [
  [/\b(?:iphone|ios)\b/iu, 'iphone'],
  [/\bwindows\b/iu, 'windows'],
  [/\bwatch\b/iu, 'watch'],
  [/\bbackend\b/iu, 'backend'],
];

export interface IssueEvidence {
  /** The merged pull request that delivered the issue, or null when none was found. */
  readonly pull: {
    readonly number: number; readonly url: string; readonly mergeSha: string | null;
    /** GitHub's merge time; the issue's closing time stands in when it is missing. */
    readonly mergedAt?: string;
  } | null;
  readonly readAt: number;
  /** The read failed or was skipped, so delivery of a closed issue is unknown. */
  readonly failed: boolean;
}

export interface OverviewInput {
  readonly board: FactoryBoard;
  readonly milestones: ReadonlyMap<number, string>;
  readonly tasks: ReadonlyMap<string, TaskRecord>;
  readonly evidence: ReadonlyMap<number, IssueEvidence>;
  readonly actions: ReadonlyMap<string, GitHubActionsDeploymentRun | null>;
  readonly records: ReleaseViewRecords;
  readonly now: number;
  readonly reason: FactoryOverview['reason'];
  readonly reconciledAt: number | null;
  readonly extraDrift?: readonly FactoryOverviewDrift[];
}

export interface OverviewBuild {
  readonly overview: FactoryOverview;
  /** Commits whose rollout needs a GitHub Actions answer before the overview can be final. */
  readonly actionsLookups: readonly string[];
}

/** Closed issues still inside the done window: the only ones whose delivery evidence is read. */
export function closedIssuesNeedingEvidence(board: FactoryBoard, now: number): BoardCard[] {
  return board.columns.find((column) => column.id === 'done')!.cards.filter((card) => isRecentlyClosed(card, now));
}

function isRecentlyClosed(card: BoardCard, now: number): boolean {
  const closedAt = Date.parse(card.issue.closedAt ?? '');
  return Number.isFinite(closedAt) && now - closedAt <= overviewDoneWindowMs;
}

function labelValue(labels: readonly string[], pattern: RegExp): string | undefined {
  for (const label of labels) {
    const match = pattern.exec(label.trim());
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function priorityOf(card: BoardCard, task: TaskRecord | undefined): FactoryOverviewItem['priority'] {
  const labelled = labelValue(card.issue.labels, /^priority:\s*(high|normal|low)$/iu)?.toLowerCase();
  if (labelled === 'high' || labelled === 'normal' || labelled === 'low') return labelled;
  if (task && task.priority > 0) return 'high';
  if (task && task.priority < 0) return 'low';
  return null;
}

function areaOf(card: BoardCard): FactoryOverviewItem['area'] {
  const labelled = labelValue(card.issue.labels, /^area:\s*([A-Za-z0-9][A-Za-z0-9 _-]{0,39})$/u);
  if (labelled) return { name: labelled.trim().toLowerCase(), source: 'label' };
  const round = /^(?:refs\/heads\/)?round\/([a-z0-9][a-z0-9-]*?)-\d+$/iu.exec(card.task?.branch ?? '')?.[1];
  if (round && round.length <= 40) return { name: round.toLowerCase(), source: 'branch' };
  const named = new Set(areaKeywords.filter(([pattern]) => pattern.test(card.issue.title)).map(([, name]) => name));
  return named.size === 1 ? { name: [...named][0]!, source: 'title' } : null;
}

function truncate(text: string, limit = 200): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

interface Attention { readonly headline: string; readonly action: string }

function attentionOf(card: BoardCard, column: string, task: TaskRecord | undefined): Attention | null {
  if (card.issue.state === 'closed') return null;
  const labels = new Set(card.issue.labels);
  const activity = card.task?.activity ?? null;
  if (column === 'needs_dan') {
    switch (activity) {
      case 'Pull request closed without merging':
        return { headline: activity, action: 'Decide whether to reopen the work or close the issue' };
      case 'Cancelled':
        return { headline: 'The task was cancelled', action: 'Restart the work or close the issue' };
      case 'Session expired':
      case 'Agent stopped without a pull request':
        return { headline: activity, action: 'Restart the work or close the issue' };
      default:
        if (labels.has('needs-decision')) {
          return { headline: 'Waiting for your decision', action: 'Answer the open question in the issue' };
        }
        return { headline: truncate(activity ?? 'Needs your attention'), action: 'Open the issue and decide how to continue' };
    }
  }
  if (card.pr && task?.state === 'NeedsAttention') {
    return {
      headline: card.pr.checks === 'failing' ? 'Checks keep failing after the agent retried' : 'The agent stopped and needs help',
      action: 'Open the pull request and decide how to continue',
    };
  }
  return null;
}

function step(id: FactoryOverviewStepId, state: FactoryOverviewStep['state'], detail: string | null = null): FactoryOverviewStep {
  return { id, state, detail: detail === null ? null : truncate(detail) };
}

/** Every step before `index` is complete, the one at `index` carries `state`, later steps are pending. */
function stepsAt(index: number, state: FactoryOverviewStep['state'], detail: string | null): FactoryOverviewStep[] {
  return stepIds.map((id, position) => position < index
    ? step(id, 'complete')
    : position === index ? step(id, state, detail) : step(id, 'pending'));
}

function deliveredSteps(releasedDetail: string): FactoryOverviewStep[] {
  return stepIds.map((id) => step(id, 'complete', id === 'released' ? releasedDetail : null));
}

interface Derived {
  readonly tone: FactoryOverviewTone;
  readonly headline: string;
  readonly action: string | null;
  readonly steps: FactoryOverviewStep[];
  readonly rollout: FactoryOverviewRollout | null;
  readonly lookup: string | null;
}

function deriveClosed(
  card: BoardCard,
  evidence: IssueEvidence | undefined,
  input: OverviewInput,
): Derived {
  const closedAt = Date.parse(card.issue.closedAt ?? '');
  if (!evidence || evidence.failed) {
    return {
      tone: 'working', headline: 'Closed — checking how it was delivered', action: null,
      steps: stepsAt(5, 'unknown', 'Delivery evidence could not be read'), rollout: null, lookup: null,
    };
  }
  if (!evidence.pull) {
    return {
      tone: 'done', headline: 'Closed without a merged pull request', action: null, steps: [], rollout: null, lookup: null,
    };
  }
  const { mergeSha } = evidence.pull;
  if (!mergeSha) {
    const rollout: FactoryOverviewRollout = {
      status: 'unknown', basis: 'none', sha: null, detail: 'GitHub did not report the merge commit',
    };
    return {
      tone: 'working', headline: `PR #${evidence.pull.number} merged — delivery not confirmed`, action: null,
      steps: stepsAt(6, 'unknown', rollout.detail), rollout, lookup: null,
    };
  }
  const parsedMergedAt = Date.parse(evidence.pull.mergedAt ?? '');
  const resolution = resolveRollout({
    mergeSha, mergedAt: Number.isFinite(parsedMergedAt) ? parsedMergedAt : closedAt, now: input.now, records: input.records,
    ...(input.actions.has(mergeSha.toLowerCase()) ? { actionsRun: input.actions.get(mergeSha.toLowerCase())! } : {}),
  });
  const { needsActionsLookup, ...rollout } = resolution;
  const lookup = needsActionsLookup ? mergeSha.toLowerCase() : null;
  switch (rollout.status) {
    case 'verified':
      return {
        tone: 'done', headline: `Merged and live — PR #${evidence.pull.number}`, action: null,
        steps: deliveredSteps(rollout.detail), rollout, lookup,
      };
    case 'not_required':
      return {
        tone: 'done', headline: `Merged, no deployment needed — PR #${evidence.pull.number}`, action: null,
        steps: deliveredSteps(rollout.detail), rollout, lookup,
      };
    case 'failed':
      return {
        tone: 'needs_dan', headline: 'The deployment of the merged work failed',
        action: 'Decide whether to fix forward or roll back',
        steps: stepsAt(6, 'needs_dan', rollout.detail), rollout, lookup,
      };
    case 'pending':
      return {
        tone: 'working', headline: 'Merged — deploying to production', action: null,
        steps: stepsAt(6, 'current', rollout.detail), rollout, lookup,
      };
    default:
      return {
        tone: 'working', headline: 'Merged — deployment not confirmed yet', action: null,
        steps: stepsAt(6, 'unknown', rollout.detail), rollout, lookup,
      };
  }
}

function deriveOpen(card: BoardCard, column: string, task: TaskRecord | undefined): Derived {
  const attention = attentionOf(card, column, task);
  const { pr } = card;
  const claimed = card.issue.worker !== null || card.issue.labels.includes('CopilotLocal') ||
    Boolean(card.task) || column === 'in_progress';
  const paused = card.task?.state === 'Paused' || card.task?.state === 'PauseRequested';
  const base = { rollout: null, lookup: null } as const;
  if (attention) {
    const closedPr = card.task?.activity === 'Pull request closed without merging';
    const index = pr ? 3 : closedPr ? 2 : card.task ? 1 : 0;
    return { tone: 'needs_dan', headline: attention.headline, action: attention.action, steps: stepsAt(index, 'needs_dan', attention.headline), ...base };
  }
  if (pr) {
    if (pr.draft) {
      return { tone: 'working', headline: `Draft pull request #${pr.number}`, action: null, steps: stepsAt(1, 'current', `Draft PR #${pr.number}`), ...base };
    }
    if (pr.checks === 'passing') {
      return { tone: 'working', headline: `Checks passed — PR #${pr.number} is waiting to merge`, action: null, steps: stepsAt(4, 'current', 'Waiting for review or merge'), ...base };
    }
    const retrying = pr.checks === 'failing' && card.task?.state === 'Running';
    const detail = pr.checks === 'failing'
      ? retrying ? `Failing — the agent is retrying (attempt ${card.task!.attemptCount})` : 'Failing'
      : 'Running';
    return { tone: 'working', headline: pr.checks === 'failing' ? `Checks failing on PR #${pr.number}` : `Checks running on PR #${pr.number}`, action: null, steps: stepsAt(3, 'current', detail), ...base };
  }
  if (paused) return { tone: 'queued', headline: 'Paused', action: null, steps: stepsAt(0, 'current', 'Paused'), ...base };
  if (claimed) {
    const activity = card.task?.activity ?? 'Working on it';
    return { tone: 'working', headline: truncate(activity), action: null, steps: stepsAt(1, 'current', activity), ...base };
  }
  const blocked = card.issue.blockedBy.length > 0 ? `Blocked by #${card.issue.blockedBy.join(', #')}` : null;
  const headline = blocked ?? (card.issue.labels.includes('deferred') ? 'Deferred' : 'Ready to start');
  return { tone: 'queued', headline, action: null, steps: stepsAt(0, 'current', headline), ...base };
}

function driftOf(card: BoardCard, task: TaskRecord | undefined, evidence: IssueEvidence | undefined): FactoryOverviewDrift[] {
  if (!task) return [];
  const number = card.issue.number;
  const live = ['Ready', 'Running', 'PauseRequested', 'Paused', 'NeedsAttention'].includes(task.state);
  if (card.issue.state === 'open' && task.state === 'Done') {
    return [{ kind: 'task_issue', issue: number, detail: `Task ${task.id} is done but issue #${number} is still open` }];
  }
  if (card.issue.state === 'open' && task.pullRequest?.state === 'merged') {
    return [{ kind: 'task_pull_request', issue: number, detail: `PR #${task.pullRequest.number} is merged but issue #${number} is still open` }];
  }
  if (card.issue.state === 'closed' && live) {
    return [{ kind: 'task_issue', issue: number, detail: `Issue #${number} is closed but task ${task.id} is still ${task.state}` }];
  }
  if (evidence?.pull && live) {
    return [{ kind: 'task_pull_request', issue: number, detail: `PR #${evidence.pull.number} is merged but task ${task.id} is still ${task.state}` }];
  }
  return [];
}

export function buildFactoryOverview(input: OverviewInput): OverviewBuild {
  const { board, now } = input;
  const boardFetchedAt = Date.parse(board.fetchedAt);
  const lookups = new Set<string>();
  const drift: FactoryOverviewDrift[] = [...(input.extraDrift ?? [])];
  const items: FactoryOverviewItem[] = [];
  let anyStale = board.stale || now - boardFetchedAt > overviewStaleAfterMs;
  for (const column of board.columns) {
    for (const card of column.cards) {
      const closed = card.issue.state === 'closed';
      if (closed && !isRecentlyClosed(card, now)) continue;
      const task = card.task ? input.tasks.get(card.task.id) : undefined;
      const evidence = closed ? input.evidence.get(card.issue.number) : undefined;
      const derived = closed ? deriveClosed(card, evidence, input) : deriveOpen(card, column.id, task);
      if (derived.lookup) lookups.add(derived.lookup);
      drift.push(...driftOf(card, task, evidence));
      // A merged pull request never changes, so its cached read stays valid; only a "no pull request" answer ages.
      const evidenceAt = closed && evidence && (evidence.failed || !evidence.pull) ? evidence.readAt : boardFetchedAt;
      const stale = board.stale || now - evidenceAt > overviewStaleAfterMs || Boolean(closed && (!evidence || evidence.failed));
      anyStale ||= stale;
      const phase = labelValue(card.issue.labels, /^(P\d{1,2})$/u) ?? null;
      items.push({
        issue: { number: card.issue.number, url: card.issue.url, title: card.issue.title },
        taskId: card.task?.id ?? null,
        worker: card.issue.labels.includes('CopilotLocal') ? 'CopilotLocal' : card.issue.worker,
        priority: priorityOf(card, task),
        area: areaOf(card),
        milestone: input.milestones.get(card.issue.number) ?? null,
        phase,
        tone: derived.tone,
        headline: derived.headline,
        action: derived.action,
        steps: derived.steps,
        pr: card.pr ? { ...card.pr } : null,
        rollout: derived.rollout,
        updatedAt: card.issue.updatedAt,
        evidenceAt: new Date(evidenceAt).toISOString(),
        stale,
      });
    }
  }
  const rank = (item: FactoryOverviewItem) => item.priority === null ? unrankedPriorityRank : priorityRank[item.priority];
  items.sort((left, right) => toneRank[left.tone] - toneRank[right.tone] || rank(left) - rank(right) ||
    Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || right.issue.number - left.issue.number);
  const counts = {
    needsDan: items.filter((item) => item.tone === 'needs_dan').length,
    working: items.filter((item) => item.tone === 'working').length,
    queued: items.filter((item) => item.tone === 'queued').length,
    done: items.filter((item) => item.tone === 'done').length,
    total: items.length,
  };
  return {
    overview: {
      project: board.project,
      generatedAt: new Date(now).toISOString(),
      reconciledAt: input.reconciledAt === null ? null : new Date(input.reconciledAt).toISOString(),
      reason: input.reason,
      stale: anyStale,
      doneWindowHours: overviewDoneWindowMs / 3_600_000,
      counts,
      items: items.slice(0, overviewMaxItems),
      truncated: items.length > overviewMaxItems,
      drift: drift.slice(0, 100),
    },
    actionsLookups: [...lookups],
  };
}
