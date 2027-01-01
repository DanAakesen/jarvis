import { describe, expect, it } from 'vitest';
import { isFactoryOverview, type FactoryOverview } from '@jarvis/contracts';
import type { GitHubActionsDeploymentRun } from '../github/actions-runs.js';
import { createFactoryBoard, type FactoryBoardIssue, type FactoryBoardPullRequestSource } from './board.js';
import type { DeployNeed } from './deploy-need.js';
import { buildFactoryOverview, issuesNeedingEvidence, type IssueEvidence, type OverviewInput } from './overview.js';
import { resolveRollout, rolloutGraceMs } from './rollout.js';
import type { ReleaseViewRecords } from './release-view.js';
import type { TaskRecord } from './task-store.js';

const now = Date.parse('2026-05-10T12:00:00Z');
const minutes = (count: number) => count * 60_000;
const at = (offsetMs: number) => new Date(now + offsetMs).toISOString();
const sha = 'c'.repeat(40);
const emptyRecords: ReleaseViewRecords = { releases: [], pullRequests: [], workflowRuns: [], deployments: [] };

function issue(number: number, overrides: Partial<FactoryBoardIssue> = {}): FactoryBoardIssue {
  return {
    number, url: `https://github.com/acme/app/issues/${number}`, title: `Issue ${number}`, taskCode: null,
    labels: [], worker: null, state: 'open', updatedAt: at(-minutes(30)), closedAt: null,
    blockedBy: [], blockedByCount: 0, body: null, ...overrides,
  };
}

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: '1', projectId: '1', issueNumber: 10, originMessageId: null, title: 'Work', request: 'Work', source: 'board',
    agent: 'copilot', modelOverride: null, reasoningOverride: null, state: 'Running', activity: 'Writing code',
    priority: 0, attemptCount: 1, nextAttemptAt: null, branch: 'feature/work', pullRequest: null, checks: null,
    createdAt: at(-minutes(90)), startedAt: at(-minutes(80)), finishedAt: null, ...overrides,
  };
}

function overviewOf(options: {
  issues: FactoryBoardIssue[];
  pulls?: FactoryBoardPullRequestSource[];
  tasks?: TaskRecord[];
  prRecords?: { number: number; checks: 'pending' | 'passed' | 'failed'; taskId: string | null; state?: 'open' | 'merged' | 'closed' }[];
  records?: ReleaseViewRecords;
  evidence?: Map<number, IssueEvidence>;
  actions?: Map<string, GitHubActionsDeploymentRun | null>;
  deployNeeds?: Map<string, DeployNeed>;
  display?: OverviewInput['display'];
  at?: number;
}) {
  const clock = options.at ?? now;
  const tasks = options.tasks ?? [];
  const board = createFactoryBoard('1', 'acme/app', { issues: options.issues, pullRequests: options.pulls ?? [] }, tasks,
    options.prRecords ?? [], clock);
  return {
    ...buildFactoryOverview({
      board, milestones: new Map(), tasks: new Map(tasks.map((record) => [record.id, record])),
      evidence: options.evidence ?? new Map(), actions: options.actions ?? new Map(),
      deployNeeds: options.deployNeeds ?? new Map(), defaultBranch: 'main',
      records: options.records ?? emptyRecords, now: clock, reason: 'request', reconciledAt: null,
      ...(options.display ? { display: options.display } : {}),
    }),
    board,
  };
}

/** The cards in the board's Needs Dan column: the number every client's decision badge shows. */
const needsDanCards = (board: ReturnType<typeof overviewOf>['board']) =>
  board.columns.find((column) => column.id === 'needs_dan')!.cards.map((card) => card.issue.number).sort((a, b) => a - b);

function itemFor(overview: FactoryOverview, number: number) {
  const item = overview.items.find((candidate) => candidate.issue.number === number);
  if (!item) throw new Error(`Issue ${number} is not in the overview`);
  return item;
}

const mergedEvidence = (readAt = now, mergedAt?: string, baseBranch: string | undefined = 'main'): IssueEvidence => ({
  pull: {
    number: 77, url: 'https://github.com/acme/app/pull/77', mergeSha: sha,
    ...(mergedAt ? { mergedAt } : {}), ...(baseBranch ? { baseBranch } : {}),
  },
  readAt, failed: false,
});

describe('Factory overview tones and Dan actions', () => {
  it('shows grey for queued, yellow for working and red only for what Dan must decide', () => {
    const { overview } = overviewOf({
      issues: [
        issue(1),
        issue(2, { labels: ['CopilotLocal'], worker: null }),
        issue(3, { labels: ['needs-decision'] }),
        issue(4, { blockedBy: [1], blockedByCount: 1 }),
      ],
      tasks: [task({ id: '2', issueNumber: 2 })],
    });
    expect(isFactoryOverview(overview)).toBe(true);
    expect(itemFor(overview, 1)).toMatchObject({ tone: 'queued', action: null });
    expect(itemFor(overview, 4)).toMatchObject({ tone: 'queued', headline: 'Blocked by #1', action: null });
    expect(itemFor(overview, 2)).toMatchObject({ tone: 'working', worker: 'CopilotLocal', action: null });
    expect(itemFor(overview, 3)).toMatchObject({ tone: 'needs_dan', action: 'Answer the open question in the issue' });
    expect(overview.counts).toEqual({ needsDan: 1, awaitingTest: 0, working: 1, queued: 2, done: 0, total: 4 });
    expect(overview.items.map((item) => item.tone)).toEqual(['needs_dan', 'working', 'queued', 'queued']);
  });

  it('keeps a failing check yellow while the agent retries and queued with the failure stated once it has given up', () => {
    const pulls = [{ number: 50, body: 'Closes #10', url: 'https://github.com/acme/app/pull/50', draft: false }];
    const prRecords = [{ number: 50, checks: 'failed' as const, taskId: '1' }];
    const retrying = overviewOf({
      issues: [issue(10, { labels: ['CopilotLocal'] })], pulls, prRecords,
      tasks: [task({ attemptCount: 2, pullRequest: { number: 50, url: pulls[0]!.url, state: 'open' } })],
    }).overview;
    expect(itemFor(retrying, 10)).toMatchObject({ tone: 'working', action: null });
    expect(itemFor(retrying, 10).steps.find((step) => step.state === 'current')).toMatchObject({
      id: 'checks', detail: 'Failing — the agent is retrying (attempt 2)',
    });

    const exhausted = overviewOf({
      issues: [issue(10, { labels: ['CopilotLocal'] })], pulls, prRecords,
      tasks: [task({ state: 'NeedsAttention', attemptCount: 3, pullRequest: { number: 50, url: pulls[0]!.url, state: 'open' } })],
    }).overview;
    expect(itemFor(exhausted, 10)).toMatchObject({
      tone: 'queued', headline: 'Checks keep failing after the agent retried', action: null,
    });
    expect(itemFor(exhausted, 10).steps.some((step) => step.state === 'needs_dan')).toBe(false);
    expect(itemFor(exhausted, 10).steps.find((step) => step.state === 'current')?.id).toBe('checks');
  });

  it('keeps a stopped or cancelled task queued with its plain text, and red only for the needs-decision label', () => {
    const { overview } = overviewOf({
      issues: [
        issue(11, { labels: ['CopilotLocal'] }),
        issue(12, { labels: ['CopilotLocal', 'needs-decision'] }),
      ],
      tasks: [
        task({ id: '11', issueNumber: 11, state: 'Cancelled', activity: 'Cancelled', finishedAt: at(-minutes(5)) }),
        task({ id: '12', issueNumber: 12, state: 'Running' }),
      ],
    });
    expect(itemFor(overview, 11)).toMatchObject({ tone: 'queued', headline: 'The task was cancelled', action: null });
    expect(itemFor(overview, 11).steps.some((step) => step.state === 'needs_dan')).toBe(false);
    expect(itemFor(overview, 12)).toMatchObject({ tone: 'needs_dan', action: 'Answer the open question in the issue' });
    expect(overview.counts.needsDan).toBe(1);
  });

  it('counts the same decisions in the board column and the overview, and keeps stopped work out of Needs Dan and out of Ready', () => {
    const pull = (number: number, issueNumber: number) => ({
      number, body: `Closes #${issueNumber}`, url: `https://github.com/acme/app/pull/${number}`, draft: false,
    });
    const pulls = [pull(50, 6), pull(51, 7)];
    const tasks = [
      task({ id: '1', issueNumber: 1, state: 'Cancelled', activity: 'Cancelled' }),
      task({ id: '2', issueNumber: 2, state: 'NeedsAttention', activity: 'Gave up', workerFinished: true, latestSessionEndReason: 'done' }),
      task({ id: '3', issueNumber: 3, state: 'Running', latestSessionEndReason: 'idle_expired' }),
      task({ id: '4', issueNumber: 4, state: 'NeedsAttention', pullRequest: { number: 40, url: 'https://github.com/acme/app/pull/40', state: 'closed' } }),
      task({ id: '5', issueNumber: 5, state: 'Running' }),
      task({ id: '6', issueNumber: 6, state: 'NeedsAttention', pullRequest: { number: 50, url: pulls[0]!.url, state: 'open' } }),
      task({ id: '7', issueNumber: 7, state: 'Running', pullRequest: { number: 51, url: pulls[1]!.url, state: 'open' } }),
      task({ id: '8', issueNumber: 8, state: 'Cancelled', activity: 'Cancelled' }),
    ];
    const { overview, board } = overviewOf({
      issues: [
        issue(1, { labels: ['CopilotLocal'] }), issue(2, { labels: ['CopilotLocal'] }), issue(3, { labels: ['CopilotLocal'] }),
        issue(4, { labels: ['Jarvis'] }), issue(5, { labels: ['CopilotLocal', 'needs-decision'] }),
        issue(6, { labels: ['CopilotLocal'] }), issue(7, { labels: ['CopilotLocal', 'needs-decision'] }),
        issue(8, { labels: ['needs-decision'] }), issue(9, { labels: ['needs-decision'] }),
        issue(10, { state: 'closed', closedAt: at(-minutes(5)), updatedAt: at(-minutes(5)), labels: ['needs-decision'] }),
      ],
      pulls, tasks,
      prRecords: [{ number: 50, checks: 'failed', taskId: '6' }, { number: 51, checks: 'pending', taskId: '7' }],
      evidence: new Map([[10, { pull: null, readAt: now, failed: false }]]),
    });
    const column = (id: string) => board.columns.find((candidate) => candidate.id === id)!.cards.map((card) => card.issue.number).sort((a, b) => a - b);
    const decisions = [5, 7, 8, 9];
    expect(needsDanCards(board)).toEqual(decisions);
    expect(overview.counts.needsDan).toBe(decisions.length);
    expect(overview.items.filter((item) => item.tone === 'needs_dan').map((item) => item.issue.number).sort((a, b) => a - b)).toEqual(decisions);
    // Cancelled, stopped, expired, closed-pull-request and retries-used-up work is waiting on an agent: grey, honest and never dispatchable.
    for (const [number, headline] of [
      [1, 'The task was cancelled'], [2, 'Agent stopped without a pull request'], [3, 'Session expired'],
      [4, 'Pull request closed without merging'], [6, 'Checks are failing and the agent stopped'],
    ] as const) {
      expect(itemFor(overview, number)).toMatchObject({ tone: 'queued', headline, action: null });
    }
    expect(column('backlog')).toEqual([1, 2, 3, 4]);
    expect(column('ready')).toEqual([]);
    // Closed work stays out of both counts, even with the label left on it; closing the issue is not deployment proof.
    expect(column('done')).toEqual([10]);
    expect(itemFor(overview, 10)).toMatchObject({ tone: 'done', headline: 'Closed without a merged pull request', rollout: null, steps: [] });
    expect(tasks.map((record) => record.state)).toEqual(
      ['Cancelled', 'NeedsAttention', 'Running', 'NeedsAttention', 'Running', 'NeedsAttention', 'Running', 'Cancelled']);
  });

  it('counts an issue as working only while its agent turn is executing', () => {
    const { overview } = overviewOf({
      issues: [issue(1), issue(2), issue(3), issue(4, { labels: ['CopilotLocal'] })],
      tasks: [
        task({ id: '1', issueNumber: 1, activity: 'Editing' }),
        task({ id: '2', issueNumber: 2, activity: 'Finishing delivery' }),
        task({ id: '3', issueNumber: 3, activity: 'Editing', latestSessionEndReason: 'done' }),
      ],
    });
    expect([1, 2, 3, 4].map((number) => [itemFor(overview, number).tone, itemFor(overview, number).headline])).toEqual([
      ['working', 'Editing'], ['queued', 'Finishing delivery'], ['queued', 'Claimed — no active work'],
      ['queued', 'Claimed — no active work'],
    ]);
    expect(overview.counts).toMatchObject({ working: 1, queued: 3 });
  });

  it('keeps a draft link without counting it as work unless a live task is behind it', () => {
    const draft = (number: number, ...issues: number[]) => ({
      number, body: issues.map((issueNumber) => `Closes #${issueNumber}`).join('\n'), url: `https://github.com/acme/app/pull/${number}`,
      draft: true,
    });
    const { overview, board } = overviewOf({
      issues: [
        issue(2294, { labels: ['enhancement'] }), issue(2424, { labels: ['enhancement'] }), issue(2523, { labels: ['enhancement'] }),
        issue(10, { labels: ['CopilotLocal'] }), issue(11),
      ],
      pulls: [draft(2501, 2294, 2424, 2523), draft(60, 10), draft(61, 11)],
      tasks: [task({ id: '11', issueNumber: 11 })],
    });
    const column = (id: string) => board.columns.find((candidate) => candidate.id === id)!.cards
      .map((card) => card.issue.number).sort((a, b) => a - b);
    expect(column('backlog')).toEqual([2294, 2424, 2523]);
    expect(column('in_progress')).toEqual([10, 11]);
    expect(column('ready')).toEqual([]);
    expect(overview.counts).toMatchObject({ needsDan: 0, working: 1, queued: 4 });
    for (const number of [2294, 2424, 2523]) {
      expect(itemFor(overview, number)).toMatchObject({
        tone: 'queued', headline: 'Draft pull request #2501 — no active work', action: null, pr: { number: 2501, draft: true },
      });
    }
    expect(itemFor(overview, 10)).toMatchObject({ tone: 'queued', headline: 'Draft pull request #60 — no active work' });
    expect(itemFor(overview, 11)).toMatchObject({ tone: 'working' });
  });

  it('orders by tone, then explicit priority, and reads area and phase from labels, the round branch or the title', () => {
    const { overview } = overviewOf({
      issues: [
        issue(1, { labels: ['priority:low', 'area:daily'] }),
        issue(2, { labels: ['priority:high', 'P3'], title: 'Windows widget' }),
        issue(3, { title: 'Polish the iPhone and Windows home' }),
        issue(4, { labels: ['CopilotLocal'] }),
      ],
      tasks: [task({ id: '4', issueNumber: 4, branch: 'round/windows-2686', priority: 5 })],
    });
    expect(overview.items.map((item) => item.issue.number)).toEqual([4, 2, 3, 1]);
    expect(itemFor(overview, 1).area).toEqual({ name: 'daily', source: 'label' });
    expect(itemFor(overview, 2)).toMatchObject({ area: { name: 'windows', source: 'title' }, phase: 'P3', priority: 'high' });
    expect(itemFor(overview, 3).area).toBeNull();
    expect(itemFor(overview, 4)).toMatchObject({ area: { name: 'windows', source: 'branch' }, priority: 'high' });
  });

  it('names the board queue of unanswered queued work for verdicts=1 only, counted before the list is cut', () => {
    const { detailed, overview } = overviewOf({
      issues: [
        issue(1),
        issue(2, { labels: ['deferred'] }),
        issue(3, { labels: ['test-failed'] }),
        issue(4, { labels: ['awaiting-test', 'deferred'] }),
      ],
    });
    expect(Object.fromEntries(detailed.items.map((item) => [item.issue.number, item.queueSection ?? null])))
      .toEqual({ 1: 'ready', 2: 'backlog', 3: null, 4: null });
    expect(detailed.queueCounts).toEqual({ ready: 1, backlog: 1 });
    expect(overview).not.toHaveProperty('queueCounts');
    expect(overview.items.filter((item) => 'queueSection' in item)).toEqual([]);
    expect([isFactoryOverview(detailed), isFactoryOverview(overview)]).toEqual([true, true]);

    const long = overviewOf({ issues: Array.from({ length: 151 }, (_, index) => issue(index + 1)) }).detailed;
    expect(long).toMatchObject({ truncated: true, queueCounts: { ready: 151, backlog: 0 } });
    expect(long.items).toHaveLength(150);
    expect(isFactoryOverview(long)).toBe(true);
  });

  it('gives the release history the same groups as the counts, over every item', () => {
    const { overview, members } = overviewOf({
      issues: [
        ...Array.from({ length: 151 }, (_, index) => issue(index + 1)),
        issue(200, { labels: ['needs-decision'] }),
        issue(201, { labels: ['awaiting-test', 'area: iphone'] }),
        issue(202, { labels: ['CopilotLocal'] }),
      ],
    });
    const count = (group: string) => members.filter((member) => member.group === group).length;
    expect([count('queued'), count('working'), count('toTest'), count('decision')]).toEqual(
      [overview.counts.queued, overview.counts.working, overview.counts.awaitingTest,
        overview.counts.needsDan - overview.counts.awaitingTest!]);
    expect(members).toHaveLength(154);
    expect(members.find((member) => member.number === 201)).toMatchObject({ group: 'toTest', devices: ['iphone'] });
  });
});

describe('Factory overview tests that wait for Dan', () => {
  const both = ['awaiting-test', 'needs-decision'];
  const pullUrl = (number: number) => `https://github.com/acme/app/pull/${number}`;
  const merged = { number: 77, url: pullUrl(77), state: 'merged' as const };

  it('counts three routine tests apart from decisions, running work and failures, and keeps their deep links', () => {
    const { overview, board } = overviewOf({
      issues: [
        // A claim label and a leftover task must not turn a test into running work.
        issue(2716, { labels: [...both, 'CopilotLocal'], worker: 'CopilotLocal' }),
        issue(2729, { labels: ['awaiting-test'] }),
        issue(2730, { labels: ['Awaiting-Test', 'needs-decision'] }),
        issue(2731, { state: 'closed', closedAt: at(-minutes(5)), updatedAt: at(-minutes(5)), labels: both }),
      ],
      pulls: [{ number: 60, body: 'Closes #2729', url: pullUrl(60), draft: false }],
      tasks: [
        task({ id: '1', issueNumber: 2716 }),
        task({ id: '2', issueNumber: 2729, state: 'NeedsAttention', pullRequest: { number: 60, url: pullUrl(60), state: 'open' } }),
        task({ id: '3', issueNumber: 2730, state: 'Done', activity: 'Done', pullRequest: merged }),
      ],
      prRecords: [{ number: 60, checks: 'passed', taskId: '2' }],
      // 2716 shipped nothing to wait for, and 2730's merge needed no deployment.
      evidence: new Map([
        [2716, { pull: null, readAt: now, failed: false }],
        [2730, mergedEvidence(now, at(-minutes(60)))],
        [2731, { pull: null, readAt: now, failed: false }],
      ]),
      actions: new Map([[sha, null]]), deployNeeds: new Map([[sha, 'not_needed']]),
    });

    expect(isFactoryOverview(overview)).toBe(true);
    expect(needsDanCards(board)).toEqual([2716, 2729, 2730]);
    expect(overview.counts).toMatchObject({ needsDan: 3, awaitingTest: 3, working: 0, queued: 0, done: 1, total: 4 });
    for (const number of [2716, 2729, 2730]) {
      expect(itemFor(overview, number)).toMatchObject({
        tone: 'needs_dan', awaitingTest: true, worker: null, headline: 'Ready for your test',
        action: 'Try it and say whether it works', issue: { url: `https://github.com/acme/app/issues/${number}` },
      });
      expect(itemFor(overview, number).steps.some((step) => step.state === 'needs_dan')).toBe(false);
    }
    expect([2716, 2729, 2730].map((number) => itemFor(overview, number).taskId)).toEqual(['1', '2', '3']);
    expect(itemFor(overview, 2729).pr).toMatchObject({ number: 60, url: pullUrl(60) });
    expect(itemFor(overview, 2731)).not.toHaveProperty('awaitingTest');
    expect(overview.drift).toEqual([]);
    const cards = board.columns.find((column) => column.id === 'needs_dan')!.cards;
    expect(cards.map((card) => [card.issue.worker, card.task?.activity]))
      .toEqual(cards.map(() => [null, 'Ready for your test']));
  });

  it('counts a delivered preview despite failing checks, and keeps a failed deployment and a deferred item queued with their reason', () => {
    const failed: ReleaseViewRecords = {
      releases: [{ id: 'r1', version: '1', sha, status: 'failed', createdAt: at(-minutes(5)), releasedAt: null }],
      pullRequests: [],
      workflowRuns: [{
        id: 'w1', workflow: 'Deploy', trigger: 'push', headSha: sha, status: 'completed', conclusion: 'failure',
        startedAt: at(-minutes(5)), completedAt: at(-minutes(4)), releaseId: 'r1', pullRequestNumber: null, taskId: null,
      }],
      deployments: [],
    };
    const { overview } = overviewOf({
      issues: [
        issue(1, { labels: ['awaiting-test'], updatedAt: at(-minutes(1)) }),
        issue(2, { labels: ['needs-decision'] }),
        issue(3, { labels: ['CopilotLocal'] }),
        issue(4, { labels: [...both, 'deferred'] }),
        issue(5, { labels: ['awaiting-test'] }),
      ],
      pulls: [{ number: 65, body: 'Closes #5', url: pullUrl(65), draft: true }],
      tasks: [task({ id: '1', issueNumber: 1, state: 'Done', activity: 'Done', pullRequest: merged })],
      prRecords: [{ number: 65, checks: 'failed' }],
      evidence: new Map([[1, mergedEvidence(now, at(-minutes(5)))]]),
      records: failed,
    });

    expect(isFactoryOverview(overview)).toBe(true);
    expect(overview.counts).toMatchObject({ needsDan: 2, awaitingTest: 1, working: 0, queued: 3 });
    expect(overview.items.slice(0, 2).map((item) => item.issue.number)).toEqual([2, 5]);
    expect(itemFor(overview, 1)).toMatchObject({
      tone: 'queued', headline: 'The deployment of the merged work failed', action: null, rollout: { status: 'failed' },
    });
    expect(itemFor(overview, 4)).toMatchObject({ tone: 'queued', headline: 'Deferred', action: null });
    expect(itemFor(overview, 5)).toMatchObject({
      tone: 'needs_dan', awaitingTest: true, headline: 'Ready for your test', pr: { number: 65, checks: 'failing' },
    });
    for (const number of [1, 2, 4]) expect(itemFor(overview, number)).not.toHaveProperty('awaitingTest');
  });

  it('offers a test whose checks fail or delivery is unread, but not one deploying or blocked, with or without a Factory task', () => {
    const labels = ['awaiting-test'];
    const { overview, board } = overviewOf({
      issues: [
        issue(1, { labels }), issue(2, { labels }), issue(3, { labels }), issue(4, { labels }),
        issue(5, { labels, blockedBy: [3], blockedByCount: 1 }),
      ],
      pulls: [
        { number: 60, body: 'Closes #1', url: pullUrl(60), draft: false },
        { number: 61, body: 'Closes #4', url: pullUrl(61), draft: false },
      ],
      tasks: [
        task({ id: '1', issueNumber: 1, pullRequest: { number: 60, url: pullUrl(60), state: 'open' } }),
        task({ id: '4', issueNumber: 4, pullRequest: { number: 59, url: pullUrl(59), state: 'merged' } }),
      ],
      prRecords: [{ number: 60, checks: 'failed', taskId: '1' }, { number: 61, checks: 'passed', taskId: '4' }],
      evidence: new Map([[2, mergedEvidence(now, at(-minutes(5)))], [3, { pull: null, readAt: now, failed: true }]]),
    });

    expect(issuesNeedingEvidence(board, new Map(), now).map((card) => card.issue.number).sort()).toEqual([2, 3, 5]);
    expect([1, 2, 3, 4, 5].map((number) => itemFor(overview, number).tone))
      .toEqual(['needs_dan', 'queued', 'needs_dan', 'needs_dan', 'queued']);
    expect(itemFor(overview, 2).headline).toBe('Merged — deploying to production');
    expect(itemFor(overview, 5).headline).toBe('Blocked by #3');
    expect(overview.counts).toMatchObject({ needsDan: 3, awaitingTest: 3, working: 0, queued: 2 });
  });
});

describe('Factory overview delivery', () => {
  const closedAt = at(-minutes(5));
  const closed = issue(20, { state: 'closed', closedAt, updatedAt: closedAt, labels: ['CopilotLocal'] });
  const deploying: ReleaseViewRecords = {
    releases: [{ id: 'r1', version: '1', sha, status: 'building', createdAt: closedAt, releasedAt: null }],
    pullRequests: [],
    workflowRuns: [{
      id: 'w1', workflow: 'Deploy', trigger: 'push', headSha: sha, status: 'in_progress', conclusion: null,
      startedAt: closedAt, completedAt: null, releaseId: 'r1', pullRequestNumber: null, taskId: null,
    }],
    deployments: [],
  };
  const live: ReleaseViewRecords = {
    releases: [{ id: 'r1', version: '1', sha, status: 'released', createdAt: closedAt, releasedAt: at(-minutes(1)) }],
    pullRequests: [],
    workflowRuns: [{ ...deploying.workflowRuns[0]!, status: 'completed', conclusion: 'success', completedAt: at(-minutes(1)) }],
    deployments: [{ id: 'd1', releaseId: 'r1', environment: 'production', status: 'success', at: at(-minutes(1)) }],
  };

  it('waits in grey while the deployment runs after the worker has exited, then turns green once production confirms', () => {
    const evidence = new Map([[20, mergedEvidence()]]);
    const pending = overviewOf({ issues: [closed], evidence, records: deploying }).overview;
    expect(itemFor(pending, 20)).toMatchObject({
      tone: 'queued', headline: 'Merged — deploying to production',
      rollout: { status: 'pending', basis: 'exact' },
    });
    expect(itemFor(pending, 20).steps.map((step) => step.state)).toEqual([
      'complete', 'complete', 'complete', 'complete', 'complete', 'complete', 'current',
    ]);
    expect(pending.counts.done).toBe(0);

    const verified = overviewOf({ issues: [closed], evidence, records: live }).overview;
    expect(itemFor(verified, 20)).toMatchObject({
      tone: 'done', headline: 'Merged and live — PR #77', rollout: { status: 'verified', basis: 'exact' },
    });
    expect(itemFor(verified, 20).steps.every((step) => step.state === 'complete')).toBe(true);
  });

  it('keeps a closed approved app delivery that only refers to the issue as it was proven', () => {
    const approved = { ...closed, labels: ['test-approved', 'area:iphone', 'area:backend'] };
    const delivery = {
      number: 78, url: 'https://github.com/acme/app/pull/78', checks: 'passing' as const, mergeSha: sha, mergedAt: closedAt,
      baseBranch: 'main',
    };
    const { detailed } = overviewOf({
      issues: [approved], records: live, evidence: new Map([[20, { pull: null, readAt: now, failed: false }]]),
      display: {
        notes: new Map(), refs: new Map(), unread: new Set(),
        approved: new Map([[20, { delivery, outside: null, unknown: false }]]),
      },
    });
    expect(itemFor(detailed, 20)).toMatchObject({
      tone: 'done', testVerdict: 'approved', pr: { number: 78 }, rollout: { status: 'verified' },
    });
  });

  it('queues a failed deployment of the merge with the failure stated and no ask of Dan', () => {
    const failed: ReleaseViewRecords = {
      ...deploying,
      releases: [{ ...deploying.releases[0]!, status: 'failed' }],
      workflowRuns: [{ ...deploying.workflowRuns[0]!, status: 'completed', conclusion: 'failure' }],
    };
    const { overview } = overviewOf({ issues: [closed], evidence: new Map([[20, mergedEvidence()]]), records: failed });
    expect(itemFor(overview, 20)).toMatchObject({
      tone: 'queued', headline: 'The deployment of the merged work failed', action: null, rollout: { status: 'failed' },
    });
    expect(itemFor(overview, 20).steps.some((step) => step.state === 'needs_dan')).toBe(false);
    expect(overview.counts.needsDan).toBe(0);
  });

  it('keeps a verified delivery done while its issue is still open, and tells an unfinished one as it is', () => {
    const merged = task({
      id: '22', issueNumber: 22, state: 'Done', activity: 'Done', finishedAt: at(-minutes(6)),
      pullRequest: { number: 77, url: 'https://github.com/acme/app/pull/77', state: 'merged' },
    });
    const open = issue(22, { labels: ['CopilotLocal'] });
    const evidence = new Map([[22, mergedEvidence(now, closedAt)]]);
    const delivered = overviewOf({ issues: [open], tasks: [merged], evidence, records: live }).overview;
    expect(itemFor(delivered, 22)).toMatchObject({ tone: 'done', headline: 'Merged and live — PR #77', rollout: { status: 'verified' } });
    expect(delivered.drift).toEqual([{
      kind: 'task_issue', issue: 22, detail: 'Task 22 is done but issue #22 is still open',
    }]);

    const rolling = overviewOf({ issues: [open], tasks: [merged], evidence, records: deploying }).overview;
    expect(itemFor(rolling, 22)).toMatchObject({ tone: 'queued', headline: 'Merged — deploying to production' });

    const unread = overviewOf({ issues: [open], tasks: [merged], records: live }).overview;
    expect(itemFor(unread, 22).tone).not.toBe('done');
    expect(itemFor(unread, 22).tone).not.toBe('needs_dan');

    const decided = issue(22, { labels: ['CopilotLocal', 'needs-decision'] });
    // The decision label outranks a verified delivery: Dan still has to answer the open issue.
    for (const records of [live, deploying]) {
      const { overview, board } = overviewOf({ issues: [decided], tasks: [merged], evidence, records });
      expect(itemFor(overview, 22)).toMatchObject({ tone: 'needs_dan', action: 'Answer the open question in the issue' });
      expect(needsDanCards(board)).toEqual([22]);
    }
  });

  it('never goes green on unread, failed or capped delivery evidence and says the answer is stale', () => {
    const missing = overviewOf({ issues: [closed], records: live }).overview;
    expect(itemFor(missing, 20)).toMatchObject({ tone: 'queued', stale: true });
    expect(missing.stale).toBe(true);
    expect(missing.counts.done).toBe(0);

    const failed = overviewOf({
      issues: [closed], records: live, evidence: new Map([[20, { pull: null, readAt: now, failed: true }]]),
    }).overview;
    expect(itemFor(failed, 20)).toMatchObject({ tone: 'queued', stale: true });

    const oldAnswer = overviewOf({
      issues: [closed], records: live, evidence: new Map([[20, { pull: null, readAt: now - minutes(45), failed: false }]]),
    }).overview;
    expect(itemFor(oldAnswer, 20)).toMatchObject({ tone: 'done', stale: true });
    expect(overviewOf({ issues: [closed], records: live, evidence: new Map([[20, mergedEvidence(now - minutes(45))]]) })
      .overview.items[0]!.stale).toBe(false);
  });

  it('asks for the run and then the changed files of a quiet merge, and goes green only when the files need no deploy', () => {
    const quiet = issue(21, { state: 'closed', closedAt: at(-rolloutGraceMs - minutes(5)), updatedAt: at(-minutes(40)) });
    const evidence = new Map([[21, mergedEvidence()]]);
    const first = overviewOf({ issues: [quiet], evidence });
    expect(first.actionsLookups).toEqual([sha]);
    expect(itemFor(first.overview, 21)).toMatchObject({ tone: 'queued', rollout: { status: 'unknown', basis: 'no_deploy_run' } });

    const noRun = overviewOf({ issues: [quiet], evidence, actions: new Map([[sha, null]]) });
    expect(noRun.deployNeedLookups).toEqual([{ sha, number: 77 }]);
    expect(itemFor(noRun.overview, 21).tone).toBe('queued');

    for (const [need, detail] of [
      ['needed', 'A changed file needs a deployment but no Deploy run was found'],
      ['unknown', 'Could not confirm that no deployment was needed'],
    ] as const) {
      const built = overviewOf({ issues: [quiet], evidence, actions: new Map([[sha, null]]), deployNeeds: new Map([[sha, need]]) });
      expect(itemFor(built.overview, 21)).toMatchObject({
        tone: 'queued', headline: 'Merged — deployment not confirmed yet', rollout: { status: 'unknown', detail },
      });
      expect(built.overview.counts.done).toBe(0);
      expect(built.deployNeedLookups).toEqual([]);
    }

    const docsOnly = overviewOf({ issues: [quiet], evidence, actions: new Map([[sha, null]]), deployNeeds: new Map([[sha, 'not_needed']]) });
    expect(itemFor(docsOnly.overview, 21)).toMatchObject({
      tone: 'done', headline: 'Merged, no deployment needed — PR #77', rollout: { status: 'not_required' },
    });
    expect(docsOnly.actionsLookups).toEqual([]);
  });

  it('never calls a merge into a round branch delivered, whatever the changed files say', () => {
    const quiet = issue(21, { state: 'closed', closedAt: at(-rolloutGraceMs - minutes(5)), updatedAt: at(-minutes(40)) });
    for (const base of ['round/windows-1', undefined]) {
      const built = overviewOf({
        issues: [quiet], evidence: new Map([[21, mergedEvidence(now, undefined, base ?? '')]]),
        actions: new Map([[sha, null]]), deployNeeds: new Map([[sha, 'not_needed']]),
      });
      expect(itemFor(built.overview, 21)).toMatchObject({
        tone: 'queued', rollout: { status: 'unknown' },
        headline: base ? `PR #77 merged into ${base} — not in main yet` : 'PR #77 merged — delivery not confirmed',
      });
      expect(built.overview.counts.done).toBe(0);
      expect(built.actionsLookups).toEqual([]);
      expect(built.deployNeedLookups).toEqual([]);
    }
  });

  it('shows a blocked label and blocked-by links grey with the reason, and red only for an open decision', () => {
    const { overview, board } = overviewOf({
      issues: [
        issue(1, { labels: ['blocked'] }),
        issue(2, { labels: ['CopilotLocal'], blockedBy: [1], blockedByCount: 1 }),
        issue(3, { labels: ['blocked', 'needs-decision'] }),
      ],
      tasks: [task({ id: '2', issueNumber: 2, state: 'Cancelled', activity: 'Cancelled' })],
    });
    expect(itemFor(overview, 1)).toMatchObject({ tone: 'queued', headline: 'Labelled blocked', action: null });
    expect(itemFor(overview, 2)).toMatchObject({ tone: 'queued', headline: 'The task was cancelled', action: null });
    expect(itemFor(overview, 3)).toMatchObject({ tone: 'needs_dan' });
    const column = (number: number) => board.columns.find((entry) => entry.cards.some((card) => card.issue.number === number))!.id;
    expect([column(1), column(2), column(3)]).toEqual(['backlog', 'backlog', 'needs_dan']);
    expect(overview.counts.needsDan).toBe(1);
  });

  it('counts a later live release as delivery when a newer deploy cancelled this merge', () => {
    const later = 'd'.repeat(40);
    const records: ReleaseViewRecords = {
      releases: [
        { id: 'r1', version: '1', sha, status: 'building', createdAt: closedAt, releasedAt: null },
        { id: 'r2', version: '2', sha: later, status: 'released', createdAt: at(-minutes(2)), releasedAt: at(-minutes(1)) },
      ],
      pullRequests: [],
      workflowRuns: [{ ...deploying.workflowRuns[0]!, status: 'completed', conclusion: 'cancelled' }],
      deployments: [{ id: 'd2', releaseId: 'r2', environment: 'production', status: 'success', at: at(-minutes(1)) }],
    };
    const onMain = { baseBranch: 'main', defaultBranch: 'main' };
    expect(resolveRollout({ mergeSha: sha, mergedAt: Date.parse(closedAt), now, records, ...onMain })).toMatchObject({
      status: 'verified', basis: 'later_release', sha: later,
    });
    // A later release on main says nothing about a commit that was merged into another branch.
    expect(resolveRollout({
      mergeSha: sha, mergedAt: Date.parse(closedAt), now, records, baseBranch: 'round/windows-1', defaultBranch: 'main',
    })).not.toMatchObject({ status: 'verified' });

    const notLive: ReleaseViewRecords = { ...records, releases: [records.releases[0]!], deployments: [] };
    const newer = { ...deploying.workflowRuns[0]!, id: 'w2', headSha: later, startedAt: at(-minutes(2)) };
    expect(resolveRollout({
      mergeSha: sha, mergedAt: Date.parse(closedAt), now,
      records: { ...notLive, workflowRuns: [records.workflowRuns[0]!, newer] }, ...onMain,
    })).toMatchObject({ status: 'pending', basis: 'later_release' });
    expect(resolveRollout({
      mergeSha: sha, mergedAt: Date.parse(closedAt), now,
      records: { ...notLive, workflowRuns: [records.workflowRuns[0]!, { ...newer, status: 'completed', conclusion: 'failure' }] }, ...onMain,
    })).toMatchObject({ status: 'failed', basis: 'later_release' });
  });

  it('asks GitHub when a green deploy run has no production record, and trusts only a confirmed success', () => {
    const lost: ReleaseViewRecords = {
      ...deploying,
      releases: [],
      workflowRuns: [{
        ...deploying.workflowRuns[0]!, status: 'completed', conclusion: 'success',
        completedAt: at(-rolloutGraceMs - minutes(1)),
      }],
    };
    const input = {
      mergeSha: sha, mergedAt: now - rolloutGraceMs - minutes(10), now, records: lost, baseBranch: 'main', defaultBranch: 'main',
    };
    expect(resolveRollout(input)).toMatchObject({ status: 'unknown', needsActionsLookup: true });
    const run = (conclusion: 'success' | 'failure') => ({ status: 'completed', conclusion }) as GitHubActionsDeploymentRun;
    expect(resolveRollout({ ...input, actionsRun: run('success') })).toMatchObject({
      status: 'verified', needsActionsLookup: false,
    });
    expect(resolveRollout({ ...input, actionsRun: null })).toMatchObject({ status: 'unknown', needsActionsLookup: false });
    expect(resolveRollout({ ...input, mergedAt: now - minutes(5), records: {
      ...lost, workflowRuns: [{ ...lost.workflowRuns[0]!, completedAt: at(-minutes(2)) }],
    } })).toMatchObject({ status: 'pending' });
  });

  it('keeps only issues closed inside the two-day window and reports drift between task and issue', () => {
    const stale = issue(30, { state: 'closed', closedAt: at(-50 * 3_600_000), updatedAt: at(-50 * 3_600_000) });
    const orphan = issue(31, { state: 'closed', closedAt, updatedAt: closedAt });
    const board = createFactoryBoard('1', 'acme/app', { issues: [stale, orphan], pullRequests: [] },
      [task({ id: '31', issueNumber: 31 })], [], now);
    expect(issuesNeedingEvidence(board, new Map([['31', task({ id: '31', issueNumber: 31 })]]), now)
      .map((card) => card.issue.number)).toEqual([31]);
    const { overview } = overviewOf({
      issues: [stale, orphan], tasks: [task({ id: '31', issueNumber: 31 })],
      evidence: new Map([[31, { pull: null, readAt: now, failed: false }]]),
    });
    expect(overview.items.map((item) => item.issue.number)).toEqual([31]);
    expect(overview.drift).toEqual([{
      kind: 'task_issue', issue: 31, detail: 'Issue #31 is closed but task 31 is still Running',
    }]);
    expect(itemFor(overview, 31)).toMatchObject({ tone: 'done', headline: 'Closed without a merged pull request', steps: [] });
  });
});
