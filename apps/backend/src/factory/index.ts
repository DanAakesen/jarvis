import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { BackendModule } from '../modules.js';
import { ToolFailure, ToolRefusal } from '../core/tool-registry.js';
import { about } from '../core/tool-receipt.js';
import { readSettings } from '../core/settings.js';
import {
  advancedCodingModel,
  defaultRoleModels,
  fallbackModelCatalogue,
  readCatalogueWithCodex,
  taskModelOptionsForAgent,
  taskReasoningOptionsForAgent,
  type FactoryAgent,
} from '../core/model-catalog.js';
import { workspaceContext } from '../core/workspace-context.js';
import { sseHeaders } from '../core/now.js';
import { registerSseShutdown, writeSseEvent } from '../core/sse.js';
import {
  GitHubRepositoryUnavailableError,
  ProjectConflictError,
  RepositoryNotAvailableError,
  manageExistingRepository,
  projectRoutes,
} from './projects.js';
import { createProjectTool } from './new-project.js';
import { taskStates, type TaskState } from './task-lifecycle.js';
import type {
  CreateTaskInput, RecordTaskEventInput, TaskControlCommand, TaskEventMessage, TaskListFilters,
} from './task-store.js';
import { factoryTools } from './tools.js';
import { steeringRestartsTask, taskRestartReason } from './work-status.js';
import { repositoryTools } from './repository-tools.js';
import { pullRequestTools } from './pull-request-tools.js';
import {
  findNewerNonTerminalIssueTask,
  isTaskStoppedForGitHubActions,
  readFactoryDelivery,
} from './delivery-summary.js';
import type { FactoryGitHubActionKind } from '@jarvis/contracts';
import {
  executeFactoryDeliveryAction,
  executeFactoryTaskGitHubAction,
  GitHubPermissionError,
  GitHubRateLimitError,
  githubAppTools,
  type FactoryTaskGitHubAction,
} from './github-app-tools.js';
import { registerReleaseViewRoutes } from './release-view.js';
import {
  createJarvisIssue,
  createLinkedTaskFromPrompt,
  backfillFactoryTaskIssues,
  IssueCreationPartialError,
  IssueDraftValidationError,
  IssueWriteUncertainError,
  LinkedIssueTaskCreationError,
  startIssueTask,
  validateIssueDraft,
} from './issues.js';
import { enrichTasksWithIssueLabels, registerFactoryBoardRoute } from './board.js';
import { overviewReconcileMs, registerFactoryOverview } from './overview-service.js';
import { createReleaseCapture } from './release-capture.js';
import { registerReleaseTimelineRoutes } from './release-timeline-routes.js';
import { createGitHubReleaseEvidenceReader } from '../github/release-evidence.js';
import { registerTestVerdicts } from './test-verdicts.js';
import { registerFactoryCleanupRoute } from './cleanup.js';

const maxSqlBigInt = 9_223_372_036_854_775_807n;
const maxResponseBytes = 1024 * 1024;
const eventReplayPageSize = 200;
const maxPendingEvents = 1000;
const taskStateSchema = { type: 'string', enum: taskStates };
const idSchema = { type: 'string', pattern: '^[1-9][0-9]{0,18}$', maxLength: 19 };

interface TaskListQuery {
  projectId?: string;
  agent?: 'codex' | 'copilot';
  state?: TaskState;
  createdAfter?: string;
  createdBefore?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

interface TaskDetailQuery {
  eventLimit?: number;
  eventOffset?: number;
}

type SandboxEventInput = Omit<RecordTaskEventInput, 'source'>;

function isSqlBigInt(value: string): boolean {
  return BigInt(value) <= maxSqlBigInt;
}

function sendBounded(reply: FastifyReply, value: unknown) {
  const serialized = JSON.stringify(value);
  if (serialized === undefined || Buffer.byteLength(serialized) > maxResponseBytes) {
    return reply.code(413).send({ error: 'Response too large' });
  }
  return reply.send(value);
}

/** Release history reads run through the app's own stores and GitHub App tokens, in the background only. */
function releaseCaptureOf(app: FastifyInstance) {
  return createReleaseCapture({
    store: () => app.releaseTimelineStore,
    projects: async () => await app.projectStore?.list() ?? [],
    evidence: () => app.releaseEvidenceReader ??
      (app.githubAppTokenIssuer ? createGitHubReleaseEvidenceReader(app.githubAppTokenIssuer) : null),
    naming: async (repository) => {
      const reader = app.factoryBoardReader;
      const token = await app.githubAppTokenIssuer!.issueForRepositoryRead(repository);
      if (!reader.readPullNaming) throw new Error('What a pull request names cannot be read');
      return (number) => reader.readPullNaming!(repository, token, number);
    },
    now: Date.now,
    log: app.log,
  });
}

export const factoryModule: BackendModule = {
  id: 'factory',
  tools: [...factoryTools, ...repositoryTools, ...pullRequestTools, ...githubAppTools, createProjectTool, {
    name: 'manage_repository',
    description: 'Register an existing repository from the GitHub App installation using the New projects defaults. ' +
      'When Dan requests it, add directly without a second approval; check list_projects first. Returns alreadyAdded when it is already a project.',
    inputSchema: {
      type: 'object',
      properties: {
        repository: { type: 'string', minLength: 3, maxLength: 140, pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' },
      },
      required: ['repository'],
      additionalProperties: false,
    },
    receipt: {
      intent: () => 'add a repository as a project',
      changed: (result) => typeof result.repo === 'string' ? `I added ${about('repository', result.repo)} as a project.` : undefined,
    },
    execute: async (input, request, signal) => {
      try {
        return await manageExistingRepository(request.server, (input as { repository: string }).repository, undefined, signal);
      } catch (error) {
        if (error instanceof ProjectConflictError) {
          const repository = (input as { repository: string }).repository.toLowerCase();
          const existing = (await request.server.projectStore?.list() ?? [])
            .find((project) => project.repo.toLowerCase() === repository);
          return {
            alreadyAdded: true,
            project: existing ? { id: String(existing.id), name: existing.name, repo: existing.repo } : null,
            confirmation: existing
              ? `${existing.repo} is already added as project "${existing.name}" (ID ${existing.id}); nothing was changed.`
              : 'That repository is already managed by Jarvis; nothing was changed.',
          };
        }
        if (error instanceof RepositoryNotAvailableError) throw new ToolRefusal('That repository is not available in the GitHub App installation.');
        if (error instanceof GitHubRepositoryUnavailableError) {
          throw new ToolFailure('I couldn’t reach GitHub to check that repository, so nothing was added. Try again shortly.');
        }
        if (error instanceof ToolRefusal || error instanceof ToolFailure) throw error;
        throw new ToolFailure('Adding a repository is unavailable right now, so nothing was added.');
      }
    },
  }],
  registerRoutes: async (app) => {
    registerReleaseViewRoutes(app);
    registerFactoryBoardRoute(app);
    const capture = releaseCaptureOf(app);
    const overview = registerFactoryOverview(app, overviewReconcileMs, capture);
    registerTestVerdicts(app, overview);
    registerReleaseTimelineRoutes(app, overview, capture.keep);
    registerFactoryCleanupRoute(app);
    app.get<{ Querystring: { refresh?: boolean } }>('/factory/repositories', {
      schema: {
        querystring: {
          type: 'object',
          properties: { refresh: { type: 'boolean', default: false } },
          additionalProperties: false,
        },
      },
    }, async (request, reply) => {
      const catalog = app.githubRepositoryCatalog;
      const settingsStore = app.settingsStore;
      if (!catalog || !settingsStore) return reply.code(503).send({ error: 'GitHub repository service unavailable' });
      const settings = await readSettings(settingsStore);
      try {
        const listing = await catalog.list(settings.newProjects.owner, request.query.refresh ?? false);
        return sendBounded(reply.header('Cache-Control', 'no-store'), listing);
      } catch {
        request.log.warn('github.repository_list_failed');
        return reply.code(502).send({ error: 'GitHub repository service unavailable' });
      }
    });

    app.post<{ Body: { project: string; title: string; body: string; executor?: 'jarvis' | 'copilot' | 'none' } }>(
      '/factory/issues',
      {
        schema: {
          body: {
            type: 'object',
            properties: {
              project: { type: 'string', minLength: 1, maxLength: 140 },
              title: { type: 'string', minLength: 1, maxLength: 200 },
              body: { type: 'string', minLength: 1, maxLength: 50_000 },
              executor: { type: 'string', enum: ['jarvis', 'copilot', 'none'] },
            },
            required: ['project', 'title', 'body'],
            additionalProperties: false,
          },
        },
      },
      async (request, reply) => {
        if (!app.projectStore || !app.githubIssueClient) {
          return reply.code(503).send({ error: 'GitHub issue service unavailable' });
        }
        try {
          const issue = await createJarvisIssue({
            ...request.body,
            projects: app.projectStore,
            github: app.githubIssueClient,
          });
          return reply.code(201).send(issue);
        } catch (error) {
          if (error instanceof IssueDraftValidationError) {
            return reply.code(400).send({ error: 'Issue title or body is invalid or contains a secret' });
          }
          if (error instanceof ToolRefusal) return reply.code(404).send({ error: error.message });
          if (error instanceof IssueCreationPartialError) {
            request.log.warn('factory.issue_executor_handoff_failed');
            return reply.code(502).send({
              error: 'The issue was created but its executor handoff could not be confirmed; check the issue before retrying',
              number: error.issue.number,
              url: error.issue.url,
              taskCode: error.taskCode,
            });
          }
          if (error instanceof IssueWriteUncertainError) {
            request.log.warn('factory.issue_create_outcome_uncertain');
            return reply.code(502).send({
              error: 'Could not confirm issue creation; check the repository before retrying',
            });
          }
          request.log.warn('factory.issue_create_failed');
          return reply.code(app.githubIssueClient ? 502 : 503)
            .send({ error: 'GitHub issue service unavailable' });
        }
      },
    );

    app.post('/factory/tasks/backfill-issues', async (request, reply) => {
      if (!app.taskStore || !app.projectStore || !app.githubIssueClient) {
        return reply.code(503).send({ error: 'Issue task service unavailable' });
      }
      try {
        const results = await backfillFactoryTaskIssues({
          tasks: app.taskStore,
          projects: app.projectStore,
          github: app.githubIssueClient,
        });
        const linked = results.filter(({ status }) => status === 'linked').length;
        const failed = results.length - linked;
        return sendBounded(reply, {
          processed: results.length,
          linked,
          failed,
          results,
        });
      } catch {
        request.log.warn('factory.issue_backfill_failed');
        return reply.code(502).send({ error: 'Factory issue backfill could not be completed' });
      }
    });

    app.post<{ Body: CreateTaskInput & { submissionId: string } }>('/factory/tasks', {
      schema: {
        body: {
          type: 'object',
          properties: {
            projectId: idSchema,
            submissionId: { type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' },
            title: { type: 'string', minLength: 1, maxLength: 200 },
            request: { type: 'string', minLength: 1, maxLength: 50_000 },
            agent: { type: 'string', enum: ['codex', 'copilot'] },
            modelOverride: { type: 'string', minLength: 1, maxLength: 100 },
            reasoningOverride: { type: 'string', minLength: 1, maxLength: 32 },
            priority: { type: 'integer', minimum: -2_147_483_648, maximum: 2_147_483_647 },
          },
          required: ['projectId', 'title', 'request', 'submissionId'],
          additionalProperties: false,
        },
      },
    }, async (request, reply) => {
      const store = app.taskStore;
      if (!store?.claimCreation || !store.completeCreation || !app.projectStore || !app.githubIssueClient) {
        return reply.code(503).send({ error: 'Issue-linked task service unavailable' });
      }
      if (!isSqlBigInt(request.body.projectId)) return reply.code(400).send({ error: 'Invalid project ID' });
      try {
        validateIssueDraft(request.body.title, request.body.request);
      } catch {
        return reply.code(400).send({ error: 'Task title or request is invalid or contains a secret' });
      }
      const { submissionId, ...input } = request.body;
      const fingerprint = createHash('sha256').update(JSON.stringify([
        input.projectId, input.title, input.request, input.agent ?? null,
        input.modelOverride ?? null, input.reasoningOverride ?? null, input.priority ?? null,
      ])).digest('hex');
      const replyExistingSubmission = (existing: {
        fingerprint: string;
        statusCode: number | null;
        response: unknown;
      }) => {
        if (existing.fingerprint !== fingerprint) {
          return reply.code(409).send({ error: 'This submission ID was already used for a different task' });
        }
        if (existing.statusCode !== null) return reply.code(existing.statusCode).send(existing.response);
        return reply.code(409).send({
          error: 'Task creation is pending or its outcome is uncertain. Check the repository before submitting a new task; retry this submission to check its result.',
        });
      };
      if (store.readCreation) {
        let existing;
        try {
          existing = await store.readCreation(submissionId);
        } catch {
          request.log.warn('factory.task_submission_read_failed');
          return reply.code(503).send({ error: 'Task submission storage is unavailable. No GitHub write was attempted.' });
        }
        if (existing) return replyExistingSubmission(existing);
      }
      if (input.modelOverride !== undefined || input.reasoningOverride !== undefined) {
        let effectiveAgent: FactoryAgent | undefined = input.agent;
        if (!effectiveAgent) {
          const project = (await app.projectStore.list()).find(({ id, active }) => id === input.projectId && active);
          if (!project) return reply.code(404).send({ error: 'Active project not found' });
          effectiveAgent = project.default_agent;
        }
        const catalogue = app.modelCatalogue
          ? effectiveAgent === 'codex'
            ? await readCatalogueWithCodex(app.modelCatalogue, app.codexModelCatalogue)
            : await app.modelCatalogue.read()
          : fallbackModelCatalogue();
        const allowedModels = taskModelOptionsForAgent(catalogue, effectiveAgent);
        if (input.modelOverride !== undefined && !allowedModels.includes(input.modelOverride)) {
          return reply.code(400).send({
            error: `Unsupported ${effectiveAgent} model. Valid models: ${allowedModels.join(', ')}.`,
          });
        }
        let defaultCodex: string | undefined;
        if (effectiveAgent === 'codex' && (input.modelOverride === undefined || input.modelOverride === 'default')) {
          const configured = app.settingsStore
            ? (await readSettings(app.settingsStore, catalogue)).roles.codex.model
            : defaultRoleModels.codex;
          defaultCodex = configured === advancedCodingModel ? defaultRoleModels.codex : configured;
        }
        const allowedReasoning = taskReasoningOptionsForAgent(
          catalogue,
          effectiveAgent,
          input.modelOverride ?? 'default',
          defaultCodex,
        );
        if (input.reasoningOverride !== undefined && !allowedReasoning.includes(input.reasoningOverride)) {
          return reply.code(400).send({
            error: `Unsupported ${effectiveAgent} reasoning. Valid ${effectiveAgent} reasoning levels: ${allowedReasoning.join(', ')}.`,
          });
        }
      }
      let claim;
      try {
        claim = await store.claimCreation(submissionId, fingerprint);
      } catch {
        request.log.warn('factory.task_submission_claim_failed');
        return reply.code(503).send({ error: 'Task submission storage is unavailable. No GitHub write was attempted.' });
      }
      if (claim.kind === 'existing') return replyExistingSubmission(claim);
      let statusCode: number;
      let response: Record<string, unknown>;
      try {
        const result = await createLinkedTaskFromPrompt({
          ...input,
          prompt: input.request,
          projects: app.projectStore,
          tasks: store,
          github: app.githubIssueClient,
        });
        if (!result) {
          statusCode = 404;
          response = { error: 'Active project not found' };
        } else if ('kind' in result) {
          throw new LinkedIssueTaskCreationError(result.issue);
        } else {
          statusCode = 201;
          response = { ...result.task, issueNumber: result.issue.number, issueUrl: result.issue.url };
        }
      } catch (error) {
        statusCode = 502;
        response = error instanceof LinkedIssueTaskCreationError
          ? {
            error: `GitHub issue #${error.issue.number} was created, but its task could not be created. Open the issue to start or recover it; retrying this submission will not create another issue.`,
            issueNumber: error.issue.number,
            issueUrl: error.issue.url,
          }
          : { error: 'Could not create the GitHub issue. No task was created. Check repository permissions, rate limits, and GitHub availability; check the repository before making a new submission if the outcome is uncertain.' };
        request.log.warn('factory.linked_task_create_failed');
      }
      try {
        await store.completeCreation(submissionId, statusCode, response);
      } catch {
        request.log.warn('factory.task_submission_result_failed');
        return reply.code(503).send({
          ...response,
          error: typeof response.issueNumber === 'number'
            ? `GitHub issue #${response.issueNumber} was created, but the submission result could not be saved. Check the linked issue and task before making a new submission.`
            : 'The submission result could not be saved. No task was created; check the repository before making a new submission because the issue creation outcome may be uncertain.',
        });
      }
      return reply.code(statusCode).send(response);
    });

    app.get<{ Querystring: TaskListQuery }>('/factory/tasks', {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            projectId: idSchema,
            agent: { type: 'string', enum: ['codex', 'copilot'] },
            state: taskStateSchema,
            createdAfter: { type: 'string', format: 'date-time' },
            createdBefore: { type: 'string', format: 'date-time' },
            search: { type: 'string', minLength: 1, maxLength: 100 },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            offset: { type: 'integer', minimum: 0, maximum: 10_000, default: 0 },
          },
          additionalProperties: false,
        },
      },
    }, async (request, reply) => {
      const store = app.taskStore;
      if (!store) return reply.code(503).send({ error: 'Task service unavailable' });
      const query = request.query;
      if (query.projectId !== undefined && !isSqlBigInt(query.projectId)) {
        return reply.code(400).send({ error: 'Invalid project ID' });
      }
      if (query.createdAfter && query.createdBefore &&
        Date.parse(query.createdAfter) >= Date.parse(query.createdBefore)) {
        return reply.code(400).send({ error: 'Invalid creation period' });
      }
      const filters: TaskListFilters = {
        ...(query.projectId ? { projectId: query.projectId } : {}),
        ...(query.agent ? { agent: query.agent } : {}),
        ...(query.state ? { state: query.state } : {}),
        ...(query.createdAfter ? { createdAfter: query.createdAfter } : {}),
        ...(query.createdBefore ? { createdBefore: query.createdBefore } : {}),
        ...(query.search ? { search: query.search } : {}),
        limit: query.limit ?? 50,
        offset: query.offset ?? 0,
      };
      const tasks = await enrichTasksWithIssueLabels(app, await store.list(filters), request.log);
      return sendBounded(reply, { tasks, limit: filters.limit, offset: filters.offset });
    });

    app.get<{ Params: { id: string }; Querystring: TaskDetailQuery }>('/factory/tasks/:id', {
      schema: {
        params: { type: 'object', properties: { id: idSchema }, required: ['id'], additionalProperties: false },
        querystring: {
          type: 'object',
          properties: {
            eventLimit: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
            eventOffset: { type: 'integer', minimum: 0, maximum: 10_000, default: 0 },
          },
          additionalProperties: false,
        },
      },
    }, async (request, reply) => {
      const store = app.taskStore;
      if (!store) return reply.code(503).send({ error: 'Task service unavailable' });
      if (!isSqlBigInt(request.params.id)) return reply.code(400).send({ error: 'Invalid task ID' });
      const detail = await store.get(request.params.id, request.query.eventLimit ?? 100, request.query.eventOffset ?? 0);
      if (!detail) return reply.code(404).send({ error: 'Task not found' });
      const [enriched] = await enrichTasksWithIssueLabels(app, [detail], request.log);
      return sendBounded(reply, enriched ?? detail);
    });

    app.get<{ Params: { id: string } }>('/factory/tasks/:id/status', {
      schema: { params: { type: 'object', properties: { id: idSchema }, required: ['id'] } },
    }, async (request, reply) => {
      if (!isSqlBigInt(request.params.id)) return reply.code(400).send({ error: 'Invalid task ID' });
      if (!app.taskStore) return reply.code(503).send({ error: 'Factory status unavailable' });
      const status = await readFactoryDelivery(app, request.params.id);
      if (!status) return reply.code(404).send({ error: 'Task not found' });
      return reply.header('Cache-Control', 'no-store').send(status);
    });

    app.get<{ Params: { id: string }; Querystring: { view: 'diff' | 'reviews' | 'log'; runId?: number } }>(
      '/factory/tasks/:id/pull-request', {
        schema: {
          params: { type: 'object', properties: { id: idSchema }, required: ['id'] },
          querystring: {
            type: 'object', additionalProperties: false, required: ['view'],
            properties: {
              view: { enum: ['diff', 'reviews', 'log'] },
              runId: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            },
          },
        },
      }, async (request, reply) => {
        if (!isSqlBigInt(request.params.id)) return reply.code(400).send({ error: 'Invalid task ID' });
        if (!app.taskStore) return reply.code(503).send({ error: 'Factory status unavailable' });
        const task = await app.taskStore.get(request.params.id, 0, 0);
        if (!task?.pullRequest) return reply.code(404).send({ error: 'Task has no linked pull request' });
        const { view, runId } = request.query;
        if (view === 'log') {
          const status = await readFactoryDelivery(app, request.params.id);
          if (!runId || !status?.pullRequest?.checkRuns.some((check) => check.runId === runId && check.state === 'failed')) {
            return reply.code(404).send({ error: 'No matching failed workflow on the current pull request' });
          }
        }
        const toolName = { diff: 'pr_diff', reviews: 'pr_reviews', log: 'ci_log' }[view];
        const tool = pullRequestTools.find(({ name }) => name === toolName)!;
        try {
          const input = {
            project: task.projectId, ...(view === 'log' ? { runId } : { number: task.pullRequest.number }),
          };
          const result = await tool.execute(input, request, AbortSignal.timeout(30_000));
          return sendBounded(reply.header('Cache-Control', 'no-store'), result);
        } catch (error) {
          const message = error instanceof ToolRefusal || error instanceof ToolFailure
            ? error.message : 'Pull request details are unavailable';
          return reply.code(error instanceof ToolRefusal ? 409 : 503).send({ error: message });
        }
      },
    );

    app.post<{ Params: { id: string }; Body: { kind: 'merge' | 'rerun'; headSha: string; confirmed: true; runId?: number } }>(
      '/factory/tasks/:id/pull-request-actions', {
        schema: {
          params: { type: 'object', properties: { id: idSchema }, required: ['id'] },
          body: {
            type: 'object', additionalProperties: false, required: ['kind', 'headSha', 'confirmed'],
            properties: {
              kind: { enum: ['merge', 'rerun'] }, headSha: { type: 'string', pattern: '^[a-f0-9]{40}$' },
              confirmed: { const: true }, runId: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            },
          },
        },
      }, async (request, reply) => {
        if (!isSqlBigInt(request.params.id)) return reply.code(400).send({ error: 'Invalid task ID' });
        if (!app.taskStore || !app.githubAppTokenIssuer) return reply.code(503).send({ error: 'Factory controls unavailable' });
        const status = await readFactoryDelivery(app, request.params.id);
        const pull = status?.pullRequest;
        const { kind, headSha, runId } = request.body;
        if (!status || !pull || pull.state !== 'open' || pull.headSha !== headSha) {
          return reply.code(409).send({ error: 'The pull request changed. Refresh its status and review again.' });
        }
        const repository = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/[1-9][0-9]*$/u.exec(pull.url)?.[1];
        if (!repository) return reply.code(409).send({ error: 'Could not verify the linked repository.' });
        const action = kind === 'merge' && status.canMerge ? { kind, headSha, number: pull.number } as const :
          kind === 'rerun' && status.canRerun && runId !== undefined &&
            pull.checkRuns.some((check) => check.runId === runId && check.state === 'failed') ? { kind, runId, headSha } as const : null;
        if (!action) return reply.code(409).send({ error: 'This action is unavailable for the current PR checks.' });
        try {
          await executeFactoryDeliveryAction(app.githubAppTokenIssuer, repository, action, AbortSignal.timeout(15_000));
        } catch (error) {
          if (error instanceof GitHubRateLimitError) return reply.code(429).send({ error: error.message });
          if (error instanceof GitHubPermissionError) return reply.code(403).send({ error: error.message });
          if (error instanceof ToolRefusal) return reply.code(409).send({ error: error.message });
          return reply.code(502).send({ error: 'GitHub could not confirm the action. Refresh before trying again.' });
        }
        return reply.send({ status: kind === 'merge' ? 'merged' : 'rerun_requested' });
      },
    );

    app.post<{ Params: { id: string }; Body: { kind: FactoryGitHubActionKind; confirmed: true } }>(
      '/factory/tasks/:id/github-actions', {
        schema: {
          params: { type: 'object', properties: { id: idSchema }, required: ['id'], additionalProperties: false },
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'confirmed'],
            properties: {
              kind: {
                enum: [
                  'close_issue_done',
                  'close_issue_not_planned',
                  'reopen_issue',
                  'close_pull_request',
                  'reopen_pull_request',
                  'delete_branch',
                ],
              },
              confirmed: { const: true },
            },
          },
        },
      }, async (request, reply) => {
        if (!isSqlBigInt(request.params.id)) return reply.code(400).send({ error: 'Invalid task ID' });
        if (!app.taskStore || !app.projectStore || !app.githubAppTokenIssuer) {
          return reply.code(503).send({ error: 'Factory controls unavailable' });
        }
        const task = await app.taskStore.get(request.params.id, 0, 0);
        if (!task) return reply.code(404).send({ error: 'Task not found' });
        const project = (await app.projectStore.list()).find((item) => item.id === task.projectId && item.active);
        if (!project) return reply.code(409).send({ error: 'Task project is inactive or unavailable.' });
        const { kind } = request.body;

        const requiresStoppedTask = kind === 'delete_branch' ||
          kind === 'close_issue_done' ||
          kind === 'close_issue_not_planned' ||
          kind === 'close_pull_request';
        if (requiresStoppedTask) {
          let hasOpenPullRequest = false;
          let hasMergedPullRequest = false;
          if (task.state === 'Running' && task.latestSessionEndReason === 'idle_expired') {
            if (task.pullRequest) {
              if (app.factoryBoardReader.readPullRequest) {
                try {
                  const readToken = await app.githubAppTokenIssuer.issueForRepositoryRead(project.repo);
                  const livePull = await app.factoryBoardReader.readPullRequest(
                    project.repo,
                    readToken,
                    task.pullRequest.number,
                  );
                  if (!livePull) {
                    return reply.code(503).send({ error: 'Could not verify whether this task is still active.' });
                  }
                  hasOpenPullRequest = livePull.state === 'open';
                  hasMergedPullRequest = livePull.state === 'merged';
                } catch {
                  return reply.code(503).send({ error: 'Could not verify whether this task is still active.' });
                }
              } else {
                hasOpenPullRequest = task.pullRequest.state === 'open';
                hasMergedPullRequest = task.pullRequest.state === 'merged';
              }
            } else if (app.releaseViewStore) {
              try {
                const release = await app.releaseViewStore.read(project.id);
                const linkedPr = release.pullRequests.find((pr) => pr.taskId === task.id);
                hasOpenPullRequest = linkedPr?.state === 'open';
                hasMergedPullRequest = linkedPr?.state === 'merged';
              } catch {
                return reply.code(503).send({ error: 'Could not verify whether this task is still active.' });
              }
            }
          }
          if (!isTaskStoppedForGitHubActions(task, { hasOpenPullRequest, hasMergedPullRequest })) {
            const errorMessage = kind === 'delete_branch'
              ? 'Cannot delete the branch while the task is active. Cancel the task first.'
              : kind === 'close_pull_request'
                ? 'Cannot close the pull request while the task is active. Cancel the task first.'
                : 'Cannot close the issue while the task is active. Cancel the task first.';
            return reply.code(409).send({ error: errorMessage });
          }
        }

        const blocksWhenSuperseded = kind === 'close_issue_done' ||
          kind === 'close_issue_not_planned' ||
          kind === 'delete_branch';
        if (blocksWhenSuperseded && typeof task.issueNumber === 'number' && typeof app.taskStore.list === 'function') {
          const projectTasks = await app.taskStore.list({ projectId: task.projectId, limit: 1000, offset: 0 });
          if (findNewerNonTerminalIssueTask(task, projectTasks) !== null) {
            return reply.code(409).send({
              error: 'A newer active task owns this issue, so this clean-up action is blocked.',
            });
          }
        }

        let action: FactoryTaskGitHubAction;
        if (kind === 'close_issue_done' || kind === 'close_issue_not_planned' || kind === 'reopen_issue') {
          if (typeof task.issueNumber !== 'number') {
            return reply.code(409).send({ error: 'Task has no linked GitHub issue.' });
          }
          action = { kind, issueNumber: task.issueNumber };
        } else if (kind === 'close_pull_request' || kind === 'reopen_pull_request') {
          if (!task.pullRequest) {
            return reply.code(409).send({ error: 'Task has no linked pull request.' });
          }
          action = { kind, pullRequestNumber: task.pullRequest.number };
        } else {
          if (!task.branch) {
            return reply.code(409).send({ error: 'Task has no saved branch.' });
          }
          action = { kind: 'delete_branch', branch: task.branch };
        }
        try {
          const result = await executeFactoryTaskGitHubAction(
            app.githubAppTokenIssuer,
            project.repo,
            project.default_branch,
            action,
            AbortSignal.timeout(15_000),
          );
          if (result.changed) {
            app.publishFactoryBoardChange?.(project.id, 'factory_action', request.id);
          } else {
            app.factoryBoardCache.invalidate(project.id);
          }
          return reply.header('Cache-Control', 'no-store').send(result);
        } catch (error) {
          if (error instanceof GitHubRateLimitError) return reply.code(429).send({ error: error.message });
          if (error instanceof GitHubPermissionError) return reply.code(403).send({ error: error.message });
          if (error instanceof ToolRefusal) return reply.code(409).send({ error: error.message });
          return reply.code(502).send({ error: 'GitHub could not confirm the action. Refresh before trying again.' });
        }
      },
    );

    app.post<{ Params: { id: string } }>('/factory/tasks/:id/retry', {
      schema: {
        params: { type: 'object', properties: { id: idSchema }, required: ['id'], additionalProperties: false },
      },
    }, async (request, reply) => {
      const store = app.taskStore;
      if (!store) return reply.code(503).send({ error: 'Task service unavailable' });
      if (!isSqlBigInt(request.params.id)) return reply.code(400).send({ error: 'Invalid task ID' });
      const result = await store.retry(request.params.id);
      if (result.kind === 'not-found') return reply.code(404).send({ error: 'Task not found' });
      if (result.kind !== 'ok') {
        return reply.code(409).send({ error: 'Only failed start attempts without sandbox history can be retried; use Recover for tasks that ran' });
      }
      return sendBounded(reply, result.task);
    });

    app.post<{ Params: { id: string }; Body: { action: string; message?: string; confirm?: boolean } }>('/factory/tasks/:id/controls', {
      preValidation: async (request, reply) => {
        if (request.body?.confirm !== undefined && typeof request.body.confirm !== 'boolean') {
          return reply.code(400).send({ error: 'Confirmation must be a boolean' });
        }
      },
      schema: {
        params: { type: 'object', properties: { id: idSchema }, required: ['id'], additionalProperties: false },
        body: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['steer', 'pause', 'resume', 'cancel', 'recover', 'start_again'] },
            message: { type: 'string', minLength: 1, maxLength: 65_536 },
            confirm: { type: 'boolean' },
          },
          required: ['action'],
          additionalProperties: false,
          allOf: [{
            if: { properties: { action: { const: 'steer' } }, required: ['action'] },
            then: { required: ['message'] },
            else: { not: { required: ['message'] } },
          }],
        },
      },
    }, async (request, reply) => {
      const controller = app.taskController;
      if (!controller) return reply.code(503).send({ error: 'Task controls are unavailable' });
      if (!isSqlBigInt(request.params.id)) return reply.code(400).send({ error: 'Invalid task ID' });
      if (request.body.action === 'steer' && !request.body.message?.trim()) {
        return reply.code(400).send({ error: 'Steering message cannot be empty' });
      }
      if (request.body.action === 'start_again') {
        if (!app.taskStore) return reply.code(503).send({ error: 'Task controls are unavailable' });
        const task = await app.taskStore.get(request.params.id, 0, 0);
        if (!task) return reply.code(404).send({ error: 'Task not found' });
        const stoppedWithoutPr = task.state === 'NeedsAttention' && !task.pullRequest &&
          (task.workerFinished === true || task.latestSessionEndReason === 'done');
        if (!stoppedWithoutPr) {
          return reply.code(409).send({
            error: 'Only tasks that stopped normally without a pull request can be started again',
          });
        }
        if (!task.branch) {
          return reply.code(409).send({ error: 'This task has no saved branch to start again from' });
        }
        const reason = await taskRestartReason(app, request.params.id);
        if (reason === 'task_not_found') return reply.code(404).send({ error: 'Task not found', reason });
        if (reason === 'work_status_unverified') {
          return reply.code(503).send({ error: 'Task restart safety could not be verified', reason });
        }
        if (reason === 'issue_closed') {
          return reply.code(409).send({ error: 'Closed GitHub issues cannot be started again', reason });
        }
        if (reason === 'pull_request_merged') {
          return reply.code(409).send({ error: 'Tasks with a merged pull request cannot be started again', reason });
        }
        if (app.factoryBoardReader.readBranch) {
          const project = app.projectStore
            ? (await app.projectStore.list()).find((item) => item.id === task.projectId && item.active)
            : null;
          if (!project || !app.githubAppTokenIssuer) {
            return reply.code(503).send({
              error: 'Task restart safety could not be verified',
              reason: 'work_status_unverified',
            });
          }
          try {
            const readToken = await app.githubAppTokenIssuer.issueForRepositoryRead(project.repo);
            const liveBranch = await app.factoryBoardReader.readBranch(project.repo, readToken, task.branch);
            if (!liveBranch.exists) {
              return reply.code(409).send({
                error: "This task's branch no longer exists on GitHub, so it cannot be started again.",
                reason: 'branch_deleted',
              });
            }
          } catch {
            return reply.code(503).send({
              error: 'Task restart safety could not be verified',
              reason: 'work_status_unverified',
            });
          }
        }
        if (request.body.confirm !== true) {
          return reply.code(409).send({
            error: 'Starting this task again starts a paid agent run. Confirm to continue.',
            reason: 'paid_run_confirmation_required',
            confirmationRequired: true,
          });
        }
      }
      let steeringRestarts = false;
      if (request.body.action === 'steer') {
        try { steeringRestarts = await steeringRestartsTask(app, request.params.id); }
        catch { return reply.code(503).send({ error: 'Task restart safety could not be verified',
          reason: 'work_status_unverified' }); }
      }
      if (request.body.action === 'resume' || request.body.action === 'recover' || steeringRestarts) {
        const reason = await taskRestartReason(app, request.params.id);
        if (reason === 'task_not_found') return reply.code(404).send({ error: 'Task not found', reason });
        if (reason === 'work_status_unverified') {
          return reply.code(503).send({ error: 'Task restart safety could not be verified', reason });
        }

      }
      const command: TaskControlCommand = request.body.action === 'steer'
        ? { action: 'steer', message: request.body.message! }
        : { action: request.body.action as 'resume' | 'recover' | 'pause' | 'cancel' | 'start_again' };
      const result = await controller.control(request.params.id, command);
      if (result.kind === 'not-found') return reply.code(404).send({ error: 'Task not found' });
      if (result.kind === 'invalid-transition') return reply.code(409).send({ error: result.reason ?? 'Task state does not allow this action' });
      if (result.kind === 'unavailable') return reply.code(503).send({ error: result.reason ?? 'Task runtime is unavailable' });
      if (result.kind === 'failed') return reply.code(502).send({ error: result.reason ?? 'Task control could not be completed' });
      return sendBounded(reply, result.task);
    });

    app.post<{ Params: { id: string } }>('/factory/tasks/:id/github-token', {
      config: { jarvisRunner: true },
      schema: {
        params: { type: 'object', properties: { id: idSchema }, required: ['id'], additionalProperties: false },
      },
    }, async (request, reply) => {
      const store = app.taskStore;
      const tokenIssuer = app.githubAppTokenIssuer;
      if (!store || !tokenIssuer) return reply.code(503).send({ error: 'GitHub token service unavailable' });
      if (!isSqlBigInt(request.params.id)) return reply.code(400).send({ error: 'Invalid task ID' });
      const sessionHeaderCount = request.raw.rawHeaders.filter((_value, index) =>
        index % 2 === 0 && request.raw.rawHeaders[index]?.toLowerCase() === 'x-jarvis-session-id').length;
      const foundrySessionId = request.headers['x-jarvis-session-id'];
      if (sessionHeaderCount !== 1 || typeof foundrySessionId !== 'string' ||
        !/^[A-Za-z0-9_.:-]{1,255}$/u.test(foundrySessionId)) {
        return reply.code(400).send({ error: 'Invalid runner session ID' });
      }
      const repository = await store.getActiveRepository(request.params.id, foundrySessionId);
      if (!repository) return reply.code(404).send({ error: 'Task not found' });
      try {
        const token = await tokenIssuer.issue(repository);
        return reply.header('Cache-Control', 'no-store').send({ token, repository });
      } catch {
        request.log.warn('github.installation_token_failed');
        return reply.code(502).send({ error: 'GitHub token unavailable' });
      }
    });

    app.get<{ Params: { id: string } }>('/factory/tasks/:id/events', {
      schema: {
        params: { type: 'object', properties: { id: idSchema }, required: ['id'], additionalProperties: false },
      },
    }, async (request, reply) => {
      const store = app.taskStore;
      if (!store) return reply.code(503).send({ error: 'Task service unavailable' });
      const taskId = request.params.id;
      if (!isSqlBigInt(taskId)) return reply.code(400).send({ error: 'Invalid task ID' });

      const headerCount = request.raw.rawHeaders.filter((_value, index) =>
        index % 2 === 0 && request.raw.rawHeaders[index]?.toLowerCase() === 'last-event-id').length;
      const rawEventId = request.headers['last-event-id'];
      if (headerCount > 1 || (rawEventId !== undefined && typeof rawEventId !== 'string') ||
        (typeof rawEventId === 'string' && !/^(?:0|[1-9][0-9]{0,18})$/.test(rawEventId))) {
        return reply.code(400).send({ error: 'Invalid event ID' });
      }
      const afterEventId = rawEventId ?? '0';
      if (BigInt(afterEventId) > maxSqlBigInt) return reply.code(400).send({ error: 'Invalid event ID' });
      if (!await store.get(taskId, 1, 0)) return reply.code(404).send({ error: 'Task not found' });

      const response = reply.raw;
      let closed = false;
      let replaying = true;
      let pending: TaskEventMessage[] = [];
      let unregisterSessionConnection = () => {};
      const replayedIds = new Set<string>();
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        unregisterSessionConnection();
      };
      const end = () => {
        cleanup();
        if (!response.writableEnded) response.end();
      };
      const writeEvent = (event: TaskEventMessage) => {
        if (closed || BigInt(event.id) <= BigInt(afterEventId) || replayedIds.has(event.id)) return !closed;
        replayedIds.add(event.id);
        if (!writeSseEvent(response, { event: 'task', id: event.id, data: event })) {
          end();
          return false;
        }
        return true;
      };
      const unsubscribe = app.eventHub.subscribe((event) => {
        if (event.taskId !== taskId || closed) return;
        if (replaying) {
          if (pending.length >= maxPendingEvents) {
            end();
            return;
          }
          pending.push(event);
          return;
        }
        writeEvent(event);
      });
      reply.hijack();
      if (request.ownerSession) {
        unregisterSessionConnection = app.ownerSessionConnections?.register(request.ownerSession.id, end) ?? (() => {});
      }
      const heartbeat = setInterval(() => {
        if (!response.write(': heartbeat\n\n')) end();
      }, 25_000);
      response.once('close', cleanup);
      response.once('error', end);
      response.writeHead(200, {
        ...sseHeaders(reply),
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      response.flushHeaders();
      registerSseShutdown(app, response, cleanup);

      const replay = async () => {
        let cursor = afterEventId;
        while (!closed) {
          const events = await store.getEventsAfter(taskId, cursor, eventReplayPageSize);
          if (!events.length) break;
          for (const event of events) {
            if (!writeEvent(event)) return;
            cursor = event.id;
          }
          if (events.length < eventReplayPageSize) break;
        }
        if (closed) return;
        while (pending.length) {
          const buffered = pending.sort((left, right) =>
            BigInt(left.id) < BigInt(right.id) ? -1 : BigInt(left.id) > BigInt(right.id) ? 1 : 0);
          pending = [];
          for (const event of buffered) {
            if (!writeEvent(event)) return;
          }
        }
        replaying = false;
        if (!writeSseEvent(response, { event: 'ready', data: {} })) end();
      };
      void replay().catch(end);
      return reply;
    });

    app.get('/factory/context', { config: { jarvisAgent: true } }, async (_request, reply) => {
      const store = app.taskStore;
      if (!store) return reply.code(503).send({ error: 'Task service unavailable' });
      return sendBounded(reply, {
        ...await store.getRunningContext(),
        workspaceContext: workspaceContext(
          app.workspaceCommands.snapshot(app.ownerObjectId), app.workspaceCommands.deviceContext(app.ownerObjectId),
        ),
      });
    });

    app.post<{ Params: { number: string }; Body: { project?: string } }>('/factory/issues/:number/start', {
      schema: {
        params: {
          type: 'object',
          properties: { number: idSchema },
          required: ['number'],
          additionalProperties: false,
        },
        body: {
          type: 'object',
          properties: { project: { type: 'string', minLength: 1, maxLength: 140 } },
          additionalProperties: false,
        },
      },
    }, async (request, reply) => {
      const issueNumber = Number(request.params.number);
      if (!Number.isSafeInteger(issueNumber) || issueNumber > 2_147_483_647) {
        return reply.code(400).send({ error: 'Invalid issue number' });
      }
      try {
        const result = await startIssueTask({
          projects: app.projectStore,
          tasks: app.taskStore,
          github: app.githubIssueClient,
          issue: issueNumber,
          ...(request.body?.project ? { project: request.body.project } : {}),
        });
        if (result.kind === 'project-not-found' || result.kind === 'issue-not-found') {
          return reply.code(404).send({ error: result.kind === 'project-not-found' ? 'Active project not found' : 'Issue not found' });
        }
        if (result.kind === 'issue-closed') return reply.code(409).send({ error: 'Closed issues cannot be started' });
        if (result.kind === 'not-an-issue') return reply.code(400).send({ error: 'Pull requests cannot be started as issues' });
        if (result.kind === 'prompt-too-large') return reply.code(413).send({ error: 'Issue task prompt is too large' });
        return reply.code(result.kind === 'created' ? 201 : 200).send({
          task: {
            id: result.task.id,
            title: result.task.title,
            state: result.task.state,
            agent: result.task.agent,
            issueNumber,
          },
          issue: { number: issueNumber, url: `https://github.com/${result.repository}/issues/${issueNumber}` },
        });
      } catch {
        request.log.warn('github.issue_start_failed');
        return reply.code(app.githubIssueClient && app.taskStore && app.projectStore ? 502 : 503)
          .send({ error: 'Issue task could not be started' });
      }
    });

    app.post<{ Body: SandboxEventInput }>('/factory/sandbox-events', {
      config: { jarvisRunner: true },
      schema: {
        body: {
          type: 'object',
          properties: {
            taskId: idSchema,
            type: { type: 'string', pattern: '^[a-z][a-z_]{0,63}$', maxLength: 64 },
            summary: { type: ['string', 'null'], maxLength: 2000 },
            payload: { type: 'object' },
          },
          required: ['taskId', 'type'],
          additionalProperties: false,
        },
      },
    }, async (request, reply) => {
      const store = app.taskStore;
      if (!store) return reply.code(503).send({ error: 'Task service unavailable' });
      if (!isSqlBigInt(request.body.taskId)) return reply.code(400).send({ error: 'Invalid task ID' });
      const event = await store.recordEvent({ ...request.body, source: 'runner' });
      return reply.code(201).send({ eventId: event.id });
    });

    await app.register(projectRoutes, { prefix: '/factory/projects' });
  },
};
