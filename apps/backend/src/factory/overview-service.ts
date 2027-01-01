import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  isFactoryOverview, type BoardCard, type FactoryBoard, type FactoryOverview, type FactoryOverviewDrift,
} from '@jarvis/contracts';
import type { GitHubAppTokenIssuer } from '../github-app.js';
import type { GitHubActionsDeploymentRun } from '../github/actions-runs.js';
import { createGitHubActionsRunClient } from '../github/actions-runs.js';
import type { IssueTimelineEntry } from '../github/issues.js';
import {
  awaitsDanTest, createFactoryBoard, linkedIssueNumbers, refsIssueNumbers, type FactoryBoardPullRequestSource,
  type FactoryBoardReader, type WorkPullRequest, type PullNaming,
} from './board.js';
import { approvedWork, linkedPullLimit, type NamingPull } from './approved-work.js';
import { DeliveryEvidence, settledActionsTtlMs } from './delivery-evidence.js';
import type { DeployNeed } from './deploy-need.js';
import {
  approvedCards, buildFactoryOverview, deliveredMerge, deliveryDevices, isRecentlyClosed, issuesNeedingEvidence, overviewDoneWindowMs,
  overviewStaleAfterMs, withoutTestMarkers, type ApprovedWork, type CurrentVerdict, type DeployNeedLookup, type DisplayEvidence,
  type IssueEvidence, type OverviewBuild, type OverviewInput, type RefsDisplay, type RefsPull,
} from './overview.js';
import { parseDeliveryReceipt, type DeliveryReceipt } from './delivery-receipt.js';
import type { Project, ProjectStore } from './projects.js';
import type { ReleaseCapture } from './release-capture.js';
import type { IncomingObservation } from './release-timeline.js';
import type { ReleaseViewRecords, ReleaseViewStore } from './release-view.js';
import type { TaskRecord, TaskStore } from './task-store.js';
import {
  documentationOnly, noteTag, parseTestNote, pullNumberOf, testEvents, type TestNote,
} from './test-handoff.js';
import type { TestVerdictStore } from './test-verdict-store.js';

/** A snapshot younger than this is served as is; events and the reconcile pass refresh it sooner. */
const snapshotTtlMs = 60_000;
/** An incomplete snapshot (evidence still being read) is retried quickly. */
const incompleteTtlMs = 10_000;
/** How long a reader waits for new reads before it gets the last answer while they finish. */
const answerWithinMs = 1_500;
/** An older answer given that way is marked stale even when no change is known. */
const unmarkedAgeMs = 5 * 60_000;
/** After a restart the first reading is taken before anyone asks. */
const warmAfterMs = 5_000;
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
    'read' | 'issuePullRequests' | 'readPullRequest' | 'readPullNaming' | 'readDeployNeed' | 'readPullFiles'>;
  readonly tokens: Pick<GitHubAppTokenIssuer, 'issueForRepositoryRead'>;
  readonly deployments: {
    latestDeployment(repository: string, branch: string, signal?: AbortSignal, sha?: string): Promise<GitHubActionsDeploymentRun | null>;
  };
  /**
   * The issue's timeline: the `Try:` / `Expect:` note of a test is in its comments, and which request for the test stands is in
   * its label events. A build passes its own read token.
   */
  readonly timeline?: (repository: string, issue: number, token?: string) => Promise<readonly IssueTimelineEntry[]>;
  /** Saved test verdicts. Never their private notes. */
  readonly verdicts?: Pick<TestVerdictStore, 'current' | 'supersede'> | undefined;
  /**
   * Tells clients that this project's overview is worth reading again, `changed` when it says something new. The service never
   * reacts to its own announcement.
   */
  readonly announce: (projectId: string, changed: boolean) => void;
  /** Told of every completed reading, so release history can record it without anyone opening a page. */
  readonly observe?: (project: Project, observation: IncomingObservation) => void;
  readonly answerWithinMs?: number;
  /** Shared with Chat/Voice work status; a private one when omitted. */
  readonly confirmed?: DeliveryEvidence | undefined;
  readonly log?: {
    info(fields: Record<string, unknown>, message: string): void;
    warn(fields: Record<string, unknown>, message: string): void;
  };
}

/** What an open test's revision was read from. */
export interface TestBasis {
  /** Every pull request the delivery depends on was read, can be named and put in order, and is known to be code or not. */
  readonly complete: boolean;
  /** When that delivery merged; null when the revision names none. */
  readonly deliveredAt: number | null;
  /** The pull requests that were read, and those of them that had merged. */
  readonly read: ReadonlySet<number>;
  readonly merged: ReadonlySet<number>;
  /** The test note, null when the timeline could not be read, and the newest test request or verdict read with it. */
  readonly note: TestNote | null;
  readonly asked: string;
  /** The offered test's revision without its test request, which rows of the previous release hold. */
  readonly legacyRevision: string | null;
  /** How each merged pull request read closed or referred to the issue. */
  readonly associations: ReadonlyMap<number, string>;
}

export const unreadBasis: TestBasis = {
  complete: false, deliveredAt: null, read: new Set(), merged: new Set(), note: null, asked: '', legacyRevision: null,
  associations: new Map(),
};

/** How a pull request names an issue, which can be edited even after the merge. */
const namesOf = (pull: PullNaming | undefined, issue: number): string =>
  `${pull?.linkedIssues.includes(issue) ?? false} ${pull?.refsIssues?.includes(issue) ?? false}`;

type ApprovalCandidate = NamingPull & Pick<RefsPull, 'url' | 'draft' | 'checks'> & {
  readonly mergeSha: string | null;
  readonly closes: boolean;
};

/** The open pull requests of the board list that name an issue, and whether each would close it. */
function openNaming(open: readonly FactoryBoardPullRequestSource[], repository: string, issue: number) {
  return open.flatMap((pull) => {
    const closes = linkedIssueNumbers(pull.body ?? '', repository).has(issue);
    return closes || refsIssueNumbers(`${pull.title ?? ''}\n${pull.body ?? ''}`, repository).has(issue) ? [{ pull, closes }] : [];
  });
}

/** An approved issue's release receipt and the delivered pull requests it names. */
interface Released {
  readonly receipt: DeliveryReceipt | null;
  readonly named: readonly WorkPullRequest[];
  readonly failed: boolean;
}

const noRelease: Released = { receipt: null, named: [], failed: false };

interface Built {
  readonly overview: FactoryOverview;
  /** For `verdicts=1`; see `OverviewBuild.detailed`. */
  readonly detailed: FactoryOverview;
  /** See `OverviewBuild.byDevice`. */
  readonly byDevice: FactoryOverview;
  readonly basis: ReadonlyMap<number, TestBasis>;
  /** The Overview's groups over every item, when it was read and whether all of it was confirmed. */
  readonly members: OverviewBuild['members'];
  readonly observedAt: number;
  readonly complete: boolean;
  /** The generation its reads began at. */
  readonly generation: number;
  /** GitHub could not be read, so this is an earlier answer. */
  readonly failed?: true;
  /** Shared by all who wait for one build, so that what it found is announced once. */
  readonly news?: { told: boolean };
}

interface Snapshot extends Built {
  /** What the overview was derived from, so newer confirmed evidence can be applied without reading anything. */
  readonly input: OverviewInput;
  /** Per issue, the merged pull requests its evidence in `input` has taken into account. */
  readonly weighed: ReadonlyMap<number, ReadonlyMap<number, WorkPullRequest>>;
  readonly builtAt: number;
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
    readonly entry: IssueEvidence; readonly expiresAt: number | null; readonly marker: string;
    readonly weighed: ReadonlyMap<number, WorkPullRequest>;
    readonly referring: readonly WorkPullRequest[]; readonly seen: ReadonlyMap<number, boolean>; readonly generation: number;
    readonly released: Released;
  }>;
  /** Issues a verdict check had read again: from a build of at least this generation, with these pull requests too. */
  recheck: Map<number, { readonly generation: number; readonly pulls: Set<number> }>;
  /** A positive answer about a commit never changes; "unknown" ages out and is read again. */
  deployNeeds: Map<string, { readonly need: DeployNeed; readonly expiresAt: number | null }>;
  notes: Map<number, {
    readonly note: TestNote; readonly request: string; readonly asked: string; readonly updatedAt: string;
    readonly expiresAt: number; readonly generation: number;
  }>;
  /** Issues whose timeline a verdict check had read again, from a build of at least this generation. */
  reread: Map<number, number>;
  /** Whether a pull request changes documentation only. A merged one never changes. */
  documentation: Map<number, { readonly only: boolean; readonly expiresAt: number | null }>;
  missed: { readonly drift: FactoryOverviewDrift; readonly until: number }[];
  reconciledAt: number | null;
  /** The generation from which Dan's last action here has been read. */
  acted: number;
  /** The last build could not read GitHub, so the snapshot is only the last known answer. */
  failing: boolean;
  /** A reader was shown an answer as old because GitHub could not be read, and is to be told when it can again. */
  shownStale: boolean;
  /** The generation whose readers, answered from an older snapshot, are to be told when the new reading is in; -1 for none. */
  owed: number;
  promptedAt: number;
}

export interface FactoryOverviewService {
  get(project: Project): Promise<FactoryOverview>;
  /**
   * The overview with test, verdict, stage and `Refs` detail, `perDevice` with every device of each test. Holds no private note;
   * `add` puts on this answer what only it carries, and what arrives meanwhile is checked for after it.
   */
  detailed(
    project: Project, perDevice?: boolean, add?: (report: FactoryOverview) => Promise<FactoryOverview>,
  ): Promise<FactoryOverview>;
  /**
   * The issue's test from reads that begin after this call, to check an answer against; its timeline is read again. With `pulls`,
   * its delivery is read again too instead of taken from what is kept, those pull requests included. Without, that happens only
   * when `edited` says so of what was read.
   */
  checked(project: Project, issue: number, pulls?: readonly number[]): Promise<{
    readonly item: FactoryOverview['items'][number] | undefined; readonly basis: TestBasis;
  }>;
  /**
   * Whether a merged pull request of `basis` now closes or refers to the issue differently, in which case its delivery is read
   * again by the next build. Read it after everything else. Throws when GitHub does not answer.
   */
  edited(project: Project, issue: number, basis: TestBasis): Promise<boolean>;
  invalidate(projectId: string): void;
  /** The same groups as `get`, over every item of the repository read; null while the first reading is still running. */
  classification(project: Project): Promise<{
    readonly repository: string; readonly members: OverviewBuild['members']; readonly observedAt: number;
    readonly complete: boolean; readonly stale: boolean;
  } | null>;
  /** Reads now, from reads that begin after this call. */
  refresh(project: Project): Promise<void>;
  /** Dan changed something here: the next answer waits for reads that begin now. */
  acted(): void;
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

/** These move on their own, so they are not news. */
const timeKeys = new Set(['generatedAt', 'reconciledAt', 'reason', 'updatedAt', 'evidenceAt']);

/** What a client would see change: used to announce only something new. */
function changeSignature({ overview, detailed, byDevice }: Pick<Built, 'overview' | 'detailed' | 'byDevice'>): string {
  return JSON.stringify([overview, byDevice, detailed.testDevices], (key, value: unknown) => {
    if (timeKeys.has(key)) return undefined;
    // A missed event is noted for a while only; the change it names is compared itself.
    return key === 'drift' ? (value as FactoryOverviewDrift[]).filter((entry) => entry.kind !== 'missed_event') : value;
  });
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

/** The answer of `work`, or null when it takes longer than `ms`. */
function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error as Error); },
    );
  });
}

/** The pull requests one build has already asked GitHub for. */
type PullReads = Map<number, Promise<WorkPullRequest>>;

export function createFactoryOverviewService(deps: FactoryOverviewDeps): FactoryOverviewService {
  const confirmed = deps.confirmed ?? new DeliveryEvidence();
  const states = new Map<string, ProjectState>();
  const stateOf = (projectId: string): ProjectState => {
    let state = states.get(projectId);
    if (!state) {
      state = {
        generation: 0, changes: 0, events: 0, snapshot: null, announced: null, pending: null,
        evidence: new Map(), recheck: new Map(), deployNeeds: new Map(), notes: new Map(), reread: new Map(),
        documentation: new Map(), missed: [], reconciledAt: null, acted: 0, failing: false, shownStale: false, owed: -1,
        promptedAt: -Infinity,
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
  const unweighed = (project: Project, issue: number, task: TaskRecord | undefined,
    weighed: ReadonlyMap<number, WorkPullRequest> | undefined) =>
    confirmedMerges(project, issue, task).some((pull) => !weighed?.has(pull.number));

  /** Each pull request is asked for once in a build. */
  function readOnce(project: Project, token: string, number: number, reads: PullReads): Promise<WorkPullRequest> {
    let reading = reads.get(number);
    if (!reading) {
      reading = deps.reader.readPullRequest!(project.repo, token, number).then((pull) => {
        confirmed.recordPull(project.repo, pull);
        return pull;
      });
      reads.set(number, reading);
    }
    return reading;
  }

  async function readRelease(
    project: Project, token: string, card: BoardCard, reads: PullReads,
    timeline: (issue: number) => Promise<readonly IssueTimelineEntry[]>,
  ): Promise<Released> {
    try {
      const { number, labels, title } = card.issue;
      const receipt = parseDeliveryReceipt(await timeline(number), project.repo.split('/')[0]!,
        deliveryDevices(labels, title, card.task?.branch));
      const named = await Promise.all([...receipt?.delivered ?? []].map(async (pull) => {
        const known = confirmed.mergedPull(project.repo, pull);
        return known?.mergeSha && known.baseBranch ? known : readOnce(project, token, pull, reads);
      }));
      return { receipt, named, failed: false };
    } catch {
      return { ...noRelease, failed: true };
    }
  }

  /**
   * With no token nothing is read: only the merges already confirmed are weighed. `weighed` collects the merged pull requests
   * that close the issue, `seen` whether each one read had merged, `extra` names pull requests to read beyond the newest ones,
   * and `linkedPulls` stands in for the search for them when the issue's timeline is read anyway. `reads` are shared by one
   * build. `afresh`, for reconciliation and verdict checks, takes no pull request from what is kept.
   */
  async function readEvidence(
    project: Project, token: string | null, card: BoardCard, task: TaskRecord | undefined, now: number,
    weighed: Map<number, WorkPullRequest>, referring: WorkPullRequest[] = [], seen: Map<number, boolean> = new Map(),
    extra: Iterable<number> = [], linkedPulls?: () => Promise<readonly number[]>, reads: PullReads = new Map(),
    afresh = false,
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
      // A merged pull request is kept once it can be named. One that only refers to the issue also needs settled checks, which
      // are shown with it. One that cannot be named yet is read again, as GitHub may say more later. What it closes or refers
      // to can be edited after the merge, so reconciliation and verdict checks read it again.
      if (!afresh && known?.mergeSha && known.baseBranch && (known.linkedIssues.includes(issue) ||
          (known.refsIssues?.includes(issue) && known.checks !== 'pending' && !known.checksIncomplete))) return known;
      return readOnce(project, token!, number, reads);
    };
    const delivered = (pull: Pull): IssueEvidence => {
      const at = Date.parse(pull.mergedAt ?? '');
      const tied = [...weighed.values()].flatMap((other) =>
        other.number !== pull.number && other.mergeSha && Date.parse(other.mergedAt ?? '') === at ? [other.mergeSha] : []);
      return {
        pull: {
          number: pull.number, url: pull.url, mergeSha: pull.mergeSha,
          ...(pull.mergedAt ? { mergedAt: pull.mergedAt } : {}), ...(pull.baseBranch ? { baseBranch: pull.baseBranch } : {}),
          ...(tied.length ? { tied } : {}),
        },
        readAt: now, failed: false,
      };
    };
    // A merge into another branch is not delivery: a default-branch merge of the issue wins unless that one is newer.
    let onDefault: Pull | null = null;
    let elsewhere: Pull | null = null;
    const notBefore = (pull: Pull, other: Pull) => Date.parse(pull.mergedAt ?? '') >= Date.parse(other.mergedAt ?? '');
    const delivery = (): IssueEvidence | null => onDefault
      ? delivered(elsewhere && !notBefore(onDefault, elsewhere) ? elsewhere : onDefault) : null;
    // Any issue can be delivered again, closed ones included, so every candidate is weighed and the newest merge wins.
    const consider = (pull: Pull) => {
      seen.set(pull.number, pull.state === 'merged');
      if (pull.state !== 'merged') return;
      weighed.set(pull.number, pull);
      if (pull.baseBranch !== project.default_branch) {
        if (!elsewhere || notBefore(pull, elsewhere)) elsewhere = pull;
      } else if (!onDefault || notBefore(pull, onDefault)) onDefault = pull;
    };
    const hint = token === null ? undefined : task?.pullRequest?.number;
    if (hint) {
      const pull = await attempt(readPull(hint));
      if (pull) consider(pull);
    }
    const linked = token === null ? []
      : await attempt(linkedPulls ? linkedPulls() : reader.issuePullRequests(project.repo, token, issue)) ?? [];
    const newest = linked.filter((number) => number !== hint).sort((left, right) => right - left).slice(0, linkedPullLimit);
    // A merge counted so far is read again too, in case it no longer names the issue.
    const counted = afresh ? confirmedMerges(project, issue, task).map((pull) => pull.number) : [];
    const candidates = token === null ? []
      : new Set([...newest, ...[...extra, ...counted].filter((number) => number !== hint)]);
    for (const number of candidates) {
      const pull = await attempt(readPull(number));
      if (pull) seen.set(number, pull.state === 'merged');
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
    linkedPulls: (issue: number) => (() => Promise<readonly number[]>) | undefined, noteDue: ReadonlySet<number>,
    waiting: ReadonlyMap<number, string>, timeline: ((issue: number) => Promise<readonly IssueTimelineEntry[]>) | undefined,
  ): Promise<{ evidence: Map<number, IssueEvidence>; weighed: Map<number, ReadonlyMap<number, WorkPullRequest>>; incomplete: boolean }> {
    const keyOf = (card: BoardCard) => `${card.issue.number}:${card.issue.closedAt}`;
    const wanted = new Set(cards.map(keyOf));
    for (const key of state.evidence.keys()) if (!wanted.has(key)) state.evidence.delete(key);
    // An open issue can be delivered again: a new merge, release or issue edit (or a reconcile, for missed events) reads it again.
    const merges = [
      ...records.pullRequests.filter((pull) => pull.state === 'merged').map((pull) => pull.number),
      ...records.releases.map((release) => release.sha),
    ].join();
    const markerOf = (card: BoardCard) => (card.issue.state === 'open' ? `${card.issue.updatedAt}|${merges}` : '') +
      (waiting.get(card.issue.number) ? `|${waiting.get(card.issue.number)}` : '');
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
        // A failed read is made again with the timeline that is read anyway, so a test does not return without its delivery.
        (cached.entry.failed && noteDue.has(card.issue.number)) ||
        // Chat/Voice may have confirmed a merge since: an answer that never weighed it is out of date.
        unweighed(project, card.issue.number, taskOf(card), cached.weighed);
    }).sort((left, right) => Number(rechecked(right)) - Number(rechecked(left)) || readAt(left) - readAt(right));
    const batch = missing.slice(0, maxEvidenceReads);
    const reads: PullReads = new Map();
    await mapLimited(batch, evidenceConcurrency, async (card) => {
      const weighed = new Map<number, WorkPullRequest>();
      const referring: WorkPullRequest[] = [];
      const seen = new Map<number, boolean>();
      const entry = await readEvidence(project, token, card, taskOf(card), deps.now(), weighed, referring, seen,
        state.recheck.get(card.issue.number)?.pulls, linkedPulls(card.issue.number), reads, reconciling || rechecked(card));
      const released = timeline && waiting.has(card.issue.number)
        ? await readRelease(project, token, card, reads, timeline) : noRelease;
      const failed = entry.failed || released.failed;
      // Only a closed issue's default-branch merge is final; everything else can still change, a release receipt included.
      const expiresAt = failed ? now + failedReadTtlMs
        : card.issue.state === 'closed' && entry.pull?.baseBranch === project.default_branch && !released.receipt ? null
          : now + noPullRequestTtlMs;
      state.evidence.set(keyOf(card), {
        entry: { ...entry, failed }, expiresAt, marker: markerOf(card), weighed, referring, seen, generation, released,
      });
    });
    const evidence = new Map<number, IssueEvidence>();
    const weighed = new Map<number, ReadonlyMap<number, WorkPullRequest>>();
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
  async function retold(
    project: Project, { overview, detailed, byDevice, basis, members, observedAt, complete: whole, generation, input, weighed }: Snapshot,
  ): Promise<Built> {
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
        ? await readEvidence(project, null, card, task, input.now, new Map()) : input.evidence.get(number);
      if (!entry) continue;
      // Nothing is read here, so the latest reading of the issue says whether this is complete: Chat/Voice's since, else the snapshot's.
      const complete = confirmed.completeSince(project.repo, number, input.now) ?? input.evidence.get(number)?.failed !== true;
      evidence.set(number, { ...entry, failed: !complete });
    }
    const evaluatedAt = deps.now();
    const actions = new Map([...input.actions, ...confirmed.actions(project.repo, evaluatedAt, true, input.now)]);
    const again = buildFactoryOverview({ ...input, board, evidence, actions, evaluatedAt });
    const same = JSON.stringify([again.overview, again.byDevice, again.members]) === JSON.stringify([overview, byDevice, members]) &&
      JSON.stringify(again.detailed) === JSON.stringify(detailed);
    return same ? { overview, detailed, byDevice, basis, members, observedAt, complete: whole, generation } : {
      overview: again.overview, detailed: again.detailed, byDevice: again.byDevice, generation,
      members: again.members, observedAt, complete: whole,
      basis: new Map([...basis].map(([number, read]) =>
        [number, { ...read, legacyRevision: again.legacyRevisions.get(number) ?? null }])),
    };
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

  /** Whether a test issue's timeline is due to be read again for its note. */
  const noteDue = (state: ProjectState, card: BoardCard, reconciling: boolean): boolean => {
    const cached = state.notes.get(card.issue.number);
    return reconciling || !cached || cached.updatedAt !== card.issue.updatedAt || cached.expiresAt <= deps.now() ||
      // A verdict check asked for it.
      cached.generation < (state.reread.get(card.issue.number) ?? 0);
  };

  /**
   * Reads the test note and the standing test request of the open test issues from their timelines; an unchanged one is kept for
   * a while. Returns true when some are still unread.
   */
  async function refreshNotes(
    state: ProjectState, project: Project, cards: readonly BoardCard[], reconciling: boolean, generation: number,
    timeline: ((issue: number) => Promise<readonly IssueTimelineEntry[]>) | undefined,
  ): Promise<boolean> {
    for (const number of state.notes.keys()) if (!cards.some((card) => card.issue.number === number)) state.notes.delete(number);
    if (!timeline) return false;
    const owner = project.repo.split('/')[0]!;
    // What a verdict check waits for comes first.
    const asked = (card: BoardCard) =>
      (state.notes.get(card.issue.number)?.generation ?? 0) < (state.reread.get(card.issue.number) ?? 0);
    const stale = cards.filter((card) => noteDue(state, card, reconciling))
      .sort((left, right) => Number(asked(right)) - Number(asked(left)));
    let unread = stale.length > maxNoteReads;
    await mapLimited(stale.slice(0, maxNoteReads), evidenceConcurrency, async ({ issue }) => {
      try {
        const entries = await timeline(issue.number);
        const note = parseTestNote(entries.flatMap((entry) => entry.type === 'commented' ? [entry] : []), owner);
        state.notes.set(issue.number, {
          note, request: testEvents(entries, false).at(-1)?.name ?? '', asked: testEvents(entries, true).at(-1)?.name ?? '',
          updatedAt: issue.updatedAt, expiresAt: deps.now() + noteTtlMs, generation,
        });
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
      const landedInOrder = landed.filter(timed)
        .sort((left, right) => Date.parse(right.mergedAt!) - Date.parse(left.mergedAt!) || right.number - left.number);
      const merged = await firstDelivery(issue.number, landedInOrder, true);
      // Merges of one second cannot be put in order, so every one that carries code names the delivery.
      const tied: string[] = [];
      for (const pull of merged ? landedInOrder : []) {
        if (pull.number === merged!.number || Date.parse(pull.mergedAt!) !== Date.parse(merged!.mergedAt!)) continue;
        const only = await documentation(state, project, token, pull.number, true, budget);
        if (only === undefined) unread.add(issue.number);
        else if (!only) tied.push(pull.mergeSha!);
      }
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
          ...(tied.length ? { tied } : {}),
        } : undefined,
      });
    }
    return { refs, unread };
  }

  /**
   * What each approval is judged by (`approvedWork`), from the merges its evidence read found and the open pull requests of the
   * board list, so no further pull request is read for it. An open issue with a closing pull request is not read and needs none.
   */
  async function readApprovedWork(
    state: ProjectState, project: Project, token: string, cards: readonly BoardCard[],
    open: readonly FactoryBoardPullRequestSource[], records: ReleaseViewRecords, evidence: ReadonlyMap<number, IssueEvidence>,
  ): Promise<Map<number, ApprovedWork>> {
    const found = new Map<number, ApprovedWork>();
    const budget = { reads: 0 };
    for (const { issue, pr } of cards) {
      const cached = state.evidence.get(`${issue.number}:${issue.closedAt}`);
      const entry = evidence.get(issue.number);
      if (!cached || !entry) {
        if (issue.state === 'closed' || !pr) found.set(issue.number, { delivery: null, outside: null, unknown: true });
        continue;
      }
      const merged = [...cached.weighed.values(), ...cached.referring.filter((pull) => pull.state === 'merged')];
      const mergedCandidate = (pull: WorkPullRequest): ApprovalCandidate => ({
        number: pull.number, url: pull.url, state: pull.state, draft: pull.draft, openedAt: pull.openedAt,
        mergedAt: pull.mergedAt, baseBranch: pull.baseBranch, mergeSha: pull.mergeSha, closes: cached.weighed.has(pull.number),
        checks: pull.checksObserved ? checkStates[pull.checks] : 'none' as const,
      });
      const candidates: ApprovalCandidate[] = [
        ...merged.map(mergedCandidate),
        ...openNaming(open, project.repo, issue.number).filter(({ pull }) => !merged.some((other) => other.number === pull.number))
          .map(({ pull, closes }) => {
            const checks = records.pullRequests.find((record) => record.number === pull.number)?.checks;
            return {
              number: pull.number, url: pull.url, state: 'open' as const, draft: pull.draft, openedAt: pull.openedAt,
              mergeSha: null, closes, checks: checks ? checkStates[checks] : 'none' as const,
            };
          }),
      ];
      const { delivery, outside, server, unknown } = await approvedWork({
        pulls: candidates,
        closedAt: issue.state === 'closed' ? Date.parse(issue.closedAt ?? '') : null,
        defaultBranch: project.default_branch,
        closes: (pull) => pull.closes,
        changesCode: async (pull) => {
          const only = await documentation(state, project, token, pull.number, pull.state === 'merged', budget);
          return only === undefined ? null : !only;
        },
        receipt: cached.released.receipt,
        named: cached.released.named.map(mergedCandidate),
      });
      const shown = (pull: ApprovalCandidate) => ({
        number: pull.number, url: pull.url, mergeSha: pull.mergeSha, checks: pull.checks,
        ...(pull.mergedAt ? { mergedAt: pull.mergedAt } : {}),
        ...(pull.baseBranch ? { baseBranch: pull.baseBranch } : {}),
      });
      found.set(issue.number, {
        delivery: delivery ? shown(delivery) : null,
        ...(server.length ? { server: server.map(shown) } : {}),
        outside: outside ? { number: outside.number, url: outside.url, draft: outside.draft, checks: outside.checks } : null,
        unknown: unknown || entry.failed,
      });
    }
    return found;
  }

  async function build(project: Project, reason: Reason, news: { told: boolean }): Promise<Built> {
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
      const opened = new Map(source.issues.flatMap((issue) => issue.openedAt ? [[issue.number, issue.openedAt] as const] : []));
      const closedAs = new Map(source.issues.flatMap((issue) =>
        issue.stateReason === undefined ? [] : [[issue.number, issue.stateReason] as const]));
      const cards = board.columns.flatMap((column) => column.cards);
      const testing = cards.filter((card) => awaitsDanTest(card.issue));
      const verdicts = await readVerdicts(project);
      // An approval's evidence is read again when the issue, where a release receipt is posted, or an open pull request naming
      // it changes.
      const waiting = new Map(approvedCards(cards, verdicts).map((card) => [card.issue.number, [
        card.issue.updatedAt, ...openNaming(source.pullRequests, project.repo, card.issue.number).map(({ pull }) => pull.number),
      ].join()]));
      // One reading of an issue's timeline serves its test note, its release receipt and the search for its delivery.
      const timelines = new Map<number, Promise<readonly IssueTimelineEntry[]>>();
      const timelineOf = deps.timeline && ((issue: number) => {
        const read = timelines.get(issue) ?? deps.timeline!(project.repo, issue, token);
        timelines.set(issue, read);
        return read;
      });
      const testNumbers = new Set(testing.map((card) => card.issue.number));
      const linkedPulls = (issue: number) => timelineOf && (testNumbers.has(issue) || waiting.has(issue))
        ? async () => [...new Set((await timelineOf(issue)).flatMap((entry) =>
          entry.type === 'pull' ? pullNumberOf(entry.url, project.repo) ?? [] : []))]
        : undefined;
      // A test's revision names its delivery, so that is read also while the issue has an open pull request.
      const needed = issuesNeedingEvidence(board, taskMap, now, verdicts);
      const [{ evidence, weighed, incomplete: evidenceIncomplete }, notesIncomplete] = await Promise.all([
        refreshEvidence(
          state, project, token, [...needed, ...testing.filter((card) => !needed.includes(card))], taskMap, records,
          reason === 'reconcile', now, generation, linkedPulls,
          new Set(timelineOf ? testing.filter((card) => noteDue(state, card, reason === 'reconcile')).map((card) => card.issue.number) : []),
          waiting, timelineOf,
        ),
        refreshNotes(state, project, testing, reason === 'reconcile', generation, timelineOf),
      ]);
      const setAside = verdicts === null || await setAsideReplaced(state, project, testing, verdicts);
      const referring = new Map(cards.flatMap((card) => {
        const found = state.evidence.get(`${card.issue.number}:${card.issue.closedAt}`)?.referring;
        return found?.length ? [[card.issue.number, found] as const] : [];
      }));
      // Where pull request files cannot be read, approvals are told like any other work.
      const approvals = deps.reader.readPullFiles ? approvedCards(cards, setAside ? verdicts : null) : [];
      const { refs, unread: unclassified } = await readRefs(state, project, token,
        cards.filter((card) => !approvals.includes(card)), source.pullRequests, referring, records);
      // A closed issue that has left the Done window is not shown, so its evidence is not read and cannot be missing.
      const approved = await readApprovedWork(state, project, token,
        approvals.filter((card) => card.issue.state !== 'closed' || isRecentlyClosed(card, now)),
        source.pullRequests, records, evidence);
      const display: DisplayEvidence = {
        notes: new Map([...state.notes].map(([number, { note, request }]) => [number, { ...note, request }])), refs, approved,
        unread: new Set(timelineOf ? testing.flatMap(({ issue }) => state.notes.has(issue.number) ? [] : [issue.number]) : []),
      };
      const previous = state.snapshot;
      const signature = boardSignature(board);
      missedEvents(state, previous, signature, events, now);
      state.missed = state.missed.filter((entry) => entry.until > now);
      const reconciledAt = reason === 'reconcile' ? now : state.reconciledAt;
      let lastKnownRuns = false;
      let unrefreshed: ReadonlySet<string> = new Set();
      const assemble = () => {
        const input: OverviewInput = {
          board, milestones, opened, closedAs, tasks: taskMap, evidence, actions: confirmed.actions(project.repo, now, lastKnownRuns), unrefreshed,
          deployNeeds: currentDeployNeeds(state, now), defaultBranch: project.default_branch, records, now,
          reason, reconciledAt, extraDrift: state.missed.map((entry) => entry.drift), verdicts: setAside ? verdicts : null, display,
        };
        return { input, ...buildFactoryOverview(input) };
      };
      let built = assemble();
      let lookupsIncomplete = false;
      const answered = confirmed.actions(project.repo, now, true);
      // A commit never asked about goes first, so an expired answer, which still stands, cannot keep taking its lookup.
      const wanted = built.actionsLookups.filter((sha) => !confirmed.actions(project.repo, now).has(sha))
        .sort((left, right) => Number(answered.has(left)) - Number(answered.has(right)));
      if (wanted.length > 0) {
        const failed = await lookUpDeployments(project, wanted);
        lookupsIncomplete = failed.size > 0 || wanted.slice(maxActionsLookups).some((sha) => !answered.has(sha));
        const fresh = confirmed.actions(project.repo, now);
        unrefreshed = new Set(wanted.filter((sha) => failed.has(sha) ||
          (!fresh.has(sha) && confirmed.unfinishedRun(project.repo, sha) !== undefined)));
        lastKnownRuns = true;
        built = assemble();
      }
      // Changed files are read only once it is known that there is no Deploy run.
      const unread = built.deployNeedLookups.filter(({ sha }) => !currentDeployNeeds(state, now).has(sha));
      if (unread.length > 0) {
        lookupsIncomplete = await readDeployNeeds(state, project, token, unread) || lookupsIncomplete;
        built = assemble();
      }
      const { overview, detailed, byDevice, input, legacyRevisions } = built;
      if (![overview, detailed, byDevice].every((view) => isFactoryOverview(view))) throw new Error('Factory overview is invalid');
      const basis = new Map(testing.map((card): [number, TestBasis] => {
        const { number } = card.issue;
        const entry = evidence.get(number);
        const kept = state.evidence.get(`${number}:${card.issue.closedAt}`);
        const seen = kept?.seen ?? new Map<number, boolean>();
        const merged = new Set([...seen].flatMap(([pull, landed]) => landed ? [pull] : []));
        const delivery = deliveredMerge(entry?.pull, refs.get(number)?.merged);
        // A closing merge that cannot be named, or put in order against the others, may be the delivery.
        const doubtful = [...kept?.weighed.values() ?? []].some((pull) => {
          const at = Date.parse(pull.mergedAt ?? '');
          const named = Boolean(pull.mergeSha && pull.baseBranch);
          if (!Number.isFinite(at)) return !named || merged.size > 1;
          return !named && !(delivery?.at != null && at < delivery.at);
        });
        const note = state.notes.get(number);
        return [number, {
          complete: entry?.failed === false && !unclassified.has(number) && !doubtful,
          deliveredAt: delivery?.at ?? null,
          read: new Set(seen.keys()),
          merged,
          note: note?.note ?? null,
          asked: note?.asked ?? '',
          legacyRevision: legacyRevisions.get(number) ?? null,
          associations: new Map([...merged].map((pull) =>
            [pull, namesOf(kept?.weighed.get(pull) ?? kept?.referring.find((other) => other.number === pull), number)])),
        }];
      }));
      if (reason === 'reconcile') state.reconciledAt = now;
      const observedAt = deps.now();
      // What the release history needs to trust: the groups do not depend on test notes or pull request descriptions. An
      // approval's do depend on which pull requests change code.
      const unsettled = [...approved.values()].some((work) => work.unknown);
      const complete = !evidenceIncomplete && !lookupsIncomplete && verdicts !== null && setAside && !unsettled;
      state.snapshot = {
        overview, detailed, byDevice, basis, members: built.members, observedAt, complete,
        input, weighed, builtAt: observedAt, generation, changes,
        incomplete: evidenceIncomplete || lookupsIncomplete || notesIncomplete || unclassified.size > 0 || unsettled ||
          verdicts === null || !setAside,
        boardSignature: signature,
      };
      state.failing = false;
      if (state.shownStale) {
        // Someone was shown an old answer because GitHub could not be read: say once that it can again.
        state.shownStale = false;
        const read = changeSignature(built);
        const changed = read !== state.announced;
        state.announced = read;
        state.promptedAt = deps.now();
        announceOnce(project, { news }, changed);
      } else if (state.announced === null || (events > 0 && reason !== 'reconcile')) {
        state.announced = changeSignature(built);
      }
      deps.log?.info({
        projectId: project.id, reason, items: overview.counts.total, needsDan: overview.counts.needsDan,
        stale: overview.stale, drift: overview.drift.length, durationMs: Math.max(0, deps.now() - startedAt),
      }, 'factory.overview_built');
      // Only what was read now is recorded: a failed read below keeps the old answer and tells no one.
      deps.observe?.(project, { startedAt, observedAt, complete, members: built.members });
      return { overview, detailed, byDevice, basis, members: built.members, observedAt, complete, generation, news };
    } catch (error) {
      state.events += events;
      state.failing = true;
      deps.log?.warn({
        projectId: project.id, reason, error: error instanceof Error ? error.name : 'unknown',
      }, 'factory.overview_build_failed');
      const previous = state.snapshot;
      // Keep showing the last known answer, but never as current.
      if (previous) return { ...aged(await retold(project, previous)), news };
      throw error;
    }
  }

  /** One event for what one build found, however many wait for it. */
  function announceOnce(project: Project, { news }: Pick<Built, 'news'>, changed: boolean): void {
    if (news?.told) return;
    if (news) news.told = true;
    deps.announce(project.id, changed);
  }

  /** Nothing was read just now, so every item is old and there is nothing to check an answer against. */
  const aged = (built: Built): Built => {
    const old = (report: FactoryOverview): FactoryOverview =>
      ({ ...report, stale: true, items: report.items.map((item) => ({ ...item, stale: true })) });
    return {
      ...built, overview: old(built.overview), detailed: old(built.detailed), byDevice: old(built.byDevice), basis: new Map(),
      failed: true,
    };
  };

  /** A report read before Dan's latest action may still ask for a test he has just answered, so it offers none. */
  const withoutTests = (report: FactoryOverview): FactoryOverview => ({
    ...report,
    stale: true,
    items: report.items.map((item) => {
      if (!item.awaitingTest) return item;
      const held = { ...item, stale: true };
      delete held.test;
      return held;
    }),
  });

  const withheld = (built: Built): Built => ({
    ...built, overview: withoutTests(built.overview), detailed: withoutTests(built.detailed), byDevice: withoutTests(built.byDevice),
  });

  function start(project: Project, reason: Reason): Pending {
    const state = stateOf(project.id);
    const pending: Pending = {
      generation: state.generation,
      changes: state.changes,
      promise: build(project, reason, { told: false }).finally(() => {
        if (state.pending === pending) state.pending = null;
      }),
    };
    state.pending = pending;
    return pending;
  }

  /** The report itself says it is behind; an item's `stale` is about its own evidence, so its test can still be answered. */
  const behind = (built: Built): Built => ({
    ...built, overview: { ...built.overview, stale: true }, detailed: { ...built.detailed, stale: true },
    byDevice: { ...built.byDevice, stale: true },
  });

  /**
   * Answers from reads that began no earlier than the last change known when asked, waiting for at most one older build and one
   * new one. The report is marked stale when an event arrived after those reads began.
   */
  async function freshest(project: Project): Promise<Built> {
    const state = stateOf(project.id);
    const asked = state.generation;
    const older = state.pending;
    if (older && older.generation < asked) await older.promise.catch(() => undefined);
    const { snapshot } = state;
    let changes: number;
    let built: Built;
    // After a failed read the snapshot is no longer vouched for, however young.
    if (snapshot && !state.failing && snapshot.generation >= asked &&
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

  /**
   * Follows up an answer given while reads were slow: `kept` is what it was told from and `answered` what the reader got. New
   * content and a failure behind a current-looking answer are told at once; only clearing a stale mark is held to once a
   * minute, so reads and announcements can never feed each other.
   */
  function tell(project: Project, kept: Built, answered: Built, built: Built): void {
    const state = stateOf(project.id);
    if (built.failed) {
      state.shownStale = true;
      // Its reread is answered as old, so it cannot prompt another.
      if (!answered.overview.stale) announceOnce(project, built, false);
      return;
    }
    if (built.news?.told) return;
    const signature = changeSignature(built);
    const changed = signature !== changeSignature(kept);
    if (!changed && (!answered.overview.stale || deps.now() - state.promptedAt < snapshotTtlMs)) return;
    state.promptedAt = deps.now();
    state.announced = signature;
    announceOnce(project, built, changed);
  }

  /**
   * The newest answer, given at once when it can be: reads slower than a moment leave the reader with the last answer, marked
   * stale when a change overtook it or it is old, and a board event follows when they finish. The first reading after Dan's own
   * action and a first or very old reading are waited for.
   */
  async function promptly(project: Project): Promise<Built> {
    const state = stateOf(project.id);
    const asked = state.generation;
    const last = state.snapshot;
    const reading = freshest(project);
    if (!last || last.generation < state.acted || deps.now() - last.builtAt >= overviewStaleAfterMs) return reading;
    const built = await within(reading, deps.answerWithinMs ?? answerWithinMs);
    if (built) return built;
    const snapshot = state.snapshot!;
    const kept = await retold(project, snapshot);
    const outdated = state.changes !== snapshot.changes || deps.now() - snapshot.builtAt >= unmarkedAgeMs;
    const answered = state.failing ? aged(kept) : outdated ? behind(kept) : kept;
    if (state.owed !== asked) {
      state.owed = asked;
      void reading.then((next) => tell(project, kept, answered, next)).catch(() => undefined).finally(() => {
        if (state.owed === asked) state.owed = -1;
      });
    }
    return answered;
  }

  /** What a reader is given. Dan can act while a reading is awaited, so what was read before that is not offered as current. */
  async function current(project: Project): Promise<Built> {
    const state = stateOf(project.id);
    const acted = state.acted;
    let built = await promptly(project);
    // He acted meanwhile: one reading begun after that, however many actions follow.
    if (state.acted !== acted) built = await freshest(project);
    if (built.failed) state.shownStale = true;
    return built.generation < state.acted ? withheld(built) : built;
  }

  /** The next build reads this issue's delivery again, `pulls` included, instead of taking it from what is kept. */
  const recheck = (state: ProjectState, issue: number, pulls: readonly number[] = []) => {
    const named = state.recheck.get(issue)?.pulls ?? new Set<number>();
    for (const pull of pulls) named.add(pull);
    state.recheck.set(issue, { generation: state.generation, pulls: named });
  };

  /** Makes the next read start over, and counts as an event so that what it finds is not called missed. */
  const expire = (projectId: string): ProjectState => {
    const state = stateOf(projectId);
    state.generation += 1;
    state.events += 1;
    return state;
  };

  /** Reads the pull requests alone, all at once: the caller is about to write, and nothing else must hold this up. */
  async function edited(project: Project, issue: number, { associations }: TestBasis): Promise<boolean> {
    if (associations.size === 0) return false;
    const { reader } = deps;
    if (!reader.readPullNaming) throw new Error('What a pull request names cannot be read');
    const token = await deps.tokens.issueForRepositoryRead(project.repo);
    const pulls = await Promise.all([...associations.keys()].map((number) => reader.readPullNaming!(project.repo, token, number)));
    const changed = pulls.filter((pull) => namesOf(pull, issue) !== associations.get(pull.number));
    if (changed.length === 0) return false;
    for (const pull of changed) {
      const known = confirmed.mergedPull(project.repo, pull.number);
      if (known) confirmed.recordPull(project.repo, { ...known, ...pull });
    }
    recheck(expire(project.id), issue);
    return true;
  }

  return {
    get: async (project) => (await current(project)).overview,
    detailed: async (project, perDevice = false, add = async (report) => report) => {
      const state = stateOf(project.id);
      const read = async () => {
        const built = await current(project);
        const { acted, generation } = state;
        const report = await add(perDevice ? built.byDevice : built.detailed);
        return { report, acted, generation };
      };
      let answer = await read();
      // An action or event arrived while it was added to: one more reading, whatever arrives during that.
      if (state.generation !== answer.generation) answer = await read();
      if (state.acted !== answer.acted) return withoutTests(answer.report);
      return state.generation === answer.generation ? answer.report : { ...answer.report, stale: true };
    },
    edited,
    async checked(project, issue, pulls) {
      const readNow = async (again: readonly number[] | undefined) => {
        const state = expire(project.id);
        state.reread.set(issue, state.generation);
        if (again !== undefined) recheck(state, issue, again);
        const { detailed, basis } = await freshest(project);
        return { item: detailed.items.find((entry) => entry.issue.number === issue), basis: basis.get(issue) ?? unreadBasis };
      };
      const read = await readNow(pulls);
      // Confirmed after the other reads; one that cannot be confirmed is read in full, which says so if it still cannot be.
      return pulls === undefined && await edited(project, issue, read.basis).catch(() => true) ? readNow([]) : read;
    },
    invalidate(projectId) {
      expire(projectId).changes += 1;
    },
    async classification(project) {
      const reading = current(project);
      // The first reading after a start can take long, so the page says "pending" rather than wait for it.
      const built = stateOf(project.id).snapshot ? await reading : await within(reading, deps.answerWithinMs ?? answerWithinMs);
      if (!built) {
        reading.catch(() => undefined);
        return null;
      }
      return {
        repository: built.overview.project.repo, members: built.members, observedAt: built.observedAt, complete: built.complete,
        stale: built.overview.stale,
      };
    },
    async refresh(project) {
      expire(project.id);
      await freshest(project);
    },
    acted() {
      for (const projectId of states.keys()) {
        const state = expire(projectId);
        state.acted = state.generation;
      }
    },
    async reconcile() {
      const projects = (await deps.projects.list()).filter((project) => project.active);
      for (const project of projects) {
        const state = stateOf(project.id);
        try {
          // A reconcile is an unconditional rebuild that never counts as an event, so readers are not made to wait for it.
          while (state.pending) await state.pending.promise.catch(() => undefined);
          const told = state.announced;
          const built = await start(project, 'reconcile').promise;
          // A failed or partial rebuild proves nothing, so the change stays owed to clients.
          if (built.overview.stale) continue;
          state.announced = changeSignature(built);
          if (told !== null && state.announced !== told) announceOnce(project, built, true);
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
  app: FastifyInstance, reconcileMs = overviewReconcileMs, capture?: ReleaseCapture,
): () => FactoryOverviewService | null {
  let service: FactoryOverviewService | null = null;
  let announcing = false;
  let stopListening: (() => void) | null = null;
  let timer: NodeJS.Timeout | null = null;
  let warm: NodeJS.Timeout | null = null;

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
      ...(githubIssueClient?.readTimeline ? {
        timeline: (repository: string, issue: number, token?: string) => githubIssueClient.readTimeline!(repository, issue, token),
      } : {}),
      verdicts: testVerdictStore ?? undefined,
      confirmed: app.factoryDeliveryEvidence,
      announce: (projectId, changed) => {
        announcing = true;
        try {
          app.publishFactoryBoardChange?.(projectId, changed ? 'reconcile' : 'overview_ready');
        } finally {
          announcing = false;
        }
      },
      ...(capture ? { observe: capture.observed } : {}),
      log: app.log,
    });
    service = created;
    stopListening = nowEventHub.subscribe((event) => {
      if (event.type === 'board' && !announcing) {
        created.invalidate(event.projectId);
        capture?.boardChanged(event.projectId, (project) => created.refresh(project));
      }
    });
    timer = setInterval(() => {
      if (!app.isStopping) void created.reconcile().catch(() => undefined);
    }, reconcileMs);
    timer.unref();
    return created;
  };

  app.addHook('onReady', async () => {
    const active = ensure();
    if (!active) return;
    warm = setTimeout(() => {
      if (!app.isStopping) void active.reconcile().catch(() => undefined);
    }, warmAfterMs);
    warm.unref();
  });
  app.addHook('onClose', async () => {
    stopListening?.();
    if (timer) clearInterval(timer);
    if (warm) clearTimeout(warm);
  });
  // What Dan does on a Factory page must be in his next reading, on any device, from the moment he starts it.
  const acting = (request: FastifyRequest) => {
    if (request.principal && request.method !== 'GET' && request.method !== 'HEAD' &&
        request.routeOptions.url?.startsWith('/factory/')) service?.acted();
  };
  app.addHook('preHandler', async (request) => { acting(request); });
  app.addHook('onSend', async (request, _reply, payload) => {
    acting(request);
    return payload;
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
        // Installed readers check exact keys, so only a reader that asks gets every device of a test. What Dan wrote is added to
        // this response only, never the shared snapshot, and before the last check for what arrived meanwhile.
        overview = await active.detailed(project, request.headers['x-jarvis-test-devices'] === '1',
          request.principal ? (report) => withTestFeedback(app, project.id, report) : undefined);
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
