import type { FastifyInstance } from 'fastify';
import type { Project } from './projects.js';
import { describeReleases } from './release-delivery.js';

/** The most releases one read returns, newest first. A list this long may have more behind it. */
export const RELEASE_LIST_LIMIT = 50;

export interface ReleaseRecord {
  readonly id: string;
  readonly version: string;
  readonly sha: string;
  readonly status: 'building' | 'deploying' | 'released' | 'failed';
  readonly createdAt: string;
  readonly releasedAt: string | null;
}

export interface PullRequestRecord {
  readonly id: string;
  readonly number: number;
  readonly branch: string;
  readonly headSha: string;
  readonly state: 'open' | 'merged' | 'closed';
  readonly checks: 'pending' | 'passed' | 'failed';
  readonly taskId: string | null;
}

export interface WorkflowRunRecord {
  readonly id: string;
  readonly workflow: string;
  readonly trigger: string;
  readonly headSha: string;
  readonly status: 'queued' | 'in_progress' | 'completed';
  readonly conclusion: 'success' | 'failure' | 'cancelled' | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly releaseId: string | null;
  readonly pullRequestNumber: number | null;
  readonly taskId: string | null;
}

export interface DeploymentRecord {
  readonly id: string;
  readonly releaseId: string;
  readonly environment: string;
  readonly status: 'queued' | 'in_progress' | 'success' | 'failure';
  readonly at: string;
}

export interface ReleaseViewRecords {
  readonly releases: readonly ReleaseRecord[];
  readonly pullRequests: readonly PullRequestRecord[];
  readonly workflowRuns: readonly WorkflowRunRecord[];
  readonly deployments: readonly DeploymentRecord[];
}

export interface ReleaseViewStore {
  read(projectId: string): Promise<ReleaseViewRecords>;
  projectForRelease(releaseId: string): Promise<string | null>;
}

export interface GitGraphCommit {
  readonly sha: string;
  readonly message: string;
  readonly author: string;
  readonly committedAt: string;
  readonly parents: readonly string[];
}

export interface GitGraphBranch {
  readonly name: string;
  readonly commits: readonly string[];
}

export interface GitGraph {
  readonly fetchedAt: string;
  readonly truncated: boolean;
  readonly branches: readonly GitGraphBranch[];
  readonly commits: readonly GitGraphCommit[];
}

export interface ReleaseGraphReader {
  read(repository: string, defaultBranch: string): Promise<GitGraph>;
}

/** A read history stays current until a push; this is the backstop for a missed one. */
const historyTtlMs = 5 * 60_000;

/** The commit history shown beside the releases. Only titles and the commit list come from it; delivery states never do. */
export interface ReleaseHistory {
  /** The current history; concurrent readers share one read. */
  read(repository: string, defaultBranch: string): Promise<GitGraph>;
  /** What is held now, without waiting; `pending` is the read of a newer one. */
  peek(repository: string, defaultBranch: string): { graph: GitGraph | null; pending: Promise<GitGraph> | null };
  /** A push arrived, so the next reader reads again. */
  invalidate(repository: string): void;
}

interface RepositoryHistory {
  readonly branch: string;
  version: number;
  /** How many reads have begun; only the last one may change what is held. */
  begun: number;
  held: { readonly graph: GitGraph; readonly version: number; readonly readAt: number } | null;
  reading: { readonly version: number; readonly promise: Promise<GitGraph> } | null;
}

export function createReleaseHistory(reader: ReleaseGraphReader, now: () => number = Date.now): ReleaseHistory {
  const repositories = new Map<string, RepositoryHistory>();
  const entryOf = (repository: string, branch: string): RepositoryHistory => {
    const key = repository.toLowerCase();
    let entry = repositories.get(key);
    if (entry?.branch !== branch) repositories.set(key, entry = { branch, version: 0, begun: 0, held: null, reading: null });
    return entry;
  };
  const current = ({ held, version }: RepositoryHistory): GitGraph | null =>
    held && held.version === version && now() - held.readAt < historyTtlMs ? held.graph : null;
  const refresh = (repository: string, entry: RepositoryHistory): Promise<GitGraph> => {
    // A read begun before a push may miss it, so a reader after one does not join it.
    if (entry.reading?.version === entry.version) return entry.reading.promise;
    const { version } = entry;
    const readAt = now();
    const read = ++entry.begun;
    // An older read can finish after a newer one failed, and must not put back what that dropped.
    const latest = () => read === entry.begun;
    const promise: Promise<GitGraph> = reader.read(repository, entry.branch).then((graph) => {
      if (latest()) entry.held = { graph, version, readAt };
      return graph;
    }, (error: unknown) => {
      // What a failed read could not confirm, such as after access is withdrawn, is not kept.
      if (latest()) entry.held = null;
      throw error;
    }).finally(() => {
      if (latest()) entry.reading = null;
    });
    entry.reading = { version, promise };
    return promise;
  };
  return {
    async read(repository, defaultBranch) {
      const entry = entryOf(repository, defaultBranch);
      return current(entry) ?? refresh(repository, entry);
    },
    peek(repository, defaultBranch) {
      const entry = entryOf(repository, defaultBranch);
      const graph = current(entry);
      return graph ? { graph, pending: null } : { graph: entry.held?.graph ?? null, pending: refresh(repository, entry) };
    },
    invalidate(repository) {
      const entry = repositories.get(repository.toLowerCase());
      if (entry) entry.version += 1;
    },
  };
}

const maxResponseBytes = 1024 * 1024;
const maxSqlBigInt = 9_223_372_036_854_775_807n;

function isValidId(id: string): boolean {
  return /^[1-9][0-9]{0,18}$/u.test(id) && BigInt(id) <= maxSqlBigInt;
}

function boundedResponse(reply: {
  code(statusCode: number): { send(payload: unknown): unknown };
  send(payload: unknown): unknown;
}, value: unknown) {
  const serialized = JSON.stringify(value);
  if (serialized === undefined || Buffer.byteLength(serialized) > maxResponseBytes) {
    return reply.code(413).send({ error: 'Response too large' });
  }
  return reply.send(value);
}

export function registerReleaseViewRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/factory/releases/:id', {
    schema: {
      params: {
        type: 'object',
        properties: { id: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    if (!isValidId(request.params.id)) return reply.code(400).send({ error: 'Invalid request' });
    if (!app.releaseViewStore) return reply.code(503).send({ error: 'Release data unavailable' });
    try {
      const projectId = await app.releaseViewStore.projectForRelease(request.params.id);
      if (!projectId) return reply.code(404).send({ error: 'Not found' });
      return reply.header('Cache-Control', 'no-store').send({ projectId });
    } catch {
      request.log.warn('factory.release_project_lookup_failed');
      return reply.code(503).send({ error: 'Release data unavailable' });
    }
  });

  // `history=defer` sends the releases at once; `historyPending` then says to ask again without it for the newer history.
  app.get<{ Params: { id: string }; Querystring: { history?: 'defer' } }>('/factory/projects/:id/releases', {
    schema: {
      params: {
        type: 'object',
        properties: { id: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' } },
        required: ['id'],
        additionalProperties: false,
      },
      querystring: { type: 'object', properties: { history: { type: 'string', enum: ['defer'] } } },
    },
  }, async (request, reply) => {
    if (!isValidId(request.params.id)) return reply.code(400).send({ error: 'Invalid request' });
    const projects = app.projectStore;
    const records = app.releaseViewStore;
    if (!projects || !records) return reply.code(503).send({ error: 'Release data unavailable' });

    let project: Project | undefined;
    let data: ReleaseViewRecords;
    try {
      project = (await projects.list()).find(({ id }) => id === request.params.id);
      if (!project) return reply.code(404).send({ error: 'Not found' });
      data = await records.read(project.id);
    } catch {
      request.log.warn('factory.release_data_read_failed');
      return reply.code(503).send({ error: 'Release data unavailable' });
    }

    let graph: GitGraph | null = null;
    let historyPending = false;
    if (app.releaseHistory) {
      const failed = () => { request.log.warn('factory.release_graph_read_failed'); };
      if (request.query.history === 'defer') {
        const held = app.releaseHistory.peek(project.repo, project.default_branch);
        graph = held.graph;
        historyPending = held.pending !== null;
        held.pending?.catch(failed);
      } else {
        try {
          graph = await app.releaseHistory.read(project.repo, project.default_branch);
        } catch {
          failed();
        }
      }
    }

    return boundedResponse(reply.header('Cache-Control', 'no-store'), {
      project: {
        id: project.id,
        name: project.name,
        repo: project.repo,
        defaultBranch: project.default_branch,
      },
      ...data,
      releases: describeReleases(data, graph, Date.now()),
      graph,
      ...(historyPending ? { historyPending: true } : {}),
    });
  });
}
