import type { FastifyInstance } from 'fastify';
import {
  isFactoryOverview, type BoardCard, type FactoryBoard, type FactoryOverview, type FactoryOverviewDrift,
} from '@jarvis/contracts';
import type { GitHubAppTokenIssuer } from '../github-app.js';
import type { GitHubActionsDeploymentRun } from '../github/actions-runs.js';
import { createGitHubActionsRunClient } from '../github/actions-runs.js';
import {
  awaitsDanTest, createFactoryBoard, refsIssueNumbers, type FactoryBoardPullRequestSource, type FactoryBoardReader,
  type WorkPullRequest,
} from './board.js';
import { DeliveryEvidence, settledActionsTtlMs } from './delivery-evidence.js';
import type { DeployNeed } from './deploy-need.js';
import {
  buildFactoryOverview, deliveredMerge, issuesNeedingEvidence, overviewDoneWindowMs, withoutTestMarkers, type CurrentVerdict,
  type DeployNeedLookup, type DisplayEvidence, type IssueEvidence, type OverviewInput, type RefsDisplay, type RefsPull,
} from './overview.js';
import type { Project, ProjectStore } from './projects.js';
import type { ReleaseViewRecords, ReleaseViewStore } from './release-view.js';
import type { TaskRecord, TaskStore } from './task-store.js';
import { documentationOnly, noteTag, parseTestNote, type TestNote } from './test-handoff.js';
import type { TestVerdictStore } from './test-verdict-store.js';

/** A snapshot younger than this is served as is; events and the reconcile pass refresh it sooner. */
const snapshotTtlMs = 60_000;
/** An incomplete snapshot (evidence still being read) is retried quickly. */
const incompleteTtlMs = 10_000;
export const overviewReconcileMs = 15 * 60_000;
const noPullRequestTtlMs = 15 * 60_000;
const failedReadTtlMs = 60_000;
/** Editing a comment does not mark its issue updated, so a test note is read again after this. */
const noteTtlMs = 10 * 60_000;
const newRoundMarginMs = 2 * 60_000;
const maxEvidenceReads = 40;
const maxNoteReads = 40;
const maxFileReads = 20;
const maxActionsLookups = 5;
const maxDeployNeedReads = 5;
const evidenceConcurrency = 4;
const maxMissedEvents = 10;

type Reason = FactoryOverview['reason'];

export interface FactoryOverviewDeps {
  readonly now: () => number;
  readonly projects: Pick<ProjectStore, 'list'>;
  readonly tasks: Pick<TaskStore, 'list'>;
  readonly releases: Pick<ReleaseViewStore, 'read'>;
  readonly reader: Pick<FactoryBoardReader,
    'read' | 'issuePullRequests' | 'readPullRequest' | 'readDeployNeed' | 'readPullFiles'>;
  readonly tokens: Pick<GitHubAppTokenIssuer, 'issueForRepositoryRead'>;
  readonly deployments: {
    latestDeployment(repository: string, branch: string, signal?: AbortSignal, sha?: string): Promise<GitHubActionsDeploymentRun | null>;
  };
  /** Issue comments, read for the `Try:` / `Expect:` note of a test. */
  readonly comments?: (repository: string, issue: number) => Promise<readonly { author: string; body: string }[]>;
  /** Saved test verdicts. Never their private notes. */
  readonly verdicts?: Pick<TestVerdictStore, 'current' | 'supersede'> | undefined;
  /** Tells clients that this project's overview changed; the service never reacts to its own announcement. */
  readonly announce: (projectId: string) => void;
  /** Shared with Chat/Voice work status; a private one when omitted. */
  readonly confirmed?: DeliveryEvidence | undefined;
  readonly log?: {
    info(fields: Record<string, unknown>, message: string): void;
    warn(fields: Record<string, unknown>, message: string): void;
  };
}

/** What the delivery named by an open test's revision was read from. */
export interface TestBasis {
  /** Every pull request it depends on was read, and known to be documentation only or not. */
  readonly complete: boolean;
  /** When that delivery merged; null when the revision names none. */
  readonly deliveredAt: number | null;
  /** The pull requests that were read, and those of them that had merged. */
  readonly read: ReadonlySet<number>;
  readonly merged: ReadonlySet<number>;
}

export const unreadBasis: TestBasis = { complete: false, deliveredAt: null, read: new Set(), merged: new Set() };

/** What a read found a pull request to be; `untimed` merged without saying when. */
type Sighting = 'open' | 'merged' | 'untimed';

interface Built {
  readonly overview: FactoryOverview;
  /** For `verdicts=1`; see `OverviewBuild.detailed`. */
  readonly detailed: FactoryOverview;
  /** See `OverviewBuild.byDevice`. */
  readonly byDevice: FactoryOverview;
  readonly basis: ReadonlyMap<number, TestBasis>;
}

interface Snapshot extends Built {
  /** What the overview was derived from, so newer confirmed evidence can be applied without reading anything. */
  readonly input: OverviewInput;
  /** Per issue, the merged pull requests its evidence in `input` has taken into account. */
  readonly weighed: ReadonlyMap<number, ReadonlySet<number>>;
  readonly builtAt: number;
  readonly generation: number;
  readonly changes: number;
  readonly incomplete: boolean;
  readonly boardSignature: ReadonlyMap<number, string>;
}

interface Pending {
  readonly generation: number;
  readonly changes: number;
  readonly promise: Promise<Built>;
}

interface ProjectState {
  /** Bumped when newer reads are needed; a snapshot from an older generation is rebuilt. */
  generation: number;
  /** Bumped by the events among those: what a build had already started to read may be out of date. */
  changes: number;
  /** Events received since the last build started. A change with no event is a missed event. */
  events: number;
  snapshot: Snapshot | null;
  /**
   * The signature of what clients were last told: the first reading, one an event sent them to read, or a reconcile. An ordinary
   * read leaves it, so a change that such a read finds first is still announced.
   */
  announced: string | null;
  pending: Pending | null;
  /** `weighed` are the merged pull requests the answer has taken into account, `referring` the ones that only mention it. */
  evidence: Map<string, {
    readonly entry: IssueEvidence; readonly expiresAt: number | null; readonly marker: string; readonly weighed: ReadonlySet<number>;
    readonly referring: readonly WorkPullRequest[]; readonly seen: ReadonlyMap<number, Sighting>; readonly generation: number;
  }>;
  /** Issues a verdict check had read again: from a build of at least this generation, with these pull requests too. */
  recheck: Map<number, { readonly generation: number; readonly pulls: Set<number> }>;
  /** A positive answer about a commit never changes; "unknown" ages out and is read again. */
  deployNeeds: Map<string, { readonly need: DeployNeed; readonly expiresAt: number | null }>;
  notes: Map<number, { readonly note: TestNote; readonly updatedAt: string; readonly expiresAt: number }>;
  /** Whether a pull request changes documentation only. A merged one never changes. */
  documentation: Map<number, { readonly only: boolean; readonly expiresAt: number | null }>;
  missed: { readonly drift: FactoryOverviewDrift; readonly until: number }[];
  reconciledAt: number | null;
}

export interface FactoryOverviewService {
  get(project: Project): Promise<FactoryOverview>;
  /** The overview with test, verdict, stage and `Refs` detail, `perDevice` with every device of each test. Holds no private note. */
  detailed(project: Project, perDevice?: boolean): Promise<FactoryOverview>;
  /**
   * The issue's test from reads that begin after this call, to check an answer against. With `pulls`, that issue's delivery is
   * read again instead of taken from what is kept, those pull requests included.
   */
  checked(project: Project, issue: number, pulls?: readonly number[]): Promise<{
    readonly item: FactoryOverview['items'][number] | undefined; readonly basis: TestBasis;
  }>;
  invalidate(projectId: string): void;
  reconcile(): Promise<void>;
}

function boardSignature(board: FactoryBoard): Map<number, string> {
  const signature = new Map<number, string>();
  for (const column of board.columns) {
    for (const card of column.cards) {
      signature.set(card.issue.number, [
        column.id, card.issue.state, card.pr?.number ?? '', card.pr?.checks ?? '', card.task?.id ?? '', card.task?.state ?? '',
      ].join('|'));
    }
  }
  return signature;
}

/** What a client would see change: used to announce a reconcile only when it found something new. */
function changeSignature({ detailed, byDevice }: Pick<Built, 'detailed' | 'byDevice'>): string {
  // Totals are counted before the list is cut, so they can move when no listed item does.
  const totals = [byDevice.counts, byDevice.testDevices, detailed.testDevices, byDevice.workingStages, byDevice.workingFailing];
  return JSON.stringify([totals, byDevice.items.map((item) => [
    item.issue.number, item.tone, item.headline, item.steps.map((step) => step.state), item.rollout?.status ?? null, item.stale,
    item.test?.revision ?? null, item.testVerdict ?? null, item.pr?.number ?? null, item.pr?.checks ?? null,
    item.testDeviceKeys ?? null,
  ])]);
}

const checkStates = { passed: 'passing', failed: 'failing', pending: 'pending' } as const;

async function mapLimited<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  }));
  return results;
}

export function createFactoryOverviewService(deps: FactoryOverviewDeps): FactoryOverviewService {
  const confirmed = deps.confirmed ?? new DeliveryEvidence();
  const states = new Map<string, ProjectState>();
  const stateOf = (projectId: string): ProjectState => {
    let state = states.get(projectId);
    if (!state) {
      state = {
        generation: 0, changes: 0, events: 0, snapshot: null, announced: null, pending: null,
        evidence: new Map(), recheck: new Map(), deployNeeds: new Map(), notes: new Map(), documentation: new Map(),
        missed: [], reconciledAt: null,
      };
      states.set(projectId, state);
    }
    return state;
  };

  /** Merged pull requests of this issue that GitHub has confirmed, to this service or to Chat/Voice. */
  const confirmedMerges = (project: Project, issue: number, task: TaskRecord | undefined): WorkPullRequest[] =>
    confirmed.mergedPulls(project.repo)
      .filter((pull) => pull.number === task?.pullRequest?.number || pull.linkedIssues.includes(issue));

  /** Whether a merge of this issue has been confirmed that its evidence never took into account. */
  const unweighed = (project: Project, issue: number, task: TaskRecord | undefined, weighed: ReadonlySet<number> | undefined) =>
    confirmedMerges(project, issue, task).some((pull) => !weighed?.has(pull.number));

  /**
   * With no token nothing is read: only the merges already confirmed are weighed. `seen` collects what each pull request read
   * was found to be, and `extra` names pull requests to read beyond the newest ones.
   */
  async function readEvidence(
    project: Project, token: string | null, card: BoardCard, task: TaskRecord | undefined, now: number, weighed: Set<number>,
    referring: WorkPullRequest[] = [], seen: Map<number, Sighting> = new Map(), extra: Iterable<number> = [],
  ): Promise<IssueEvidence> {
    const issue = card.issue.number;
    const { reader } = deps;
    if (!reader.readPullRequest || !reader.issuePullRequests) return { pull: null, readAt: now, failed: true };
    type Pull = WorkPullRequest;
    let failed = token === null;
    // One failed GitHub read must not hide the merges that could be read.
    const attempt = <T>(read: Promise<T>): Promise<T | null> => read.catch(() => {
      failed = true;
      return null;
    });
    const readPull = async (number: number): Promise<Pull> => {
      const known = confirmed.mergedPull(project.repo, number);
      if (known?.linkedIssues.includes(issue)) return known;
      const pull = await reader.readPullRequest!(project.repo, token!, number);
      confirmed.recordPull(project.repo, pull);
      return pull;
    };
    const delivered = (pull: Pull): IssueEvidence => ({
      pull: {
        number: pull.number, url: pull.url, mergeSha: pull.mergeSha,
        ...(pull.mergedAt ? { mergedAt: pull.mergedAt } : {}), ...(pull.baseBranch ? { baseBranch: pull.baseBranch } : {}),
      },
      readAt: now, failed: false,
    });
    // A merge into another branch is not delivery: a default-branch merge of the issue wins unless that one is newer.
    let onDefault: Pull | null = null;
    let elsewhere: Pull | null = null;
    const notBefore = (pull: Pull, other: Pull) => Date.parse(pull.mergedAt ?? '') >= Date.parse(other.mergedAt ?? '');
    const delivery = (): IssueEvidence | null => onDefault
      ? delivered(elsewhere && !notBefore(onDefault, elsewhere) ? elsewhere : onDefault) : null;
    // Any issue can be delivered again, closed ones included, so every candidate is weighed and the newest merge wins.
    const consider = (pull: Pull) => {
      const merged = pull.state === 'merged';
      seen.set(pull.number, !merged ? 'open' : Number.isFinite(Date.parse(pull.mergedAt ?? '')) ? 'merged' : 'untimed');
      if (!merged) return;
      weighed.add(pull.number);
      if (pull.baseBranch !== project.default_branch) {
        if (!elsewhere || notBefore(pull, elsewhere)) elsewhere = pull;
      } else if (!onDefault || notBefore(pull, onDefault)) onDefault = pull;
    };
    const hint = token === null ? undefined : task?.pullRequest?.number;
    if (hint) {
      const pull = await attempt(readPull(hint));
      if (pull) consider(pull);
    }
    const linked = token === null ? [] : await attempt(reader.issuePullRequests(project.repo, token, issue)) ?? [];
    const newest = linked.filter((number) => number !== hint).sort((left, right) => right - left).slice(0, 5);
    const candidates = token === null ? [] : new Set([...newest, ...[...extra].filter((number) => number !== hint)]);
    for (const number of candidates) {
      const pull = await attempt(readPull(number));
      if (pull) seen.set(number, pull.state === 'merged' ? 'merged' : 'open');
      if (pull?.linkedIssues.includes(issue)) consider(pull);
      else if (pull?.refsIssues?.includes(issue)) referring.push(pull);
    }
    // Merged pull requests never change, so one that any earlier read confirmed counts even if this read did not reach it.
    for (const pull of confirmedMerges(project, issue, task)) consider(pull);
    const best = delivery() ?? (elsewhere ? delivered(elsewhere) : { pull: null, readAt: now, failed: false });
    return { ...best, failed };
  }

  /** Returns true when some closed issue could not be read yet, so the snapshot should be retried soon. */
  async function refreshEvidence(
    state: ProjectState, project: Project, token: string, cards: readonly BoardCard[],
    tasks: ReadonlyMap<string, TaskRecord>, records: ReleaseViewRecords, reconciling: boolean, now: number, generation: number,
  ): Promise<{ evidence: Map<number, IssueEvidence>; weighed: Map<number, ReadonlySet<number>>; incomplete: boolean }> {
    const keyOf = (card: BoardCard) => `${card.issue.number}:${card.issue.closedAt}`;
    const wanted = new Set(cards.map(keyOf));
    for (const key of state.evidence.keys()) if (!wanted.has(key)) state.evidence.delete(key);
    // An open issue can be delivered again: a new merge, release or issue edit (or a reconcile, for missed events) reads it again.
    const merges = [
      ...records.pullRequests.filter((pull) => pull.state === 'merged').map((pull) => pull.number),
      ...records.releases.map((release) => release.sha),
    ].join();
    const markerOf = (card: BoardCard) => card.issue.state === 'open' ? `${card.issue.updatedAt}|${merges}` : '';
    const readAt = (card: BoardCard) => state.evidence.get(keyOf(card))?.entry.readAt ?? 0;
    const taskOf = (card: BoardCard) => card.task ? tasks.get(card.task.id) : undefined;
    // Chat/Voice has failed to read the issue in full since this answer was read, so it may lack a newer merge and is not final.
    const doubted = (card: BoardCard, entry: IssueEvidence) =>
      confirmed.completeSince(project.repo, card.issue.number, entry.readAt) === false;
    // A verdict check asked for this issue's delivery to be read again.
    const rechecked = (card: BoardCard) =>
      (state.evidence.get(keyOf(card))?.generation ?? 0) < (state.recheck.get(card.issue.number)?.generation ?? 0);
    const missing = cards.filter((card) => {
      const cached = state.evidence.get(keyOf(card));
      return !cached || rechecked(card) || cached.marker !== markerOf(card) || (reconciling && card.issue.state === 'open') ||
        (cached.expiresAt !== null && cached.expiresAt <= now) || doubted(card, cached.entry) ||
        // Chat/Voice may have confirmed a merge since: an answer that never weighed it is out of date.
        unweighed(project, card.issue.number, taskOf(card), cached.weighed);
    }).sort((left, right) => Number(rechecked(right)) - Number(rechecked(left)) || readAt(left) - readAt(right));
    const batch = missing.slice(0, maxEvidenceReads);
    await mapLimited(batch, evidenceConcurrency, async (card) => {
      const weighed = new Set<number>();
      const referring: WorkPullRequest[] = [];
      const seen = new Map<number, Sighting>();
      const entry = await readEvidence(project, token, card, taskOf(card), deps.now(), weighed, referring, seen,
        state.recheck.get(card.issue.number)?.pulls);
      // Only a closed issue's default-branch merge is final; everything else can still change.
      const expiresAt = entry.failed ? now + failedReadTtlMs
        : card.issue.state === 'closed' && entry.pull?.baseBranch === project.default_branch ? null : now + noPullRequestTtlMs;
      state.evidence.set(keyOf(card), { entry, expiresAt, marker: markerOf(card), weighed, referring, seen, generation });
    });
    const evidence = new Map<number, IssueEvidence>();
    const weighed = new Map<number, ReadonlySet<number>>();
    let incomplete = missing.length > batch.length;
    for (const card of cards) {
      const cached = state.evidence.get(keyOf(card));
      if (!cached) continue;
      // Still doubted when this build could not get to it, so it must not be shown as confirmed.
      const entry = doubted(card, cached.entry) ? { ...cached.entry, failed: true } : cached.entry;
      evidence.set(card.issue.number, entry);
      weighed.set(card.issue.number, cached.weighed);
      incomplete ||= entry.failed;
    }
    return { evidence, weighed, incomplete };
  }

  /**
   * The snapshot told again with what GitHub has confirmed since it was built, so no answer kept for later offers a test of work whose
   * deployment is known to be running or failed. Reads nothing; the snapshot's own overview is returned when nothing differs.
   */
  async function retold(project: Project, { overview, detailed, byDevice, basis, input, weighed }: Snapshot): Promise<Built> {
    // A pull request the snapshot saw open may have merged since.
    const merged = (card: BoardCard) =>
      card.pr !== null && awaitsDanTest(card.issue) && confirmed.mergedPull(project.repo, card.pr.number) !== undefined;
    const board: FactoryBoard = {
      ...input.board,
      columns: input.board.columns.map((column) => ({
        ...column, cards: column.cards.map((card) => merged(card) ? { ...card, pr: null } : card),
      })),
    };
    const evidence = new Map(input.evidence);
    for (const card of issuesNeedingEvidence(board, input.tasks, input.now, input.verdicts)) {
      const { number } = card.issue;
      const task = card.task ? input.tasks.get(card.task.id) : undefined;
      const entry = unweighed(project, number, task, weighed.get(number))
        ? await readEvidence(project, null, card, task, input.now, new Set()) : input.evidence.get(number);
      if (!entry) continue;
      // Nothing is read here, so the latest reading of the issue says whether this is complete: Chat/Voice's since, else the snapshot's.
      const complete = confirmed.completeSince(project.repo, number, input.now) ?? input.evidence.get(number)?.failed !== true;
      evidence.set(number, { ...entry, failed: !complete });
    }
    const evaluatedAt = deps.now();
    const actions = new Map([...input.actions, ...confirmed.actions(project.repo, evaluatedAt, true, input.now)]);
    const again = buildFactoryOverview({ ...input, board, evidence, actions, evaluatedAt });
    const same = JSON.stringify([again.overview, again.byDevice]) === JSON.stringify([overview, byDevice]) &&
      JSON.stringify(again.detailed) === JSON.stringify(detailed);
    return same ? { overview, detailed, byDevice, basis }
      : { overview: again.overview, detailed: again.detailed, byDevice: again.byDevice, basis };
  }

  /** Returns the commits GitHub did not answer for. */
  async function lookUpDeployments(project: Project, shas: readonly string[]): Promise<Set<string>> {
    const failed = new Set<string>();
    await mapLimited(shas.slice(0, maxActionsLookups), evidenceConcurrency, async (sha) => {
      try {
        const run = await deps.deployments.latestDeployment(project.repo, project.default_branch, undefined, sha);
        confirmed.recordRun(project.repo, sha, run, deps.now());
      } catch {
        failed.add(sha);
      }
    });
    return failed;
  }

  function currentDeployNeeds(state: ProjectState, now: number): Map<string, DeployNeed> {
    const needs = new Map<string, DeployNeed>();
    for (const [sha, cached] of state.deployNeeds) {
      if (cached.expiresAt === null || cached.expiresAt > now) needs.set(sha, cached.need);
      else state.deployNeeds.delete(sha);
    }
    return needs;
  }

  async function readDeployNeeds(
    state: ProjectState, project: Project, token: string, lookups: readonly DeployNeedLookup[],
  ): Promise<boolean> {
    const { reader } = deps;
    if (!reader.readDeployNeed) return false;
    let unresolved = lookups.length > maxDeployNeedReads;
    await mapLimited(lookups.slice(0, maxDeployNeedReads), evidenceConcurrency, async ({ sha, number }) => {
      try {
        const need = await reader.readDeployNeed!(project.repo, token, {
          number, mergeSha: sha, defaultBranch: project.default_branch,
        });
        state.deployNeeds.set(sha, { need, expiresAt: need === 'unknown' ? deps.now() + settledActionsTtlMs : null });
      } catch {
        unresolved = true;
      }
    });
    return unresolved;
  }

  function missedEvents(
    state: ProjectState, previous: Snapshot | null, current: ReadonlyMap<number, string>, events: number, now: number,
  ): void {
    if (!previous || events > 0) return;
    for (const [issue, signature] of current) {
      const before = previous.boardSignature.get(issue);
      const [column, issueState] = signature.split('|');
      if (before === signature || (before === undefined && issueState !== 'open')) continue;
      if (state.missed.some((entry) => entry.drift.issue === issue)) continue;
      state.missed.push({
        drift: {
          kind: 'missed_event', issue,
          detail: before === undefined
            ? `Issue #${issue} appeared in ${column} with no GitHub event`
            : `Issue #${issue} moved from ${before.split('|')[0]} to ${column} with no GitHub event`,
        },
        until: now + overviewReconcileMs,
      });
      if (state.missed.length >= maxMissedEvents) break;
    }
  }

  /** Reads the test notes of the open test issues; an unchanged one is kept for a while. Returns true when some are still unread. */
  async function refreshNotes(state: ProjectState, project: Project, cards: readonly BoardCard[], reconciling: boolean): Promise<boolean> {
    const { comments } = deps;
    for (const number of state.notes.keys()) if (!cards.some((card) => card.issue.number === number)) state.notes.delete(number);
    if (!comments) return false;
    const owner = project.repo.split('/')[0]!;
    const stale = cards.filter((card) => {
      const cached = state.notes.get(card.issue.number);
      return reconciling || !cached || cached.updatedAt !== card.issue.updatedAt || cached.expiresAt <= deps.now();
    });
    let unread = stale.length > maxNoteReads;
    await mapLimited(stale.slice(0, maxNoteReads), evidenceConcurrency, async ({ issue }) => {
      try {
        const note = parseTestNote(await comments(project.repo, issue.number), owner);
        state.notes.set(issue.number, { note, updatedAt: issue.updatedAt, expiresAt: deps.now() + noteTtlMs });
      } catch {
        // A note that cannot be read is not replaced by an older one: a verdict must apply to what Dan is shown.
        state.notes.delete(issue.number);
        unread = true;
      }
    });
    return unread;
  }

  /** The saved verdicts of a project, or null when they cannot be read. */
  async function readVerdicts(project: Project): Promise<Map<number, CurrentVerdict> | null> {
    if (!deps.verdicts) return new Map();
    try {
      return new Map(await deps.verdicts.current(project.id));
    } catch {
      return null;
    }
  }

  /**
   * Sets aside the verdicts a later test request replaced: another note, or the test label on an issue touched well after the
   * verdict (the margin covers GitHub catching up and clocks). Returns false when that could not be saved.
   */
  async function setAsideReplaced(
    state: ProjectState, project: Project, testing: readonly BoardCard[], current: Map<number, CurrentVerdict>,
  ): Promise<boolean> {
    for (const { issue } of testing) {
      const saved = current.get(issue.number);
      if (!saved?.verdict) continue;
      const note = state.notes.get(issue.number)?.note;
      const another = note !== undefined && !saved.revision.startsWith(noteTag(note));
      if (!another && Date.parse(issue.updatedAt) <= saved.completedAt + newRoundMarginMs) continue;
      try {
        await deps.verdicts!.supersede(project.id, issue.number);
      } catch {
        return false;
      }
      current.set(issue.number, { ...saved, verdict: null });
    }
    return true;
  }

  /**
   * Whether a pull request only changes documentation; undefined when that has not been read. One that has merged is classified
   * from its merged files, as it could gain code while it was open.
   */
  async function documentation(
    state: ProjectState, project: Project, token: string, number: number, merged: boolean, budget: { reads: number },
  ): Promise<boolean | undefined> {
    const cached = state.documentation.get(number);
    if (cached && (cached.expiresAt === null || (!merged && cached.expiresAt > deps.now()))) return cached.only;
    if (budget.reads >= maxFileReads || !deps.reader.readPullFiles) return undefined;
    budget.reads += 1;
    try {
      const paths = await deps.reader.readPullFiles(project.repo, token, number);
      // A change too large to list is not documentation alone.
      const only = paths !== null && documentationOnly(paths);
      state.documentation.set(number, { only, expiresAt: merged ? null : deps.now() + noteTtlMs });
      return only;
    } catch {
      return undefined;
    }
  }

  /**
   * The newest open and merged pull requests that only refer to each issue that has no closing pull request of its own or awaits a
   * test. `unread` are the issues where one could not be told from documentation.
   */
  async function readRefs(
    state: ProjectState, project: Project, token: string, cards: readonly BoardCard[], open: readonly FactoryBoardPullRequestSource[],
    referring: ReadonlyMap<number, readonly WorkPullRequest[]>, records: ReleaseViewRecords,
  ): Promise<{ refs: Map<number, RefsDisplay>; unread: Set<number> }> {
    const refs = new Map<number, RefsDisplay>();
    const unread = new Set<number>();
    if (!deps.reader.readPullFiles) return { refs, unread };
    const openByIssue = new Map<number, FactoryBoardPullRequestSource[]>();
    for (const pull of open) {
      for (const issue of refsIssueNumbers(`${pull.title ?? ''}\n${pull.body ?? ''}`, project.repo)) {
        openByIssue.set(issue, [...openByIssue.get(issue) ?? [], pull]);
      }
    }
    const budget = { reads: 0 };
    const firstDelivery = async <T extends { number: number }>(
      issue: number, newestFirst: readonly T[], merged: boolean,
    ): Promise<T | undefined> => {
      for (const pull of newestFirst) {
        const only = await documentation(state, project, token, pull.number, merged, budget);
        // Until it is known not to be documentation only, an older pull request must not stand in for a newer one.
        if (only === undefined) {
          unread.add(issue);
          return undefined;
        }
        if (!only) return pull;
      }
      return undefined;
    };
    // An issue under a verdict check comes first, before the read budget is spent.
    const ordered = [...cards].sort((left, right) =>
      Number(state.recheck.has(right.issue.number)) - Number(state.recheck.has(left.issue.number)));
    for (const { issue, pr } of ordered) {
      if (pr && !awaitsDanTest(issue)) continue;
      const openPull = await firstDelivery(issue.number,
        [...openByIssue.get(issue.number) ?? []].sort((left, right) => right.number - left.number), false);
      // A merge that cannot be placed in time may be the newest delivery, unless it is documentation only.
      const landed = (referring.get(issue.number) ?? []).filter((pull) => pull.state === 'merged' &&
        (pull.baseBranch ?? project.default_branch) === project.default_branch);
      const timed = (pull: WorkPullRequest) =>
        Boolean(pull.baseBranch && pull.mergeSha && Number.isFinite(Date.parse(pull.mergedAt ?? '')));
      for (const pull of landed.filter((pull) => !timed(pull))) {
        if (await documentation(state, project, token, pull.number, true, budget) !== true) unread.add(issue.number);
      }
      const merged = await firstDelivery(issue.number, landed.filter(timed)
        .sort((left, right) => Date.parse(right.mergedAt!) - Date.parse(left.mergedAt!) || right.number - left.number), true);
      if (!openPull && !merged) continue;
      const checks = openPull ? records.pullRequests.find((record) => record.number === openPull.number)?.checks : undefined;
      const shownOpen: RefsPull | undefined = openPull
        ? { number: openPull.number, url: openPull.url, draft: openPull.draft, checks: checks ? checkStates[checks] : 'none' }
        : undefined;
      refs.set(issue.number, {
        open: shownOpen,
        merged: merged ? {
          number: merged.number, url: merged.url, draft: false, checks: merged.checksObserved ? checkStates[merged.checks] : 'none',
          mergeSha: merged.mergeSha!, mergedAt: Date.parse(merged.mergedAt!), baseBranch: merged.baseBranch!,
        } : undefined,
      });
    }
    return { refs, unread };
  }

  async function build(project: Project, reason: Reason): Promise<Built> {
    const state = stateOf(project.id);
    const generation = state.generation;
    const changes = state.changes;
    const events = state.events;
    state.events = 0;
    const startedAt = deps.now();
    try {
      const token = await deps.tokens.issueForRepositoryRead(project.repo);
      const closedSince = new Date(startedAt - overviewDoneWindowMs - 60 * 60_000).toISOString();
      const [source, tasks, records] = await Promise.all([
        deps.reader.read(project.repo, token, closedSince),
        deps.tasks.list({ projectId: project.id, limit: 1000, offset: 0 }),
        deps.releases.read(project.id),
      ]);
      const now = deps.now();
      const board = createFactoryBoard(project.id, project.repo, source, tasks, records.pullRequests, now);
      const taskMap = new Map(tasks.map((task) => [task.id, task]));
      const milestones = new Map(source.issues.flatMap((issue) => issue.milestone ? [[issue.number, issue.milestone] as const] : []));
      const cards = board.columns.flatMap((column) => column.cards);
      const testing = cards.filter((card) => awaitsDanTest(card.issue));
      const verdicts = await readVerdicts(project);
      // A test's revision names its delivery, so that is read also while the issue has an open pull request.
      const needed = issuesNeedingEvidence(board, taskMap, now, verdicts);
      const { evidence, weighed, incomplete: evidenceIncomplete } = await refreshEvidence(
        state, project, token, [...needed, ...testing.filter((card) => !needed.includes(card))], taskMap, records,
        reason === 'reconcile', now, generation,
      );
      const notesIncomplete = await refreshNotes(state, project, testing, reason === 'reconcile');
      const setAside = verdicts === null || await setAsideReplaced(state, project, testing, verdicts);
      const referring = new Map(cards.flatMap((card) => {
        const found = state.evidence.get(`${card.issue.number}:${card.issue.closedAt}`)?.referring;
        return found?.length ? [[card.issue.number, found] as const] : [];
      }));
      const { refs, unread: unclassified } = await readRefs(state, project, token, cards, source.pullRequests, referring, records);
      const basis = new Map(testing.map((card): [number, TestBasis] => {
        const { number } = card.issue;
        const entry = evidence.get(number);
        const seen = state.evidence.get(`${number}:${card.issue.closedAt}`)?.seen ?? new Map<number, Sighting>();
        const merged = new Set([...seen].flatMap(([pull, sighting]) => sighting === 'open' ? [] : [pull]));
        // A closing merge without a time cannot be ordered against another one.
        const unordered = merged.size > 1 && [...seen.values()].includes('untimed');
        return [number, {
          complete: entry?.failed === false && !unclassified.has(number) && !unordered,
          deliveredAt: deliveredMerge(entry?.pull, refs.get(number)?.merged)?.at ?? null,
          read: new Set(seen.keys()),
          merged,
        }];
      }));
      const display: DisplayEvidence = { notes: new Map([...state.notes].map(([number, { note }]) => [number, note])), refs };
      const previous = state.snapshot;
      const signature = boardSignature(board);
      missedEvents(state, previous, signature, events, now);
      state.missed = state.missed.filter((entry) => entry.until > now);
      const reconciledAt = reason === 'reconcile' ? now : state.reconciledAt;
      let lastKnownRuns = false;
      let unrefreshed: ReadonlySet<string> = new Set();
      const assemble = () => {
        const input: OverviewInput = {
          board, milestones, tasks: taskMap, evidence, actions: confirmed.actions(project.repo, now, lastKnownRuns), unrefreshed,
          deployNeeds: currentDeployNeeds(state, now), defaultBranch: project.default_branch, records, now,
          reason, reconciledAt, extraDrift: state.missed.map((entry) => entry.drift), verdicts: setAside ? verdicts : null, display,
        };
        return { input, ...buildFactoryOverview(input) };
      };
      let built = assemble();
      let lookupsIncomplete = false;
      const wanted = built.actionsLookups.filter((sha) => !confirmed.actions(project.repo, now).has(sha));
      if (wanted.length > 0) {
        const failed = await lookUpDeployments(project, wanted);
        lookupsIncomplete = failed.size > 0 || wanted.length > maxActionsLookups;
        const fresh = confirmed.actions(project.repo, now);
        const known = confirmed.actions(project.repo, now, true);
        unrefreshed = new Set(wanted.filter((sha) => failed.has(sha) || (!fresh.has(sha) && known.has(sha))));
        lastKnownRuns = true;
        built = assemble();
      }
      // Changed files are read only once it is known that there is no Deploy run.
      const unread = built.deployNeedLookups.filter(({ sha }) => !currentDeployNeeds(state, now).has(sha));
      if (unread.length > 0) {
        lookupsIncomplete = await readDeployNeeds(state, project, token, unread) || lookupsIncomplete;
        built = assemble();
      }
      const { overview, detailed, byDevice, input } = built;
      if (![overview, detailed, byDevice].every((view) => isFactoryOverview(view))) throw new Error('Factory overview is invalid');
      if (reason === 'reconcile') state.reconciledAt = now;
      state.snapshot = {
        overview, detailed, byDevice, basis, input, weighed, builtAt: now, generation, changes,
        incomplete: evidenceIncomplete || lookupsIncomplete || notesIncomplete || unclassified.size > 0 || verdicts === null || !setAside,
        boardSignature: signature,
      };
      if (state.announced === null || (events > 0 && reason !== 'reconcile')) state.announced = changeSignature(built);
      deps.log?.info({
        projectId: project.id, reason, items: overview.counts.total, needsDan: overview.counts.needsDan,
        stale: overview.stale, drift: overview.drift.length, durationMs: Math.max(0, deps.now() - startedAt),
      }, 'factory.overview_built');
      return { overview, detailed, byDevice, basis };
    } catch (error) {
      state.events += events;
      deps.log?.warn({
        projectId: project.id, reason, error: error instanceof Error ? error.name : 'unknown',
      }, 'factory.overview_build_failed');
      const previous = state.snapshot;
      if (previous) {
        // Keep showing the last known answer, but never as current.
        const last = await retold(project, previous);
        const aged = (overview: FactoryOverview): FactoryOverview =>
          ({ ...overview, stale: true, items: overview.items.map((item) => ({ ...item, stale: true })) });
        return { overview: aged(last.overview), detailed: aged(last.detailed), byDevice: aged(last.byDevice), basis: last.basis };
      }
      throw error;
    }
  }

  function start(project: Project, reason: Reason): Pending {
    const state = stateOf(project.id);
    const pending: Pending = {
      generation: state.generation,
      changes: state.changes,
      promise: build(project, reason).finally(() => {
        if (state.pending === pending) state.pending = null;
      }),
    };
    state.pending = pending;
    return pending;
  }

  /** The report itself says it is behind; an item's `stale` is about its own evidence, so its test can still be answered. */
  const behind = ({ overview, detailed, byDevice, basis }: Built): Built => ({
    overview: { ...overview, stale: true }, detailed: { ...detailed, stale: true }, byDevice: { ...byDevice, stale: true }, basis,
  });

  /**
   * Answers from reads that began no earlier than the last change known when asked, waiting for at most one older build and one
   * new one. The report is marked stale when an event arrived after those reads began.
   */
  async function current(project: Project): Promise<Built> {
    const state = stateOf(project.id);
    const asked = state.generation;
    const older = state.pending;
    if (older && older.generation < asked) await older.promise.catch(() => undefined);
    const { snapshot } = state;
    let changes: number;
    let built: Built;
    if (snapshot && snapshot.generation >= asked &&
        deps.now() - snapshot.builtAt < (snapshot.incomplete ? incompleteTtlMs : snapshotTtlMs)) {
      changes = snapshot.changes;
      built = await retold(project, snapshot);
    } else {
      // A build under way now is one of those.
      const reading = state.pending ??
        start(project, snapshot && snapshot.generation !== state.generation ? 'event' : 'request');
      changes = reading.changes;
      built = await reading.promise;
    }
    return state.changes === changes ? built : behind(built);
  }

  /** Makes the next read start over, and counts as an event so that what it finds is not called missed. */
  const expire = (projectId: string): ProjectState => {
    const state = stateOf(projectId);
    state.generation += 1;
    state.events += 1;
    return state;
  };

  return {
    get: async (project) => (await current(project)).overview,
    detailed: async (project, perDevice = false) => {
      const built = await current(project);
      return perDevice ? built.byDevice : built.detailed;
    },
    async checked(project, issue, pulls) {
      const state = expire(project.id);
      if (pulls !== undefined) {
        const named = state.recheck.get(issue)?.pulls ?? new Set<number>();
        for (const pull of pulls) named.add(pull);
        state.recheck.set(issue, { generation: state.generation, pulls: named });
      }
      const { detailed, basis } = await current(project);
      return { item: detailed.items.find((entry) => entry.issue.number === issue), basis: basis.get(issue) ?? unreadBasis };
    },
    invalidate(projectId) {
      expire(projectId).changes += 1;
    },
    async reconcile() {
      const projects = (await deps.projects.list()).filter((project) => project.active);
      for (const project of projects) {
        const state = stateOf(project.id);
        try {
          // A reconcile is an unconditional rebuild that never counts as an event.
          while (state.pending) await state.pending.promise.catch(() => undefined);
          const told = state.announced;
          state.generation += 1;
          const built = await start(project, 'reconcile').promise;
          // A failed or partial rebuild proves nothing, so the change stays owed to clients.
          if (built.overview.stale) continue;
          state.announced = changeSignature(built);
          if (told !== null && state.announced !== told) deps.announce(project.id);
        } catch {
          // build() has already logged the failure; the next interval retries.
        }
      }
    },
  };
}

/**
 * Starts the Factory overview for a running app: route, event-driven invalidation and the 15-minute reconcile. Returns the service
 * accessor, which answers null until everything it reads is available.
 */
export function registerFactoryOverview(
  app: FastifyInstance, reconcileMs = overviewReconcileMs,
): () => FactoryOverviewService | null {
  let service: FactoryOverviewService | null = null;
  let announcing = false;
  let stopListening: (() => void) | null = null;
  let timer: NodeJS.Timeout | null = null;

  const ensure = (): FactoryOverviewService | null => {
    if (service) return service;
    const { projectStore, taskStore, releaseViewStore, githubAppTokenIssuer, nowEventHub, githubIssueClient, testVerdictStore } = app;
    if (!projectStore || !taskStore || !releaseViewStore || !githubAppTokenIssuer || !nowEventHub) return null;
    const created = createFactoryOverviewService({
      now: Date.now,
      projects: projectStore,
      tasks: taskStore,
      releases: releaseViewStore,
      reader: app.factoryBoardReader,
      tokens: githubAppTokenIssuer,
      deployments: createGitHubActionsRunClient(githubAppTokenIssuer),
      ...(githubIssueClient
        ? { comments: (repository: string, issue: number) => githubIssueClient.readComments(repository, issue) } : {}),
      verdicts: testVerdictStore ?? undefined,
      confirmed: app.factoryDeliveryEvidence,
      announce: (projectId) => {
        announcing = true;
        try {
          app.publishFactoryBoardChange?.(projectId, 'reconcile');
        } finally {
          announcing = false;
        }
      },
      log: app.log,
    });
    service = created;
    stopListening = nowEventHub.subscribe((event) => {
      if (event.type === 'board' && !announcing) created.invalidate(event.projectId);
    });
    timer = setInterval(() => {
      if (!app.isStopping) void created.reconcile().catch(() => undefined);
    }, reconcileMs);
    timer.unref();
    return created;
  };

  app.addHook('onReady', async () => { ensure(); });
  app.addHook('onClose', async () => {
    stopListening?.();
    if (timer) clearInterval(timer);
  });

  app.get<{ Querystring: { project: string; include?: 'tests'; verdicts?: '1' } }>('/factory/overview', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          project: { type: 'string', pattern: '^[1-9][0-9]{0,18}$', maxLength: 19 },
          include: { type: 'string', enum: ['tests'] },
          verdicts: { type: 'string', enum: ['1'] },
        },
        required: ['project'],
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const active = ensure();
    const projects = app.projectStore;
    if (!active || !projects) return reply.code(503).send({ error: 'Factory overview unavailable' });
    if (BigInt(request.query.project) > 9_223_372_036_854_775_807n) {
      return reply.code(400).send({ error: 'Invalid project ID' });
    }
    const verdicts = request.query.verdicts === '1';
    if (verdicts && request.query.include !== 'tests') return reply.code(400).send({ error: 'verdicts=1 requires include=tests' });
    let project: Project | undefined;
    try {
      project = (await projects.list()).find((candidate) => candidate.id === request.query.project && candidate.active);
    } catch {
      return reply.code(503).send({ error: 'Factory overview unavailable' });
    }
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    try {
      let overview: FactoryOverview;
      if (verdicts) {
        // Installed readers check exact keys, so only a reader that asks gets every device of a test.
        overview = await active.detailed(project, request.headers['x-jarvis-test-devices'] === '1');
        // Added to this response only: the shared snapshot never holds what Dan wrote.
        if (request.principal) overview = await withTestFeedback(app, project.id, overview);
      } else {
        const built = await active.get(project);
        overview = request.query.include === 'tests' ? built : withoutTestMarkers(built);
      }
      const serialized = JSON.stringify(overview);
      if (Buffer.byteLength(serialized) > 1024 * 1024) return reply.code(413).send({ error: 'Response too large' });
      return reply.header('Cache-Control', 'no-store').send(overview);
    } catch {
      request.log.warn({ reqId: request.id, route: request.routeOptions.url }, 'factory.overview_unavailable');
      return reply.code(502).send({ error: 'Factory overview unavailable' });
    }
  });
  return ensure;
}

/** Dan's reasons and note on the open items whose current verdict is failed. An unreadable store leaves them out. */
async function withTestFeedback(app: FastifyInstance, projectId: string, overview: FactoryOverview): Promise<FactoryOverview> {
  const failed = overview.items.filter((item) => item.testVerdict === 'failed' && item.tone !== 'done');
  if (!app.testVerdictStore || failed.length === 0) return overview;
  try {
    const feedback = await app.testVerdictStore.feedback(projectId, failed.map((item) => item.issue.number));
    return {
      ...overview,
      items: overview.items.map((item) => {
        const written = failed.includes(item) ? feedback.get(item.issue.number) : undefined;
        return written ? { ...item, testFeedback: written } : item;
      }),
    };
  } catch {
    return overview;
  }
}
