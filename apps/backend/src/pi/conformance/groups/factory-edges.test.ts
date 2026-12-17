import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { coreModule } from '../../../core/index.js';
import { fallbackModelCatalogue } from '../../../core/model-catalog.js';
import type { OwnerInteractionService } from '../../../core/owner-interactions.js';
import { factoryModule } from '../../../factory/index.js';
import { executeCase, turnKindFor } from '../callable.testkit.js';
import type { ConformanceWorld } from '../world.testkit.js';
import { buildConformanceWorld } from '../world.testkit.js';
import type { GroupFactory } from '../types.testkit.js';
import { factoryCases, factoryEdgeCases, factoryGroup } from './factory.testkit.js';

/**
 * What the Factory group's `ok` cases cannot say. The suite reports a tool as `ok` only when every case of it is, so the calls
 * that must be refused (a task that does not exist, a repository that is taken), the Factory tools while GitHub is down, and the
 * Factory tools with no service behind them are checked here, in a world with only the dispatcher (core) and the Factory tools.
 * Every answer must be a typed, plain-English refusal or failure, never the dispatcher's generic "Tool execution failed".
 */
const core: GroupFactory = () => ({ id: 'core', covers: ['core'], modules: [coreModule] });
// Adding a repository and creating a project read the settings and ask the owner-interaction service; the core group owns those.
const factory: GroupFactory = (context) => {
  const group = factoryGroup(context);
  return {
    ...group,
    appOptions: {
      ...group.appOptions,
      modelCatalogue: {
        read: async () => ({
          ...fallbackModelCatalogue(),
          codex: {
            source: 'runner',
            codexCliVersion: '0.177.3',
            models: [
              { id: 'gpt-6.2-sol', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
              { id: 'gpt-6.2-astra', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
              { id: 'gpt-6.3-astra', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
            ],
          },
        }),
      },
      settingsStore: { read: async () => ({}), write: async () => {} },
      ownerInteractions: { runRequested: async (_kind: unknown, _summary: unknown, action: () => Promise<unknown>) => action() } as unknown as OwnerInteractionService,
    },
  };
};
const world = await buildConformanceWorld({ groups: [core, factory] });
afterAll(async () => { await world.close(); });

const tool = (name: string) => world.app.jarvisTools.get(name)!;
const firstCase = (name: string) => factoryCases[name]![0]!;

describe('calls that must be refused or fail in plain English', () => {
  const edges = Object.entries(factoryEdgeCases).flatMap(([name, list]) => list.map((edge) => [`${name}: ${edge.label}`, name, edge] as const));
  it.each(edges)('%s', async (_title, name, edge) => {
    const done = await executeCase(world, tool(name), turnKindFor(name), edge);
    expect(done.outcome).toBe(edge.expect);
  });
});

/** Every Factory tool that reaches GitHub, directly or through the GitHub App. */
const githubTools = [
  'create_issue', 'issue_comment', 'start_issue', 'get_deployment_status', 'create_task', 'resume_task', 'repo_overview', 'repo_list', 'repo_read',
  'repo_search', 'repo_issues', 'pr_get', 'pr_diff', 'pr_reviews', 'checks_list', 'ci_log', 'github_capabilities', 'github_read', 'github_write',
  'create_project', 'manage_repository',
];

describe.each([['the network is gone', 'github'], ['GitHub answers 503', 'github-503']] as const)('GitHub is down: %s', (_title, token) => {
  it.each(githubTools.filter((name) => token === 'github' || !['github_capabilities', 'create_project', 'manage_repository'].includes(name)))('%s fails in plain English', async (name) => {
    world.context.down.add(token);
    try {
      const { arguments: args } = firstCase(name);
      const done = await executeCase(world, tool(name), turnKindFor(name), { label: token, arguments: args });
      expect(['refused', 'error'], `${name} answered ${done.outcome} while GitHub was down`).toContain(done.outcome);
    } finally {
      world.context.down.delete(token);
    }
  });

  it('get_work_status still answers, and says the evidence is incomplete', async () => {
    world.context.down.add(token);
    try {
      const done = await executeCase(world, tool('get_work_status'), 'chat', { label: token, arguments: { project: 'Jarvis', issueNumber: 701 } });
      expect(done.outcome).toBe('ok');
      expect(done.result).toMatchObject({ partial: true });
    } finally {
      world.context.down.delete(token);
    }
  });
});

describe('first worker selection from a chat issue request', () => {
  const worker = { agent: 'codex', model: 'gpt-6.2-astra', reasoning: 'high' };
  const draft = { title: 'Improve keyboard focus', body: 'Keep keyboard focus on the active row.' };
  const chat = (name: string, args: Record<string, unknown>) => executeCase(world, tool(name), 'chat', { label: 'owner worker selection', arguments: args });

  it.each([
    { title: 'Inherit the Garden worker', choice: {}, agent: 'copilot', model: null, reasoning: null },
    { title: 'Use the Garden worker for a model-only request', choice: { model: 'claude-sonnet-5.5' }, agent: 'copilot', model: 'claude-sonnet-5.5', reasoning: null },
    { title: 'Use the Garden worker for a reasoning-only request', choice: { reasoning: 'high' }, agent: 'copilot', model: null, reasoning: 'high' },
    { title: 'Override the Garden worker', choice: worker, agent: 'codex', model: worker.model, reasoning: worker.reasoning },
  ])('creates the first Ready task from its issue label: $title', async ({ title, choice, agent, model, reasoning }) => {
    const { handleIssueLabel } = await import('../../../factory/issue-label.js');
    const { githubIssueClient: github, projectStore: projects, taskStore: tasks } = world.app;
    const label = github!.addLabels!;
    let task: unknown;
    github!.addLabels = async function (repository, issue, labels) {
      await label.call(this, repository, issue, labels);
      if (labels.includes('Jarvis')) {
        const result = await handleIssueLabel({ projects: projects!, tasks: tasks!, github: github!, alerts: null, repository, issue, deliveryId: 'immediate-worker-delivery' });
        if (result.kind === 'created') task = result.task;
      }
    };
    try {
      expect((await chat('create_issue', { ...draft, title, project: 'Garden Notes', ...choice })).outcome).toBe('ok');
      expect(task).toMatchObject({ state: 'Ready', agent, modelOverride: model, reasoningOverride: reasoning, source: 'chat' });
      const first = task as { projectId: string; issueNumber: number };
      expect(await tasks!.getIssueWorker!('DanAakesen/garden-notes', first.issueNumber, first.projectId)).toBeNull();
    } finally { github!.addLabels = label; }
  });

  it('starts an existing Jarvis issue with a model-only choice against its project worker', async () => {
    const projects = world.app.projectStore!;
    const project = (await projects.list()).find(({ name }) => name === 'Jarvis')!;
    await projects.update(project.id, { default_agent: 'copilot' });
    try {
      const made = await chat('create_issue', { ...draft, title: 'Repair issue navigation', executor: 'none' });
      expect(made.outcome).toBe('ok');
      const { number: issue } = made.result as { number: number };
      const started = await chat('start_issue', { issue, model: 'claude-sonnet-5.5' });
      expect(started.result).toMatchObject({ task: { agent: 'copilot', model: 'claude-sonnet-5.5' } });
    } finally { await projects.update(project.id, { default_agent: project.default_agent }); }
  });

  it('starts an existing unassigned issue with the requested CLI and preserves it on a duplicate start', async () => {
    const proposal = await chat('create_issue', { ...draft, title: 'Fix keyboard hints', executor: 'none' });
    expect(proposal.outcome).toBe('ok');
    const { number: issue } = proposal.result as { number: number };
    const selected = { ...worker, agent: 'copilot' };
    const started = await chat('start_issue', { issue, ...selected });
    expect(started.result).toMatchObject({ task: { agent: selected.agent, model: selected.model, reasoning: selected.reasoning } });
    const repeated = await chat('start_issue', { issue });
    expect(repeated.result).toMatchObject({ task: (started.result as { task: unknown }).task });
  });

  it('refuses an incompatible executor or unknown model before creating an issue', async () => {
    expect((await chat('create_issue', { ...draft, ...worker, executor: 'copilot' })).outcome).toBe('refused');
    expect((await chat('create_issue', { ...draft, model: 'missing-model' })).outcome).toBe('refused');
  });
});

describe('a Factory service is missing', () => {
  let bare: ConformanceWorld;
  const blocked = globalThis.fetch;
  beforeAll(async () => {
    // No stub answers for the bare world: a tool that reached for the network would fail loudly instead of calling out.
    globalThis.fetch = (async () => { throw new TypeError('The conformance suite blocks network calls.'); }) as typeof fetch;
    bare = await buildConformanceWorld({ groups: [core, () => ({ id: 'factory', covers: ['factory'], modules: [factoryModule] })] });
  });
  afterAll(async () => {
    await bare.close();
    globalThis.fetch = blocked;
  });

  // These two read their evidence defensively: they answer, with warnings, when a store is missing.
  const answersAnyway = new Set(['get_work_status', 'list_capabilities']);
  it.each(Object.keys(factoryCases).filter((name) => !answersAnyway.has(name)))('%s says so plainly', async (name) => {
    const { arguments: args } = firstCase(name);
    const done = await executeCase(bare, bare.app.jarvisTools.get(name)!, turnKindFor(name), { label: 'no service', arguments: args });
    expect(['refused', 'error'], `${name} answered ${done.outcome} with no service behind it`).toContain(done.outcome);
  });
});
