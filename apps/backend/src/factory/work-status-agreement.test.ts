import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FactoryOverview, FactoryOverviewItem } from '@jarvis/contracts';
import { SystemHealthDiagnostics } from '../core/system-health.js';
import { createGitHubActionsRunClient, type GitHubActionsDeploymentRun } from '../github/actions-runs.js';
import { createFactoryBoard, type FactoryBoardIssue, type FactoryBoardPullRequestSource, type WorkPullRequest } from './board.js';
import { DeliveryEvidence } from './delivery-evidence.js';
import type { DeployNeed } from './deploy-need.js';
import { createFactoryOverviewService } from './overview-service.js';
import { buildFactoryOverview, type IssueEvidence } from './overview.js';
import type { Project } from './projects.js';
import type { ReleaseViewRecords } from './release-view.js';
import { rolloutStuckMs } from './rollout.js';
import type { TaskRecord } from './task-store.js';
import { getWorkStatus } from './work-status.js';
import { workStatusReadout } from './work-status-readout.js';

// "Chat and Voice say it" and "the Factory dashboard shows it" must come from one reading of the same GitHub evidence. Each
// scenario runs the real get_work_status and the real overview builder over the same records and the same Actions answer.
const now = Date.parse('2026-05-10T12:00:00Z');
const minutes = (count: number) => count * 60_000;
const at = (offsetMs: number) => new Date(now + offsetMs).toISOString();
const sha = 'c'.repeat(40);
const later = 'd'.repeat(40);
const pullUrl = 'https://github.com/acme/app/pull/77';
const empty: ReleaseViewRecords = { releases: [], pullRequests: [], workflowRuns: [], deployments: [] };

interface Scenario {
  name: string;
  mergedAgo: number;
  records: (mergedAt: number) => ReleaseViewRecords;
  /** What GitHub Actions answers for the exact commit: a run, none, or `down` when GitHub cannot be reached. */
  actions: 'none' | 'success' | 'down';
  /** What the merge's changed files say about a missing Deploy run. */
  deployNeed?: DeployNeed;
  rollout: 'verified' | 'not_required' | 'pending' | 'failed' | 'unknown';
  tone: FactoryOverviewItem['tone'];
  lookups: 0 | 1;
  verdict: 'delivered' | 'in_progress' | 'waiting' | 'unconfirmed';
  en: string;
  da: string;
}

const run = (status: 'in_progress' | 'completed', conclusion: string | null, startedAt: number, id = 'w1', headSha = sha) => ({
  id, workflow: 'Deploy', trigger: 'push', headSha, status, conclusion,
  startedAt: new Date(startedAt).toISOString(), completedAt: status === 'completed' ? new Date(startedAt + minutes(2)).toISOString() : null,
  releaseId: null, pullRequestNumber: null, taskId: null,
}) as ReleaseViewRecords['workflowRuns'][number];

const scenarios: Scenario[] = [
  {
    name: 'live in production', mergedAgo: 5, actions: 'none', rollout: 'verified', tone: 'done', lookups: 0, verdict: 'delivered',
    records: (mergedAt) => ({
      ...empty,
      releases: [{ id: 'r1', version: '1', sha, status: 'released', createdAt: at(mergedAt - now + minutes(1)), releasedAt: at(-minutes(1)) }],
      deployments: [{ id: 'd1', releaseId: 'r1', environment: 'production', status: 'success', at: at(-minutes(1)) }],
    }),
    en: 'Deployment of the merged change: 1 verified.', da: 'Udrulning af den mergede ændring: 1 bekræftet.',
  },
  {
    name: 'its own deploy was cancelled but a newer release is live', mergedAgo: 6, actions: 'none', rollout: 'verified', tone: 'done', lookups: 0,
    verdict: 'delivered',
    records: (mergedAt) => ({
      ...empty,
      releases: [
        { id: 'r1', version: '1', sha, status: 'building', createdAt: new Date(mergedAt).toISOString(), releasedAt: null },
        { id: 'r2', version: '2', sha: later, status: 'released', createdAt: at(-minutes(2)), releasedAt: at(-minutes(1)) },
      ],
      workflowRuns: [run('completed', 'cancelled', mergedAt)],
      deployments: [{ id: 'd2', releaseId: 'r2', environment: 'production', status: 'success', at: at(-minutes(1)) }],
    }),
    en: 'Deployment of the merged change: 1 verified.', da: 'Udrulning af den mergede ændring: 1 bekræftet.',
  },
  {
    name: 'a documentation-only merge that triggered no deployment', mergedAgo: 45, actions: 'none', rollout: 'not_required', tone: 'done', lookups: 1,
    verdict: 'delivered', records: () => empty,
    en: 'Deployment of the merged change: 1 not needed.', da: 'Udrulning af den mergede ændring: 1 ikke nødvendig.',
  },
  {
    name: 'a production change whose Deploy run is missing', mergedAgo: 45, actions: 'none', deployNeed: 'needed', rollout: 'unknown',
    tone: 'queued', lookups: 1, verdict: 'unconfirmed', records: () => empty,
    en: 'Deployment of the merged change: 1 not confirmed.', da: 'Udrulning af den mergede ændring: 1 ikke bekræftet.',
  },
  {
    name: 'a merge whose changed files could not be checked completely', mergedAgo: 45, actions: 'none', deployNeed: 'unknown',
    rollout: 'unknown', tone: 'queued', lookups: 1, verdict: 'unconfirmed', records: () => empty,
    en: 'Deployment of the merged change: 1 not confirmed.', da: 'Udrulning af den mergede ændring: 1 ikke bekræftet.',
  },
  {
    name: 'a green deploy run whose production record was lost and GitHub confirms', mergedAgo: 45, actions: 'success', rollout: 'verified',
    tone: 'done', lookups: 1, verdict: 'delivered',
    records: (mergedAt) => ({ ...empty, workflowRuns: [run('completed', 'success', mergedAt)] }),
    en: 'Deployment of the merged change: 1 verified.', da: 'Udrulning af den mergede ændring: 1 bekræftet.',
  },
  {
    name: 'merged minutes ago with no deployment started yet', mergedAgo: 10, actions: 'none', rollout: 'pending', tone: 'queued', lookups: 0,
    verdict: 'waiting', records: () => empty,
    en: 'Deployment of the merged change: 1 pending.', da: 'Udrulning af den mergede ændring: 1 afventer.',
  },
  {
    name: 'deploying right now', mergedAgo: 4, actions: 'none', rollout: 'pending', tone: 'queued', lookups: 0, verdict: 'waiting',
    records: (mergedAt) => ({ ...empty, workflowRuns: [run('in_progress', null, mergedAt)] }),
    en: 'Deployment of the merged change: 1 pending.', da: 'Udrulning af den mergede ændring: 1 afventer.',
  },
  {
    name: 'a failed production deployment', mergedAgo: 8, actions: 'none', rollout: 'failed', tone: 'queued', lookups: 0, verdict: 'waiting',
    records: (mergedAt) => ({
      ...empty,
      releases: [{ id: 'r1', version: '1', sha, status: 'failed', createdAt: new Date(mergedAt).toISOString(), releasedAt: null }],
      workflowRuns: [run('completed', 'failure', mergedAt)],
    }),
    en: 'Deployment of the merged change: 1 failed.', da: 'Udrulning af den mergede ændring: 1 fejlede.',
  },
  {
    name: 'GitHub Actions cannot be reached', mergedAgo: 45, actions: 'down', rollout: 'unknown', tone: 'queued', lookups: 1,
    verdict: 'unconfirmed', records: () => empty,
    en: 'Deployment of the merged change: 1 not confirmed.', da: 'Udrulning af den mergede ændring: 1 ikke bekræftet.',
  },
];

const actionsRun = (conclusion: string) => ({
  id: 900, path: '.github/workflows/deploy.yml', head_branch: 'main', head_sha: sha, status: 'completed', conclusion,
  created_at: at(-minutes(40)), updated_at: at(-minutes(38)),
});

function actionsFetch(answer: Scenario['actions']) {
  return vi.fn(async () => answer === 'down'
    ? new Response('unavailable', { status: 503 })
    : new Response(JSON.stringify({
      total_count: answer === 'none' ? 0 : 1, workflow_runs: answer === 'none' ? [] : [actionsRun('success')],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
}

/** What surrounds the deployment: the issue, its Factory tasks and its pull request. The default is a closed issue with a merged pull request. */
interface World {
  issue?: {
    state?: 'open' | 'closed'; labels?: string[];
    /** Why and when GitHub closed it: as completed, now, unless said otherwise. */
    stateReason?: 'completed' | 'not_planned'; closedAt?: string;
  };
  /** Dan's saved answer, which outlasts the label. */
  saved?: 'approved' | 'failed';
  /** What the pull request does to the issue; it closes it when omitted. */
  names?: 'refs' | 'nothing';
  /** When the pull request was opened; half an hour before its merge when omitted. */
  openedAt?: string;
  tasks?: TaskRecord[];
  /** Omitted: a merged pull request. `null`: the work has no pull request. */
  pull?: { state: WorkPullRequest['state']; checks: WorkPullRequest['checks']; draft?: boolean } | null;
  /** GitHub cannot be read for the pull request. */
  unreadable?: boolean;
  /** The branch the merged pull request went into; `main` when omitted. */
  base?: string;
  deployNeed?: DeployNeed;
  /** Open blocked-by links, as both the board query and the status tool read them. */
  blockedBy?: number[];
}

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: '1', projectId: '1', issueNumber: 20, originMessageId: null, title: 'Delivered work', request: 'Delivered work', source: 'board',
    agent: 'copilot', modelOverride: null, reasoningOverride: null, state: 'Running', activity: 'Writing code',
    priority: 0, attemptCount: 1, nextAttemptAt: null, branch: 'feature/work', pullRequest: null, checks: null,
    createdAt: at(-minutes(90)), startedAt: at(-minutes(80)), finishedAt: null, ...overrides,
  };
}

function statusApp(records: ReleaseViewRecords, mergedAt: number | null,
  diagnostics: Pick<SystemHealthDiagnostics, 'recordWork'> = { recordWork: () => undefined }, world: World = {}) {
  // Read when asked, so a pull request a test opens or merges later reads the way its board shows it.
  const pull = (): WorkPullRequest => {
    const state = world.pull?.state ?? 'merged';
    return {
      number: 77, url: pullUrl, state, draft: world.pull?.draft ?? false, checks: world.pull?.checks ?? 'passed',
      openedAt: world.openedAt ?? new Date((mergedAt ?? now) - minutes(30)).toISOString(),
      mergeSha: state === 'merged' ? sha : null, linkedIssues: world.names ? [] : [20], refsIssues: world.names === 'refs' ? [20] : [],
      ...(state === 'merged' ? { baseBranch: world.base ?? 'main' } : {}),
      ...(mergedAt === null || state !== 'merged' ? {} : { mergedAt: new Date(mergedAt).toISOString() }),
    };
  };
  return {
    projectStore: { list: async () => [{ id: '1', name: 'Jarvis', repo: 'acme/app', active: true, default_branch: 'main' }] },
    taskStore: { list: async () => world.tasks ?? [] },
    githubIssueClient: {
      readIssue: async () => ({
        number: 20, title: 'Delivered work', body: '', state: world.issue?.state ?? 'closed', url: 'https://github.com/acme/app/issues/20',
        labels: world.issue?.labels ?? ['CopilotLocal'], isPullRequest: false,
      }),
    },
    releaseViewStore: { read: async () => records },
    githubAppTokenIssuer: { issueForRepositoryRead: async () => 'read-token', issueForActions: async () => 'actions-token' },
    factoryBoardReader: {
      issuePullRequests: async () => world.pull === null ? [] : [77],
      readPullRequest: async () => {
        if (world.unreadable) throw new Error('GitHub cannot be reached');
        return pull();
      },
      readDeployNeed: async () => world.deployNeed ?? 'not_needed',
      readBlockedBy: async () => world.blockedBy ?? [],
      readPullFiles: async () => ['apps/ios/Chat.swift'],
      readIssue: async () => ({
        number: 20, url: 'https://github.com/acme/app/issues/20', state: world.issue?.state ?? 'closed',
        stateReason: world.issue?.stateReason ?? 'completed', closedAt: world.issue?.closedAt ?? at(0),
      }),
    },
    testVerdictStore: {
      current: async () => new Map(world.saved
        ? [[20, { verdict: world.saved, rounds: 1, completedAt: now - minutes(2), revision: 'r'.repeat(32) }]] : []),
    },
    systemHealthDiagnostics: diagnostics,
  } as unknown as FastifyInstance;
}

/** The overview and the board it is built from, asking GitHub Actions the way the service does: build, look up what it names, build again. */
async function readOverview(records: ReleaseViewRecords, mergedAt: number, answer: Scenario['actions'], world: World = {}) {
  const state = world.issue?.state ?? 'closed';
  const closedAt = state === 'closed' ? new Date(mergedAt).toISOString() : null;
  const tasks = world.tasks ?? [];
  const blockedBy = world.blockedBy ?? [];
  const card: FactoryBoardIssue = {
    number: 20, url: 'https://github.com/acme/app/issues/20', title: 'Delivered work', taskCode: null,
    labels: world.issue?.labels ?? ['CopilotLocal'], worker: null, state, updatedAt: closedAt ?? at(-minutes(30)), closedAt,
    blockedBy, blockedByCount: blockedBy.length, body: null,
  };
  const evidence = new Map<number, IssueEvidence>();
  // Only a pull request that closes the issue is its delivery evidence.
  if (world.names) evidence.set(20, { pull: null, readAt: now, failed: false });
  else if (world.pull !== null && (world.pull?.state ?? 'merged') === 'merged') {
    evidence.set(20, world.unreadable
      ? { pull: null, readAt: now, failed: true }
      : {
        pull: { number: 77, url: pullUrl, mergeSha: sha, mergedAt: new Date(mergedAt).toISOString(), baseBranch: world.base ?? 'main' },
        readAt: now, failed: false,
      });
  } else if (world.pull?.state === 'closed') {
    evidence.set(20, { pull: null, readAt: now, failed: false });
  }
  const openPull: FactoryBoardPullRequestSource[] = world.pull?.state === 'open'
    ? [{ number: 77, body: 'Closes #20', url: pullUrl, draft: world.pull.draft ?? false }] : [];
  const board = createFactoryBoard('1', 'acme/app', { issues: [card], pullRequests: openPull }, tasks,
    openPull.length ? [{ number: 77, checks: world.pull!.checks, taskId: tasks[0]?.id ?? null }] : [], now);
  const build = (actions: Map<string, GitHubActionsDeploymentRun | null>, deployNeeds: Map<string, DeployNeed>) => buildFactoryOverview({
    board, milestones: new Map(), tasks: new Map(tasks.map((record) => [record.id, record])), evidence, actions, deployNeeds,
    defaultBranch: 'main', records, now, reason: 'request', reconciledAt: null,
  });
  const actions = new Map<string, GitHubActionsDeploymentRun | null>();
  let built = build(actions, new Map());
  if (built.actionsLookups.includes(sha)) {
    const client = createGitHubActionsRunClient({ issueForActions: async () => 'actions-token' } as never, actionsFetch(answer) as never);
    try {
      actions.set(sha, await client.latestDeployment('acme/app', 'main', undefined, sha));
      built = build(actions, new Map());
    } catch { /* an unreachable GitHub leaves the lookup unanswered, so the overview stays unconfirmed */ }
  }
  if (built.deployNeedLookups.some((lookup) => lookup.sha === sha)) {
    built = build(actions, new Map([[sha, world.deployNeed ?? 'not_needed']]));
  }
  return { overview: built.overview, board };
}

const overviewOf = async (...args: Parameters<typeof readOverview>): Promise<FactoryOverview> => (await readOverview(...args)).overview;
/** How many cards the board's Needs Dan column holds: the decision count every client shows when it opens Factory. */
const needsDanColumn = (board: Awaited<ReturnType<typeof readOverview>>['board']) =>
  board.columns.find((column) => column.id === 'needs_dan')!.cards.length;

const overviewItem = async (...args: Parameters<typeof overviewOf>): Promise<FactoryOverviewItem> => (await overviewOf(...args)).items[0]!;

describe('Chat, Voice and the Factory overview read the same delivery evidence', () => {
  beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(now); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it.each(scenarios)('$name', async (scenario) => {
    const mergedAt = now - minutes(scenario.mergedAgo);
    const records = scenario.records(mergedAt);
    const fetchStub = actionsFetch(scenario.actions);
    vi.stubGlobal('fetch', fetchStub);

    const status = await getWorkStatus(statusApp(records, mergedAt, undefined, { deployNeed: scenario.deployNeed }), { issueNumber: 20 });
    const lookupsForStatus = fetchStub.mock.calls.length;
    const item = await overviewItem(records, mergedAt, scenario.actions, { deployNeed: scenario.deployNeed });

    expect(status.deployments).toHaveLength(1);
    expect(status.deployments[0]!.status).toBe(scenario.rollout);
    expect(item.rollout?.status).toBe(scenario.rollout);
    expect(item.tone).toBe(scenario.tone);
    expect(lookupsForStatus).toBe(scenario.lookups);
    expect(status.verdict).toBe(scenario.verdict);
    expect(status.partial).toBe(scenario.rollout === 'unknown');
    // Green on the dashboard if and only if the tool calls it delivered. A deployment problem is told and kept, but is never a request for Dan.
    expect(item.tone === 'done').toBe(status.verdict === 'delivered');
    expect(item.tone).not.toBe('needs_dan');
    expect(item.action).toBeNull();

    const english = workStatusReadout(status, {}, 'en') as string;
    const danish = workStatusReadout(status, {}, 'da') as string;
    expect(english).toContain(scenario.en);
    expect(danish).toContain(scenario.da);
    if (status.verdict === 'delivered') {
      expect(english).toContain('Status for Jarvis: delivered.');
      expect(danish).toContain('Status for Jarvis: leveret.');
    } else if (status.partial) {
      expect(english).toContain('Here is what I could read for Jarvis.');
      expect(english).not.toContain('Status for Jarvis');
      expect(danish).toContain('Det her kunne jeg læse for Jarvis.');
    }
  });

  it('never calls a merge "not needed" when GitHub gave no merge time and no release anchors it', async () => {
    const fetchStub = actionsFetch('none');
    vi.stubGlobal('fetch', fetchStub);
    const status = await getWorkStatus(statusApp(empty, null), { issueNumber: 20 });
    expect(status.deployments[0]).toMatchObject({ sha, status: 'unknown' });
    expect(status).toMatchObject({ partial: true, verdict: 'unconfirmed' });
    expect(fetchStub).not.toHaveBeenCalled();
    expect(workStatusReadout(status, {}, 'en')).toContain('Here is what I could read for Jarvis.');
  });

  describe('a merged change rolling out', () => {
    const mergedAt = now - minutes(4);
    const accepted = scenarios[0]!.records(mergedAt);
    const deploying = scenarios.find((scenario) => scenario.name === 'deploying right now')!.records(mergedAt);
    const readAll = async (records: ReleaseViewRecords, merged: number, health: SystemHealthDiagnostics) => ({
      status: await getWorkStatus(statusApp(records, merged, health), { issueNumber: 20 }),
      item: await overviewItem(records, merged, 'none'),
    });

    it('is grey while production deploys, then delivered once production accepts it, the same in Chat, Voice and the dashboard', async () => {
      vi.stubGlobal('fetch', actionsFetch('none'));
      const health = new SystemHealthDiagnostics(() => now);

      const rolling = await readAll(deploying, mergedAt, health);
      expect(rolling.status).toMatchObject({ verdict: 'waiting', partial: false });
      expect(rolling.item).toMatchObject({ tone: 'queued', rollout: { status: 'pending' } });
      // Waiting for a release is not trouble.
      expect(health.peekWork()?.status).toBe('ok');
      for (const [language, words] of [['en', 'Status for Jarvis: waiting.'], ['da', 'Status for Jarvis: venter.']] as const) {
        const told = workStatusReadout(rolling.status, {}, language) as string;
        expect(told).toContain(words);
        expect(told).not.toMatch(/needs attention|kræver opmærksomhed|delivered|leveret/u);
      }

      const live = await readAll(accepted, mergedAt, health);
      expect(live.status).toMatchObject({ verdict: 'delivered', partial: false });
      expect(live.item).toMatchObject({ tone: 'done', rollout: { status: 'verified' } });
      expect(health.peekWork()?.status).toBe('ok');
      expect(workStatusReadout(live.status, {}, 'en')).toContain('Status for Jarvis: delivered.');
      expect(workStatusReadout(live.status, {}, 'da')).toContain('Status for Jarvis: leveret.');
    });

    it('tells a failed deployment as it is, keeps it in health and never asks Dan for it', async () => {
      vi.stubGlobal('fetch', actionsFetch('none'));
      const health = new SystemHealthDiagnostics(() => now);
      const failed = await readAll(scenarios.find((scenario) => scenario.name === 'a failed production deployment')!.records(mergedAt), mergedAt, health);
      expect(failed.status).toMatchObject({ verdict: 'waiting', partial: false, deployments: [{ status: 'failed' }] });
      expect(failed.status.warnings).toContain('Deployment of the exact merge commit failed.');
      expect(failed.item).toMatchObject({
        tone: 'queued', action: null, headline: 'The deployment of the merged work failed', rollout: { status: 'failed' },
      });
      expect(health.peekWork()).toMatchObject({ status: 'degraded', detail: 'Latest work lookup needs attention.' });
      expect(workStatusReadout(failed.status, {}, 'en')).toContain('Status for Jarvis: waiting.');
      expect(workStatusReadout(failed.status, {}, 'en')).toContain('Deployment of the merged change: 1 failed.');
      expect(workStatusReadout(failed.status, {}, 'da')).toContain('Status for Jarvis: venter.');
      expect(workStatusReadout(failed.status, {}, 'da')).toContain('Udrulning af den mergede ændring: 1 fejlede.');
    });

    it('never calls evidence it could not read delivered, in progress or green', async () => {
      vi.stubGlobal('fetch', actionsFetch('none'));
      const health = new SystemHealthDiagnostics(() => now);
      const app = statusApp(accepted, mergedAt, health);
      (app as unknown as { releaseViewStore: { read: () => Promise<never> } }).releaseViewStore = {
        read: async () => { throw new Error('the release records are unreadable'); },
      };
      const status = await getWorkStatus(app, { issueNumber: 20 });
      expect(status).toMatchObject({ partial: true, verdict: 'unconfirmed' });
      expect(health.peekWork()?.status).toBe('unknown');
      const english = workStatusReadout(status, {}, 'en') as string;
      expect(english).toContain('Here is what I could read for Jarvis.');
      expect(english).not.toMatch(/Status for|delivered|in progress/u);
    });

    it('shows a deployment still running three hours after the merge as unconfirmed, not as progress', async () => {
      vi.stubGlobal('fetch', actionsFetch('none'));
      const health = new SystemHealthDiagnostics(() => now);
      const justUnder = now - rolloutStuckMs + minutes(1);
      const underBound = await readAll(scenarios.find((scenario) => scenario.name === 'deploying right now')!.records(justUnder), justUnder, health);
      expect(underBound.status).toMatchObject({ verdict: 'waiting', partial: false });
      expect(underBound.item).toMatchObject({ tone: 'queued', rollout: { status: 'pending' } });

      const stuckAt = now - rolloutStuckMs - minutes(1);
      const stuck = await readAll(scenarios.find((scenario) => scenario.name === 'deploying right now')!.records(stuckAt), stuckAt, health);
      expect(stuck.status.deployments[0]!.status).toBe('unknown');
      expect(stuck.status).toMatchObject({ verdict: 'unconfirmed', partial: true });
      expect(stuck.item).toMatchObject({ tone: 'queued', action: null, rollout: { status: 'unknown' } });
      expect(health.peekWork()?.status).toBe('unknown');
      expect(workStatusReadout(stuck.status, {}, 'en')).toContain('Here is what I could read for Jarvis.');
    });
  });

  // Red means Dan personally has to act: only an explicit decision with a concrete step. Everything else is told as it is.
  describe('red is only for a decision Dan has to make', () => {
    const mergedAt = now - minutes(5);
    const live = scenarios[0]!.records(mergedAt);
    const pullRecord = { number: 77, url: pullUrl };
    const failingPull = { state: 'open', checks: 'failed' } as const;
    interface Story {
      name: string;
      world: World;
      /** Minutes since the merge; 5 when omitted. */
      mergedAgo?: number;
      verdict: 'delivered' | 'completed' | 'in_progress' | 'waiting' | 'unconfirmed' | 'needs_attention' | 'ready_for_test';
      tone: FactoryOverviewItem['tone'];
      health: 'ok' | 'degraded' | 'unknown';
      en: string[];
      da: string[];
      headline?: string;
      records?: ReleaseViewRecords;
      column?: 'backlog' | 'in_progress';
      /** The board still lists a held-back test by its label, though the overview does not count it. */
      boardNeedsDan?: number;
    }
    const toneOf = {
      delivered: 'done', completed: 'done', in_progress: 'working', waiting: 'queued', unconfirmed: 'queued',
      needs_attention: 'needs_dan', ready_for_test: 'needs_dan',
    } as const;
    const stories: Story[] = [
      {
        name: 'the agent is retrying failing checks',
        world: { issue: { state: 'open' }, pull: failingPull, tasks: [task({ attemptCount: 2, pullRequest: { ...pullRecord, state: 'open' } })] },
        verdict: 'in_progress', tone: 'working', health: 'degraded', headline: 'Checks failing on PR #77',
        en: ['Status for Jarvis: in progress.', '1 running', 'Pull request #77: open, checks failed.'],
        da: ['Status for Jarvis: i gang.', '1 kører', 'Pull request #77: åben, checks fejlede.'],
      },
      {
        name: 'the agent used up its retries on failing checks',
        world: {
          issue: { state: 'open' }, pull: failingPull,
          tasks: [task({ state: 'NeedsAttention', attemptCount: 3, pullRequest: { ...pullRecord, state: 'open' } })],
        },
        verdict: 'waiting', tone: 'queued', health: 'degraded', headline: 'Checks keep failing after the agent retried',
        en: ['Status for Jarvis: waiting.', '1 needs attention', 'Pull request #77: open, checks failed.'],
        da: ['Status for Jarvis: venter.', '1 kræver opmærksomhed', 'Pull request #77: åben, checks fejlede.'],
      },
      {
        name: 'the task was cancelled',
        world: { issue: { state: 'open' }, pull: null, tasks: [task({ state: 'Cancelled', activity: 'Cancelled' })] },
        verdict: 'waiting', tone: 'queued', health: 'degraded', headline: 'The task was cancelled',
        en: ['Status for Jarvis: waiting.', '1 cancelled'],
        da: ['Status for Jarvis: venter.', '1 annulleret'],
      },
      {
        name: 'a verified merge whose issue is still open',
        world: { issue: { state: 'open' }, tasks: [task({ state: 'Done', activity: 'Done', pullRequest: { ...pullRecord, state: 'merged' } })] },
        verdict: 'delivered', tone: 'done', health: 'ok', headline: 'Merged and live — PR #77',
        en: ['Status for Jarvis: delivered.', 'Issue #20 is still open.', 'Deployment of the merged change: 1 verified.'],
        da: ['Status for Jarvis: leveret.', 'Issue #20 er stadig åben.', 'Udrulning af den mergede ændring: 1 bekræftet.'],
      },
      {
        name: 'an explicit decision on the issue',
        world: { issue: { state: 'open', labels: ['CopilotLocal', 'needs-decision'] }, pull: null, tasks: [task()] },
        verdict: 'needs_attention', tone: 'needs_dan', health: 'degraded', headline: 'Waiting for your decision',
        en: ['Status for Jarvis: needs your decision.'], da: ['Status for Jarvis: kræver din beslutning.'],
      },
      {
        name: 'an explicit decision on an issue that also has a live pull request',
        world: {
          issue: { state: 'open', labels: ['CopilotLocal', 'needs-decision'] }, pull: { state: 'open', checks: 'passed' },
          tasks: [task({ pullRequest: { ...pullRecord, state: 'open' } })],
        },
        verdict: 'needs_attention', tone: 'needs_dan', health: 'degraded', headline: 'Waiting for your decision',
        en: ['Status for Jarvis: needs your decision.', 'Pull request #77: open, checks passed.'],
        da: ['Status for Jarvis: kræver din beslutning.', 'Pull request #77: åben, checks bestået.'],
      },
      {
        name: 'an explicit decision on a cancelled task',
        world: { issue: { state: 'open', labels: ['needs-decision'] }, pull: null, tasks: [task({ state: 'Cancelled', activity: 'Cancelled' })] },
        verdict: 'needs_attention', tone: 'needs_dan', health: 'degraded', headline: 'Waiting for your decision',
        en: ['Status for Jarvis: needs your decision.', '1 cancelled'], da: ['Status for Jarvis: kræver din beslutning.', '1 annulleret'],
      },
      {
        name: 'an explicit decision on a change that is already delivered',
        world: {
          issue: { state: 'open', labels: ['CopilotLocal', 'needs-decision'] },
          tasks: [task({ state: 'Done', activity: 'Done', pullRequest: { ...pullRecord, state: 'merged' } })],
        },
        verdict: 'needs_attention', tone: 'needs_dan', health: 'degraded', headline: 'Waiting for your decision',
        en: ['Status for Jarvis: needs your decision.', 'Pull request #77: merged.', 'Deployment of the merged change: 1 verified.'],
        da: ['Status for Jarvis: kræver din beslutning.', 'Pull request #77: merget.', 'Udrulning af den mergede ændring: 1 bekræftet.'],
      },
      {
        name: 'work that waits for his test, with a legacy decision label and a task left running',
        world: {
          issue: { state: 'open', labels: ['CopilotLocal', 'awaiting-test', 'needs-decision'] }, pull: { state: 'open', checks: 'passed' },
          tasks: [task({ pullRequest: { ...pullRecord, state: 'open' } })],
        },
        verdict: 'ready_for_test', tone: 'needs_dan', health: 'ok', headline: 'Ready for your test',
        en: ['Status for Jarvis: ready for your test.', 'Pull request #77: open, checks passed.'],
        da: ['Status for Jarvis: klar til din test.', 'Pull request #77: åben, checks bestået.'],
      },
      {
        name: 'work that waits for his test after its task gave up and its pull request closed',
        world: {
          issue: { state: 'open', labels: ['awaiting-test'] }, pull: { state: 'closed', checks: 'failed' },
          tasks: [task({ state: 'NeedsAttention', latestSessionEndReason: 'crashed', pullRequest: { ...pullRecord, state: 'closed' } })],
        },
        verdict: 'ready_for_test', tone: 'needs_dan', health: 'ok', headline: 'Ready for your test',
        en: ['Status for Jarvis: ready for your test.'], da: ['Status for Jarvis: klar til din test.'],
      },
      {
        name: 'a delivered preview whose open pull request has failing checks',
        world: { issue: { state: 'open', labels: ['awaiting-test'] }, pull: failingPull, tasks: [task({ pullRequest: { ...pullRecord, state: 'open' } })] },
        verdict: 'ready_for_test', tone: 'needs_dan', health: 'degraded', headline: 'Ready for your test',
        en: ['Status for Jarvis: ready for your test.', 'Pull request #77: open, checks failed.'],
        da: ['Status for Jarvis: klar til din test.', 'Pull request #77: åben, checks fejlede.'],
      },
      {
        name: 'work labelled for his test that is deferred',
        world: { issue: { state: 'open', labels: ['awaiting-test', 'needs-decision', 'deferred'] }, pull: null },
        verdict: 'waiting', tone: 'queued', health: 'degraded', headline: 'Deferred', boardNeedsDan: 1,
        en: ['Status for Jarvis: waiting.', 'It is deferred.'],
        da: ['Status for Jarvis: venter.', 'Sagen er udskudt.'],
      },
      {
        name: 'a delivered change that failed his test',
        world: { issue: { state: 'open', labels: ['test-failed'] }, tasks: [task({ state: 'Done', activity: 'Done', pullRequest: { ...pullRecord, state: 'merged' } })] },
        verdict: 'waiting', tone: 'queued', health: 'degraded', headline: 'Failed your test',
        en: ['Status for Jarvis: waiting.', 'Your test of it failed.'],
        da: ['Status for Jarvis: venter.', 'Din test af den fejlede.'],
      },
      {
        name: 'delivery evidence that cannot be read',
        world: { unreadable: true },
        verdict: 'unconfirmed', tone: 'queued', health: 'unknown', headline: 'Closed — checking how it was delivered',
        en: ['Here is what I could read for Jarvis.', 'Some of it could not be read, so this may be incomplete.'],
        da: ['Det her kunne jeg læse for Jarvis.', 'Noget kunne ikke læses, så det kan være ufuldstændigt.'],
      },
      {
        name: 'a draft pull request that nobody is working on',
        world: { issue: { state: 'open', labels: ['enhancement'] }, pull: { state: 'open', checks: 'passed', draft: true } },
        verdict: 'waiting', tone: 'queued', health: 'degraded', headline: 'Draft pull request #77 — no active work', column: 'backlog',
        en: ['Status for Jarvis: waiting.', 'Pull request #77: a draft, checks passed.'],
        da: ['Status for Jarvis: venter.', 'Pull request #77: et udkast, checks bestået.'],
      },
      {
        name: 'a draft pull request left by a cancelled task',
        world: {
          issue: { state: 'open', labels: ['CopilotLocal'] }, pull: { state: 'open', checks: 'passed', draft: true },
          tasks: [task({ state: 'Cancelled', activity: 'Cancelled', pullRequest: { ...pullRecord, state: 'open' } })],
        },
        verdict: 'waiting', tone: 'queued', health: 'degraded', headline: 'Draft pull request #77 — no active work', column: 'backlog',
        en: ['Status for Jarvis: waiting.', '1 cancelled'], da: ['Status for Jarvis: venter.', '1 annulleret'],
      },
      {
        name: 'a blocked label and no agent working',
        world: { issue: { state: 'open', labels: ['CopilotLocal', 'blocked'] }, pull: null },
        verdict: 'waiting', tone: 'queued', health: 'degraded', headline: 'Labelled blocked', column: 'backlog',
        en: ['Status for Jarvis: waiting.', 'It is labelled blocked.'],
        da: ['Status for Jarvis: venter.', 'Sagen har mærkatet blocked.'],
      },
      {
        name: 'open blocked-by links on a claimed issue',
        world: { issue: { state: 'open' }, pull: null, blockedBy: [3] },
        verdict: 'waiting', tone: 'queued', health: 'degraded', headline: 'Blocked by #3', column: 'backlog',
        en: ['Status for Jarvis: waiting.', 'It is blocked by #3.'],
        da: ['Status for Jarvis: venter.', 'Arbejdet er blokeret af #3.'],
      },
      {
        name: 'a blocked label while an agent is actively working',
        world: { issue: { state: 'open', labels: ['CopilotLocal', 'blocked'] }, pull: null, tasks: [task()] },
        verdict: 'in_progress', tone: 'working', health: 'ok', headline: 'Writing code', column: 'in_progress',
        en: ['Status for Jarvis: in progress.', '1 running'],
        da: ['Status for Jarvis: i gang.', '1 kører'],
      },
      {
        name: 'a merge into a round branch on an open issue',
        world: {
          issue: { state: 'open' }, base: 'round/windows-1',
          tasks: [task({ state: 'Done', activity: 'Done', pullRequest: { ...pullRecord, state: 'merged' } })],
        },
        records: empty,
        verdict: 'waiting', tone: 'queued', health: 'degraded', headline: 'PR #77 merged into round/windows-1 — not in main yet',
        en: ['Status for Jarvis: waiting.', 'Pull request #77 merged into another branch, so it is not delivered.'],
        da: ['Status for Jarvis: venter.', 'Pull request #77 er merget til en anden branch, så den er ikke leveret.'],
      },
      {
        name: 'a merge into a round branch on an issue its worker still holds',
        world: { issue: { state: 'open' }, base: 'round/windows-1' },
        records: empty,
        verdict: 'waiting', tone: 'queued', health: 'ok', headline: 'Claimed — no active work', column: 'in_progress',
        en: ['Status for Jarvis: waiting.', 'Pull request #77 merged into another branch, so it is not delivered.'],
        da: ['Status for Jarvis: venter.', 'Pull request #77 er merget til en anden branch, så den er ikke leveret.'],
      },
      {
        name: 'an approved app change when only the server deployed',
        world: { issue: { state: 'open', labels: ['test-approved', 'area:iphone'] } },
        verdict: 'unconfirmed', tone: 'queued', health: 'unknown', headline: 'Approved — delivery not confirmed',
        en: ['Status for Jarvis: not confirmed.', 'Delivery of the app is not confirmed.'],
        da: ['Status for Jarvis: ikke bekræftet.', 'Levering af appen er ikke bekræftet.'],
      },
      {
        name: 'an approved app change whose merge needs no deployment',
        world: { issue: { state: 'open', labels: ['test-approved', 'area:windows'] }, deployNeed: 'not_needed' },
        records: empty, mergedAgo: 45,
        verdict: 'unconfirmed', tone: 'queued', health: 'unknown', headline: 'Approved — merged, issue still open',
        en: ['Status for Jarvis: not confirmed.', 'Delivery of the app is not confirmed.'],
        da: ['Status for Jarvis: ikke bekræftet.', 'Levering af appen er ikke bekræftet.'],
      },
      {
        name: 'a finished agent turn',
        world: { issue: { state: 'open' }, pull: null, tasks: [task({ activity: 'Finishing delivery' })] },
        verdict: 'waiting', tone: 'queued', health: 'ok', headline: 'Finishing delivery',
        en: ['Status for Jarvis: waiting.', '1 Factory task: 1 not executing.'],
        da: ['Status for Jarvis: venter.', '1 Factory-opgave: 1 kører ikke.'],
      },
      {
        name: 'a claim with nothing else',
        world: { issue: { state: 'open' }, pull: null },
        verdict: 'waiting', tone: 'queued', health: 'ok', headline: 'Claimed — no active work',
        en: ['Status for Jarvis: waiting.', 'It is claimed, but no agent is working on it.'],
        da: ['Status for Jarvis: venter.', 'Sagen er taget, men ingen agent arbejder på den.'],
      },
      {
        name: 'an approved app change closed as completed, delivered by `Refs`, its label removed',
        world: { issue: { labels: ['bug', 'area:iphone'] }, saved: 'approved', names: 'refs' },
        verdict: 'completed', tone: 'done', health: 'ok', headline: 'Closed without a merged pull request',
        en: ['Status for Jarvis: done.', 'You approved the test.', 'Pull request #77: merged.', 'The app release is not independently confirmed.'],
        da: ['Status for Jarvis: færdig.', 'Du har godkendt testen.', 'Udgivelsen af appen er ikke bekræftet særskilt.'],
      },
      {
        name: 'an approved server change closed as completed, delivered by `Refs`',
        world: { issue: { labels: ['area:backend'] }, saved: 'approved', names: 'refs' },
        verdict: 'delivered', tone: 'done', health: 'ok', headline: 'Closed without a merged pull request',
        en: ['Status for Jarvis: delivered.', 'You approved the test.'],
        da: ['Status for Jarvis: leveret.', 'Du har godkendt testen.'],
      },
      {
        name: 'a merge into a round branch on a closed issue',
        world: { base: 'round/windows-1' },
        records: empty,
        verdict: 'unconfirmed', tone: 'queued', health: 'unknown', headline: 'PR #77 merged into round/windows-1 — not in main yet',
        en: ['Pull request #77 merged into another branch, so it is not delivered.'],
        da: ['Pull request #77 er merget til en anden branch, så den er ikke leveret.'],
      },
    ];

    it.each(stories)('$name', async (story) => {
      vi.stubGlobal('fetch', actionsFetch('none'));
      const health = new SystemHealthDiagnostics(() => now);
      const merged = now - minutes(story.mergedAgo ?? 5);
      const status = await getWorkStatus(statusApp(story.records ?? live, merged, health, story.world), { issueNumber: 20 });
      const { overview, board } = await readOverview(story.records ?? live, merged, 'none', story.world);
      const item = overview.items[0]!;

      if (story.column) expect(board.columns.find((column) => column.cards.length > 0)!.id).toBe(story.column);
      expect(status.verdict).toBe(story.verdict);
      expect(item.tone).toBe(story.tone);
      expect(toneOf[status.verdict]).toBe(item.tone);
      expect(item.headline).toBe(story.headline);
      expect(health.peekWork()?.status).toBe(story.health);
      // Only a decision or a test carries a concrete step for Dan; every other state carries no ask.
      expect(item.tone === 'needs_dan').toBe(status.verdict === 'needs_attention' || status.verdict === 'ready_for_test');
      expect(item.awaitingTest === true).toBe(status.verdict === 'ready_for_test');
      expect(item.action !== null).toBe(item.tone === 'needs_dan');
      expect(overview.counts.needsDan).toBe(story.tone === 'needs_dan' ? 1 : 0);
      // Opening Factory shows the same decision count: the board's Needs Dan column, the overview and the tool's verdict agree.
      expect(needsDanColumn(board)).toBe(story.boardNeedsDan ?? overview.counts.needsDan);
      // A test is not a decision, so no step is ever marked as waiting for one.
      expect(item.steps.some((step) => step.state === 'needs_dan')).toBe(story.verdict === 'needs_attention');

      const english = workStatusReadout(status, {}, 'en') as string;
      const danish = workStatusReadout(status, {}, 'da') as string;
      for (const words of story.en) expect(english).toContain(words);
      for (const words of story.da) expect(danish).toContain(words);
      if (status.verdict === 'ready_for_test') {
        expect(english).not.toContain('running');
        expect(danish).not.toContain('kører');
        // An old stopped session on the card would read as failed work on clients that count it.
        expect(board.columns.flatMap((column) => column.cards)[0]!.task?.latestSessionEndReason ?? null).toBeNull();
      }
      if (status.verdict !== 'needs_attention') {
        expect(english).not.toContain('needs your decision');
        expect(danish).not.toContain('kræver din beslutning');
      }
      if (story.name.startsWith('a verified merge')) expect(overview.drift).toHaveLength(1);
    });

    const app = { labels: ['area:iphone'] };
    const server = { labels: ['area:backend'] };
    const failed = scenarios.find((scenario) => scenario.name === 'a failed production deployment')!.records(mergedAt);
    it.each([
      ['closed as not planned', { issue: { ...app, stateReason: 'not_planned' }, saved: 'approved', names: 'refs' }, 'unconfirmed'],
      ['closed without his approval', { issue: server, names: 'refs' }, 'unconfirmed'],
      ['sent back by him', { issue: server, saved: 'failed', names: 'refs' }, 'unconfirmed'],
      ['delivered only by an unrelated pull request', { issue: server, saved: 'approved', names: 'nothing' }, 'completed'],
      ['with no pull request at all', { issue: app, saved: 'approved', pull: null }, 'completed'],
      ['with its label still on', { issue: { labels: ['test-approved', 'area:iphone'] } }, 'completed'],
    ] as const)('reads a closed issue %s honestly', async (_, world, verdict) => {
      vi.stubGlobal('fetch', actionsFetch('none'));
      const status = await getWorkStatus(statusApp(live, mergedAt, undefined, world as unknown as World), { issueNumber: 20 });
      expect(status.verdict).toBe(verdict);
    });

    it.each([
      ['title only', null, 'merged', 'completed'],
      ['title only, still open', null, 'open', 'completed'],
      ['linked to the issue', 20, 'merged', 'delivered'],
    ] as const)('judges an approval by a task pull request only when the task is %s', async (_, issueNumber, state, verdict) => {
      vi.stubGlobal('fetch', actionsFetch('none'));
      const world: World = {
        issue: { labels: ['area:backend'] }, saved: 'approved', names: 'nothing', pull: { state, checks: 'passed' },
        tasks: [task({ id: '9', issueNumber, state: 'Done', activity: 'Done', pullRequest: { number: 77, url: pullUrl, state } })],
      };
      const status = await getWorkStatus(statusApp(live, mergedAt, undefined, world), { issueNumber: 20 });
      // The task and its pull request are still listed.
      expect(status).toMatchObject({ verdict, tasks: [{ id: '9' }], pullRequests: [{ number: 77 }] });
    });

    it.each([['ready', false, 'ok'], ['draft', true, 'degraded']] as const)(
      'keeps an approval waiting on a %s pull request that only references its open issue', async (_, draft, health) => {
        vi.stubGlobal('fetch', actionsFetch('none'));
        const diagnostics = new SystemHealthDiagnostics(() => now);
        const world: World = {
          issue: { state: 'open', labels: ['area:backend'] }, saved: 'approved', names: 'refs',
          pull: { state: 'open', checks: 'passed', draft }, tasks: [task({ state: 'Done', activity: 'Done' })],
        };
        const status = await getWorkStatus(statusApp(live, mergedAt, diagnostics, world), { issueNumber: 20 });
        expect(status).toMatchObject({ verdict: 'waiting', pullRequests: [{ number: 77 }] });
        expect(diagnostics.peekWork()?.status).toBe(health);
      });

    it('does not call a closed approval done over a failed deployment, and keeps later follow-ups out of it', async () => {
      vi.stubGlobal('fetch', actionsFetch('none'));
      const closed = (closedAt: string, openedAt?: number): World => ({
        issue: { ...server, closedAt }, saved: 'approved', names: 'refs',
        ...(openedAt === undefined ? {} : { openedAt: new Date(openedAt).toISOString() }),
      });
      const read = async (world: World) => (await getWorkStatus(statusApp(failed, mergedAt, undefined, world), { issueNumber: 20 }));
      expect((await read(closed(at(0)))).verdict).toBe('waiting');
      const beforeMerge = new Date(mergedAt - minutes(1)).toISOString();
      // Open at the closure and merged afterwards: still what the closure was about.
      expect((await read(closed(beforeMerge))).verdict).toBe('waiting');
      // Opened after the closure, so a follow-up.
      expect(await read(closed(beforeMerge, mergedAt - minutes(0.5))))
        .toMatchObject({ verdict: 'completed', pullRequests: [], deployments: [] });
    });
  });
});

describe('Chat, Voice and the Factory overview agree on a test through a GitHub outage', () => {
  let clock = now;
  beforeEach(() => { clock = now; vi.spyOn(Date, 'now').mockImplementation(() => clock); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  /** One GitHub and one app, read by both the real Factory service and the real get_work_status. */
  function sharedWorld(status: 'in_progress' | 'completed', conclusion: string | null, mergedAt = now - minutes(40)) {
    const github = { actions: { status, conclusion } as { status: string; conclusion: string | null }, down: false, boardDown: false };
    vi.stubGlobal('fetch', vi.fn(async () => github.down ? new Response('unavailable', { status: 503 })
      : new Response(JSON.stringify({ total_count: 1, workflow_runs: [{ ...actionsRun('success'), ...github.actions }] }),
        { status: 200, headers: { 'content-type': 'application/json' } })));
    const world: World = { issue: { state: 'open', labels: ['awaiting-test'] } };
    const app = statusApp(empty, mergedAt, undefined, world);
    Object.assign(app, { factoryDeliveryEvidence: new DeliveryEvidence() });
    const reader = app.factoryBoardReader;
    const whileUp = <A extends unknown[], R>(read: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      if (github.down) throw new Error('GitHub cannot be reached');
      return read(...args);
    };
    reader.issuePullRequests = whileUp(reader.issuePullRequests!);
    reader.readPullRequest = whileUp(reader.readPullRequest!);
    reader.read = async () => {
      if (github.boardDown) throw new Error('GitHub cannot be reached');
      const state = world.issue?.state ?? 'closed';
      return {
        issues: [{
          number: 20, url: 'https://github.com/acme/app/issues/20', title: 'Delivered work', taskCode: null,
          labels: world.issue?.labels ?? ['CopilotLocal'], worker: null, state, updatedAt: at(-minutes(30)),
          closedAt: state === 'closed' ? at(-minutes(30)) : null, blockedBy: [], blockedByCount: 0, body: null,
        }],
        pullRequests: world.pull?.state === 'open' ? [{ number: 77, body: 'Closes #20', url: pullUrl, draft: false }] : [],
      };
    };
    const service = createFactoryOverviewService({
      now: () => clock, projects: app.projectStore!, tasks: app.taskStore!, releases: app.releaseViewStore!, reader,
      tokens: app.githubAppTokenIssuer!, deployments: createGitHubActionsRunClient(app.githubAppTokenIssuer!),
      announce: () => undefined, confirmed: app.factoryDeliveryEvidence,
    });
    const project = { id: '1', name: 'Jarvis', repo: 'acme/app', active: true, default_branch: 'main' } as Project;
    return {
      github,
      world,
      reader,
      chat: () => getWorkStatus(app, { issueNumber: 20 }),
      overview: () => service.get(project),
      factory: async () => (await service.get(project)).items[0]!,
    };
  }

  it.each([
    ['failed', 'completed', 'failure', 'Factory'],
    ['failed', 'completed', 'failure', 'Chat'],
    ['pending', 'in_progress', null, 'Factory'],
    ['pending', 'in_progress', null, 'Chat'],
  ] as const)('keeps a %s deployment (%s/%s) after its cache expires, first read by %s', async (rollout, status, conclusion, first) => {
    const { github, chat, factory } = sharedWorld(status, conclusion);
    if (first === 'Factory') expect(await factory()).not.toHaveProperty('awaitingTest');
    else expect((await chat()).verdict).not.toBe('ready_for_test');

    clock += minutes(11);
    github.down = true;
    // The reader that never saw GitHub answer goes first.
    const readers = first === 'Factory' ? ['Chat', 'Factory'] : ['Factory', 'Chat'];
    for (const reader of readers) {
      if (reader === 'Chat') {
        const answer = await chat();
        expect(answer).toMatchObject({ partial: true, deployments: [{ status: rollout }] });
        expect(answer.verdict).not.toBe('ready_for_test');
      } else {
        const item = await factory();
        expect(item).toMatchObject({ rollout: { status: rollout }, stale: true });
        expect(item).not.toHaveProperty('awaitingTest');
      }
    }

    github.down = false;
    github.actions = { status: 'completed', conclusion: 'success' };
    clock += minutes(2);
    expect(await chat()).toMatchObject({ verdict: 'ready_for_test', partial: false, deployments: [{ status: 'verified' }] });
    expect(await factory()).toMatchObject({ awaitingTest: true, rollout: { status: 'verified' }, stale: false });
  });

  it.each([
    ['no merge', null],
    ['an open pull request', { state: 'open', checks: 'passed' }],
  ] as const)('drops a cached answer of %s once Chat has confirmed a merge whose deployment failed', async (_, seen) => {
    const { github, world, chat, factory, overview } = sharedWorld('completed', 'failure');
    world.pull = seen;
    const offered = await overview();
    expect(offered).toMatchObject({ counts: { needsDan: 1, awaitingTest: 1 } });
    expect(await overview()).toBe(offered);

    delete world.pull;
    expect((await chat()).verdict).not.toBe('ready_for_test');
    const told = {
      counts: { needsDan: 0, awaitingTest: 0 },
      items: [{ rollout: { status: 'failed' }, action: null }],
    };
    // The snapshot is still served as is by age, but not against what Chat has confirmed.
    expect(await overview()).toMatchObject(told);

    // Neither the board nor the pull request can be read, within the 15 minutes a "no merge" answer is otherwise kept.
    clock += minutes(11);
    github.down = true;
    github.boardDown = true;
    const unread = await overview();
    expect(unread).toMatchObject({ ...told, stale: true, items: [{ ...told.items[0], stale: true }] });
    expect(unread.items[0]).not.toHaveProperty('awaitingTest');

    github.boardDown = false;
    const item = await factory();
    expect(item).toMatchObject({ rollout: { status: 'failed' }, stale: true });
    expect(item).not.toHaveProperty('awaitingTest');

    github.down = false;
    github.actions = { status: 'completed', conclusion: 'success' };
    clock += minutes(2);
    expect(await factory()).toMatchObject({ awaitingTest: true, rollout: { status: 'verified' }, stale: false });
    expect(await chat()).toMatchObject({ verdict: 'ready_for_test', partial: false });
  });

  it('judges a merge made after the stored snapshot by the current time', async () => {
    const { github, world, chat, overview, factory } = sharedWorld('completed', 'failure', now + minutes(1));
    world.pull = null;
    expect(await factory()).toMatchObject({ awaitingTest: true });

    clock += minutes(41);
    delete world.pull;
    github.boardDown = true;
    expect((await chat()).verdict).not.toBe('ready_for_test');
    const failed = await factory();
    expect(failed).toMatchObject({ rollout: { status: 'failed' }, stale: true });
    expect(failed).not.toHaveProperty('awaitingTest');

    github.actions = { status: 'completed', conclusion: 'success' };
    expect((await chat()).verdict).toBe('ready_for_test');
    expect(await overview()).toMatchObject({
      generatedAt: at(0), stale: true, items: [{ awaitingTest: true, rollout: { status: 'verified' }, stale: true }],
    });
  });

  it('keeps a success confirmed after the stored snapshot once it has expired', async () => {
    const { github, chat, factory } = sharedWorld('completed', 'failure');
    expect(await factory()).toMatchObject({ rollout: { status: 'failed' } });

    github.actions = { status: 'completed', conclusion: 'success' };
    clock += minutes(2);
    expect((await chat()).verdict).toBe('ready_for_test');

    clock += minutes(11);
    github.boardDown = true;
    expect(await factory()).toMatchObject({ awaitingTest: true, rollout: { status: 'verified' }, stale: true });
  });

  it('keeps a recalled merge unconfirmed while the latest reading of the issue missed a newer one', async () => {
    const { github, world, reader, chat, factory } = sharedWorld('completed', 'success');
    world.issue = { state: 'closed' };
    let linked: number[] = [];
    let readable = false;
    const readPull = reader.readPullRequest!;
    reader.issuePullRequests = async () => linked;
    reader.readPullRequest = async (repository, token, number) => {
      const first = await readPull(repository, token, 77);
      if (number === 77) return first;
      if (!readable) throw new Error('503');
      return { ...first, number, mergeSha: later, mergedAt: at(-minutes(5)) };
    };
    expect(await factory()).toMatchObject({ headline: 'Closed without a merged pull request' });

    linked = [78, 77];
    expect((await chat()).verdict).toBe('unconfirmed');
    const unconfirmed = { headline: 'Closed — checking how it was delivered', rollout: null };
    expect(await factory()).toMatchObject(unconfirmed);
    clock += minutes(2);
    github.boardDown = true;
    expect(await factory()).toMatchObject({ ...unconfirmed, stale: true });

    readable = true;
    expect(await chat()).toMatchObject({ verdict: 'waiting', partial: false });
    expect(await factory()).toMatchObject({ headline: 'Merged — deploying to production', rollout: { status: 'pending' }, stale: true });
  });

  it.each([
    ['an issue with no task', 'Factory', false],
    ['an issue with no task', 'Chat', false],
    ['a task linked to the older merge', 'Factory', true],
    ['a task linked to the older merge', 'Chat', true],
  ] as const)('withdraws a verified delivery of %s until a newer pull request is read, first by %s', async (_, first, tasked) => {
    const { github, world, reader, chat, factory } = sharedWorld('completed', 'success');
    world.issue = { state: 'closed' };
    if (tasked) world.tasks = [task({ state: 'Done', activity: 'Done', pullRequest: { number: 77, url: pullUrl, state: 'merged' } })];
    let linked = [77];
    let readable = false;
    const readPull = reader.readPullRequest!;
    reader.issuePullRequests = async () => linked;
    reader.readPullRequest = async (repository, token, number) => {
      const first = await readPull(repository, token, 77);
      if (number === 77) return first;
      if (!readable) throw new Error('503');
      return { ...first, number, mergeSha: later, mergedAt: at(-minutes(5)) };
    };
    expect(await factory()).toMatchObject({ headline: 'Merged and live — PR #77', rollout: { status: 'verified' } });

    linked = [78, 77];
    expect((await chat()).verdict).toBe('unconfirmed');
    const unconfirmed = { headline: 'Closed — checking how it was delivered', rollout: null };
    expect(await factory()).toMatchObject(unconfirmed);
    clock += minutes(16);
    github.boardDown = true;
    expect(await factory()).toMatchObject({ ...unconfirmed, stale: true });

    // Chat is not asked again. A rebuild that still cannot read #78 must not restore the older delivery.
    github.boardDown = false;
    expect(await factory()).toMatchObject({ ...unconfirmed, stale: true });
    clock += minutes(2);
    expect(await factory()).toMatchObject({ ...unconfirmed, stale: true });

    readable = true;
    const deploying = { headline: 'Merged — deploying to production', rollout: { status: 'pending' } };
    if (first === 'Factory') {
      clock += minutes(2);
      expect(await factory()).toMatchObject({ ...deploying, stale: false });
      expect(await chat()).toMatchObject({ verdict: 'waiting', partial: false });
    } else {
      expect(await chat()).toMatchObject({ verdict: 'waiting', partial: false });
      expect(await factory()).toMatchObject(deploying);
    }
    // A later rebuild, after Chat read cleanly, must not return to the older merge.
    clock += minutes(2);
    expect(await factory()).toMatchObject({ ...deploying, stale: false });
  });

  it.each([
    ['on a cold start, without Chat', [78, 77]],
    ['beyond five linked pull requests', [90, 89, 88, 87, 86, 78, 77]],
  ] as const)('keeps the newer merge of a closed issue with an older task merge %s', async (_, linked) => {
    const { world, reader, factory } = sharedWorld('completed', 'success');
    world.issue = { state: 'closed' };
    world.tasks = [task({ state: 'Done', activity: 'Done', pullRequest: { number: 77, url: pullUrl, state: 'merged' } })];
    const readPull = reader.readPullRequest!;
    reader.issuePullRequests = async () => [...linked];
    reader.readPullRequest = async (repository, token, number) => {
      const first = await readPull(repository, token, 77);
      if (number === 77) return first;
      return number === 78 ? { ...first, number, mergeSha: later, mergedAt: at(-minutes(5)) }
        : { ...first, number, state: 'open', mergeSha: null };
    };
    const deploying = { headline: 'Merged — deploying to production', rollout: { status: 'pending' }, stale: false };
    expect(await factory()).toMatchObject(deploying);

    clock += minutes(2);
    expect(await factory()).toMatchObject(deploying);
  });

  it('restores a delivery in a kept snapshot once Chat reads the newer pull request and finds it unmerged', async () => {
    const { world, reader, chat, factory } = sharedWorld('completed', 'success');
    world.issue = { state: 'closed' };
    let readable = false;
    const readPull = reader.readPullRequest!;
    reader.issuePullRequests = async () => [78, 77];
    reader.readPullRequest = async (repository, token, number) => {
      const first = await readPull(repository, token, 77);
      if (number === 77) return first;
      if (!readable) throw new Error('503');
      return { ...first, number, state: 'open', mergeSha: null };
    };
    expect(await factory()).toMatchObject({ headline: 'Closed — checking how it was delivered' });

    readable = true;
    await chat();
    expect(await factory()).toMatchObject({ headline: 'Merged and live — PR #77', stale: false });
  });

  it('still offers the test while neither reader has ever seen a merge', async () => {
    const { github, chat, factory } = sharedWorld('completed', 'failure');
    github.down = true;
    expect((await chat()).verdict).toBe('ready_for_test');
    expect(await factory()).toMatchObject({ awaitingTest: true });
  });
});
