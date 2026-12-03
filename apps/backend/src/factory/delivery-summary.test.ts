import type { FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { WorkPullRequest } from './board.js';
import { readFactoryDelivery } from './delivery-summary.js';

const pull: WorkPullRequest = {
  number: 2173, url: 'https://github.com/example/jarvis/pull/2173', state: 'open',
  draft: false, checks: 'pending', mergeSha: null, linkedIssues: [2168],
  headSha: 'a'.repeat(40), mergeableState: 'unstable',
  checkRuns: [{
    name: 'watch', state: 'pending', conclusion: null,
    url: 'https://github.com/example/jarvis/actions/runs/400', runId: 400,
  }],
};

function app(value: WorkPullRequest, actions: 'read' | 'write' = 'read', workerFinished = true) {
  return {
    taskStore: { get: vi.fn().mockResolvedValue({
      projectId: '2', state: 'NeedsAttention', workerFinished,
      pullRequest: { number: 2173, url: pull.url, state: 'open' },
      checks: 'passed', checkConclusion: 'success',
    }) },
    projectStore: { list: async () => [{ id: '2', name: 'Jarvis', repo: 'example/jarvis', active: true }] },
    githubAppTokenIssuer: {
      issueForRepositoryRead: vi.fn(),
      readInstallationPermissions: async () => ({ actions }),
    },
    factoryBoardReader: { readPullRequest: async () => value },
  } as unknown as FastifyInstance;
}

describe('Factory delivery status', () => {
  it('distinguishes a finished worker from pending CI on the current pull request', async () => {
    expect(await readFactoryDelivery(app(pull), '25')).toMatchObject({
      taskId: '25', workerState: 'Finished', headline: 'Waiting for CI', flowStep: 'checks',
      pullRequest: { number: 2173, checks: 'pending', checkRuns: pull.checkRuns },
      explanation: 'watch', canMerge: false, canRerun: false,
    });
  });

  it('offers merge for a finished worker and a clean, green pull request', async () => {
    const green: WorkPullRequest = { ...pull, checks: 'passed', mergeableState: 'clean', checkRuns: [] };
    expect(await readFactoryDelivery(app(green), '25')).toMatchObject({ flowStep: 'review', canMerge: true });
    expect(await readFactoryDelivery(app(green, 'read', false), '25')).toMatchObject({ canMerge: false });
    expect(await readFactoryDelivery(app({ ...green, checksIncomplete: true }), '25')).toMatchObject({
      flowStep: 'checks', canMerge: false, pullRequest: { checks: null },
    });
  });

  it('allows rerunning failed jobs only when the installation has write access', async () => {
    const cancelled: WorkPullRequest = {
      ...pull, checks: 'failed',
      checkRuns: [{ ...pull.checkRuns![0]!, state: 'failed', conclusion: 'cancelled' }],
    };
    expect(await readFactoryDelivery(app(cancelled), '25')).toMatchObject({
      headline: 'CI needs attention', flowStep: 'checks', canRerun: false,
    });
    expect(await readFactoryDelivery(app(cancelled, 'write'), '25')).toMatchObject({
      canRerun: true, canMerge: false,
    });
  });
});
