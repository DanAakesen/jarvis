import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FactoryOverviewItem } from '@jarvis/contracts';
import { SystemHealthDiagnostics } from '../core/system-health.js';
import { createGitHubActionsRunClient, type GitHubActionsDeploymentRun } from '../github/actions-runs.js';
import { createFactoryBoard, type FactoryBoardIssue, type WorkPullRequest } from './board.js';
import { buildFactoryOverview, type IssueEvidence } from './overview.js';
import type { ReleaseViewRecords } from './release-view.js';
import { rolloutStuckMs } from './rollout.js';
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
  rollout: 'verified' | 'not_required' | 'pending' | 'failed' | 'unknown';
  tone: FactoryOverviewItem['tone'];
  lookups: 0 | 1;
  verdict: 'delivered' | 'in_progress' | 'needs_attention';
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
    name: 'a merge that triggered no deployment', mergedAgo: 45, actions: 'none', rollout: 'not_required', tone: 'done', lookups: 1,
    verdict: 'delivered', records: () => empty,
    en: 'Deployment of the merged change: 1 not needed.', da: 'Udrulning af den mergede ændring: 1 ikke nødvendig.',
  },
  {
    name: 'a green deploy run whose production record was lost and GitHub confirms', mergedAgo: 45, actions: 'success', rollout: 'verified',
    tone: 'done', lookups: 1, verdict: 'delivered',
    records: (mergedAt) => ({ ...empty, workflowRuns: [run('completed', 'success', mergedAt)] }),
    en: 'Deployment of the merged change: 1 verified.', da: 'Udrulning af den mergede ændring: 1 bekræftet.',
  },
  {
    name: 'merged minutes ago with no deployment started yet', mergedAgo: 10, actions: 'none', rollout: 'pending', tone: 'working', lookups: 0,
    verdict: 'in_progress', records: () => empty,
    en: 'Deployment of the merged change: 1 pending.', da: 'Udrulning af den mergede ændring: 1 afventer.',
  },
  {
    name: 'deploying right now', mergedAgo: 4, actions: 'none', rollout: 'pending', tone: 'working', lookups: 0, verdict: 'in_progress',
    records: (mergedAt) => ({ ...empty, workflowRuns: [run('in_progress', null, mergedAt)] }),
    en: 'Deployment of the merged change: 1 pending.', da: 'Udrulning af den mergede ændring: 1 afventer.',
  },
  {
    name: 'a failed production deployment', mergedAgo: 8, actions: 'none', rollout: 'failed', tone: 'needs_dan', lookups: 0, verdict: 'needs_attention',
    records: (mergedAt) => ({
      ...empty,
      releases: [{ id: 'r1', version: '1', sha, status: 'failed', createdAt: new Date(mergedAt).toISOString(), releasedAt: null }],
      workflowRuns: [run('completed', 'failure', mergedAt)],
    }),
    en: 'Deployment of the merged change: 1 failed.', da: 'Udrulning af den mergede ændring: 1 fejlede.',
  },
  {
    name: 'GitHub Actions cannot be reached', mergedAgo: 45, actions: 'down', rollout: 'unknown', tone: 'working', lookups: 1,
    verdict: 'needs_attention', records: () => empty,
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

function statusApp(records: ReleaseViewRecords, mergedAt: number | null,
  diagnostics: Pick<SystemHealthDiagnostics, 'recordWork'> = { recordWork: () => undefined }) {
  const pull: WorkPullRequest = {
    number: 77, url: pullUrl, state: 'merged', draft: false, checks: 'passed', mergeSha: sha, linkedIssues: [20],
    ...(mergedAt === null ? {} : { mergedAt: new Date(mergedAt).toISOString() }),
  };
  return {
    projectStore: { list: async () => [{ id: '1', name: 'Jarvis', repo: 'acme/app', active: true, default_branch: 'main' }] },
    taskStore: { list: async () => [] },
    githubIssueClient: {
      readIssue: async () => ({
        number: 20, title: 'Delivered work', body: '', state: 'closed', url: 'https://github.com/acme/app/issues/20',
        labels: ['CopilotLocal'], isPullRequest: false,
      }),
    },
    releaseViewStore: { read: async () => records },
    githubAppTokenIssuer: { issueForRepositoryRead: async () => 'read-token', issueForActions: async () => 'actions-token' },
    factoryBoardReader: { issuePullRequests: async () => [77], readPullRequest: async () => pull },
    systemHealthDiagnostics: diagnostics,
  } as unknown as FastifyInstance;
}

/** The overview of the same evidence, asking GitHub Actions the way the service does: build, look up what it names, build again. */
async function overviewItem(records: ReleaseViewRecords, mergedAt: number, answer: Scenario['actions']): Promise<FactoryOverviewItem> {
  const closedAt = new Date(mergedAt).toISOString();
  const closed: FactoryBoardIssue = {
    number: 20, url: 'https://github.com/acme/app/issues/20', title: 'Delivered work', taskCode: null, labels: ['CopilotLocal'],
    worker: null, state: 'closed', updatedAt: closedAt, closedAt, blockedBy: [], blockedByCount: 0, body: null,
  };
  const evidence = new Map<number, IssueEvidence>([[20, {
    pull: { number: 77, url: pullUrl, mergeSha: sha, mergedAt: closedAt }, readAt: now, failed: false,
  }]]);
  const board = createFactoryBoard('1', 'acme/app', { issues: [closed], pullRequests: [] }, [], [], now);
  const build = (actions: Map<string, GitHubActionsDeploymentRun | null>) => buildFactoryOverview({
    board, milestones: new Map(), tasks: new Map(), evidence, actions, records, now, reason: 'request', reconciledAt: null,
  });
  let built = build(new Map());
  if (built.actionsLookups.includes(sha)) {
    const client = createGitHubActionsRunClient({ issueForActions: async () => 'actions-token' } as never, actionsFetch(answer) as never);
    try {
      built = build(new Map([[sha, await client.latestDeployment('acme/app', 'main', undefined, sha)]]));
    } catch { /* an unreachable GitHub leaves the lookup unanswered, so the overview stays unconfirmed */ }
  }
  return built.overview.items[0]!;
}

describe('Chat, Voice and the Factory overview read the same delivery evidence', () => {
  beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(now); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it.each(scenarios)('$name', async (scenario) => {
    const mergedAt = now - minutes(scenario.mergedAgo);
    const records = scenario.records(mergedAt);
    const fetchStub = actionsFetch(scenario.actions);
    vi.stubGlobal('fetch', fetchStub);

    const status = await getWorkStatus(statusApp(records, mergedAt), { issueNumber: 20 });
    const lookupsForStatus = fetchStub.mock.calls.length;
    const item = await overviewItem(records, mergedAt, scenario.actions);

    expect(status.deployments).toHaveLength(1);
    expect(status.deployments[0]!.status).toBe(scenario.rollout);
    expect(item.rollout?.status).toBe(scenario.rollout);
    expect(item.tone).toBe(scenario.tone);
    expect(lookupsForStatus).toBe(scenario.lookups);
    expect(status.verdict).toBe(scenario.verdict);
    expect(status.partial).toBe(scenario.rollout === 'unknown');
    // Green on the dashboard if and only if the tool calls it delivered; red if and only if the deployment failed.
    expect(item.tone === 'done').toBe(status.verdict === 'delivered');
    expect(item.tone === 'needs_dan').toBe(status.deployments[0]!.status === 'failed');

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
    expect(status).toMatchObject({ partial: true, verdict: 'needs_attention' });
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

    it('is working while production deploys, then delivered once production accepts it, the same in Chat, Voice and the dashboard', async () => {
      vi.stubGlobal('fetch', actionsFetch('none'));
      const health = new SystemHealthDiagnostics(() => now);

      const rolling = await readAll(deploying, mergedAt, health);
      expect(rolling.status).toMatchObject({ verdict: 'in_progress', partial: false });
      expect(rolling.item).toMatchObject({ tone: 'working', rollout: { status: 'pending' } });
      expect(health.peekWork()?.status).toBe('ok');
      for (const [language, words] of [['en', 'Status for Jarvis: in progress.'], ['da', 'Status for Jarvis: i gang.']] as const) {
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

    it('keeps a genuine failure red and never lets a rollout hide it', async () => {
      vi.stubGlobal('fetch', actionsFetch('none'));
      const health = new SystemHealthDiagnostics(() => now);
      const failed = await readAll(scenarios.find((scenario) => scenario.name === 'a failed production deployment')!.records(mergedAt), mergedAt, health);
      expect(failed.status.verdict).toBe('needs_attention');
      expect(failed.item.tone).toBe('needs_dan');
      expect(health.peekWork()?.status).toBe('degraded');
      expect(workStatusReadout(failed.status, {}, 'en')).toContain('Status for Jarvis: needs attention.');
      expect(workStatusReadout(failed.status, {}, 'da')).toContain('Status for Jarvis: kræver opmærksomhed.');
    });

    it('never calls evidence it could not read delivered, in progress or green', async () => {
      vi.stubGlobal('fetch', actionsFetch('none'));
      const health = new SystemHealthDiagnostics(() => now);
      const app = statusApp(accepted, mergedAt, health);
      (app as unknown as { releaseViewStore: { read: () => Promise<never> } }).releaseViewStore = {
        read: async () => { throw new Error('the release records are unreadable'); },
      };
      const status = await getWorkStatus(app, { issueNumber: 20 });
      expect(status).toMatchObject({ partial: true, verdict: 'needs_attention' });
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
      expect(underBound.status).toMatchObject({ verdict: 'in_progress', partial: false });
      expect(underBound.item).toMatchObject({ tone: 'working', rollout: { status: 'pending' } });

      const stuckAt = now - rolloutStuckMs - minutes(1);
      const stuck = await readAll(scenarios.find((scenario) => scenario.name === 'deploying right now')!.records(stuckAt), stuckAt, health);
      expect(stuck.status.deployments[0]!.status).toBe('unknown');
      expect(stuck.status).toMatchObject({ verdict: 'needs_attention', partial: true });
      expect(stuck.item).toMatchObject({ tone: 'working', rollout: { status: 'unknown' } });
      expect(health.peekWork()?.status).toBe('unknown');
      expect(workStatusReadout(stuck.status, {}, 'en')).toContain('Here is what I could read for Jarvis.');
    });
  });
});
