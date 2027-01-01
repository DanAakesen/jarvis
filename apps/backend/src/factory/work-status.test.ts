import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { getWorkStatus } from './work-status.js';

function app(labels: string[]) {
  return {
    projectStore: { list: async () => [{ id: '1', name: 'Jarvis', repo: 'acme/app', active: true, default_branch: 'main' }] },
    taskStore: { list: async () => [] },
    githubIssueClient: {
      readIssue: async () => ({
        number: 42, title: 'Reconcile documentation', body: '', state: 'open',
        url: 'https://github.com/acme/app/issues/42', labels, isPullRequest: false,
      }),
    },
    releaseViewStore: { read: async () => ({ releases: [], pullRequests: [], workflowRuns: [], deployments: [] }) },
    githubAppTokenIssuer: { issueForRepositoryRead: async () => 'read-token' },
    factoryBoardReader: { issuePullRequests: async () => [] },
    systemHealthDiagnostics: { recordWork: () => undefined },
  } as unknown as FastifyInstance;
}

describe('Work status of an open issue with no task and no pull request', () => {
  it.each(['Jarvis', 'Copilot', 'CopilotLocal', 'Codex', 'Dan'])('is waiting, not in progress, when only %s claims it', async (worker) => {
    expect(await getWorkStatus(app([worker]), { issueNumber: 42 })).toMatchObject({
      verdict: 'waiting', partial: false, issue: { number: 42, state: 'open', labels: [worker] },
    });
  });

  it.each([
    { name: 'no labels', labels: [] as string[] },
    { name: 'only an unrelated label', labels: ['documentation'] },
  ])('has not started with $name', async ({ labels }) => {
    expect(await getWorkStatus(app(labels), { issueNumber: 42 })).toMatchObject({
      verdict: 'not_started', partial: false,
    });
  });
});
