import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { ModelCatalogue } from '@jarvis/contracts';
import { fallbackModelCatalogue } from '../core/model-catalog.js';
import { ToolRefusal } from '../core/tool-registry.js';
import { factoryTools } from './tools.js';

const start = factoryTools.find(({ name }) => name === 'start_issue')!;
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
  function taskModelRequest(catalogue: ModelCatalogue, stored: Record<string, string> = {}) {
    const updateModelConfig = vi.fn(async (_id: string, patch: Record<string, unknown>) => ({
      kind: 'ok',
      task: {
        id: '42',
        state: 'Ready',
        agent: patch.agent ?? 'codex',
        modelOverride: patch.modelOverride ?? null,
        reasoningOverride: patch.reasoningOverride ?? null,
      },
    }));
    const request = {
      headers: {},
      principal: {},
      server: {
        modelCatalogue: { read: async () => catalogue },
        settingsStore: { read: async () => stored, write: async () => {} },
        taskStore: {
          get: async () => ({ id: '42', state: 'Ready', agent: 'codex', modelOverride: null, reasoningOverride: null }),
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
});
