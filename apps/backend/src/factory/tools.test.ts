import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { ModelCatalogue } from '@jarvis/contracts';
import { fallbackModelCatalogue } from '../core/model-catalog.js';
import { ToolRefusal } from '../core/tool-registry.js';
import { factoryTools } from './tools.js';

const start = factoryTools.find(({ name }) => name === 'start_issue')!;
const createTaskTool = factoryTools.find(({ name }) => name === 'create_task')!;
const setTaskModel = factoryTools.find(({ name }) => name === 'set_task_model')!;
const caught = (work: Promise<unknown>) => work.then(() => undefined, (error: unknown) => error);
const dan = { id: '100', sessionId: 'session', role: 'dan', text: 'Start issue 12.', model: null, at: new Date() };

function startRequest(readIssue: () => Promise<unknown>): FastifyRequest {
  return {
    headers: {}, principal: {}, jarvisConversationMessage: dan,
    server: {
      projectStore: { list: async () => [{ id: '1', name: 'Jarvis', repo: 'DanAakesen/jarvis', active: true }] },
      taskStore: { findActiveByIssue: async () => null },
      githubIssueClient: { readIssue },
    },
  } as unknown as FastifyRequest;
}

describe('start_issue', () => {
  it('says what starting an issue needs when Dan’s message cannot be verified', async () => {
    const request = { headers: {}, server: {} } as unknown as FastifyRequest;
    const error = await caught(start.execute({ issue: 12 }, request, new AbortController().signal));
    expect(error).toBeInstanceOf(ToolRefusal);
    expect((error as Error).message).toBe('A verified Dan message is required to confirm this issue start.');
  });

  it('lets the caller’s own cancel through when the GitHub read is interrupted', async () => {
    const controller = new AbortController();
    const cancelled = new DOMException('This operation was aborted', 'AbortError');
    const request = startRequest(async () => { controller.abort(); throw cancelled; });
    expect(await caught(start.execute({ issue: 12 }, request, controller.signal))).toBe(cancelled);
  });

  it('says why an issue cannot be started, instead of calling it an outage', async () => {
    const request = startRequest(async () => ({ isPullRequest: false, state: 'open', title: 'Slow search', body: '' }));
    const error = await caught(start.execute({ issue: 12 }, request, new AbortController().signal));
    expect(error).toBeInstanceOf(ToolRefusal);
    expect((error as Error).message).toBe('I can’t use this issue; it needs a title of at most 200 characters and a text of at most 50,000 bytes, and neither may be empty. Nothing was written.');
  });
});

describe('set_task_model Codex discovery', () => {
  function taskModelRequest(
    catalogue: ModelCatalogue,
    stored: Record<string, string> = {},
    existingTask: {
      agent?: 'codex' | 'copilot';
      modelOverride?: string | null;
      reasoningOverride?: string | null;
    } = {},
  ) {
    const updateModelConfig = vi.fn(async (_id: string, patch: Record<string, unknown>) => ({
      kind: 'ok',
      task: {
        id: '42',
        state: 'Ready',
        agent: patch.agent ?? existingTask.agent ?? 'codex',
        modelOverride: patch.modelOverride !== undefined ? patch.modelOverride : (existingTask.modelOverride ?? null),
        reasoningOverride: patch.reasoningOverride !== undefined ? patch.reasoningOverride : (existingTask.reasoningOverride ?? null),
      },
    }));
    const request = {
      headers: {},
      principal: {},
      server: {
        modelCatalogue: { read: async () => catalogue },
        codexModelCatalogue: { read: async () => (catalogue.codex ? { codex: catalogue.codex } : { codexReason: 'unavailable' }) },
        settingsStore: { read: async () => stored, write: async () => {} },
        taskStore: {
          get: async () => ({
            id: '42',
            state: 'Ready',
            agent: existingTask.agent ?? 'codex',
            modelOverride: existingTask.modelOverride ?? null,
            reasoningOverride: existingTask.reasoningOverride ?? null,
          }),
          updateModelConfig,
        },
      },
    } as unknown as FastifyRequest;
    return { request, updateModelConfig };
  }

  it('accepts unknown future Codex models and per-model efforts advertised by the runner catalogue', async () => {
    const catalogue: ModelCatalogue = {
      ...fallbackModelCatalogue(),
      codex: {
        source: 'runner',
        codexCliVersion: '0.199.0',
        models: [
          { id: 'gpt-6.2-sol', reasoningEfforts: ['low', 'medium', 'high'] },
          { id: 'gpt-6.2-astra', reasoningEfforts: ['medium', 'high', 'xhigh'] },
          { id: 'gpt-9-future', reasoningEfforts: ['medium', 'ultra'] },
        ],
      },
    };
    const { request, updateModelConfig } = taskModelRequest(catalogue);
    await expect(setTaskModel.execute(
      { taskId: '42', agent: 'codex', model: 'gpt-9-future', reasoning: 'ultra' },
      request,
      new AbortController().signal,
    )).resolves.toMatchObject({ agent: 'codex', model: 'gpt-9-future' });
    expect(updateModelConfig).toHaveBeenCalledWith('42', {
      agent: 'codex',
      modelOverride: 'gpt-9-future',
      reasoningOverride: 'ultra',
    });

    // Reject an effort not advertised for gpt-9-future (and reject none/minimal).
    for (const invalid of ['high', 'none', 'minimal']) {
      const error = await caught(setTaskModel.execute(
        { taskId: '42', agent: 'codex', model: 'gpt-9-future', reasoning: invalid },
        request,
        new AbortController().signal,
      ));
      expect(error).toBeInstanceOf(ToolRefusal);
    }

    // Explicit per-task 6.2 Astra still works when advertised by the runner.
    await expect(setTaskModel.execute(
      { taskId: '42', agent: 'codex', model: 'gpt-6.2-astra', reasoning: 'xhigh' },
      request,
      new AbortController().signal,
    )).resolves.toMatchObject({ agent: 'codex', model: 'gpt-6.2-astra' });
  });

  it('refuses unadvertised Codex models and has no static fallback when runner metadata is missing', async () => {
    const missing = fallbackModelCatalogue();
    const { request } = taskModelRequest(missing);
    const modelErr = await caught(setTaskModel.execute(
      { taskId: '42', agent: 'codex', model: 'gpt-6.2-sol' },
      request,
      new AbortController().signal,
    ));
    expect(modelErr).toBeInstanceOf(ToolRefusal);

    const reasoningErr = await caught(setTaskModel.execute(
      { taskId: '42', agent: 'codex', reasoning: 'high' },
      request,
      new AbortController().signal,
    ));
    expect(reasoningErr).toBeInstanceOf(ToolRefusal);
  });

  it('uses the new agent default when switching agents without explicit model and clears incompatible retained effort on model change', async () => {
    const catalogue: ModelCatalogue = {
      ...fallbackModelCatalogue(),
      codex: {
        source: 'runner',
        codexCliVersion: '0.199.0',
        models: [
          { id: 'gpt-6.2-sol', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
          { id: 'gpt-9-future', reasoningEfforts: ['medium', 'ultra'] },
        ],
      },
    };

    // Switching codex -> copilot without model clears codex modelOverride and validates effort against copilot.
    const switchToCopilot = taskModelRequest(
      catalogue,
      { 'roles.codex.model': '"gpt-9-future"' },
      { agent: 'codex', modelOverride: 'gpt-9-future', reasoningOverride: 'ultra' },
    );
    await expect(setTaskModel.execute(
      { taskId: '42', agent: 'copilot' },
      switchToCopilot.request,
      new AbortController().signal,
    )).resolves.toMatchObject({ agent: 'copilot', model: null, reasoning: null });
    expect(switchToCopilot.updateModelConfig).toHaveBeenCalledWith('42', {
      agent: 'copilot',
      modelOverride: null,
      reasoningOverride: null,
    });

    // Switching copilot -> codex without explicit model validates explicit effort against configured codex default model.
    const switchToCodex = taskModelRequest(
      catalogue,
      { 'roles.codex.model': '"gpt-9-future"' },
      { agent: 'copilot', modelOverride: 'claude-sonnet-5.5', reasoningOverride: 'high' },
    );
    const unverified = await caught(setTaskModel.execute(
      { taskId: '42', model: 'claude-sonnet-5.6' },
      switchToCodex.request,
      new AbortController().signal,
    ));
    expect((unverified as Error).message).toContain('Unsupported copilot model');
    expect(switchToCodex.updateModelConfig).not.toHaveBeenCalled();
    const badEffortForNewDefault = await caught(setTaskModel.execute(
      { taskId: '42', agent: 'codex', reasoning: 'high' },
      switchToCodex.request,
      new AbortController().signal,
    ));
    expect(badEffortForNewDefault).toBeInstanceOf(ToolRefusal);
    await expect(setTaskModel.execute(
      { taskId: '42', agent: 'codex', reasoning: 'ultra' },
      switchToCodex.request,
      new AbortController().signal,
    )).resolves.toMatchObject({ agent: 'codex', model: null, reasoning: 'ultra' });
    expect(switchToCodex.updateModelConfig).toHaveBeenCalledWith('42', {
      agent: 'codex',
      modelOverride: null,
      reasoningOverride: 'ultra',
    });

    // Changing Codex model clears incompatible retained effort (ultra -> null) and preserves compatible effort (medium).
    const clearIncompatible = taskModelRequest(
      catalogue,
      {},
      { agent: 'codex', modelOverride: 'gpt-9-future', reasoningOverride: 'ultra' },
    );
    await setTaskModel.execute(
      { taskId: '42', model: 'gpt-6.2-sol' },
      clearIncompatible.request,
      new AbortController().signal,
    );
    expect(clearIncompatible.updateModelConfig).toHaveBeenCalledWith('42', {
      agent: 'codex',
      modelOverride: 'gpt-6.2-sol',
      reasoningOverride: null,
    });

    const preserveCompatible = taskModelRequest(
      catalogue,
      {},
      { agent: 'codex', modelOverride: 'gpt-9-future', reasoningOverride: 'medium' },
    );
    await setTaskModel.execute(
      { taskId: '42', model: 'gpt-6.2-sol' },
      preserveCompatible.request,
      new AbortController().signal,
    );
    expect(preserveCompatible.updateModelConfig).toHaveBeenCalledWith('42', {
      agent: 'codex',
      modelOverride: 'gpt-6.2-sol',
      reasoningOverride: 'medium',
    });
  });
});

describe('create_task project default_agent validation', () => {
  it('validates model and effort strictly against active project default_agent and never cross-agent union', async () => {
    const codexRead = vi.fn(async () => ({
      codex: {
        source: 'runner' as const,
        codexCliVersion: '0.199.0',
        models: [
          { id: 'gpt-9-future', reasoningEfforts: ['medium', 'ultra'] },
        ],
      },
    }));
    const createTask = vi.fn(async (input: Record<string, unknown>) => ({
      id: '91',
      title: input.title,
      state: 'Ready',
      agent: input.agent ?? 'codex',
    }));
    const createIssue = vi.fn(async () => ({ number: 12, url: 'https://github.com/acme/app/issues/12' }));
    const makeRequest = (defaultAgent: 'codex' | 'copilot') => ({
      headers: { 'x-jarvis-message-id': '100' },
      principal: { objectId: 'owner-1' },
      jarvisConversationMessage: dan,
      server: {
        projectStore: {
          list: async () => [{ id: '2', name: 'App', repo: 'acme/app', default_agent: defaultAgent, active: true }],
        },
        taskStore: { create: createTask },
        githubIssueClient: { createIssue },
        settingsStore: {
          read: async () => ({ 'roles.codex.model': '"gpt-9-future"' }),
          write: async () => {},
        },
        modelCatalogue: { read: async () => fallbackModelCatalogue() },
        codexModelCatalogue: { read: codexRead },
      },
    }) as unknown as FastifyRequest;

    // Copilot-default project rejects Codex-only model when agent is omitted and never reads Codex metadata.
    const crossAgentOnCopilot = await caught(createTaskTool.execute(
      { projectId: '2', prompt: 'Fix bug', model: 'gpt-9-future' },
      makeRequest('copilot'),
      new AbortController().signal,
    ));
    expect(crossAgentOnCopilot).toBeInstanceOf(ToolRefusal);
    expect((crossAgentOnCopilot as Error).message).toContain('Unsupported copilot model');
    expect(codexRead).not.toHaveBeenCalled();

    // Copilot-default project rejects Codex-only effort when agent is omitted.
    const badEffortOnCopilot = await caught(createTaskTool.execute(
      { projectId: '2', prompt: 'Fix bug', reasoning: 'ultra' },
      makeRequest('copilot'),
      new AbortController().signal,
    ));
    expect(badEffortOnCopilot).toBeInstanceOf(ToolRefusal);
    expect((badEffortOnCopilot as Error).message).toContain('Unsupported copilot reasoning');
    expect(codexRead).not.toHaveBeenCalled();

    const unverifiedOnCopilot = await caught(createTaskTool.execute(
      { projectId: '2', prompt: 'Fix bug', model: 'claude-sonnet-5.6' },
      makeRequest('copilot'),
      new AbortController().signal,
    ));
    expect((unverifiedOnCopilot as Error).message).toContain('Unsupported copilot model');
    expect(createIssue).not.toHaveBeenCalled();
    await createTaskTool.execute(
      { projectId: '2', prompt: 'Fix bug', model: 'claude-sonnet-5.5' },
      makeRequest('copilot'),
      new AbortController().signal,
    );
    expect(createTask).toHaveBeenLastCalledWith(expect.objectContaining({ modelOverride: 'claude-sonnet-5.5' }));

    // Codex-default project rejects Copilot-only model when agent is omitted.
    const crossAgentOnCodex = await caught(createTaskTool.execute(
      { projectId: '2', prompt: 'Fix bug', model: 'claude-sonnet-5.5' },
      makeRequest('codex'),
      new AbortController().signal,
    ));
    expect(crossAgentOnCodex).toBeInstanceOf(ToolRefusal);
    expect((crossAgentOnCodex as Error).message).toContain('Unsupported codex model');
    expect(codexRead).toHaveBeenCalledTimes(1);

    // Codex-default project accepts valid effort for configured Codex default model when agent and model are omitted.
    await expect(createTaskTool.execute(
      { projectId: '2', prompt: 'Fix bug', reasoning: 'ultra' },
      makeRequest('codex'),
      new AbortController().signal,
    )).resolves.toMatchObject({
      task: { id: '91', state: 'Ready', agent: 'codex' },
      issue: { number: 12 },
    });
  });
});
