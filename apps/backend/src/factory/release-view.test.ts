import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Project } from './projects.js';
import { createReleaseHistory, registerReleaseViewRoutes, type GitGraph, type ReleaseViewRecords } from './release-view.js';

const sha = 'c'.repeat(40);
const project: Project = {
  id: '2', name: 'App', description: null, repo: 'acme/app', default_branch: 'main', default_agent: 'copilot',
  policy: 'deliver_pr', merge_rules: null, sandbox_size: '1x2', tech: 'node', max_parallel_tasks: 1, active: true,
};
const at = '2026-05-10T12:00:00.000Z';
const building: ReleaseViewRecords = {
  releases: [{ id: '1', version: sha, sha, status: 'building', createdAt: at, releasedAt: null }],
  pullRequests: [], workflowRuns: [], deployments: [],
};
const released: ReleaseViewRecords = {
  ...building,
  deployments: [{ id: '1', releaseId: '1', environment: 'production', status: 'success', at }],
};
const graph = (subject: string): GitGraph => ({
  fetchedAt: at, truncated: false, branches: [],
  commits: [{ sha, message: subject, author: 'Dan', committedAt: at, parents: [] }],
});

interface View {
  releases: { title: string | null; state: string }[];
  graph: GitGraph | null;
  historyPending?: boolean;
}

describe('release history', () => {
  const apps: ReturnType<typeof Fastify>[] = [];
  afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

  async function setup() {
    const world = { now: Date.parse(at), records: building };
    const waiting: { resolve: (value: GitGraph) => void; reject: (error: Error) => void }[] = [];
    const read = vi.fn(() => new Promise<GitGraph>((resolve, reject) => { waiting.push({ resolve, reject }); }));
    const history = createReleaseHistory({ read }, () => world.now);
    const app = Fastify();
    app.decorate('projectStore', { list: async () => [project] } as never);
    app.decorate('releaseViewStore', { read: async () => world.records, projectForRelease: async () => null } as never);
    app.decorate('releaseHistory', history);
    registerReleaseViewRoutes(app);
    await app.ready();
    apps.push(app);
    const get = async (query = '') =>
      (await app.inject({ method: 'GET', url: `/factory/projects/2/releases${query}` })).json() as View;
    return { world, waiting, read, history, get };
  }

  it('sends releases at once when asked to defer, and concurrent readers join one history read', async () => {
    const h = await setup();
    const first = await h.get('?history=defer');
    expect(first).toMatchObject({ releases: [{ title: null, state: 'merged' }], graph: null, historyPending: true });
    const full = Promise.all([h.get(), h.get()]);
    await h.get('?history=defer');
    await vi.waitFor(() => expect(h.read).toHaveBeenCalledTimes(1));
    h.waiting[0]!.resolve(graph('Ship the thing'));
    for (const view of await full) {
      expect(view).toMatchObject({ releases: [{ title: 'Ship the thing' }] });
      expect(view).not.toHaveProperty('historyPending');
    }
    expect((await h.get('?history=defer'))).not.toHaveProperty('historyPending');
    expect(h.read).toHaveBeenCalledTimes(1);
  });

  it('takes delivery states from the records, and reads history again after a push', async () => {
    const h = await setup();
    const cold = h.get();
    await vi.waitFor(() => expect(h.waiting).toHaveLength(1));
    h.waiting[0]!.resolve(graph('Ship the thing'));
    await cold;
    h.world.records = released;
    h.history.invalidate('Acme/App');
    const deferred = await h.get('?history=defer');
    expect(deferred).toMatchObject({ releases: [{ state: 'current' }], historyPending: true });
    expect(deferred.graph).toEqual(graph('Ship the thing'));
    // A push during that read makes a later reader start a new one.
    h.history.invalidate(project.repo);
    const after = h.get();
    await vi.waitFor(() => expect(h.waiting).toHaveLength(3));
    h.waiting[2]!.resolve(graph('Newest'));
    h.waiting[1]!.resolve(graph('Older'));
    expect((await after).graph).toEqual(graph('Newest'));
    expect((await h.get()).graph).toEqual(graph('Newest'));
    expect(h.read).toHaveBeenCalledTimes(3);
  });

  it('lets no older read change what a newer one left, however it ends', async () => {
    const h = await setup();
    const race = async () => {
      const from = h.waiting.length;
      const older = h.get();
      await vi.waitFor(() => expect(h.waiting).toHaveLength(from + 1));
      h.history.invalidate(project.repo);
      const newer = h.get();
      await vi.waitFor(() => expect(h.waiting).toHaveLength(from + 2));
      return { older, newer, first: h.waiting[from]!, second: h.waiting[from + 1]! };
    };
    // Access is withdrawn, then the older read succeeds late.
    const withdrawn = await race();
    withdrawn.second.reject(new Error('Not found'));
    await withdrawn.newer;
    withdrawn.first.resolve(graph('Withdrawn'));
    await withdrawn.older;
    expect(await h.get('?history=defer')).toMatchObject({ graph: null, historyPending: true });
    h.waiting.at(-1)!.resolve(graph('Current'));
    await vi.waitFor(async () => expect((await h.get()).graph).toEqual(graph('Current')));

    h.history.invalidate(project.repo);
    const late = await race();
    late.second.resolve(graph('Newest'));
    await late.newer;
    late.first.reject(new Error('Timed out'));
    await late.older;
    const kept = await h.get('?history=defer');
    expect(kept.graph).toEqual(graph('Newest'));
    expect(kept).not.toHaveProperty('historyPending');
  });

  it('drops history a failed read could not confirm, and reads again next time', async () => {
    const h = await setup();
    const cold = h.get();
    await vi.waitFor(() => expect(h.waiting).toHaveLength(1));
    h.waiting[0]!.resolve(graph('Ship the thing'));
    await cold;
    h.world.now += 5 * 60_000;
    const failing = h.get();
    await vi.waitFor(() => expect(h.waiting).toHaveLength(2));
    h.waiting[1]!.reject(new Error('Not found'));
    expect((await failing).graph).toBeNull();
    expect(await h.get('?history=defer')).toMatchObject({ graph: null, historyPending: true });
    h.waiting[2]!.resolve(graph('Back'));
    await vi.waitFor(async () => expect((await h.get()).graph).toEqual(graph('Back')));
    expect(h.read).toHaveBeenCalledTimes(3);
  });
});
