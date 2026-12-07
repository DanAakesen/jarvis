import { expect, it } from 'vitest';
import { isFactoryBoard } from '@jarvis/contracts';
import { createFactoryBoard, createGitHubFactoryBoardReader } from './board.js';

const head = 'a'.repeat(40);
function response(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}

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

it('preserves verified empty checks as pending and exposes PR age for the no-check grace', async () => {
  const reader = createGitHubFactoryBoardReader(async (input) => {
    const url = String(input);
    if (url.endsWith('/pulls/9')) return response({
      number: 9, state: 'open', merged: false, merge_commit_sha: null,
      html_url: 'https://github.com/acme/app/pull/9', title: 'No CI', body: null, draft: false,
      created_at: '2026-01-01T00:00:00Z', head: { sha: head, ref: 'feature' }, base: { ref: 'main' },
      mergeable_state: 'clean',
    });
    if (url.includes(`/commits/${head}/check-runs`)) return response({ total_count: 0, check_runs: [] });
    if (url.endsWith(`/commits/${head}/status`)) return response({ total_count: 0, statuses: [], state: 'success' });
    if (url.endsWith('/rules/branches/main')) return response([]);
    if (url.endsWith('/graphql')) return response({ data: { repository: { pullRequest: {
      headRefOid: head, baseRefName: 'main', reviewDecision: null,
      baseRef: { branchProtectionRule: null },
    } } } });
    throw new Error(`Unexpected GitHub request: ${url}`);
  });
  const pull = await reader.readPullRequest!('acme/app', 'token', 9);
  expect(pull).toMatchObject({ checks: 'pending', checksRequired: false, rulesVerified: true,
    openedAt: '2026-01-01T00:00:00Z' });
  expect(pull.checksIncomplete).toBeUndefined();
  expect(pull.checksObserved).toBeUndefined();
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
