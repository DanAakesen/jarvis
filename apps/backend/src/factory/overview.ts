import {
  factoryTestDeviceKeys, factoryTestDeviceOf, factoryWorkingStageKeys, type BoardCard, type FactoryBoard,
  type FactoryBoardColumnId, type FactoryOverview, type FactoryOverviewDrift, type FactoryOverviewItem, type FactoryOverviewRollout,
  type FactoryOverviewStep, type FactoryOverviewStepId, type FactoryOverviewTone, type FactoryTestDeviceCounts,
  type FactoryTestVerdict, type FactoryWorkingStageCounts,
} from '@jarvis/contracts';
import type { GitHubActionsDeploymentRun } from '../github/actions-runs.js';
import type { ReleaseViewRecords } from './release-view.js';
import type { TaskRecord } from './task-store.js';
import {
  activelyWorked, awaitingTestActivity, awaitsDanDecision, awaitsDanTest, blockedReason, boardStopActivity, parkedReason,
  testVerdictOf,
} from './board.js';
import type { DeployNeed } from './deploy-need.js';
import type { TimelineMember } from './release-timeline.js';
import { resolveRollout } from './rollout.js';
import {
  approvedHeadline, failedTestHeadline, testDeviceKeysOf, testRevision, type TestNote,
} from './test-handoff.js';

export const overviewDoneWindowMs = 48 * 60 * 60 * 1000;
/** Evidence older than two reconcile intervals is shown as stale, never as current. */
export const overviewStaleAfterMs = 30 * 60 * 1000;
export const overviewMaxItems = 150;

const claimedIdleHeadline = 'Claimed — no active work';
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
    /** The branch it merged into; only the default branch counts as delivery. */
    readonly baseBranch?: string;
    /** Other merges closing the issue in the same second: their order cannot be told, so all of them name the delivery. */
    readonly tied?: readonly string[];
  } | null;
  readonly readAt: number;
  /** Part of the read failed or was skipped: `pull` is the best merge confirmed so far and a newer one may be missing. */
  readonly failed: boolean;
}

export interface OverviewInput {
  readonly board: FactoryBoard;
  readonly milestones: ReadonlyMap<number, string>;
  /** When each issue was opened, where the board read said so. */
  readonly opened?: ReadonlyMap<number, string>;
  /** Why GitHub closed each closed issue, where the board read said so. */
  readonly closedAs?: ReadonlyMap<number, string | null>;
  readonly tasks: ReadonlyMap<string, TaskRecord>;
  readonly evidence: ReadonlyMap<number, IssueEvidence>;
  readonly actions: ReadonlyMap<string, GitHubActionsDeploymentRun | null>;
  /** Commits whose Deploy run could not be read again: what their items show is not current. */
  readonly unrefreshed?: ReadonlySet<string>;
  /** Commit → whether its changed files needed a deployment; a commit that is missing has not been read. */
  readonly deployNeeds: ReadonlyMap<string, DeployNeed>;
  readonly defaultBranch: string;
  readonly records: ReleaseViewRecords;
  readonly now: number;
  /** Set when a stored input is told again: rollout age is measured from here, while `now` stays the time its sources were read. */
  readonly evaluatedAt?: number;
  readonly reason: FactoryOverview['reason'];
  readonly reconciledAt: number | null;
  readonly extraDrift?: readonly FactoryOverviewDrift[];
  /** Saved test verdicts, without what Dan wrote; null when they could not be read, so no test can be versioned. */
  readonly verdicts?: ReadonlyMap<number, CurrentVerdict> | null;
  /**
   * What the detailed overview (`verdicts=1`) adds. It never changes a tone, completion, drift or a held test; only an approved
   * issue's status is also read from `approved` in the other views.
   */
  readonly display?: DisplayEvidence;
}

export interface RefsPull {
  readonly number: number;
  readonly url: string;
  readonly draft: boolean;
  readonly checks: 'none' | 'pending' | 'passing' | 'failing';
}

/** The open and the merged-into-default pull requests that only refer to an issue, documentation-only ones left out. */
export interface RefsDisplay {
  readonly open?: RefsPull | undefined;
  /** `tied` are other such merges in the same second as this one. */
  readonly merged?: (RefsPull & {
    readonly mergeSha: string; readonly mergedAt: number; readonly baseBranch: string; readonly tied?: readonly string[];
  }) | undefined;
}

/** The work an approval is judged by, chosen by `approvedWork` from closing and `Refs` pull requests together. */
export interface ApprovedWork {
  readonly delivery: (NonNullable<IssueEvidence['pull']> & Pick<RefsPull, 'checks'>) | null;
  readonly outside: RefsPull | null;
  /** Further server changes a release receipt names, each of which must be live too. */
  readonly server?: readonly NonNullable<IssueEvidence['pull']>[];
  /** Part of what names the issue could not be read. */
  readonly unknown: boolean;
}

/**
 * The newest delivery of an issue: the merge that closes it, or a later one that only refers to it. Merges of one second cannot be
 * put in order, so all of them name it.
 */
export function deliveredMerge(
  pull: IssueEvidence['pull'] | undefined, refs: RefsDisplay['merged'],
): { readonly sha: string; readonly at: number | null } | null {
  const closedAt = Date.parse(pull?.mergedAt ?? '');
  const closing = pull?.mergeSha && !(refs && refs.mergedAt > closedAt) ? [pull.mergeSha, ...pull.tied ?? []] : [];
  const referring = refs && (!pull?.mergeSha || refs.mergedAt >= closedAt) ? [refs.mergeSha, ...refs.tied ?? []] : [];
  const shas = [...new Set([...closing, ...referring])].sort();
  if (shas.length === 0) return null;
  return { sha: shas.join(), at: closing.length === 0 ? refs!.mergedAt : Number.isFinite(closedAt) ? closedAt : null };
}

export interface CurrentVerdict {
  /** Null once a later test request replaced it. */
  readonly verdict: FactoryTestVerdict | null;
  /** How many verdicts the issue has had, which tells one test round from the next. */
  readonly rounds: number;
  readonly completedAt: number;
  /** The test that verdict answered. */
  readonly revision: string;
}

export interface DisplayEvidence {
  /** Test notes of the open test issues whose timeline could be read, each with the test request that stands. */
  readonly notes: ReadonlyMap<number, TestNote & { readonly request: string }>;
  readonly refs: ReadonlyMap<number, RefsDisplay>;
  /** Open test issues whose timeline could not be read, so their test is withheld. */
  readonly unread: ReadonlySet<number>;
  /** For approved issues, where pull request files can be read. It decides their status in every view. */
  readonly approved?: ReadonlyMap<number, ApprovedWork>;
}

export interface OverviewBuild {
  readonly overview: FactoryOverview;
  /** The same work with test, verdict, stage and `Refs` detail for `verdicts=1`. */
  readonly detailed: FactoryOverview;
  /** `detailed` with every device of each test, for a client that asks with `X-Jarvis-Test-Devices: 1`. */
  readonly byDevice: FactoryOverview;
  /** Commits whose rollout needs a GitHub Actions answer before the overview can be final. */
  readonly actionsLookups: readonly string[];
  /** Commits with no Deploy run whose changed files still have to be read. */
  readonly deployNeedLookups: readonly DeployNeedLookup[];
  /** Each offered test's revision as releases before the test request was part of it built it. */
  readonly legacyRevisions: ReadonlyMap<number, string>;
  /** Every listed item, before any list is cut, as the release history records it. */
  readonly members: readonly TimelineMember[];
}

export interface DeployNeedLookup {
  readonly sha: string;
  readonly number: number;
}

/**
 * Dan's standing answer to a test: the issue label, else the saved verdict, which still holds after pickup removes the label. A new
 * test request replaces both.
 */
function verdictOf(card: BoardCard, verdicts: OverviewInput['verdicts']): FactoryTestVerdict | null {
  if (awaitsDanTest(card.issue)) return null;
  return testVerdictOf(card.issue) ?? verdicts?.get(card.issue.number)?.verdict ?? null;
}

/** The issues whose status is Dan's approval, open or closed. The saved verdict outlasts the label. */
export function approvedCards(cards: readonly BoardCard[], verdicts: OverviewInput['verdicts']): BoardCard[] {
  return cards.filter((card) => verdictOf(card, verdicts) === 'approved');
}

/**
 * The issues whose delivery evidence is read: closed ones still inside the done window, open ones whose task already merged its pull
 * request (the change is delivered even though the issue cleanup has not happened), and open ones that ask for Dan's test, or carry his
 * verdict, and have no open pull request (he is only invited to try what has shipped, also when no Factory task did the work).
 */
export function issuesNeedingEvidence(
  board: FactoryBoard, tasks: ReadonlyMap<string, TaskRecord>, now: number, verdicts?: OverviewInput['verdicts'],
): BoardCard[] {
  return board.columns.flatMap((column) => column.cards).filter((card) => card.issue.state === 'closed'
    ? isRecentlyClosed(card, now)
    : readsOpenEvidence(card, tasks, verdicts));
}

function readsOpenEvidence(card: BoardCard, tasks: ReadonlyMap<string, TaskRecord>, verdicts: OverviewInput['verdicts']): boolean {
  return mergedTaskOf(card, tasks) !== undefined ||
    ((awaitsDanTest(card.issue) || verdictOf(card, verdicts) !== null) && !card.pr);
}

function mergedTaskOf(card: BoardCard, tasks: ReadonlyMap<string, TaskRecord>): TaskRecord | undefined {
  const task = card.task ? tasks.get(card.task.id) : undefined;
  return task?.pullRequest?.state === 'merged' ? task : undefined;
}

export function isRecentlyClosed(card: BoardCard, now: number): boolean {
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

function areaOf(labels: readonly string[], title: string, branch: string | null | undefined): FactoryOverviewItem['area'] {
  // The device Dan tests on wins over a more general area label.
  for (const device of ['iphone', 'ios', 'windows', 'watch', 'watchos', 'backend']) {
    const pattern = new RegExp(`^area:\\s*${device}$`, 'iu');
    if (labels.some((label) => pattern.test(label.trim()))) return { name: device, source: 'label' };
  }
  const labelled = labelValue(labels, /^area:\s*([A-Za-z0-9][A-Za-z0-9 _-]{0,39})$/u);
  if (labelled) return { name: labelled.trim().toLowerCase(), source: 'label' };
  const round = /^(?:refs\/heads\/)?round\/([a-z0-9][a-z0-9-]*?)-\d+$/iu.exec(branch ?? '')?.[1];
  if (round && round.length <= 40) return { name: round.toLowerCase(), source: 'branch' };
  const named = new Set(areaKeywords.filter(([pattern]) => pattern.test(title)).map(([, name]) => name));
  return named.size === 1 ? { name: [...named][0]!, source: 'title' } : null;
}

const areaOfCard = (card: BoardCard) => areaOf(card.issue.labels, card.issue.title, card.task?.branch);

/** The devices an issue names, on each of which its change has to be released. */
export function deliveryDevices(labels: readonly string[], title: string, branch: string | null | undefined) {
  return testDeviceKeysOf(labels, areaOf(labels, title, branch)?.name);
}

/** A server deployment can show that an issue shipped only when it has no app to test. */
export function serverProvesDelivery(labels: readonly string[], title: string, branch: string | null | undefined): boolean {
  return deliveryDevices(labels, title, branch).every((device) => device === 'backend');
}

function truncate(text: string, limit = 200): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

interface Attention { readonly headline: string; readonly action: string }

/**
 * Red is Dan's alone: only an explicit decision he has to make, with the concrete step he takes, is `needs_dan`. It is the same predicate
 * the board's Needs Dan column uses, so the two always count the same issues.
 */
function decisionOf(card: BoardCard): Attention | null {
  if (!awaitsDanDecision(card.issue)) return null;
  return { headline: 'Waiting for your decision', action: 'Answer the open question in the issue' };
}

/**
 * A technical stop with no live recovery (cancelled, expired, stopped, retries used up, pull request closed): the work is waiting, but
 * nothing here is Dan's to decide, so it is queued with the plain failure text and no action. The board files the same stops under Backlog.
 */
function stopOf(card: BoardCard, task: TaskRecord | undefined): string | null {
  const activity = card.task?.activity ?? null;
  if (!card.pr && card.task && task?.pullRequest?.state !== 'merged' && (
    card.task.state === 'NeedsAttention' || card.task.state === 'Cancelled' ||
    activity === boardStopActivity.closedPullRequest || activity === boardStopActivity.sessionExpired
  )) {
    return activity === boardStopActivity.cancelled ? 'The task was cancelled' : truncate(activity ?? 'The work stopped');
  }
  if (card.pr && task?.state === 'NeedsAttention') {
    if (card.pr.checks !== 'failing') return 'The agent stopped and the pull request is waiting';
    return task.attemptCount > 1 ? 'Checks keep failing after the agent retried' : 'Checks are failing and the agent stopped';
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
  readonly needOf: DeployNeedLookup | null;
  /** The other commits of a release, whose questions are asked in the same build. */
  readonly also?: readonly Pick<Derived, 'lookup' | 'needOf'>[];
  readonly awaitingTest?: true;
}

/** Dan's test is all that is left: it counts with what needs him, but is never a decision, running work or a failure. What shipped stays. */
function asTest(derived: Derived): Derived {
  return { ...derived, tone: 'needs_dan', headline: awaitingTestActivity, action: 'Try it and say whether it works', awaitingTest: true };
}

/** The steps of an open issue awaiting his test, from its pull request only: a stopped or claimed agent says nothing about it. */
function testSteps(pr: BoardCard['pr']): FactoryOverviewStep[] {
  if (!pr) return [];
  if (pr.checks === 'passing') return stepsAt(4, 'current', awaitingTestActivity);
  return stepsAt(3, 'current', pr.checks === 'failing' ? 'Failing' : pr.checks === 'pending' ? 'Running' : null);
}

function isUndeployed(rollout: FactoryOverviewRollout | null | undefined): boolean {
  return rollout?.status === 'pending' || rollout?.status === 'failed';
}

function deriveClosed(card: BoardCard, evidence: IssueEvidence | undefined, input: OverviewInput): Derived {
  return card.issue.state === 'closed' && verdictOf(card, input.verdicts) === 'approved'
    ? deriveApprovedClosed(card, evidence, input) : deriveShipped(card, evidence, input);
}

/**
 * A closed issue Dan approved. Closing it as completed completes it; its selected work is then read as a closing merge is.
 * Known evidence against the release keeps it out of Done, as in Chat.
 */
function deriveApprovedClosed(card: BoardCard, evidence: IssueEvidence | undefined, input: OverviewInput): Derived {
  const { number } = card.issue;
  const none = { action: null, rollout: null, lookup: null, needOf: null } as const;
  const reason = input.closedAs?.get(number);
  if (reason !== undefined && reason !== 'completed') {
    const headline = reason === 'not_planned' ? 'Closed as not planned' : 'Closed without being completed';
    return { tone: 'queued', headline, steps: stepsAt(0, 'current', headline), ...none };
  }
  const work = input.display?.approved?.get(number);
  if (!work) return deriveShipped(card, evidence, input);
  if (work.outside) {
    const headline = truncate(`Approved — PR #${work.outside.number} is not merged into ${input.defaultBranch}`);
    return { tone: 'queued', headline, steps: stepsAt(5, 'current', headline), ...none };
  }
  const pull = work.delivery;
  const shipped = evidence ? deriveWork(card, work, evidence.readAt, input) : deriveShipped(card, undefined, input);
  if (!pull || shipped.tone !== 'done' || serverProvesDelivery(card.issue.labels, card.issue.title, card.task?.branch)) {
    return shipped;
  }
  return {
    ...shipped, headline: `Approved and closed — PR #${pull.number} merged`,
    steps: stepsAt(6, 'unknown', 'The app release is not independently confirmed'),
  };
}

/** The selected delivery, unless a server change a release receipt names is not live; a failed one is told first. */
function deriveWork(card: BoardCard, work: ApprovedWork, readAt: number, input: OverviewInput): Derived {
  const all = [...work.server ?? [], work.delivery]
    .map((pull) => deriveShipped(card, { pull, readAt, failed: work.unknown }, input));
  const shown = all.find(({ rollout }) => rollout?.status === 'failed') ?? all.find(({ tone }) => tone !== 'done') ?? all.at(-1)!;
  return { ...shown, also: all };
}

function deriveShipped(
  card: BoardCard,
  evidence: IssueEvidence | undefined,
  input: OverviewInput,
): Derived {
  const closedAt = Date.parse(card.issue.closedAt ?? '');
  const unread = { rollout: null, lookup: null, needOf: null } as const;
  const checking: Derived = {
    tone: 'queued', headline: 'Closed — checking how it was delivered', action: null,
    steps: stepsAt(5, 'unknown', 'Delivery evidence could not be read'), ...unread,
  };
  if (!evidence || (evidence.failed && !evidence.pull)) return checking;
  if (!evidence.pull) {
    return { tone: 'done', headline: 'Closed without a merged pull request', action: null, steps: [], ...unread };
  }
  const { mergeSha, baseBranch, number } = evidence.pull;
  const parsedMergedAt = Date.parse(evidence.pull.mergedAt ?? '');
  const mergedAt = Number.isFinite(parsedMergedAt) ? parsedMergedAt : closedAt;
  if (!mergeSha || !Number.isFinite(mergedAt)) {
    const rollout: FactoryOverviewRollout = {
      status: 'unknown', basis: 'none', sha: null,
      detail: mergeSha ? 'GitHub did not report when the pull request merged' : 'GitHub did not report the merge commit',
    };
    return {
      tone: 'queued', headline: `PR #${number} merged — delivery not confirmed`, action: null,
      steps: stepsAt(6, 'unknown', rollout.detail), rollout, lookup: null, needOf: null,
    };
  }
  const commit = mergeSha.toLowerCase();
  const resolution = resolveRollout({
    mergeSha, mergedAt, now: input.evaluatedAt ?? input.now, records: input.records, baseBranch, defaultBranch: input.defaultBranch,
    ...(input.actions.has(commit) ? { actionsRun: input.actions.get(commit)! } : {}),
    ...(input.deployNeeds.has(commit) ? { deployNeed: input.deployNeeds.get(commit)! } : {}),
  });
  const { needsActionsLookup, needsDeployNeed, ...rollout } = resolution;
  const lookup = needsActionsLookup ? commit : null;
  const needOf = needsDeployNeed ? { sha: commit, number } : null;
  const found = { rollout, lookup, needOf };
  // A partial read can say a deployment is running or failed, but never that the latest change is delivered.
  if (evidence.failed && !isUndeployed(rollout)) return { ...checking, lookup, needOf };
  switch (rollout.status) {
    case 'verified':
      return {
        tone: 'done', headline: `Merged and live — PR #${number}`, action: null,
        steps: deliveredSteps(rollout.detail), ...found,
      };
    case 'not_required':
      return {
        tone: 'done', headline: `Merged, no deployment needed — PR #${number}`, action: null,
        steps: deliveredSteps(rollout.detail), ...found,
      };
    case 'failed':
      return {
        tone: 'queued', headline: 'The deployment of the merged work failed', action: null,
        steps: stepsAt(6, 'current', rollout.detail), ...found,
      };
    case 'pending':
      return {
        tone: 'queued', headline: 'Merged — deploying to production', action: null,
        steps: stepsAt(6, 'current', rollout.detail), ...found,
      };
    default:
      if (baseBranch !== input.defaultBranch) {
        return {
          tone: 'queued', action: null, ...found,
          headline: truncate(baseBranch ? `PR #${number} merged into ${baseBranch} — not in ${input.defaultBranch} yet`
            : `PR #${number} merged — delivery not confirmed`),
          steps: stepsAt(5, 'unknown', rollout.detail),
        };
      }
      return {
        tone: 'queued', headline: 'Merged — deployment not confirmed yet', action: null,
        steps: stepsAt(6, 'unknown', rollout.detail), ...found,
      };
  }
}

function deriveOpen(card: BoardCard, column: string, task: TaskRecord | undefined): Derived {
  const decision = decisionOf(card);
  const stop = stopOf(card, task);
  const { pr } = card;
  const claimed = card.issue.worker !== null || card.issue.labels.includes('CopilotLocal') ||
    Boolean(card.task) || column === 'in_progress';
  const paused = card.task?.state === 'Paused' || card.task?.state === 'PauseRequested';
  const base = { rollout: null, lookup: null, needOf: null } as const;
  const closedPr = card.task?.activity === boardStopActivity.closedPullRequest;
  const stoppedAt = pr ? 3 : closedPr ? 2 : card.task ? 1 : 0;
  if (decision) {
    return { tone: 'needs_dan', headline: decision.headline, action: decision.action, steps: stepsAt(stoppedAt, 'needs_dan', decision.headline), ...base };
  }
  if (stop) {
    return { tone: 'queued', headline: stop, action: null, steps: stepsAt(stoppedAt, 'current', stop), ...base };
  }
  const active = activelyWorked(card.task);
  // Yellow is only an agent executing now; everything that waits is grey and says for what.
  const tone: FactoryOverviewTone = active ? 'working' : 'queued';
  const blocked = blockedReason(card.issue);
  // A technical block is grey with its reason, unless a Factory agent is working on it now.
  if (blocked && !active) {
    const headline = truncate(pr ? `${blocked} — PR #${pr.number} is waiting` : blocked);
    return { tone: 'queued', headline, action: null, steps: stepsAt(stoppedAt, 'current', headline), ...base };
  }
  if (pr) {
    if (pr.draft) {
      const headline = active ? `Draft pull request #${pr.number}`
        : paused ? 'Paused' : `Draft pull request #${pr.number} — no active work`;
      return { tone, headline, action: null, steps: stepsAt(1, 'current', active ? `Draft PR #${pr.number}` : headline), ...base };
    }
    if (pr.checks === 'passing') {
      return { tone, headline: `Checks passed — PR #${pr.number} is waiting to merge`, action: null, steps: stepsAt(4, 'current', 'Waiting for review or merge'), ...base };
    }
    const attempts = card.task?.attemptCount ?? 0;
    const detail = pr.checks !== 'failing' ? 'Running'
      : active && attempts > 1 ? `Failing — the agent is retrying (attempt ${attempts})` : 'Failing';
    return { tone, headline: pr.checks === 'failing' ? `Checks failing on PR #${pr.number}` : `Checks running on PR #${pr.number}`, action: null, steps: stepsAt(3, 'current', detail), ...base };
  }
  if (paused) return { tone: 'queued', headline: 'Paused', action: null, steps: stepsAt(0, 'current', 'Paused'), ...base };
  if (claimed) {
    const ready = card.task?.state === 'Ready';
    const headline = truncate(active ? card.task?.activity ?? 'Working on it'
      : ready ? 'Waiting for an agent'
        : card.task?.activity === 'Finishing delivery' ? 'Finishing delivery' : claimedIdleHeadline);
    return { tone, headline, action: null, steps: stepsAt(ready ? 0 : 1, 'current', headline), ...base };
  }
  const headline = card.issue.labels.includes('deferred') ? 'Deferred' : 'Ready to start';
  return { tone: 'queued', headline, action: null, steps: stepsAt(0, 'current', headline), ...base };
}

/**
 * An open issue with delivery evidence (`readsOpenEvidence`) is told by it, the same reading as a closed issue: delivered stays delivered
 * while the issue cleanup is pending, and a rollout that is running, failed or unconfirmed is told as it is. Only an explicit decision label
 * outranks it, because the issue is then waiting for Dan whatever shipped.
 *
 * The test label says the work was delivered for Dan to try, so open pull request checks or an unconfirmed deployment do not take that back.
 * It is not counted while the rollout is known to be running or failed, or the issue is deferred or blocked; the item then says why.
 */
function deriveOpenWithEvidence(
  card: BoardCard, column: string, task: TaskRecord | undefined, evidence: IssueEvidence | undefined, input: OverviewInput,
): Derived {
  const merge = evidence?.pull && !decisionOf(card) ? deriveClosed(card, evidence, input) : null;
  const shipped = evidence?.failed && !isUndeployed(merge?.rollout) ? null : merge;
  // The merge's open questions are still asked when its reading is set aside.
  const lookups = { lookup: merge?.lookup ?? null, needOf: merge?.needOf ?? null };
  const verdict = verdictOf(card, input.verdicts);
  if (verdict && !decisionOf(card)) return deriveHandled(card, column, task, verdict, shipped, lookups, input);
  if (!awaitsDanTest(card.issue)) return shipped ?? { ...deriveOpen(card, column, task), ...lookups };
  if (shipped && isUndeployed(shipped.rollout)) return shipped;
  const test: Derived = shipped ?? {
    tone: 'needs_dan', headline: awaitingTestActivity, action: null, steps: testSteps(card.pr), rollout: null, ...lookups,
  };
  const parked = parkedReason(card.issue);
  if (!parked) return asTest(test);
  const steps = test.steps.map((entry) => entry.state === 'current' ? step(entry.id, 'current', parked) : entry);
  return { ...test, tone: 'queued', headline: parked, action: null, steps };
}

/** A verified server deployment never shows that an app he tested was shipped. A closed approval keeps what was proven. */
function approvedRollout(card: BoardCard, rollout: FactoryOverviewRollout | null): FactoryOverviewRollout | null {
  if (rollout?.status !== 'verified' || card.issue.state !== 'open') return rollout;
  return serverProvesDelivery(card.issue.labels, card.issue.title, card.task?.branch) ? rollout
    : { ...rollout, status: 'unknown', detail: 'The server is deployed; delivery of the app is not confirmed' };
}

function refsRollout(merged: NonNullable<RefsDisplay['merged']>, input: OverviewInput) {
  const { mergeSha, mergedAt, baseBranch, number } = merged;
  const commit = mergeSha.toLowerCase();
  const { needsActionsLookup, needsDeployNeed, ...rollout } = resolveRollout({
    mergeSha, mergedAt, now: input.evaluatedAt ?? input.now, records: input.records, baseBranch, defaultBranch: input.defaultBranch,
    ...(input.actions.has(commit) ? { actionsRun: input.actions.get(commit)! } : {}),
    ...(input.deployNeeds.has(commit) ? { deployNeed: input.deployNeeds.get(commit)! } : {}),
  });
  return {
    rollout, lookup: needsActionsLookup ? commit : null, needOf: needsDeployNeed ? { sha: commit, number } : null,
  };
}

/** Steps and tone of an approved issue that is still open: it waits to merge, deploy or be closed, never reads as done or worked. */
function approvedState(mergePending: boolean, rollout: FactoryOverviewRollout | null) {
  const headline = approvedHeadline(mergePending, rollout);
  const steps = mergePending || !rollout ? stepsAt(4, 'current', headline)
    : stepsAt(6, rollout.status === 'unknown' ? 'unknown' : 'current', headline);
  return { tone: 'queued' as const, headline, steps };
}

/**
 * An open issue Dan has answered. A failed test is queued for rework, whatever had shipped, until an agent takes it up again; an
 * approved one waits for the Orchestrator to merge or close it.
 */
function deriveHandled(
  card: BoardCard, column: string, task: TaskRecord | undefined, verdict: FactoryTestVerdict, shipped: Derived | null,
  lookups: Pick<Derived, 'lookup' | 'needOf' | 'also'>, input: OverviewInput,
): Derived {
  // A claimed rework with its own pull request shows where that stands.
  const rework = activelyWorked(card.task) ||
    (verdict === 'failed' && card.pr !== null && card.issue.labels.includes('CopilotLocal'));
  if (rework) return { ...deriveOpen(card, column, task), ...lookups };
  let rollout = shipped?.rollout ?? null;
  if (verdict === 'approved') {
    const work = input.display?.approved?.get(card.issue.number);
    const pending = card.pr !== null || Boolean(work?.outside);
    let found = lookups;
    if (work && !pending) {
      const read = deriveWork(card, work, input.now, input);
      rollout = read.rollout;
      found = { lookup: read.lookup, needOf: read.needOf, also: read.also ?? [] };
    }
    const proven = approvedRollout(card, work && pending ? null : rollout);
    return { ...approvedState(pending, proven), action: null, rollout: proven, ...found };
  }
  return {
    tone: 'queued', headline: failedTestHeadline, action: null, rollout,
    steps: stepsAt(card.pr ? 3 : 0, 'current', failedTestHeadline), ...lookups,
  };
}

function driftOf(
  card: BoardCard, task: TaskRecord | undefined, evidence: IssueEvidence | undefined, verdict: FactoryTestVerdict | null,
): FactoryOverviewDrift[] {
  // Work awaiting or answered by Dan's test is expected to stay open after its merge, and no task state on it asks for a repair.
  if (!task || awaitsDanTest(card.issue) || (card.issue.state === 'open' && verdict)) return [];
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

/** Clients built before the test markers reject unknown keys, so only a request with `include=tests` gets them. */
export function withoutTestMarkers(overview: FactoryOverview): FactoryOverview {
  const counts = { ...overview.counts };
  delete counts.awaitingTest;
  return {
    ...overview,
    counts,
    items: overview.items.map((item) => {
      const plain = { ...item };
      delete plain.awaitingTest;
      return plain;
    }),
  };
}

export function buildFactoryOverview(input: OverviewInput): OverviewBuild {
  const { board, now } = input;
  const boardFetchedAt = Date.parse(board.fetchedAt);
  const lookups = new Set<string>();
  const needs = new Map<string, DeployNeedLookup>();
  const drift: FactoryOverviewDrift[] = [...(input.extraDrift ?? [])];
  const items: FactoryOverviewItem[] = [];
  const detailed: FactoryOverviewItem[] = [];
  const testDevices = new Map<number, (keyof FactoryTestDeviceCounts)[]>();
  const legacyRevisions = new Map<number, string>();
  const members: TimelineMember[] = [];
  let anyStale = board.stale || now - boardFetchedAt > overviewStaleAfterMs;
  for (const column of board.columns) {
    for (const card of column.cards) {
      const closed = card.issue.state === 'closed';
      if (closed && !isRecentlyClosed(card, now)) continue;
      const task = card.task ? input.tasks.get(card.task.id) : undefined;
      const evidence = closed || readsOpenEvidence(card, input.tasks, input.verdicts)
        ? input.evidence.get(card.issue.number) : undefined;
      const derived = closed ? deriveClosed(card, evidence, input) : deriveOpenWithEvidence(card, column.id, task, evidence, input);
      for (const { lookup, needOf } of [derived, ...derived.also ?? []]) {
        if (lookup) lookups.add(lookup);
        if (needOf) needs.set(needOf.sha, needOf);
      }
      drift.push(...driftOf(card, task, evidence, verdictOf(card, input.verdicts)));
      // A merged pull request never changes, so its cached read stays valid; only a "no pull request" answer ages.
      const evidenceAt = closed && evidence && (evidence.failed || !evidence.pull) ? evidence.readAt : boardFetchedAt;
      const partial = closed ? !evidence || evidence.failed : Boolean(evidence?.failed && evidence.pull);
      const commit = evidence?.pull?.mergeSha?.toLowerCase();
      const unrefreshed = commit !== undefined && input.unrefreshed?.has(commit) === true;
      const stale = board.stale || now - evidenceAt > overviewStaleAfterMs || partial || unrefreshed;
      anyStale ||= stale;
      const phase = labelValue(card.issue.labels, /^(P\d{1,2})$/u) ?? null;
      const item: FactoryOverviewItem = {
        issue: { number: card.issue.number, url: card.issue.url, title: card.issue.title },
        taskId: card.task?.id ?? null,
        worker: derived.awaitingTest ? null : card.issue.labels.includes('CopilotLocal') ? 'CopilotLocal' : card.issue.worker,
        priority: priorityOf(card, task),
        area: areaOfCard(card),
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
        ...(derived.awaitingTest ? { awaitingTest: true as const } : {}),
      };
      items.push(item);
      members.push(memberOf(card, item, input.opened?.get(card.issue.number)));
      const detail = detailItem(card, column.id, item, evidence, input);
      if (detail.lookup) lookups.add(detail.lookup);
      if (detail.needOf) needs.set(detail.needOf.sha, detail.needOf);
      detailed.push(detail.item);
      if (detail.legacyRevision) legacyRevisions.set(card.issue.number, detail.legacyRevision);
      if (detail.item.awaitingTest) {
        testDevices.set(card.issue.number, testDeviceKeysOf(card.issue.labels, detail.item.area?.name));
      }
    }
  }
  const rank = (item: FactoryOverviewItem) => item.priority === null ? unrankedPriorityRank : priorityRank[item.priority];
  // Decisions come before tests.
  const order = (left: FactoryOverviewItem, right: FactoryOverviewItem) => toneRank[left.tone] - toneRank[right.tone] ||
    Number(Boolean(left.awaitingTest)) - Number(Boolean(right.awaitingTest)) || rank(left) - rank(right) ||
    Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || right.issue.number - left.issue.number;
  items.sort(order);
  detailed.sort(order);
  const counts = {
    needsDan: items.filter((item) => item.tone === 'needs_dan').length,
    awaitingTest: items.filter((item) => item.awaitingTest).length,
    working: items.filter((item) => item.tone === 'working').length,
    queued: items.filter((item) => item.tone === 'queued').length,
    done: items.filter((item) => item.tone === 'done').length,
    total: items.length,
  };
  const overview: FactoryOverview = {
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
  };
  // What Dan sent back keeps its place when the detailed list is cut, so his note stays in reach.
  const sentBack = new Set(detailed.filter((item) => item.testVerdict === 'failed' && item.tone !== 'done').slice(0, overviewMaxItems));
  const others = detailed.filter((item) => !sentBack.has(item)).slice(0, overviewMaxItems - sentBack.size);
  const verdictView = { ...overview, ...totalsOf(detailed), items: [...sentBack, ...others].sort(order) };
  return {
    overview,
    detailed: verdictView,
    byDevice: {
      ...verdictView,
      testDevices: countDevices([...testDevices.values()]),
      items: verdictView.items.map((item) => {
        const keys = testDevices.get(item.issue.number);
        return keys ? { ...item, testDeviceKeys: keys } : item;
      }),
    },
    actionsLookups: [...lookups],
    deployNeedLookups: [...needs.values()],
    legacyRevisions,
    members,
  };
}

/** The item as the release history records it: the same group the counts above put it in. */
function memberOf(card: BoardCard, item: FactoryOverviewItem, openedAt: string | undefined): TimelineMember {
  const area = item.area && item.area.source !== 'title' ? item.area.name : undefined;
  return {
    number: card.issue.number,
    group: item.tone === 'needs_dan' ? item.awaitingTest ? 'toTest' : 'decision' : item.tone,
    title: truncate(card.issue.title),
    headline: truncate(item.headline),
    ...(card.issue.closedAt ? { closedAt: card.issue.closedAt } : {}),
    ...(openedAt ? { openedAt } : {}),
    ...(area ? { devices: testDeviceKeysOf(card.issue.labels, area) } : {}),
    ...(item.stale ? { uncertain: true as const } : {}),
  };
}

/** A test is counted on each device listed for it. */
function countDevices(tests: readonly (readonly (keyof FactoryTestDeviceCounts)[])[]): FactoryTestDeviceCounts {
  const counts = Object.fromEntries(factoryTestDeviceKeys.map((key) => [key, 0])) as FactoryTestDeviceCounts;
  for (const key of tests.flat()) counts[key] += 1;
  return counts;
}

/** The stage of the pipeline an item is at, read from its steps as the iPhone reads them. */
function stageOf(steps: readonly FactoryOverviewStep[]): keyof FactoryWorkingStageCounts {
  const at = steps.find((entry) => entry.state === 'needs_dan') ?? steps.find((entry) => entry.state === 'current') ??
    [...steps].reverse().find((entry) => entry.state === 'complete');
  if (!at || at.id === 'queued') return 'other';
  if (at.id === 'checks' || at.id === 'review') return at.id;
  return at.id === 'merged' || at.id === 'released' ? 'release' : 'coding';
}

/** Counted over every item, before the list is cut. */
function totalsOf(items: readonly FactoryOverviewItem[]) {
  const testDevices = countDevices(
    items.filter((item) => item.awaitingTest).map((item) => [factoryTestDeviceOf(item.area?.name)]));
  const workingStages = Object.fromEntries(factoryWorkingStageKeys.map((key) => [key, 0])) as FactoryWorkingStageCounts;
  const workingFailing = { ...workingStages };
  for (const item of items) {
    if (item.tone !== 'working') continue;
    const stage = stageOf(item.steps);
    workingStages[stage] += 1;
    if (item.pr?.checks === 'failing') workingFailing[stage] += 1;
  }
  const queueCounts = {
    ready: items.filter((item) => item.queueSection === 'ready').length,
    backlog: items.filter((item) => item.queueSection === 'backlog').length,
  };
  return { testDevices, workingStages, workingFailing, queueCounts };
}

/**
 * The `verdicts=1` additions for one item. Pull requests that only refer to the issue show where its work is; they never change its
 * tone, complete it or hold its test back.
 */
function detailItem(
  card: BoardCard, column: FactoryBoardColumnId, base: FactoryOverviewItem, evidence: IssueEvidence | undefined,
  input: OverviewInput,
): { item: FactoryOverviewItem; lookup: string | null; needOf: DeployNeedLookup | null; legacyRevision: string | null } {
  const { display, verdicts } = input;
  const { number } = card.issue;
  const current = verdicts?.get(number);
  const verdict = verdictOf(card, verdicts);
  // Work at the coding step, worked on or only claimed, is moved on to where its `Refs` pull request stands.
  const coding = !base.awaitingTest && (base.tone === 'working' || base.headline === claimedIdleHeadline) &&
    stageOf(base.steps) === 'coding';
  let item = base;
  let lookup: string | null = null;
  let needOf: DeployNeedLookup | null = null;
  // An approved issue shows the work it is judged by.
  const work = verdict === 'approved' ? display?.approved?.get(number) : undefined;
  const judged = work && !card.pr ? work.outside ?? work.delivery : null;
  if (judged) {
    const { number: pr, url, checks } = judged;
    item = { ...item, pr: { number: pr, url, draft: 'draft' in judged ? judged.draft : false, checks } };
  }
  const refs = !work && !card.pr && !evidence?.pull ? display?.refs.get(number) : undefined;
  if (refs?.open && (!refs.merged || refs.open.number > refs.merged.number)) {
    const { number: pr, url, draft, checks } = refs.open;
    item = { ...item, pr: { number: pr, url, draft, checks } };
    // The clients draw a test's pipeline, and whether a merge is pending, from these steps.
    if (base.awaitingTest) item = { ...item, steps: testSteps(item.pr) };
    else if (coding && !draft) {
      const index = checks === 'passing' ? 4 : 3;
      item = { ...item, steps: stepsAt(index, 'current', checks === 'failing' ? 'Failing' : `PR #${pr}`) };
    }
  } else if (refs?.merged) {
    const { number: pr, url, draft, checks } = refs.merged;
    const { rollout, ...asked } = refsRollout(refs.merged, input);
    ({ lookup, needOf } = asked);
    item = { ...item, pr: { number: pr, url, draft, checks }, rollout: verdict === 'approved' ? approvedRollout(card, rollout) : rollout };
    if (base.awaitingTest) {
      const live = rollout.status === 'verified' || rollout.status === 'not_required';
      item = {
        ...item,
        steps: live ? deliveredSteps(rollout.detail)
          : stepsAt(6, rollout.status === 'unknown' ? 'unknown' : 'current', rollout.detail),
      };
    } else if (coding && rollout.status === 'pending') {
      item = { ...item, steps: stepsAt(6, 'current', rollout.detail) };
    }
  }
  if (verdict) item = { ...item, testVerdict: verdict };
  // Answered work is listed by its verdict, so it is not also counted in a queue.
  else if (item.tone === 'queued' && (column === 'ready' || column === 'backlog')) item = { ...item, queueSection: column };
  // Its test is withheld until the timeline can be read, so the item is not current.
  if (base.awaitingTest && display?.unread.has(number)) item = { ...item, stale: true };
  const note = display?.notes.get(number);
  let legacyRevision: string | null = null;
  if (base.awaitingTest && note && verdicts !== null) {
    // The revision names the newest delivery, also beside an open pull request or a later one that only refers to the issue.
    const delivered = deliveredMerge(input.evidence.get(number)?.pull, display?.refs.get(number)?.merged);
    const { request, ...words } = note;
    const test = {
      repository: input.board.project.repo, issue: number, round: current?.rounds ?? 0, merge: delivered?.sha ?? null,
      pr: item.pr?.number ?? null, note: words,
    };
    legacyRevision = testRevision(test);
    item = { ...item, test: { revision: testRevision({ ...test, request }), ...words } };
  }
  return { item, lookup, needOf, legacyRevision };
}
