import type { FastifyInstance } from 'fastify';
import {
  isFactoryOverview, type BoardCard, type FactoryBoard, type FactoryOverview, type FactoryOverviewDrift,
} from '@jarvis/contracts';
import type { GitHubAppTokenIssuer } from '../github-app.js';
import type { GitHubActionsDeploymentRun } from '../github/actions-runs.js';
import { createGitHubActionsRunClient } from '../github/actions-runs.js';
import { awaitsDanTest, createFactoryBoard, type FactoryBoardReader, type WorkPullRequest } from './board.js';
import { DeliveryEvidence, settledActionsTtlMs } from './delivery-evidence.js';
import type { DeployNeed } from './deploy-need.js';
import {
  buildFactoryOverview, issuesNeedingEvidence, overviewDoneWindowMs, withoutTestMarkers, type DeployNeedLookup, type IssueEvidence,
  type OverviewInput,
} from './overview.js';
import type { Project, ProjectStore } from './projects.js';
import type { ReleaseViewRecords, ReleaseViewStore } from './release-view.js';
import type { TaskRecord, TaskStore } from './task-store.js';

/** A snapshot younger than this is served as is; events and the reconcile pass refresh it sooner. */
const snapshotTtlMs = 60_000;
/** An incomplete snapshot (evidence still being read) is retried quickly. */
const incompleteTtlMs = 10_000;
export const overviewReconcileMs = 15 * 60_000;
const noPullRequestTtlMs = 15 * 60_000;
const failedReadTtlMs = 60_000;
const maxEvidenceReads = 40;
const maxActionsLookups = 5;
const maxDeployNeedReads = 5;
const evidenceConcurrency = 4;
const maxMissedEvents = 10;
const maxCatchUpPasses = 3;

type Reason = FactoryOverview['reason'];

export interface FactoryOverviewDeps {
  readonly now: () => number;
  readonly projects: Pick<ProjectStore, 'list'>;
  readonly tasks: Pick<TaskStore, 'list'>;
  readonly releases: Pick<ReleaseViewStore, 'read'>;
  readonly reader: Pick<FactoryBoardReader, 'read' | 'issuePullRequests' | 'readPullRequest' | 'readDeployNeed'>;
  readonly tokens: Pick<GitHubAppTokenIssuer, 'issueForRepositoryRead'>;
  readonly deployments: {
    latestDeployment(repository: string, branch: string, signal?: AbortSignal, sha?: string): Promise<GitHubActionsDeploymentRun | null>;
  };
  /** Tells clients that this project's overview changed; the service never reacts to its own announcement. */
  readonly announce: (projectId: string) => void;
  /** Shared with Chat/Voice work status; a private one when omitted. */
  readonly confirmed?: DeliveryEvidence | undefined;
  readonly log?: {
    info(fields: Record<string, unknown>, message: string): void;
    warn(fields: Record<string, unknown>, message: string): void;
  };
}

interface Snapshot {
  readonly overview: FactoryOverview;
  /** What the overview was derived from, so newer confirmed evidence can be applied without reading anything. */
  readonly input: OverviewInput;
  /** Per issue, the merged pull requests its evidence in `input` has taken into account. */
  readonly weighed: ReadonlyMap<number, ReadonlySet<number>>;
  readonly builtAt: number;
  readonly generation: number;
  readonly incomplete: boolean;
  readonly boardSignature: ReadonlyMap<number, string>;
  readonly changeSignature: string;
}

interface Pending {
  readonly generation: number;
  readonly promise: Promise<FactoryOverview>;
}

interface ProjectState {
  /** Bumped by every event that may change the overview; a snapshot from an older generation is rebuilt. */
  generation: number;
  /** Events received since the last build started. A change with no event is a missed event. */
  events: number;
  snapshot: Snapshot | null;
  pending: Pending | null;
  /** `weighed` are the merged pull requests the answer has taken into account. */
  evidence: Map<string, {
    readonly entry: IssueEvidence; readonly expiresAt: number | null; readonly marker: string; readonly weighed: ReadonlySet<number>;
  }>;
  /** A positive answer about a commit never changes; "unknown" ages out and is read again. */
  deployNeeds: Map<string, { readonly need: DeployNeed; readonly expiresAt: number | null }>;
  missed: { readonly drift: FactoryOverviewDrift; readonly until: number }[];
  reconciledAt: number | null;
}

export interface FactoryOverviewService {
  get(project: Project): Promise<FactoryOverview>;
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
function changeSignature(overview: FactoryOverview): string {
  return JSON.stringify(overview.items.map((item) => [
    item.issue.number, item.tone, item.headline, item.steps.map((step) => step.state), item.rollout?.status ?? null, item.stale,
  ]));
}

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
        generation: 0, events: 0, snapshot: null, pending: null,
        evidence: new Map(), deployNeeds: new Map(), missed: [], reconciledAt: null,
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

  /** With no token nothing is read: only the merges already confirmed are weighed. */
  async function readEvidence(
    project: Project, token: string | null, card: BoardCard, task: TaskRecord | undefined, now: number, weighed: Set<number>,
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
    // A closed issue stops at its first delivery; an open one can be delivered again, so its newest merge wins. So can a closed
    // one of which Chat/Voice's latest reading missed a pull request: that may be a newer merge than the one found first.
    const stopsAtFirst = card.issue.state === 'closed' && confirmed.completeSince(project.repo, issue, 0) !== false;
    const consider = (pull: Pull): IssueEvidence | null => {
      if (pull.state !== 'merged') return null;
      weighed.add(pull.number);
      if (pull.baseBranch !== project.default_branch) {
        if (!elsewhere || notBefore(pull, elsewhere)) elsewhere = pull;
        return null;
      }
      if (!onDefault || notBefore(pull, onDefault)) onDefault = pull;
      return stopsAtFirst ? delivery() : null;
    };
    const hint = token === null ? undefined : task?.pullRequest?.number;
    if (hint) {
      const pull = await attempt(readPull(hint));
      const found = pull && consider(pull);
      if (found) return { ...found, failed };
    }
    const linked = token === null ? [] : await attempt(reader.issuePullRequests(project.repo, token, issue)) ?? [];
    const candidates = linked.filter((number) => number !== hint).sort((left, right) => right - left).slice(0, 5);
    for (const number of candidates) {
      const pull = await attempt(readPull(number));
      if (!pull?.linkedIssues.includes(issue)) continue;
      const found = consider(pull);
      if (found) return { ...found, failed };
    }
    // Merged pull requests never change, so one confirmed by an earlier read still counts when this read is partial.
    if (failed) {
      for (const pull of confirmedMerges(project, issue, task)) consider(pull);
    }
    const best = delivery() ?? (elsewhere ? delivered(elsewhere) : { pull: null, readAt: now, failed: false });
    return { ...best, failed };
  }

  /** Returns true when some closed issue could not be read yet, so the snapshot should be retried soon. */
  async function refreshEvidence(
    state: ProjectState, project: Project, token: string, cards: readonly BoardCard[],
    tasks: ReadonlyMap<string, TaskRecord>, records: ReleaseViewRecords, reconciling: boolean, now: number,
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
    const missing = cards.filter((card) => {
      const cached = state.evidence.get(keyOf(card));
      return !cached || cached.marker !== markerOf(card) || (reconciling && card.issue.state === 'open') ||
        (cached.expiresAt !== null && cached.expiresAt <= now) || doubted(card, cached.entry) ||
        // Chat/Voice may have confirmed a merge since: an answer that never weighed it is out of date.
        unweighed(project, card.issue.number, taskOf(card), cached.weighed);
    }).sort((left, right) => readAt(left) - readAt(right));
    const batch = missing.slice(0, maxEvidenceReads);
    await mapLimited(batch, evidenceConcurrency, async (card) => {
      const task = taskOf(card);
      const weighed = new Set(confirmedMerges(project, card.issue.number, task).map((pull) => pull.number));
      const entry = await readEvidence(project, token, card, task, deps.now(), weighed);
      // Only a closed issue's default-branch merge is final; everything else can still change.
      const expiresAt = entry.failed ? now + failedReadTtlMs
        : card.issue.state === 'closed' && entry.pull?.baseBranch === project.default_branch ? null : now + noPullRequestTtlMs;
      state.evidence.set(keyOf(card), { entry, expiresAt, marker: markerOf(card), weighed });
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
  async function retold(project: Project, { overview, input, weighed }: Snapshot): Promise<FactoryOverview> {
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
    for (const card of issuesNeedingEvidence(board, input.tasks, input.now)) {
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
    const again = buildFactoryOverview({ ...input, board, evidence, actions, evaluatedAt }).overview;
    return JSON.stringify(again) === JSON.stringify(overview) ? overview : again;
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

  async function build(project: Project, reason: Reason): Promise<FactoryOverview> {
    const state = stateOf(project.id);
    const generation = state.generation;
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
      const { evidence, weighed, incomplete: evidenceIncomplete } = await refreshEvidence(
        state, project, token, issuesNeedingEvidence(board, taskMap, now), taskMap, records, reason === 'reconcile', now,
      );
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
          reason, reconciledAt, extraDrift: state.missed.map((entry) => entry.drift),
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
      const { overview, input } = built;
      if (!isFactoryOverview(overview)) throw new Error('Factory overview is invalid');
      if (reason === 'reconcile') state.reconciledAt = now;
      state.snapshot = {
        overview, input, weighed, builtAt: now, generation, incomplete: evidenceIncomplete || lookupsIncomplete,
        boardSignature: signature, changeSignature: changeSignature(overview),
      };
      deps.log?.info({
        projectId: project.id, reason, items: overview.counts.total, needsDan: overview.counts.needsDan,
        stale: overview.stale, drift: overview.drift.length, durationMs: Math.max(0, deps.now() - startedAt),
      }, 'factory.overview_built');
      return overview;
    } catch (error) {
      state.events += events;
      deps.log?.warn({
        projectId: project.id, reason, error: error instanceof Error ? error.name : 'unknown',
      }, 'factory.overview_build_failed');
      const previous = state.snapshot;
      if (previous) {
        // Keep showing the last known answer, but never as current.
        const last = await retold(project, previous);
        return { ...last, stale: true, items: last.items.map((item) => ({ ...item, stale: true })) };
      }
      throw error;
    }
  }

  function start(project: Project, reason: Reason): Pending {
    const state = stateOf(project.id);
    const pending: Pending = {
      generation: state.generation,
      promise: build(project, reason).finally(() => {
        if (state.pending === pending) state.pending = null;
      }),
    };
    state.pending = pending;
    return pending;
  }

  const fresh = (state: ProjectState, now: number) => {
    const { snapshot } = state;
    return snapshot !== null && snapshot.generation === state.generation &&
      now - snapshot.builtAt < (snapshot.incomplete ? incompleteTtlMs : snapshotTtlMs);
  };

  async function get(project: Project): Promise<FactoryOverview> {
    const state = stateOf(project.id);
    for (let pass = 0; pass < maxCatchUpPasses; pass += 1) {
      if (fresh(state, deps.now())) return retold(project, state.snapshot!);
      const { pending } = state;
      if (!pending) {
        const dirty = state.snapshot !== null && state.snapshot.generation !== state.generation;
        return start(project, dirty ? 'event' : 'request').promise;
      }
      if (pending.generation === state.generation) return pending.promise;
      // A build that started before the latest event cannot be trusted; let it finish, then build again.
      await pending.promise.catch(() => undefined);
    }
    return state.snapshot ? retold(project, state.snapshot) : start(project, 'event').promise;
  }

  return {
    get,
    invalidate(projectId) {
      const state = stateOf(projectId);
      state.generation += 1;
      state.events += 1;
    },
    async reconcile() {
      const projects = (await deps.projects.list()).filter((project) => project.active);
      for (const project of projects) {
        const state = stateOf(project.id);
        const before = state.snapshot?.changeSignature ?? null;
        try {
          // A reconcile is an unconditional rebuild that never counts as an event.
          while (state.pending) await state.pending.promise.catch(() => undefined);
          state.generation += 1;
          const overview = await start(project, 'reconcile').promise;
          const after = state.snapshot?.changeSignature ?? null;
          if (before !== null && after !== before && !overview.stale) deps.announce(project.id);
        } catch {
          // build() has already logged the failure; the next interval retries.
        }
      }
    },
  };
}

/** Starts the Factory overview for a running app: route, event-driven invalidation and the 15-minute reconcile. */
export function registerFactoryOverview(app: FastifyInstance, reconcileMs = overviewReconcileMs): void {
  let service: FactoryOverviewService | null = null;
  let announcing = false;
  let stopListening: (() => void) | null = null;
  let timer: NodeJS.Timeout | null = null;

  const ensure = (): FactoryOverviewService | null => {
    if (service) return service;
    const { projectStore, taskStore, releaseViewStore, githubAppTokenIssuer, nowEventHub } = app;
    if (!projectStore || !taskStore || !releaseViewStore || !githubAppTokenIssuer || !nowEventHub) return null;
    const created = createFactoryOverviewService({
      now: Date.now,
      projects: projectStore,
      tasks: taskStore,
      releases: releaseViewStore,
      reader: app.factoryBoardReader,
      tokens: githubAppTokenIssuer,
      deployments: createGitHubActionsRunClient(githubAppTokenIssuer),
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

  app.get<{ Querystring: { project: string; include?: 'tests' } }>('/factory/overview', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          project: { type: 'string', pattern: '^[1-9][0-9]{0,18}$', maxLength: 19 },
          include: { type: 'string', enum: ['tests'] },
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
    let project: Project | undefined;
    try {
      project = (await projects.list()).find((candidate) => candidate.id === request.query.project && candidate.active);
    } catch {
      return reply.code(503).send({ error: 'Factory overview unavailable' });
    }
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    try {
      const built = await active.get(project);
      const overview = request.query.include === 'tests' ? built : withoutTestMarkers(built);
      const serialized = JSON.stringify(overview);
      if (Buffer.byteLength(serialized) > 1024 * 1024) return reply.code(413).send({ error: 'Response too large' });
      return reply.header('Cache-Control', 'no-store').send(overview);
    } catch {
      request.log.warn({ reqId: request.id, route: request.routeOptions.url }, 'factory.overview_unavailable');
      return reply.code(502).send({ error: 'Factory overview unavailable' });
    }
  });
}
