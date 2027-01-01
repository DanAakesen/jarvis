import { readFile } from 'node:fs/promises';
import type { FastifyRequest } from 'fastify';
import { expect, it, vi } from 'vitest';
import { isFactoryBoard, type FactoryBoard } from '@jarvis/contracts';
import { createFactoryBoard, createGitHubFactoryBoardReader, FactoryBoardCache } from './board.js';
import { evaluateDeployNeed } from './deploy-need.js';
import { pullRequestTools } from './pull-request-tools.js';
import { workStatusReadout } from './work-status-readout.js';

const head = 'a'.repeat(40);
function response(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}

// This repository's own Deploy workflows: a rewrite the evaluator cannot read fails here instead of leaving every merge unconfirmed.
const mergeSha = 'c'.repeat(40);
const workflow = (name: string) => readFile(new URL(`../../../../.github/workflows/${name}`, import.meta.url), 'utf8');

it.each([
  { name: 'documentation and client changes', files: ['README.md', 'docs/runbook.md', 'apps/ios/Jarvis/App.swift'], need: 'not_needed' },
  { name: 'a production change among documentation', files: ['docs/runbook.md', 'apps/backend/src/app.ts'], need: 'needed' },
  { name: 'a Runner change', files: ['runner/src/runner.ts'], need: 'needed' },
  { name: 'Markdown that Deploy takes explicitly', files: ['docs/features.md'], need: 'needed' },
  { name: 'a file renamed out of production', files: ['docs/old.ts'], previous: 'apps/backend/src/old.ts', need: 'needed' },
  { name: 'an incomplete changed-file list', files: ['docs/runbook.md'], total: 2, need: 'unknown' },
  { name: 'more changed files than can be listed', files: ['docs/runbook.md'], total: 5000, need: 'unknown' },
  { name: 'a merge into a round branch', files: ['docs/runbook.md'], base: 'round/windows-1', need: 'unknown' },
  { name: 'a pull request that is not merged', files: ['docs/runbook.md'], merged: false, need: 'unknown' },
])('reads whether a merge needed a deployment from $name', async ({ files, previous, total, base, merged, need }) => {
  const contents = new Map(await Promise.all(['deploy.yml', 'runner-deploy.yml']
    .map(async (name) => [name, Buffer.from(await workflow(name)).toString('base64')] as const)));
  const reader = createGitHubFactoryBoardReader(async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/pulls/7')) return response({
      number: 7, merged: merged ?? true, merge_commit_sha: mergeSha, base: { ref: base ?? 'main' }, changed_files: total ?? files.length,
    });
    if (url.pathname.endsWith('/pulls/7/files')) {
      return response(files.map((filename) => ({ filename, ...(previous ? { previous_filename: previous } : {}) })));
    }
    if (url.pathname.endsWith('/contents/.github/workflows')) {
      return response(['ci.yml', ...contents.keys()].map((name) => ({ type: 'file', name })));
    }
    const content = contents.get(url.pathname.split('/').at(-1)!);
    if (content && url.searchParams.get('ref') === mergeSha) return response({ encoding: 'base64', content });
    throw new Error(`Unexpected GitHub request: ${url.href}`);
  });

  await expect(reader.readDeployNeed!('acme/app', 'token', { number: 7, mergeSha, defaultBranch: 'main' })).resolves.toBe(need);
});

it('never answers that no deployment was needed when a Deploy trigger cannot be read', async () => {
  const deploy = await workflow('deploy.yml');
  for (const unreadable of [
    'on: [push]\n', 'on:\n  workflow_run:\n    workflows: [CI]\n', 'on:\n  push:\n    paths-ignore:\n      - docs/**\n',
  ]) {
    expect(evaluateDeployNeed([deploy, unreadable], ['docs/runbook.md'], 'main')).toBe('unknown');
  }
  expect(evaluateDeployNeed(['on:\n  push:\n    branches: [main]\n'], ['docs/runbook.md'], 'main')).toBe('needed');
  expect(evaluateDeployNeed(['on:\n  workflow_dispatch:\n'], ['docs/runbook.md'], 'main')).toBe('unknown');
});

it('parses each pull request body once, however many issues the board holds', () => {
  const issues = Array.from({ length: 300 }, (_, index) => ({
    number: index + 1, url: `https://github.com/acme/app/issues/${index + 1}`, title: 'Issue', taskCode: null, labels: [],
    worker: null, state: 'open' as const, updatedAt: '2026-01-01T00:00:00.000Z', closedAt: null,
    blockedBy: [], blockedByCount: 0, body: null,
  }));
  const pullRequests = [7, 8].map((number) => ({
    number, body: `Closes #${number}`, url: `https://github.com/acme/app/pull/${number}`, draft: false,
  }));
  const matchAll = vi.spyOn(String.prototype, 'matchAll');
  const board = createFactoryBoard('1', 'acme/app', { issues, pullRequests }, [], []);
  const parses = matchAll.mock.calls.length;
  matchAll.mockRestore();
  expect(board.columns.flatMap((column) => column.cards).filter((card) => card.pr)).toHaveLength(2);
  expect(parses).toBe(pullRequests.length);
});

it('answers earlier readers without a newer load but marked stale, and later readers from one newer load', async () => {
  let settling = false;
  const cache: FactoryBoardCache = new FactoryBoardCache(() => {
    // The first clock read after a load resolves is the cache storing it, before any reader has its answer.
    if (settling) {
      settling = false;
      queueMicrotask(() => { cache.invalidate('2'); });
    }
    return 0;
  });
  const finish: ((fetchedAt: string) => void)[] = [];
  const load = vi.fn(() => new Promise<FactoryBoard>((resolve) => {
    finish.push((fetchedAt) => resolve({ project: { id: '2', repo: 'acme/app' }, fetchedAt, stale: false, columns: [] }));
  }));
  const answers = async (reads: ReturnType<FactoryBoardCache['get']>[]) =>
    (await Promise.all(reads)).map(({ board, stale }) => [board.fetchedAt, stale]);

  const early = [cache.get('2', load), cache.get('2', load)];
  cache.invalidate('2');
  const late = [cache.get('2', load), cache.get('2', load)];
  expect(load).toHaveBeenCalledTimes(1);
  finish[0]!('first');
  expect(await answers(early)).toEqual([['first', true], ['first', true]]);
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  finish[1]!('second');
  expect(await answers(late)).toEqual([['second', false], ['second', false]]);
  expect(load).toHaveBeenCalledTimes(2);

  cache.invalidate('2');
  const overtaken = cache.get('2', load);
  settling = true;
  finish[2]!('third');
  expect(await answers([overtaken])).toEqual([['third', true]]);
  expect(load).toHaveBeenCalledTimes(3);
});

it('keeps required checks pending and reports rules, review, and live queue evidence for the PR head', async () => {
  const reader = createGitHubFactoryBoardReader(async (input) => {
    const url = String(input);
    if (url.endsWith('/pulls/7')) return response({
      number: 7, state: 'open', merged: false, merge_commit_sha: null, html_url: 'https://github.com/acme/app/pull/7',
      created_at: '2026-01-01T00:00:00Z',
      title: 'Delivery', body: null, draft: false, head: { sha: head, ref: 'feature' },
      base: { ref: 'main' }, mergeable_state: 'clean',
    });
    if (url.includes(`/commits/${head}/check-runs`)) return response({
      total_count: 1, check_runs: [{ name: 'build', status: 'completed', conclusion: 'success' }],
    });
    if (url.endsWith(`/commits/${head}/status`)) return response({ total_count: 0, statuses: [], state: 'success' });
    if (url.endsWith('/rules/branches/main')) return response([
      { type: 'merge_queue' },
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'unit' }] } },
    ]);
    if (url.endsWith('/graphql')) return response({ data: { repository: { pullRequest: {
      headRefOid: head, baseRefName: 'main', reviewDecision: 'REVIEW_REQUIRED',
      url: 'https://github.com/acme/app/pull/7', mergeQueueEntry: { state: 'QUEUED', position: 1 },
      baseRef: { branchProtectionRule: { pattern: 'main', requiresApprovingReviews: true,
        requiredApprovingReviewCount: 1, requiresStatusChecks: true, requiredStatusCheckContexts: ['legacy'] } },
    } } } });
    throw new Error(`Unexpected GitHub request: ${url}`);
  });

  const pull = await reader.readPullRequest!('acme/app', 'token', 7);
  expect(pull).toMatchObject({ baseBranch: 'main', rulesVerified: true, mergeQueueRequired: true,
    inMergeQueue: true, reviewDecision: 'REVIEW_REQUIRED', reviewRequired: true,
    checks: 'pending', checksIncomplete: true, requiredChecks: ['unit', 'legacy'] });
  expect(pull.checkRuns).toContainEqual({ name: 'unit', state: 'pending', conclusion: null, url: null, runId: null });
});

function checkFixture(conclusions: (string | null)[], extraChecks = 0, extraWorkflows = 0): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (url.endsWith('/pulls/9')) return response({
      number: 9, state: 'open', merged: false, merge_commit_sha: null,
      html_url: 'https://github.com/acme/app/pull/9', title: 'Search', body: null, draft: conclusions.includes('skipped'), mergeable: true,
      created_at: '2026-01-01T00:00:00Z', head: { sha: head, ref: 'feature' }, base: { ref: 'main' },
      mergeable_state: 'clean',
    });
    if (url.includes(`/commits/${head}/check-runs`)) return response({
      total_count: conclusions.length + extraChecks,
      check_runs: conclusions.map((conclusion, i) => ({
        id: 21 + i, name: 'UNTRUSTED', status: conclusion === 'running' ? 'in_progress' : 'completed',
        conclusion: conclusion === 'running' ? null : conclusion, check_suite: { id: 42 },
        details_url: 'https://github.com/acme/app/actions/runs/84/job/21',
      })),
    });
    if (url.includes(`/actions/runs?head_sha=${head}`)) return response({
      total_count: 1 + extraWorkflows,
      workflow_runs: [{ id: 84, check_suite_id: 42, name: 'UNTRUSTED', status: 'completed', conclusion: 'success' }],
    });
    if (url.endsWith(`/commits/${head}/status`)) return response({ total_count: 0, statuses: [], state: 'success' });
    if (url.endsWith('/rules/branches/main')) return response([]);
    if (url.endsWith('/graphql')) return response({ data: { repository: { pullRequest: {
      headRefOid: head, baseRefName: 'main', reviewDecision: null,
      baseRef: { branchProtectionRule: null },
      closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: false } },
    } } } });
    throw new Error(`Unexpected GitHub request: ${url}`);
  };
}

it('preserves verified empty checks as pending and exposes PR age for the no-check grace', async () => {
  const reader = createGitHubFactoryBoardReader(checkFixture([]));
  const pull = await reader.readPullRequest!('acme/app', 'token', 9);
  expect(pull).toMatchObject({ checks: 'pending', checksRequired: false, rulesVerified: true,
    openedAt: '2026-01-01T00:00:00Z' });
  expect(pull.checksIncomplete).toBeUndefined();
  expect(pull.checksObserved).toBeUndefined();
});

async function readChecks(fetchImpl: typeof fetch) {
  const stub = vi.spyOn(globalThis, 'fetch').mockImplementation(fetchImpl);
  try {
    const token = async () => 'token';
    const request = { server: { githubAppTokenIssuer: {
      issueForRepositoryRead: token, issueForActions: token, issueForChecks: token,
    } } } as unknown as FastifyRequest;
    const input = { number: 9 };
    const read = async (name: string) => {
      const tool = pullRequestTools.find((item) => item.name === name)!;
      const result = await tool.execute(input, request, new AbortController().signal);
      return { result, en: tool.readout!(result, input, 'en'), da: tool.readout!(result, input, 'da') };
    };
    const board = await createGitHubFactoryBoardReader(fetchImpl).readPullRequest!('acme/app', 'token', 9);
    const status = { verdict: 'in_progress', partial: false, pullRequests: [board] };
    const work = { en: workStatusReadout(status, {}, 'en'), da: workStatusReadout(status, {}, 'da') };
    return { board, work, pull: await read('pr_get'), list: await read('checks_list') };
  } finally { stub.mockRestore(); }
}

it.each(['cancelled', 'stale', 'failure', 'timed_out', 'startup_failure', 'action_required'])(
  'keeps %s visible from the PR head to the no-model readouts and log lookup', async conclusion => {
    const { board, work, pull, list } = await readChecks(checkFixture([conclusion]));
    expect(board).toMatchObject({ checks: 'failed', checkRuns: [{ state: 'failed', conclusion, runId: 84 }] });
    expect(pull.en).not.toContain('none failed');
    expect(pull.da).not.toContain('ingen fejlede');
    expect(pull.result).toMatchObject({ checks: { failing: 1, failures: [
      { name: 'UNTRUSTED', conclusion, checkRunId: 21, runId: 84 },
    ] } });
    expect(list.result).toMatchObject({ checks: [{ name: 'UNTRUSTED', conclusion, id: 21, runId: 84 }] });
    for (const readout of [pull, list, work]) {
      expect(readout.en).toContain(conclusion === 'cancelled' || conclusion === 'stale' ? conclusion : 'failed');
      expect(readout.da).toContain(conclusion === 'cancelled' ? 'annulleret' : conclusion === 'stale' ? 'forældet' : 'fejlede');
      expect([readout.en, readout.da].join(' ')).not.toContain('UNTRUSTED');
    }
  },
);

it.each([
  { runs: ['success'], state: 'passed', en: '1 passed', da: '1 bestået' },
  { runs: ['neutral'], state: 'pending', en: '1 neutral', da: '1 neutralt resultat' },
  { runs: ['skipped', 'skipped'], state: 'pending', en: '2 skipped', da: '2 sprunget over' },
  { runs: ['running'], state: 'pending', en: '1 pending', da: '1 afventer' },
  { runs: ['success', 'skipped'], state: 'passed', en: '1 skipped, 1 passed', da: '1 sprunget over, 1 bestået' },
  { runs: ['success', 'cancelled', 'stale', 'running', 'skipped', 'failure'], state: 'failed',
    en: '1 failed, 1 cancelled, 1 stale, 1 pending, 1 skipped, 1 passed',
    da: '1 fejlede, 1 annulleret, 1 forældet, 1 afventer, 1 sprunget over, 1 bestået' },
])('distinguishes actual successes on the board and in both readouts for $runs', async ({ runs, state, en, da }) => {
  const { board, work, pull, list } = await readChecks(checkFixture(runs));
  if (runs.includes('skipped')) {
    expect(work.en).toContain('skipped');
    expect(work.da).toContain('sprunget over');
  }
  const passed = runs.filter(value => value === 'success').length;
  expect(board.checks).toBe(state);
  expect(board.checkRuns?.filter(run => run.state === 'passed')).toHaveLength(passed);
  expect(pull.result).toMatchObject({ checks: { total: runs.length, passed,
    skipped: runs.filter(value => value === 'skipped').length, pending: runs.filter(value => value === 'running').length } });
  for (const readout of [pull, list]) {
    expect(readout.en).toContain(en);
    expect(readout.da).toContain(da);
    if (!passed) expect([readout.en, readout.da].join(' ')).not.toMatch(/passed|bestået/u);
  }
});

it.each([
  { runs: [null], extraChecks: 0, extraWorkflows: 0 },
  { runs: ['success', 'unrecognized'], extraChecks: 0, extraWorkflows: 0 },
  { runs: ['success'], extraChecks: 1, extraWorkflows: 0 },
  { runs: ['success'], extraChecks: 0, extraWorkflows: 1 },
])('keeps incomplete evidence uncertain for %o', async ({ runs, extraChecks, extraWorkflows }) => {
  const { board, pull, list } = await readChecks(checkFixture(runs, extraChecks, extraWorkflows));
  // Only the tools request the extra workflow list for log lookup.
  if (!extraWorkflows) expect(board).toMatchObject({ checks: 'pending', checksIncomplete: true });
  for (const readout of [pull, list]) {
    expect(readout.en).toContain('overall status is unknown');
    expect(readout.da).toContain('samlede status er ukendt');
  }
});

it('does not claim a merged head when GraphQL evidence belongs to a different commit', async () => {
  const reader = createGitHubFactoryBoardReader(async (input) => {
    const url = String(input);
    if (url.endsWith('/pulls/8')) return response({
      number: 8, state: 'open', merged: false, merge_commit_sha: null, html_url: 'https://github.com/acme/app/pull/8',
      title: 'Delivery', body: null, draft: false, head: { sha: head, ref: 'feature' }, base: { ref: 'main' },
    });
    if (url.includes(`/commits/${head}/check-runs`)) return response({ total_count: 1,
      check_runs: [{ name: 'build', status: 'completed', conclusion: 'success' }] });
    if (url.endsWith(`/commits/${head}/status`)) return response({ total_count: 0, statuses: [], state: 'success' });
    if (url.endsWith('/rules/branches/main')) return response([]);
    if (url.endsWith('/graphql')) return response({ data: { repository: { pullRequest: {
      headRefOid: 'b'.repeat(40), baseRefName: 'main', reviewDecision: 'APPROVED',
      mergeQueueEntry: null, baseRef: { branchProtectionRule: null },
    } } } });
    throw new Error(`Unexpected GitHub request: ${url}`);
  });
  const pull = await reader.readPullRequest!('acme/app', 'token', 8);
  expect(pull.checksIncomplete).toBe(true);
  expect(pull.rulesVerified).toBeUndefined();
  expect(pull.reviewDecision).toBeUndefined();
  expect(pull.inMergeQueue).toBeUndefined();
});

it('places every worker-claimed issue in In progress, including CopilotLocal, on a valid board', async () => {
  const issue = (number: number, labels: string[]) => ({
    number, html_url: `https://github.com/acme/app/issues/${number}`, title: `Issue ${number}`,
    labels: labels.map((name) => ({ name })), state: 'open', updated_at: '2026-01-01T00:00:00Z',
    closed_at: null, body: null,
  });
  const reader = createGitHubFactoryBoardReader(async (input) => {
    const url = String(input);
    if (url.includes('/issues?state=open')) return response([
      issue(1, ['CopilotLocal']), issue(2, ['Codex']), issue(3, ['Copilot']), issue(4, []),
    ]);
    if (url.includes('/issues?state=closed') || url.includes('/pulls?state=open')) return response([]);
    throw new Error(`Unexpected GitHub request: ${url}`);
  });

  const source = await reader.read('acme/app', 'token', '2025-12-01T00:00:00Z');
  const board = createFactoryBoard('1', 'acme/app', source, [], [], Date.parse('2026-01-02T00:00:00Z'));

  expect(isFactoryBoard(board)).toBe(true);
  const column = (id: string) => board.columns.find((candidate) => candidate.id === id)!.cards
    .map((card) => card.issue.number).sort();
  expect(column('in_progress')).toEqual([1, 2, 3]);
  expect(column('ready')).toEqual([4]);
  const cards = board.columns.flatMap(({ cards: columnCards }) => columnCards);
  expect(cards.find((card) => card.issue.number === 1)!.issue).toMatchObject({ worker: null, labels: ['CopilotLocal'] });
  expect(cards.find((card) => card.issue.number === 3)!.issue.worker).toBe('Copilot');
});

it('files technical stops under Backlog and only an open needs-decision issue under Needs Dan, whatever else is on the issue', () => {
  const mkIssue = (number: number, state: 'open' | 'closed', labels: string[] = ['Jarvis']) => ({
    number, url: `https://github.com/acme/app/issues/${number}`, title: `Issue ${number}`,
    taskCode: null, labels, worker: null, state,
    updatedAt: '2026-01-01T12:00:00.000Z', closedAt: state === 'closed' ? '2026-01-01T13:00:00.000Z' : null,
    blockedBy: [],
  });
  const mkTask = (overrides: Record<string, unknown>) => ({
    id: '1', projectId: '1', issueNumber: 1, originMessageId: null, title: 'Task', request: 'Req',
    source: 'board' as const, agent: 'codex' as const, modelOverride: null, reasoningOverride: null,
    state: 'NeedsAttention' as const, activity: 'Old activity', priority: 0, attemptCount: 1,
    nextAttemptAt: null, branch: 'jarvis/task-1', createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:01:00.000Z', finishedAt: null, latestSessionEndReason: null,
    pullRequest: null, checks: null, checkConclusion: null,
    usageSummary: { count: 0, inputTokens: null, outputTokens: null, costDkk: null },
    ...overrides,
  });

  const board = createFactoryBoard(
    '1',
    'acme/app',
    {
      issues: [
        mkIssue(10, 'open', ['Jarvis']),
        mkIssue(11, 'open', ['Jarvis']),
        mkIssue(12, 'open', ['Jarvis']),
        mkIssue(13, 'open', []),
        mkIssue(14, 'closed', []),
        mkIssue(15, 'open', ['Jarvis']),
        mkIssue(16, 'open', ['CopilotLocal', 'needs-decision']),
        mkIssue(17, 'open', ['Jarvis', 'needs-decision']),
        mkIssue(18, 'open', ['needs-decision']),
        mkIssue(19, 'closed', ['needs-decision']),
        mkIssue(20, 'open', ['Jarvis', 'needs-decision']),
      ],
      pullRequests: [
        { number: 75, body: 'Closes #15', url: 'https://github.com/acme/app/pull/75', draft: false, headBranch: 'jarvis/task-105' },
        { number: 77, body: 'Closes #17', url: 'https://github.com/acme/app/pull/77', draft: false, headBranch: 'jarvis/task-107' },
      ],
    },
    [
      mkTask({ id: '100', issueNumber: 10, state: 'NeedsAttention', pullRequest: { number: 70, url: 'https://github.com/acme/app/pull/70', state: 'closed' } }),
      mkTask({ id: '101', issueNumber: 11, state: 'Running', latestSessionEndReason: 'idle_expired' }),
      mkTask({ id: '102', issueNumber: 12, state: 'NeedsAttention', workerFinished: true, latestSessionEndReason: 'done' }),
      mkTask({ id: '103', issueNumber: 13, state: 'Cancelled' }),
      mkTask({ id: '104', issueNumber: 14, state: 'Cancelled' }),
      mkTask({
        id: '105',
        issueNumber: 15,
        state: 'Running',
        activity: 'Waiting for checks',
        latestSessionEndReason: 'idle_expired',
        pullRequest: { number: 75, url: 'https://github.com/acme/app/pull/75', state: 'open' },
      }),
      mkTask({ id: '106', issueNumber: 16, state: 'Cancelled' }),
      mkTask({
        id: '107', issueNumber: 17, state: 'Running', activity: 'Waiting for checks',
        pullRequest: { number: 77, url: 'https://github.com/acme/app/pull/77', state: 'open' },
      }),
      mkTask({ id: '108', issueNumber: 20, state: 'NeedsAttention', workerFinished: true, latestSessionEndReason: 'done' }),
    ],
    [
      { number: 70, checks: 'passed', taskId: '100', state: 'closed' },
      { number: 75, checks: 'pending', taskId: '105', state: 'open' },
      { number: 77, checks: 'pending', taskId: '107', state: 'open' },
    ],
    Date.parse('2026-01-02T00:00:00Z'),
  );

  expect(isFactoryBoard(board)).toBe(true);
  const column = (id: string) => board.columns.find((candidate) => candidate.id === id)!.cards;
  const numbers = (id: string) => column(id).map((card) => card.issue.number).sort((a, b) => a - b);
  const backlog = column('backlog');
  // Only the explicit label is Dan's: a worker label, an open pull request, a cancelled or a stopped agent do not hide or replace it.
  expect(numbers('needs_dan')).toEqual([16, 17, 18, 20]);
  expect(numbers('backlog')).toEqual([10, 11, 12, 13]);
  expect(backlog.find((card) => card.issue.number === 10)?.task?.activity).toBe('Pull request closed without merging');
  expect(backlog.find((card) => card.issue.number === 11)?.task?.activity).toBe('Session expired');
  expect(backlog.find((card) => card.issue.number === 12)?.task?.activity).toBe('Agent stopped without a pull request');
  expect(backlog.find((card) => card.issue.number === 13)?.task?.activity).toBe('Cancelled');
  expect(numbers('ready')).toEqual([]);
  expect(numbers('in_review')).toEqual([15]);
  expect(column('in_review').find((card) => card.issue.number === 15)?.task?.activity).toBe('Waiting for checks');
  expect(numbers('done')).toEqual([14, 19]);
});

it('lists repository branches in one paginated read and preserves PR headBranch', async () => {
  const reader = createGitHubFactoryBoardReader(async (input) => {
    const url = String(input);
    if (url.includes('/branches?')) {
      return response([{ name: 'main' }, { name: 'jarvis/task-25' }]);
    }
    if (url.includes('/pulls?state=open')) {
      return response([{
        number: 70,
        body: 'Closes #10',
        html_url: 'https://github.com/acme/app/pull/70',
        draft: false,
        head: { ref: 'jarvis/task-25' },
        created_at: '2026-01-02T00:00:00Z',
      }]);
    }
    if (url.includes('/issues?state=closed')) {
      return response([{
        number: 11, title: 'Dropped', html_url: 'https://github.com/acme/app/issues/11', labels: [], body: null, state: 'closed',
        state_reason: 'not_planned', closed_at: '2026-01-03T00:00:00Z', updated_at: '2026-01-03T00:00:00Z',
      }]);
    }
    if (url.endsWith('/pulls/71')) {
      return response({
        number: 71, state: 'closed', merged: true, merge_commit_sha: head, html_url: 'https://github.com/acme/app/pull/71',
        title: 'Done', body: 'Refs #11', draft: false, head: { sha: head, ref: 'jarvis/task-25' }, base: { ref: 'main' },
        created_at: '2026-01-01T00:00:00Z', merged_at: '2026-01-02T00:00:00Z',
      });
    }
    return response([]);
  });
  const branches = await reader.listBranches!('acme/app', 'token');
  expect(branches).toEqual(['main', 'jarvis/task-25']);
  const source = await reader.read('acme/app', 'token', '2026-01-01T00:00:00.000Z');
  expect(source.pullRequests[0]?.headBranch).toBe('jarvis/task-25');
  // What an approval is judged by: when a pull request was opened and why an issue was closed.
  expect(source.pullRequests[0]?.openedAt).toBe('2026-01-02T00:00:00Z');
  expect(source.issues[0]).toMatchObject({ number: 11, stateReason: 'not_planned' });
  expect(await reader.readPullRequest!('acme/app', 'token', 71)).toMatchObject({
    state: 'merged', openedAt: '2026-01-01T00:00:00Z', mergedAt: '2026-01-02T00:00:00.000Z', refsIssues: [11],
  });
});
