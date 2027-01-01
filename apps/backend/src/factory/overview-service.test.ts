import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isFactoryOverview, type FactoryOverview } from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { AuthenticationDenied } from '../auth/verify.js';
import { installConditionalGet } from '../conditional-get.js';
import { loadConfig } from '../config.js';
import { createEventHub } from '../core/event-hub.js';
import { createLogger } from '../logging.js';
import type { FactoryBoardIssue, FactoryBoardSource, WorkPullRequest } from './board.js';
import type { DeployNeed } from './deploy-need.js';
import { createFactoryOverviewService, registerFactoryOverview, type FactoryOverviewDeps } from './overview-service.js';
import type { Project } from './projects.js';
import type { ReleaseViewRecords } from './release-view.js';
import type { TaskRecord } from './task-store.js';

const start = Date.parse('2026-05-10T12:00:00Z');
const minutes = (count: number) => count * 60_000;
const seconds = (count: number) => count * 1000;
const sha = 'c'.repeat(40);
const project: Project = {
  id: '2', name: 'App', description: null, repo: 'acme/app', default_branch: 'main', default_agent: 'copilot',
  policy: 'deliver_pr', merge_rules: null, sandbox_size: '1x2', tech: 'node', max_parallel_tasks: 1, active: true,
};
const emptyRecords: ReleaseViewRecords = { releases: [], pullRequests: [], workflowRuns: [], deployments: [] };
const deploying: ReleaseViewRecords = {
  releases: [{ id: '1', version: '1', sha, status: 'deploying', createdAt: new Date(start).toISOString(), releasedAt: null }],
  pullRequests: [],
  workflowRuns: [{
    id: '1', workflow: 'Deploy', trigger: 'push', headSha: sha, status: 'in_progress', conclusion: null,
    startedAt: new Date(start).toISOString(), completedAt: null, releaseId: '1', pullRequestNumber: null, taskId: null,
  }],
  deployments: [],
};
const deployFailed: ReleaseViewRecords = {
  ...deploying,
  releases: [{ ...deploying.releases[0]!, status: 'failed' }],
  workflowRuns: [{ ...deploying.workflowRuns[0]!, status: 'completed', conclusion: 'failure' }],
};
const live: ReleaseViewRecords = {
  releases: [{ ...deploying.releases[0]!, status: 'released', releasedAt: new Date(start + minutes(3)).toISOString() }],
  pullRequests: [],
  workflowRuns: [{ ...deploying.workflowRuns[0]!, status: 'completed', conclusion: 'success' }],
  deployments: [{ id: '1', releaseId: '1', environment: 'production', status: 'success', at: new Date(start + minutes(3)).toISOString() }],
};

function issue(number: number, overrides: Partial<FactoryBoardIssue> = {}): FactoryBoardIssue {
  return {
    number, url: `https://github.com/acme/app/issues/${number}`, title: `Issue ${number}`, taskCode: null,
    labels: [], worker: null, state: 'open', updatedAt: new Date(start - minutes(30)).toISOString(), closedAt: null,
    blockedBy: [], blockedByCount: 0, body: null, ...overrides,
  };
}

function merged(number: number, linked: number, mergeSha: string | null = sha): WorkPullRequest {
  return {
    number, url: `https://github.com/acme/app/pull/${number}`, state: 'merged', draft: false, checks: 'passed',
    mergeSha, baseBranch: 'main', linkedIssues: [linked],
  };
}

const laterSha = 'd'.repeat(40);
const mergeRecord = (number: number): ReleaseViewRecords['pullRequests'][number] => ({
  id: String(number), number, branch: `feature/${number}`, headSha: 'e'.repeat(40), state: 'merged', checks: 'passed', taskId: null,
});
const firstMergeLive: ReleaseViewRecords = { ...live, pullRequests: [mergeRecord(90)] };
const secondMergeDeploying: ReleaseViewRecords = {
  releases: [{ ...deploying.releases[0]!, id: '2', sha: laterSha }, ...live.releases],
  pullRequests: [mergeRecord(91), mergeRecord(90)],
  workflowRuns: [{ ...deploying.workflowRuns[0]!, id: '2', headSha: laterSha, releaseId: '2' }, ...live.workflowRuns],
  deployments: live.deployments,
};

function mergedTask(number: number, pull: number): TaskRecord {
  return {
    id: String(number), projectId: '2', issueNumber: number, originMessageId: null, title: 'Work', request: 'Work', source: 'board',
    agent: 'copilot', modelOverride: null, reasoningOverride: null, state: 'Done', activity: 'Done', priority: 0, attemptCount: 1,
    nextAttemptAt: null, branch: 'feature/work',
    pullRequest: { number: pull, url: `https://github.com/acme/app/pull/${pull}`, state: 'merged' },
    checks: null, createdAt: new Date(start - minutes(90)).toISOString(), startedAt: new Date(start - minutes(80)).toISOString(),
    finishedAt: new Date(start - minutes(6)).toISOString(),
  };
}

function harness(
  answerWithinMs?: number, timeline?: FactoryOverviewDeps['timeline'],
  readPullFiles?: FactoryOverviewDeps['reader']['readPullFiles'], observe?: FactoryOverviewDeps['observe'],
) {
  let now = start;
  const world = {
    issues: [issue(1)] as FactoryBoardIssue[],
    records: emptyRecords,
    tasks: [] as TaskRecord[],
    pulls: new Map<number, WorkPullRequest>(),
    readFails: false,
    pullReadFails: false,
    readGate: null as Promise<void> | null,
    action: null as Awaited<ReturnType<FactoryOverviewDeps['deployments']['latestDeployment']>>,
    deployNeed: 'not_needed' as DeployNeed,
    deployNeedFails: false,
    /** Called as each build begins. */
    onBuild: null as (() => void) | null,
  };
  const read = vi.fn(async (): Promise<FactoryBoardSource> => {
    const issues = world.issues;
    await world.readGate;
    if (world.readFails) throw new Error('GitHub is down');
    return { issues, pullRequests: [] };
  });
  const issuePullRequests = vi.fn(async (_repo: string, _token: string, number: number) => {
    if (world.pullReadFails) throw new Error('rate limited');
    return world.pulls.has(number) ? [world.pulls.get(number)!.number] : [];
  });
  const readPullRequest = vi.fn(async (_repo: string, _token: string, number: number) => {
    const pull = [...world.pulls.values()].find((candidate) => candidate.number === number);
    if (!pull) throw new Error('Not found');
    return pull;
  });
  const latestDeployment = vi.fn(async () => world.action);
  const readDeployNeed = vi.fn(async () => {
    if (world.deployNeedFails) throw new Error('rate limited');
    return world.deployNeed;
  });
  const announce = vi.fn();
  const service = createFactoryOverviewService({
    now: () => now,
    projects: { list: async () => [project, { ...project, id: '3', active: false }] },
    tasks: { list: async () => world.tasks },
    releases: { read: async () => world.records },
    reader: {
      read, issuePullRequests, readPullRequest, readPullNaming: readPullRequest, readDeployNeed,
      ...(readPullFiles ? { readPullFiles } : {}),
    },
    tokens: { issueForRepositoryRead: async () => { world.onBuild?.(); return 'token'; } },
    deployments: { latestDeployment },
    announce,
    ...(answerWithinMs === undefined ? {} : { answerWithinMs }),
    ...(timeline ? { timeline } : {}),
    ...(observe ? { observe } : {}),
  });
  return {
    service, world, read, issuePullRequests, readPullRequest, latestDeployment, readDeployNeed, announce,
    advance: (ms: number) => { now += ms; },
    /** Keeps the next GitHub reads waiting until the returned release is called. */
    hold: () => {
      let release!: () => void;
      world.readGate = new Promise<void>((resolve) => { release = resolve; });
      return () => { world.readGate = null; release(); };
    },
    item: (overview: FactoryOverview, number: number) => overview.items.find((candidate) => candidate.issue.number === number)!,
  };
}

/** Lets every already released read finish. */
const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });

describe('Factory overview service', () => {
  it.each([['inside', 47, 1], ['outside', 48.5, 0]])(
    'keeps a reading complete with a closed approval %s the Done window', async (_, hoursAgo, listed) => {
      const observed = vi.fn();
      const h = harness(undefined, undefined, async () => ['apps/ios/Chat.swift'], observed);
      // The board read reaches an hour further back than the Done window.
      const closedAt = new Date(start - minutes(hoursAgo * 60)).toISOString();
      h.world.issues = [issue(20, { state: 'closed', closedAt, updatedAt: closedAt, labels: ['test-approved'] })];
      h.world.pulls.set(20, { ...merged(77, 20), mergedAt: closedAt });
      h.world.records = live;
      expect((await h.service.get(project)).items).toHaveLength(listed);
      expect(observed).toHaveBeenCalledWith(project, expect.objectContaining({ complete: true }));
      expect(h.issuePullRequests).toHaveBeenCalledTimes(listed);
      expect(h.readPullRequest).toHaveBeenCalledTimes(listed);
    });

  it('keeps an expired Deploy answer standing, so later builds reach the deliveries past one build\'s lookups', async () => {
    const h = harness();
    const closedAt = new Date(start - minutes(60)).toISOString();
    const numbers = [1, 2, 3, 4, 5, 6, 7];
    h.world.issues = numbers.map((number) => issue(number, { state: 'closed', closedAt, updatedAt: closedAt }));
    for (const number of numbers) {
      h.world.pulls.set(number, { ...merged(100 + number, number, String(number).repeat(40)), mergedAt: closedAt });
    }
    await h.service.refresh(project);
    // The reconcile pass comes later than the first answers would last.
    h.advance(minutes(15));
    await h.service.refresh(project);
    const overview = await h.service.get(project);
    expect(overview.items.map((item) => item.headline.split(' — ')[0])).toEqual(numbers.map(() => 'Merged, no deployment needed'));
  });

  const ran = (status: string, conclusion: string | null) => ({ status, conclusion, url: 'https://github.com/acme/app/actions' });

  it.each([
    ['closed', ran('completed', 'success'), null, 'done', 'Approved and closed — PR #77 merged'],
    ['open', ran('completed', 'success'), null, 'queued', 'Approved — merged, issue still open'],
    ['closed', ran('in_progress', null), ran('completed', 'failure'), 'queued', 'The deployment of the merged work failed'],
  ] as const)('reads every release commit of a %s approval in builds that come far apart', async (state, server, app, tone, headline) => {
    const receipt = '<!-- jarvis-delivery-receipt -->\nDelivered iphone: #77\nDelivered backend: #78';
    const h = harness(undefined, async () => [
      ...[77, 78].map((number) => ({ type: 'pull' as const, url: `https://github.com/acme/app/pull/${number}`, text: null })),
      { type: 'commented' as const, author: 'acme', body: receipt },
    ], async () => ['apps/ios/Chat.swift']);
    const closedAt = state === 'closed' ? new Date(start - minutes(60)).toISOString() : null;
    h.world.issues = [issue(1, { state, closedAt, labels: ['test-approved', 'area:iphone', 'area:backend'] })];
    for (const [number, mergeSha, age] of [[77, sha, 65], [78, laterSha, 70]] as const) {
      const mergedAt = new Date(start - minutes(age)).toISOString();
      h.world.pulls.set(number, { ...merged(number, 1, mergeSha), linkedIssues: [], refsIssues: [1], mergedAt });
    }
    h.latestDeployment.mockImplementation(async (...args: unknown[]) => args[3] === laterSha ? server : app);
    for (let build = 0; build < 3; build += 1) {
      await h.service.refresh(project);
      expect(h.item(await h.service.get(project), 1)).toMatchObject({ tone, headline });
      h.advance(minutes(15));
    }
  });

  it('reads a withdrawn release receipt again, also on an issue that a merge closed', async () => {
    const timeline = [
      ...[77, 90].map((number) => ({ type: 'pull' as const, url: `https://github.com/acme/app/pull/${number}`, text: null })),
      { type: 'commented' as const, author: 'acme', body: '<!-- jarvis-delivery-receipt -->\nDelivered iphone: #77\nNot part of this approval: #90' },
    ];
    const h = harness(undefined, async () => [...timeline], async () => ['apps/ios/Chat.swift']);
    const closedAt = new Date(start - minutes(60)).toISOString();
    h.world.issues = [issue(1, { state: 'closed', closedAt, labels: ['test-approved', 'area:iphone'] })];
    h.world.pulls.set(1, { ...merged(77, 1), mergedAt: new Date(start - minutes(70)).toISOString() });
    h.world.pulls.set(2, {
      ...merged(90, 1, laterSha), linkedIssues: [], refsIssues: [1], baseBranch: 'round/ios-1', mergedAt: closedAt,
    });
    await h.service.refresh(project);
    expect(h.item(await h.service.get(project), 1).headline).toBe('Approved and closed — PR #77 merged');
    timeline.pop();
    h.advance(minutes(15));
    await h.service.refresh(project);
    expect(h.item(await h.service.get(project), 1).headline).toBe('Approved — PR #90 is not merged into main');
  });

  it('records each completed reading for release history and classifies the same items', async () => {
    const observed = vi.fn();
    const h = harness(undefined, undefined, undefined, observed);
    h.world.issues = [issue(1), issue(2, { labels: ['CopilotLocal'] })];
    const overview = await h.service.get(project);
    const read = (await h.service.classification(project))!;
    expect(read.members.map((member) => [member.number, member.group]).sort())
      .toEqual(overview.items.map((item) => [item.issue.number, item.tone]).sort());
    expect(observed).toHaveBeenCalledWith(project, expect.objectContaining({ complete: true, members: read.members }));
    await h.service.refresh(project);
    h.world.readFails = true;
    // A failed read keeps the last answer and records nothing.
    await h.service.refresh(project);
    expect(observed).toHaveBeenCalledTimes(2);
  });

  it('serves one build to concurrent requests and keeps it for a minute', async () => {
    const h = harness();
    const [first, second] = await Promise.all([h.service.get(project), h.service.get(project)]);
    expect(first).toBe(second);
    expect(isFactoryOverview(first)).toBe(true);
    h.advance(seconds(59));
    await h.service.get(project);
    expect(h.read).toHaveBeenCalledTimes(1);
    h.advance(seconds(2));
    await h.service.get(project);
    expect(h.read).toHaveBeenCalledTimes(2);
  });

  it('answers a slow rebuild with the last reading and says once when a changed or cleared one is in', async () => {
    const h = harness(5);
    await h.service.get(project);
    let release = h.hold();
    h.advance(seconds(61));
    // Nothing is known to have changed: the reading of a minute ago is given as it is, and unchanged news is not announced.
    expect((await h.service.get(project)).stale).toBe(false);
    release();
    await settle();
    expect(h.announce).not.toHaveBeenCalled();
    expect((await h.service.get(project)).stale).toBe(false);
    expect(h.read).toHaveBeenCalledTimes(2);

    release = h.hold();
    h.advance(minutes(5));
    const old = await h.service.get(project);
    expect(old.stale).toBe(true);
    expect(old.items.map((item) => item.stale)).toEqual([false]);
    release();
    await settle();
    expect(h.announce.mock.calls).toEqual([[project.id, false]]);
    // The reread that announcement prompts is current and starts nothing, so it cannot announce again.
    expect((await h.service.get(project)).stale).toBe(false);
    expect(h.read).toHaveBeenCalledTimes(3);

    // A stale mark is cleared once a minute at most; changed news is sent at once.
    release = h.hold();
    h.service.invalidate(project.id);
    expect((await h.service.get(project)).stale).toBe(true);
    release();
    await settle();
    expect(h.announce).toHaveBeenCalledTimes(1);
    h.world.issues = [issue(1, { labels: ['needs-decision'] })];
    release = h.hold();
    h.service.invalidate(project.id);
    expect(h.item(await h.service.get(project), 1).tone).toBe('queued');
    release();
    await settle();
    expect(h.announce.mock.calls[1]).toEqual([project.id, true]);
    expect(h.item(await h.service.get(project), 1).tone).toBe('needs_dan');
  });

  it('never announces a failed refresh, marks its items stale while retrying and announces the recovery', async () => {
    const h = harness(5);
    await h.service.get(project);
    h.world.readFails = true;
    h.advance(seconds(61));
    expect((await h.service.get(project)).items.map((item) => item.stale)).toEqual([true]);
    let release = h.hold();
    const retrying = await h.service.get(project);
    expect(retrying.items.map((item) => item.stale)).toEqual([true]);
    release();
    await settle();
    expect(h.announce).not.toHaveBeenCalled();

    h.world.readFails = false;
    release = h.hold();
    expect((await h.service.get(project)).stale).toBe(true);
    release();
    await settle();
    expect(h.announce).toHaveBeenCalledTimes(1);
    expect((await h.service.get(project)).stale).toBe(false);
  });

  it.each([
    ['after what Dan did', (h: ReturnType<typeof harness>) => { h.service.acted(); return h.service.get(project); }],
    ['for a verdict check', async (h: ReturnType<typeof harness>) => (await h.service.checked(project, 1)).item],
  ])('waits for new reads %s', async (_case, ask) => {
    const h = harness(5);
    await h.service.get(project);
    const release = h.hold();
    let answered = false;
    const reading = Promise.resolve(ask(h)).then(() => { answered = true; });
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    expect(answered).toBe(false);
    release();
    await reading;
    expect(h.read).toHaveBeenCalledTimes(2);
  });

  it('does not make a current reader wait for a reconcile', async () => {
    const h = harness(5);
    await h.service.get(project);
    const release = h.hold();
    const pass = h.service.reconcile();
    await settle();
    expect(h.read).toHaveBeenCalledTimes(2);
    expect((await h.service.get(project)).stale).toBe(false);
    release();
    await pass;
  });

  it('reads a merged pull request that several issues refer to once, until a verdict check asks again', async () => {
    const h = harness();
    h.world.issues = [issue(1, { labels: ['awaiting-test'] }), issue(2, { labels: ['awaiting-test'] })];
    const referring = { ...merged(90, 99), linkedIssues: [], refsIssues: [1, 2], mergedAt: new Date(start - minutes(5)).toISOString() };
    h.world.pulls.set(1, referring);
    h.world.pulls.set(2, referring);
    await h.service.get(project);
    expect(h.readPullRequest).toHaveBeenCalledTimes(1);
    // Another merge reads both issues again, but not the merged pull request they refer to.
    h.world.records = { ...emptyRecords, pullRequests: [mergeRecord(91)] };
    h.advance(seconds(61));
    await h.service.get(project);
    expect(h.issuePullRequests).toHaveBeenCalledTimes(4);
    expect(h.readPullRequest).toHaveBeenCalledTimes(1);
    await h.service.checked(project, 1, [90]);
    expect(h.readPullRequest).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the slow read is not waited for', 200],
    ['the slow read finishes in time', 5_000],
  ])('never offers a test from before an action that overtook it, when %s', async (_case, wait) => {
    const h = harness(wait, async () => []);
    h.world.issues = [issue(1, { labels: ['awaiting-test'] })];
    expect(h.item(await h.service.detailed(project), 1).test).toBeDefined();
    h.advance(seconds(61));
    const release = h.hold();
    const reading = h.service.detailed(project);
    await vi.waitFor(() => expect(h.read).toHaveBeenCalledTimes(2));
    // Dan approves on another device while that read, which saw the test, is still under way.
    h.world.issues = [issue(1, { labels: ['test-approved'] })];
    h.service.acted();
    setTimeout(release, 300);
    const item = h.item(await reading, 1);
    expect(item.testVerdict).toBe('approved');
    expect(item).not.toHaveProperty('awaitingTest');
  });

  it('offers no test when the read after an action fails', async () => {
    const h = harness(5, async () => []);
    h.world.issues = [issue(1, { labels: ['awaiting-test'] })];
    await h.service.detailed(project);
    h.world.readFails = true;
    h.service.acted();
    const answer = await h.service.detailed(project);
    expect(answer.stale).toBe(true);
    expect(h.item(answer, 1)).toMatchObject({ awaitingTest: true, stale: true });
    expect(h.item(answer, 1)).not.toHaveProperty('test');
    expect(isFactoryOverview(answer)).toBe(true);
  });

  it.each([
    ['at reconciliation', async (h: ReturnType<typeof harness>) => {
      await h.service.reconcile();
      return h.item(await h.service.detailed(project), 1);
    }],
    ['at a verdict check', async (h: ReturnType<typeof harness>) => (await h.service.checked(project, 1)).item!],
  ])('drops a merged pull request edited to no longer refer to the issue %s', async (_when, read) => {
    const h = harness(undefined, undefined, async () => ['src/app.ts']);
    h.world.issues = [issue(1, { labels: ['awaiting-test'] })];
    const referring = { ...merged(90, 99), linkedIssues: [], refsIssues: [1], mergedAt: new Date(start - minutes(5)).toISOString() };
    h.world.pulls.set(1, referring);
    expect(h.item(await h.service.detailed(project), 1).pr).toMatchObject({ number: 90 });
    h.world.pulls.set(1, { ...referring, refsIssues: [] });
    expect(await read(h)).toMatchObject({ pr: null, rollout: null });
  });

  it('says once that a refresh behind a current-looking answer failed, and once that it recovered', async () => {
    const h = harness(5);
    await h.service.get(project);
    h.advance(seconds(61));
    let release = h.hold();
    expect((await h.service.get(project)).stale).toBe(false);
    h.world.readFails = true;
    release();
    await settle();
    expect(h.announce.mock.calls).toEqual([[project.id, false]]);
    // The reread it prompts is answered as old, and its own failure prompts nothing.
    release = h.hold();
    expect((await h.service.get(project)).stale).toBe(true);
    release();
    await settle();
    expect(h.announce).toHaveBeenCalledTimes(1);
    h.world.readFails = false;
    await h.service.get(project);
    expect(h.announce).toHaveBeenCalledTimes(2);
    expect((await h.service.get(project)).stale).toBe(false);
    expect(h.announce).toHaveBeenCalledTimes(2);
  });

  it('does not present the snapshot as current after a reconcile that failed', async () => {
    const h = harness();
    await h.service.get(project);
    h.world.readFails = true;
    await h.service.reconcile();
    expect((await h.service.get(project)).items.map((item) => item.stale)).toEqual([true]);
    h.world.readFails = false;
    expect((await h.service.get(project)).stale).toBe(false);
  });

  it('sends one event for what one reconcile found, however many readers joined it', async () => {
    const h = harness(5);
    await h.service.get(project);
    h.advance(seconds(61));
    h.world.issues = [issue(1, { title: 'Renamed' })];
    const release = h.hold();
    const pass = h.service.reconcile();
    await vi.waitFor(() => expect(h.read).toHaveBeenCalledTimes(2));
    await Promise.all([h.service.get(project), h.service.detailed(project)]);
    release();
    await pass;
    await settle();
    expect(h.announce.mock.calls).toEqual([[project.id, true]]);
  });

  it.each([
    ['title', issue(1, { title: 'Renamed' })],
    ['phase', issue(1, { labels: ['P1'] })],
  ])('announces a missed %s change, but not times that only moved', async (_name, changed) => {
    const h = harness();
    await h.service.reconcile();
    h.advance(minutes(15));
    h.world.issues = [issue(1, { updatedAt: new Date(start).toISOString() })];
    await h.service.reconcile();
    expect(h.announce).not.toHaveBeenCalled();
    h.world.issues = [changed];
    await h.service.reconcile();
    expect(h.announce).toHaveBeenCalledTimes(1);
  });

  it('rebuilds after an event, including one that arrives while a build is running', async () => {
    const h = harness();
    await h.service.get(project);
    h.service.invalidate(project.id);
    h.world.issues = [issue(1, { labels: ['needs-decision'] })];
    expect(h.item(await h.service.get(project), 1)).toMatchObject({ tone: 'needs_dan' });
    expect((await h.service.get(project)).reason).toBe('event');

    let release!: () => void;
    h.world.readGate = new Promise<void>((resolve) => { release = resolve; });
    h.service.invalidate(project.id);
    const slow = h.service.get(project);
    await vi.waitFor(() => expect(h.read).toHaveBeenCalledTimes(3));
    h.world.issues = [issue(1)];
    h.service.invalidate(project.id);
    const afterEvent = h.service.get(project);
    h.world.readGate = null;
    release();
    expect(h.item(await slow, 1)).toMatchObject({ tone: 'needs_dan' });
    expect(h.item(await afterEvent, 1)).toMatchObject({ tone: 'queued' });
    expect(h.read).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['reads succeed', false],
    ['GitHub now fails', true],
  ])('never answers from before the request while every build is overtaken and %s', async (_case, readFails) => {
    const h = harness();
    await h.service.get(project);
    h.world.issues = [issue(1, { labels: ['needs-decision'] })];
    h.world.readFails = readFails;
    h.world.onBuild = () => h.service.invalidate(project.id);
    h.service.invalidate(project.id);
    const answers = await Promise.all(Array.from({ length: 4 }, () => h.service.get(project)));
    expect(answers.map((answer) => answer.stale)).toEqual([true, true, true, true]);
    // One older build and one new one, however many events arrive.
    expect(h.read).toHaveBeenCalledTimes(3);
    if (!readFails) expect(answers.map((answer) => h.item(answer, 1).tone)).toEqual(Array(4).fill('needs_dan'));
  });

  it('marks both readers report behind, not its items, when an event overtakes it, and an expired one that cannot be read', async () => {
    const h = harness();
    await h.service.get(project);
    for (const read of [() => h.service.get(project), () => h.service.detailed(project), () => h.service.detailed(project, true)]) {
      const kept = read();
      h.service.invalidate(project.id);
      const answer = await kept;
      expect(answer.stale).toBe(true);
      expect(answer.items.map((entry) => entry.stale)).toEqual([false]);
      expect((await read()).stale).toBe(false);
    }
    h.advance(seconds(61));
    h.world.readFails = true;
    expect((await h.service.get(project)).stale).toBe(true);
  });

  it('reads a checked issue\'s delivery afresh, ahead of everything else waiting to be read', async () => {
    const h = harness();
    h.world.issues = Array.from({ length: 45 }, (_, index) => issue(index + 1, { labels: ['awaiting-test'] }));
    await h.service.get(project);
    h.advance(seconds(11));
    await h.service.get(project);
    // A merge anywhere makes every open issue's delivery due, more than one build reads.
    h.world.records = { ...emptyRecords, pullRequests: [mergeRecord(90)] };
    h.issuePullRequests.mockClear();
    await h.service.checked(project, 1, []);
    expect(h.issuePullRequests).toHaveBeenCalledTimes(40);
    expect(h.issuePullRequests.mock.calls.map(([, , number]) => number)).toContain(1);
  });

  it('reconciles without an LLM or GitHub event, announces only a real change and names what the events missed', async () => {
    const h = harness();
    await h.service.get(project);
    h.advance(minutes(15));
    await h.service.reconcile();
    expect(h.announce).not.toHaveBeenCalled();
    const unchanged = await h.service.get(project);
    expect(unchanged).toMatchObject({ reason: 'reconcile', drift: [] });
    expect(unchanged.reconciledAt).toBe(new Date(start + minutes(15)).toISOString());

    h.advance(minutes(15));
    h.world.issues = [issue(1, { labels: ['needs-decision'] })];
    await h.service.reconcile();
    expect(h.announce).toHaveBeenCalledTimes(1);
    expect(h.announce).toHaveBeenCalledWith(project.id, true);
    const changed = await h.service.get(project);
    expect(h.item(changed, 1)).toMatchObject({ tone: 'needs_dan' });
    expect(changed.drift).toEqual([{
      kind: 'missed_event', issue: 1, detail: 'Issue #1 moved from ready to needs_dan with no GitHub event',
    }]);
    h.advance(minutes(15));
    await h.service.reconcile();
    expect(h.announce).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a test beyond the cut gains Watch', [['area:windows']], [['area:windows', 'area:watch']]],
    [
      'only the totals of a reader without device keys move',
      [['area:iphone', 'area:windows'], ['area:watch']], [['area:iphone'], ['area:watch', 'area:windows']],
    ],
  ])('announces a missed change of totals when no listed item changes: %s', async (_name, before, after) => {
    const h = harness();
    const listed = Array.from({ length: 150 }, (_, index) => issue(index + 1, { labels: ['awaiting-test', 'area:backend'] }));
    // Low priority keeps these out of the cut list.
    const cut = (devices: string[][]) => devices.map((labels, index) =>
      issue(200 + index, { labels: ['awaiting-test', 'priority:low', ...labels] }));
    const totals = async () => [
      (await h.service.detailed(project)).testDevices, (await h.service.detailed(project, true)).testDevices,
    ];
    h.world.issues = [...listed, ...cut(before)];
    await h.service.reconcile();
    const was = await totals();

    h.world.issues = [...listed, ...cut(after)];
    await h.service.reconcile();
    expect(await totals()).not.toEqual(was);
    expect((await h.service.detailed(project)).items.every((entry) => entry.issue.number <= 150)).toBe(true);
    expect(h.announce).toHaveBeenCalledTimes(1);
    await h.service.reconcile();
    expect(h.announce).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['beyond the cut', 150],
    ['on the only test', 0],
  ])('announces once a missed change that ordinary reads saw first, %s', async (_where, others) => {
    const h = harness();
    const listed = Array.from({ length: others }, (_, index) => issue(index + 1, { labels: ['awaiting-test', 'area:backend'] }));
    const tested = (devices: string[]) => [...listed, issue(200, { labels: ['awaiting-test', 'priority:low', ...devices] })];
    const poll = async () => {
      for (let read = 0; read < 4; read += 1) {
        h.advance(seconds(30));
        await h.service.detailed(project, true);
      }
    };
    h.world.issues = tested(['area:windows']);
    await poll();
    await h.service.reconcile();

    h.world.issues = tested(['area:windows', 'area:watch']);
    await poll();
    expect((await h.service.detailed(project, true)).testDevices!.watch).toBe(1);
    await h.service.reconcile();
    expect(h.announce).toHaveBeenCalledTimes(1);
    await poll();
    await h.service.reconcile();
    expect(h.announce).toHaveBeenCalledTimes(1);
  });

  it('does not announce again what an event sent clients to read, and keeps a change a failed reconcile could not prove', async () => {
    const h = harness();
    await h.service.get(project);
    h.world.issues = [issue(1, { labels: ['needs-decision'] })];
    h.service.invalidate(project.id);
    await h.service.get(project);
    h.advance(minutes(2));
    await h.service.get(project);
    await h.service.reconcile();
    expect(h.announce).not.toHaveBeenCalled();

    h.world.issues = [issue(1, { labels: ['deferred'] })];
    h.advance(minutes(2));
    await h.service.get(project);
    h.world.readFails = true;
    await h.service.reconcile();
    expect(h.announce).not.toHaveBeenCalled();
    h.world.readFails = false;
    await h.service.reconcile();
    expect(h.announce).toHaveBeenCalledTimes(1);
  });

  it('does not call a change missed when an event arrived for it, and skips inactive projects', async () => {
    const h = harness();
    await h.service.get(project);
    h.service.invalidate(project.id);
    h.world.issues = [issue(1, { labels: ['needs-decision'] })];
    await h.service.reconcile();
    expect((await h.service.get(project)).drift).toEqual([]);
    expect(h.read).toHaveBeenCalledTimes(2);
  });

  it('turns a pending deployment green after the worker is gone, reading the merged pull request only once', async () => {
    const h = harness();
    const closedAt = new Date(start - minutes(5)).toISOString();
    h.world.issues = [issue(20, { state: 'closed', closedAt, updatedAt: closedAt, labels: ['CopilotLocal'] })];
    h.world.pulls.set(20, merged(77, 20));
    h.world.records = deploying;
    const pending = h.item(await h.service.get(project), 20);
    expect(pending).toMatchObject({ tone: 'queued', rollout: { status: 'pending' }, stale: false });

    h.advance(minutes(4));
    h.world.records = live;
    h.service.invalidate(project.id);
    const verified = await h.service.get(project);
    expect(h.item(verified, 20)).toMatchObject({ tone: 'done', rollout: { status: 'verified' } });
    expect(verified.counts).toMatchObject({ done: 1, working: 0, needsDan: 0 });
    expect(h.readPullRequest).toHaveBeenCalledTimes(1);
    expect(h.latestDeployment).not.toHaveBeenCalled();
  });

  it('asks GitHub Actions once for a merge that left no deploy record, then caches the answer', async () => {
    const h = harness();
    const closedAt = new Date(start - minutes(40)).toISOString();
    h.world.issues = [issue(21, { state: 'closed', closedAt, updatedAt: closedAt })];
    h.world.pulls.set(21, merged(78, 21));
    h.world.action = null;
    expect(h.item(await h.service.get(project), 21)).toMatchObject({
      tone: 'done', rollout: { status: 'not_required' },
    });
    h.service.invalidate(project.id);
    await h.service.get(project);
    expect(h.latestDeployment).toHaveBeenCalledTimes(1);
    expect(h.latestDeployment).toHaveBeenCalledWith('acme/app', 'main', undefined, sha);
    expect(h.readDeployNeed).toHaveBeenCalledTimes(1);
    expect(h.readDeployNeed).toHaveBeenCalledWith('acme/app', 'token', { number: 78, mergeSha: sha, defaultBranch: 'main' });
  });

  it('keeps a merge with no run unconfirmed when its changed files cannot be read, and retries', async () => {
    const h = harness();
    const closedAt = new Date(start - minutes(40)).toISOString();
    h.world.issues = [issue(21, { state: 'closed', closedAt, updatedAt: closedAt })];
    h.world.pulls.set(21, merged(78, 21));
    h.world.deployNeedFails = true;
    const unread = await h.service.get(project);
    expect(h.item(unread, 21)).toMatchObject({ tone: 'queued', rollout: { status: 'unknown' } });
    expect(unread.counts.done).toBe(0);

    h.world.deployNeedFails = false;
    h.advance(seconds(61));
    expect(h.item(await h.service.get(project), 21)).toMatchObject({ tone: 'done', rollout: { status: 'not_required' } });
    expect(h.readDeployNeed).toHaveBeenCalledTimes(2);
  });

  it('lets a later merge into main replace a round-branch merge as the delivery evidence', async () => {
    const h = harness();
    const closedAt = new Date(start - minutes(40)).toISOString();
    h.world.issues = [issue(24, { state: 'closed', closedAt, updatedAt: closedAt })];
    h.world.pulls.set(24, { ...merged(81, 24), baseBranch: 'round/windows-1', mergedAt: closedAt });
    const branchOnly = await h.service.get(project);
    expect(h.item(branchOnly, 24)).toMatchObject({ tone: 'queued', headline: 'PR #81 merged into round/windows-1 — not in main yet' });

    const onMain = { ...merged(82, 24, 'd'.repeat(40)), mergedAt: new Date(start - minutes(38)).toISOString() };
    h.issuePullRequests.mockResolvedValue([81, 82]);
    h.readPullRequest.mockImplementation(async (_repo, _token, number) => number === 82 ? onMain : h.world.pulls.get(24)!);
    h.advance(minutes(16));
    expect(h.item(await h.service.get(project), 24)).toMatchObject({ tone: 'done', rollout: { status: 'not_required' } });
  });

  it('keeps a delivery that cannot be read grey and stale, and retries it', async () => {
    const h = harness();
    const closedAt = new Date(start - minutes(5)).toISOString();
    h.world.issues = [issue(22, { state: 'closed', closedAt, updatedAt: closedAt })];
    h.world.records = live;
    h.world.pullReadFails = true;
    const unread = await h.service.get(project);
    expect(h.item(unread, 22)).toMatchObject({ tone: 'queued', stale: true });
    expect(unread).toMatchObject({ stale: true, counts: { done: 0 } });

    h.world.pullReadFails = false;
    h.world.pulls.set(22, merged(79, 22));
    h.advance(seconds(61));
    expect(h.item(await h.service.get(project), 22)).toMatchObject({ tone: 'done', stale: false });
  });

  it('reads the merged pull request of an open issue and shows the delivery as done while the issue is still open', async () => {
    const h = harness();
    h.world.issues = [issue(23, { labels: ['CopilotLocal'] })];
    h.world.tasks = [mergedTask(23, 80)];
    h.world.pulls.set(23, { ...merged(80, 23), mergedAt: new Date(start - minutes(5)).toISOString() });
    h.world.records = live;
    const overview = await h.service.get(project);
    expect(h.item(overview, 23)).toMatchObject({ tone: 'done', rollout: { status: 'verified' } });
    expect(overview.counts).toMatchObject({ done: 1, needsDan: 0 });
    expect(overview.drift).toEqual([{
      kind: 'task_issue', issue: 23, detail: 'Task 23 is done but issue #23 is still open',
    }]);
  });

  async function deliveredOpenIssue(tasks: TaskRecord[] = []) {
    const h = harness();
    h.world.issues = [issue(30, { labels: ['awaiting-test'] })];
    h.world.tasks = tasks;
    const first = { ...merged(90, 30), mergedAt: new Date(start - minutes(20)).toISOString() };
    h.world.pulls.set(30, first);
    h.world.records = firstMergeLive;
    expect(h.item(await h.service.get(project), 30)).toMatchObject({ tone: 'needs_dan', awaitingTest: true });
    const mergeAgain = () => {
      const second = { ...merged(91, 30, laterSha), mergedAt: new Date(start).toISOString() };
      h.issuePullRequests.mockResolvedValue([90, 91]);
      h.readPullRequest.mockImplementation(async (_repo, _token, number) => number === 91 ? second : first);
    };
    return { h, mergeAgain };
  }

  it.each([
    ['without a task', []],
    ['with a task that points at the first merge', [mergedTask(30, 90)]],
  ])('shows a second merge deploying on an open issue after an event, %s', async (_name, tasks) => {
    const { h, mergeAgain } = await deliveredOpenIssue(tasks);
    const reads = h.issuePullRequests.mock.calls.length;
    // A check event with no new merge costs no evidence read.
    h.service.invalidate(project.id);
    await h.service.get(project);
    expect(h.issuePullRequests).toHaveBeenCalledTimes(reads);

    mergeAgain();
    h.world.records = secondMergeDeploying;
    h.service.invalidate(project.id);
    const item = h.item(await h.service.get(project), 30);
    expect(item).toMatchObject({ tone: 'queued', headline: 'Merged — deploying to production' });
    expect(item).not.toHaveProperty('awaitingTest');
    expect(h.readPullRequest.mock.calls.filter((call) => call[2] === 90)).toHaveLength(1);
  });

  it('reads open issue delivery again on reconcile, so a merge that left no record is still found', async () => {
    const { h, mergeAgain } = await deliveredOpenIssue();
    mergeAgain();
    h.world.action = {
      workflow: 'Deploy', status: 'in_progress', conclusion: null, url: 'https://github.com/acme/app/actions/runs/1',
      headSha: laterSha, startedAt: new Date(start).toISOString(), completedAt: null,
    } as never;
    await h.service.reconcile();
    expect(h.item(await h.service.get(project), 30)).toMatchObject({ tone: 'queued', rollout: { status: 'pending' } });
    expect(h.announce).toHaveBeenCalledWith(project.id, true);
  });

  it.each([
    ['the timeline cannot be read', 'pending', [mergedTask(30, 90)]],
    ['the timeline cannot be read', 'failed', [mergedTask(30, 90)]],
    ['a later pull request cannot be read', 'pending', [mergedTask(30, 90)]],
    ['a later pull request cannot be read', 'failed', [mergedTask(30, 90)]],
    ['a newer pull request cannot be read first', 'pending', []],
  ])('offers no test when %s while a merge has a %s deployment', async (failure, status, tasks) => {
    const h = harness();
    h.world.issues = [issue(30, { labels: ['awaiting-test'] })];
    h.world.tasks = tasks;
    h.world.pulls.set(30, { ...merged(90, 30), mergedAt: new Date(start - minutes(20)).toISOString() });
    h.world.records = status === 'failed' ? deployFailed : deploying;
    if (failure === 'the timeline cannot be read') h.issuePullRequests.mockRejectedValueOnce(new Error('rate limited'));
    else h.issuePullRequests.mockResolvedValueOnce([90, 91]);
    const expected = { tone: 'queued', rollout: { status } };

    const partial = await h.service.get(project);
    expect(h.item(partial, 30)).toMatchObject({ ...expected, stale: true });
    expect(h.item(partial, 30)).not.toHaveProperty('awaitingTest');

    h.advance(seconds(61));
    const retried = await h.service.get(project);
    expect(h.issuePullRequests).toHaveBeenCalledTimes(2);
    expect(h.item(retried, 30)).toMatchObject({ ...expected, stale: false });
    expect(h.item(retried, 30)).not.toHaveProperty('awaitingTest');
  });

  it('keeps a newer deploying merge from the last read when a refresh fails completely', async () => {
    const { h, mergeAgain } = await deliveredOpenIssue([mergedTask(30, 90)]);
    mergeAgain();
    h.world.records = secondMergeDeploying;
    h.service.invalidate(project.id);
    await h.service.get(project);

    h.issuePullRequests.mockRejectedValue(new Error('GitHub is down'));
    h.readPullRequest.mockRejectedValue(new Error('GitHub is down'));
    h.advance(minutes(16));
    const item = h.item(await h.service.get(project), 30);
    expect(item).toMatchObject({ tone: 'queued', headline: 'Merged — deploying to production', stale: true });
    expect(item).not.toHaveProperty('awaitingTest');
  });

  it('does not call an older live merge done while a newer one may be unread', async () => {
    const h = harness();
    h.world.issues = [issue(23, { labels: ['CopilotLocal'] })];
    h.world.tasks = [mergedTask(23, 80)];
    h.world.pulls.set(23, { ...merged(80, 23), mergedAt: new Date(start - minutes(5)).toISOString() });
    h.world.records = live;
    h.world.pullReadFails = true;
    expect(h.item(await h.service.get(project), 23)).toMatchObject({ tone: 'queued', rollout: null, stale: true });

    h.world.pullReadFails = false;
    h.advance(seconds(61));
    expect(h.item(await h.service.get(project), 23)).toMatchObject({ tone: 'done', stale: false });
  });

  it.each([
    ['running', 'in_progress', null, 'pending'],
    ['failed', 'completed', 'failure', 'failed'],
  ])('keeps a %s Deploy run from GitHub Actions when it cannot be read again', async (_name, status, conclusion, rollout) => {
    const h = harness();
    h.world.issues = [issue(30, { labels: ['awaiting-test'] })];
    h.world.pulls.set(30, { ...merged(90, 30), mergedAt: new Date(start - minutes(40)).toISOString() });
    h.world.action = {
      workflow: 'Deploy', status, conclusion, url: 'https://github.com/acme/app/actions/runs/1',
      headSha: sha, startedAt: new Date(start - minutes(39)).toISOString(), completedAt: null,
    } as never;
    expect(h.item(await h.service.get(project), 30)).toMatchObject({ rollout: { status: rollout } });

    h.latestDeployment.mockRejectedValue(new Error('rate limited'));
    h.advance(minutes(11));
    const item = h.item(await h.service.get(project), 30);
    expect(h.latestDeployment).toHaveBeenCalledTimes(2);
    expect(item).toMatchObject({ rollout: { status: rollout }, stale: true });
    expect(item).not.toHaveProperty('awaitingTest');
  });

  it('reads at most 40 closed issues per build and finishes the rest on the next one', async () => {
    const h = harness();
    const closedAt = new Date(start - minutes(5)).toISOString();
    h.world.issues = Array.from({ length: 45 }, (_, index) =>
      issue(100 + index, { state: 'closed', closedAt, updatedAt: closedAt }));
    for (let index = 0; index < 45; index += 1) h.world.pulls.set(100 + index, merged(500 + index, 100 + index));
    h.world.records = live;
    const first = await h.service.get(project);
    expect(h.issuePullRequests).toHaveBeenCalledTimes(40);
    expect(first.counts).toMatchObject({ queued: 5, done: 40 });
    expect(first.stale).toBe(true);
    h.advance(seconds(11));
    const second = await h.service.get(project);
    expect(h.issuePullRequests).toHaveBeenCalledTimes(45);
    expect(second.counts).toMatchObject({ queued: 0, done: 45 });
  });

  it('falls back to the last answer marked stale when GitHub fails, and fails when there is none', async () => {
    const h = harness();
    h.world.readFails = true;
    await expect(h.service.get(project)).rejects.toThrow('GitHub is down');
    h.world.readFails = false;
    await h.service.get(project);
    h.world.readFails = true;
    h.service.invalidate(project.id);
    const fallback = await h.service.get(project);
    expect(fallback.stale).toBe(true);
    expect(fallback.items.every((item) => item.stale)).toBe(true);
  });
});

describe('GET /factory/overview', () => {
  const apps: ReturnType<typeof Fastify>[] = [];
  afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

  async function route(options: {
    stores?: boolean; readFails?: boolean; labels?: string[]; owner?: boolean; extra?: Record<string, unknown>;
  } = {}) {
    const app = Fastify();
    installConditionalGet(app);
    if (options.owner) {
      app.decorateRequest('principal', null);
      app.addHook('onRequest', async (request) => { request.principal = { objectId: 'owner' } as never; });
    }
    const hub = createEventHub<{ type: 'board'; projectId: string; version: number }>();
    const read = vi.fn(async () => {
      if (options.readFails) throw new Error('GitHub is down');
      return { issues: [issue(1, { labels: options.labels ?? ['needs-decision'] })], pullRequests: [] };
    });
    Object.assign(app, {
      projectStore: { list: async () => [project] },
      taskStore: { list: async () => [] },
      releaseViewStore: options.stores === false ? undefined : { read: async () => emptyRecords },
      githubAppTokenIssuer: { issueForRepositoryRead: async () => 'token' },
      factoryBoardReader: { read, issuePullRequests: async () => [], readPullRequest: vi.fn() },
      nowEventHub: hub,
      publishFactoryBoardChange: vi.fn(),
      isStopping: false,
      ...options.extra,
    });
    registerFactoryOverview(app, 60_000);
    app.post('/factory/action', async () => ({ done: true }));
    await app.ready();
    apps.push(app);
    return { app, read, hub };
  }

  it.each([
    ['he approves on another device', 'action', 1, 'test-approved'],
    ['he acts during the next read too', 'action', 2, 'awaiting-test'],
    ['a GitHub event changes the test', 'event', 1, 'test-approved'],
  ])('checks again after adding his private feedback, when %s', async (_case, kind, times, after) => {
    let label = 'awaiting-test';
    let left = 0;
    let act = async (): Promise<unknown> => undefined;
    const { app, hub } = await route({
      owner: true,
      extra: {
        factoryBoardReader: {
          read: async () => ({
            issues: [issue(1, { labels: [label] }), issue(2, { labels: ['test-failed'] })], pullRequests: [],
          }),
          issuePullRequests: async () => [], readPullRequest: vi.fn(),
        },
        githubIssueClient: { readTimeline: async () => [] },
        testVerdictStore: {
          current: async () => new Map(), supersede: async () => undefined,
          feedback: async () => { await act(); return new Map(); },
        },
      },
    });
    const url = '/factory/overview?project=2&include=tests&verdicts=1';
    const offered = await app.inject({ method: 'GET', url });
    const itemOf = (response: typeof offered) =>
      (response.json() as FactoryOverview).items.find((candidate) => candidate.issue.number === 1)!;
    expect(itemOf(offered).test).toBeDefined();
    // It happens while the next read is still adding what he wrote.
    left = times;
    act = async () => {
      if (left === 0) return;
      left -= 1;
      label = after;
      if (kind === 'event') hub.publish({ type: 'board', projectId: '2', version: 2 });
      else await app.inject({ method: 'POST', url: '/factory/action' });
    };
    const answer = await app.inject({ method: 'GET', url, headers: { 'if-none-match': String(offered.headers.etag) } });
    // Not a 304 for the report he had, which would leave the old test on screen.
    expect(answer.statusCode).toBe(200);
    expect(left).toBe(0);
    expect(itemOf(answer)).not.toHaveProperty('test');
    expect(itemOf(answer)).toMatchObject(times === 1 ? { testVerdict: 'approved' } : { awaitingTest: true, stale: true });
    expect(isFactoryOverview(answer.json())).toBe(true);
  });

  it('reads again for the next answer after Dan does something on a Factory route', async () => {
    const { app, read } = await route({ owner: true });
    await app.inject({ method: 'GET', url: '/factory/overview?project=2' });
    await app.inject({ method: 'GET', url: '/factory/overview?project=2' });
    expect(read).toHaveBeenCalledTimes(1);
    await app.inject({ method: 'POST', url: '/factory/action' });
    await app.inject({ method: 'GET', url: '/factory/overview?project=2' });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('refuses a caller who is not the owner before reading any project or GitHub data', async () => {
    const config = loadConfig({});
    const sink = { trackTrace: vi.fn(), flush: vi.fn(async () => {}), shutdown: vi.fn(async () => {}) };
    const quiet = new Writable({ write(_chunk, _encoding, done) { done(); } });
    const read = vi.fn(async () => ({ issues: [issue(1)], pullRequests: [] }));
    const list = vi.fn(async () => [project]);
    let owner = false;
    const app = buildApp(config, createLogger(config, sink, quiet), {
      auth: async () => {
        if (!owner) throw new AuthenticationDenied(403);
        return { objectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId, displayName: 'Dan Aakesen' };
      },
      projectStore: { list } as never,
      taskStore: { list: async () => [] } as never,
      releaseViewStore: { read: async () => emptyRecords } as never,
      factoryBoardReader: { read, issuePullRequests: async () => [], readPullRequest: vi.fn() } as never,
      githubAppTokenIssuer: { issueForRepositoryRead: async () => 'token' } as never,
    });
    apps.push(app as unknown as ReturnType<typeof Fastify>);
    await app.ready();
    list.mockClear();
    const request = (headers: Record<string, string>) =>
      app.inject({ method: 'GET', url: '/factory/overview?project=2', headers });

    expect((await request({})).statusCode).toBe(401);
    expect((await request({ authorization: 'Bearer someone.else.token' })).statusCode).toBe(403);
    expect(read).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();

    owner = true;
    expect((await request({ authorization: 'Bearer owner.signed.token' })).statusCode).toBe(200);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('returns a validated, uncached overview and refreshes on a board event', async () => {
    const { app, read, hub } = await route();
    const response = await app.inject({ method: 'GET', url: '/factory/overview?project=2' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.json() as FactoryOverview;
    expect(isFactoryOverview(body)).toBe(true);
    expect(body.counts).toMatchObject({ needsDan: 1, total: 1 });

    await app.inject({ method: 'GET', url: '/factory/overview?project=2' });
    expect(read).toHaveBeenCalledTimes(1);
    hub.publish({ type: 'board', projectId: '2', version: 1 });
    await app.inject({ method: 'GET', url: '/factory/overview?project=2' });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('sends the test markers only to a client that asks for them', async () => {
    const { app, read } = await route({ labels: ['awaiting-test', 'needs-decision'] });
    const older = (await app.inject({ method: 'GET', url: '/factory/overview?project=2' })).json() as FactoryOverview;
    const current = (await app.inject({ method: 'GET', url: '/factory/overview?project=2&include=tests' })).json() as FactoryOverview;
    expect(older.counts).not.toHaveProperty('awaitingTest');
    expect(older.items[0]).not.toHaveProperty('awaitingTest');
    expect(older.items[0]).toMatchObject({ tone: 'needs_dan', headline: 'Ready for your test' });
    expect(current.counts).toMatchObject({ needsDan: 1, awaitingTest: 1 });
    expect(current.items[0]!.awaitingTest).toBe(true);
    expect([isFactoryOverview(older), isFactoryOverview(current)]).toEqual([true, true]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('rejects bad project ids, unknown projects, missing stores and unreadable GitHub', async () => {
    const { app } = await route();
    for (const [url, status] of [
      ['/factory/overview', 400], ['/factory/overview?project=abc', 400], ['/factory/overview?project=0', 400],
      ['/factory/overview?project=9223372036854775808', 400], ['/factory/overview?project=99', 404],
    ] as const) {
      expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(status);
    }
    const unavailable = await route({ stores: false });
    expect((await unavailable.app.inject({ method: 'GET', url: '/factory/overview?project=2' })).statusCode).toBe(503);
    const down = await route({ readFails: true });
    expect((await down.app.inject({ method: 'GET', url: '/factory/overview?project=2' })).statusCode).toBe(502);
  });
});
