import { describe, expect, it, vi } from 'vitest';
import type { ModelCatalogue } from '@jarvis/contracts';
import { fallbackModelCatalogue } from '../core/model-catalog.js';
import type { SettingsStore } from '../core/settings.js';
import { TaskDispatcher, type DispatcherStore } from './dispatcher.js';
import type { SandboxHeartbeat } from './heartbeat.js';
import type { TaskEventHub, TaskStore } from './task-store.js';

function makeDispatcher(
  stored: Record<string, string>,
  task: { agent: 'codex' | 'copilot'; modelOverride: string | null; reasoningOverride: string | null },
  catalogue?: ModelCatalogue,
) {
  const store = {
    claimNext: vi.fn().mockResolvedValueOnce({ kind: 'claimed', task: {
      ...task, taskId: '1', request: 'Repair the tests',
      sandboxSize: '1x2', tech: 'node', repository: 'example/project', defaultBranch: 'main', branch: 'fix',
    } }).mockResolvedValue({ kind: 'idle', nextAttemptAt: null }),
    recordStarted: vi.fn().mockResolvedValue('sandbox'),
  } as unknown as DispatcherStore;
  const startTask = vi.fn().mockResolvedValue({ sessionId: 'session', invocationId: 'invocation' });
  const dispatcher = new TaskDispatcher(
    store,
    { transition: vi.fn().mockResolvedValue({ kind: 'ok' }) } as unknown as TaskStore,
    { read: async () => stored } as SettingsStore,
    () => ({ startTask, steer: vi.fn(), pause: vi.fn(), resume: vi.fn(), cancel: vi.fn(), deleteSession: vi.fn(), status: vi.fn() }),
    { setCompletionHandler: vi.fn(), track: vi.fn() } as unknown as SandboxHeartbeat,
    { subscribe: () => () => {} } as unknown as TaskEventHub,
    catalogue ? { modelCatalogue: { read: async () => catalogue } } : {},
  );
  return { dispatcher, startTask };
}

describe.each(['codex', 'copilot'] as const)('%s coding task model delivery', (agent) => {
  it.each([
    { label: 'new job', configured: undefined, override: null, expected: 'gpt-6.2-sol' },
    { label: 'legacy automatic default', configured: 'default', override: 'default', expected: 'gpt-6.2-sol' },
    { label: 'stale global Astra', configured: 'gpt-6.2-astra', override: null, expected: 'gpt-6.2-sol' },
    { label: 'explicit task Astra', configured: 'gpt-6.2-sol', override: 'gpt-6.2-astra', expected: 'gpt-6.2-astra' },
  ])('sends the selected model with a $label', async ({ configured, override, expected }) => {
    const { dispatcher, startTask } = makeDispatcher(
      configured ? { [`roles.${agent}.model`]: JSON.stringify(configured) } : {},
      { agent, modelOverride: override, reasoningOverride: null },
    );
    dispatcher.start();
    await dispatcher.stop();
    expect(startTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agent, model: expected }));
  });
});

describe('codex discovered model and reasoning delivery', () => {
  const discoveredCatalogue: ModelCatalogue = {
    ...fallbackModelCatalogue(),
    codex: {
      source: 'runner',
      codexCliVersion: '0.177.3',
      models: [
        { id: 'gpt-6.2-sol', reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'gpt-6.3-astra', reasoningEfforts: ['medium', 'high', 'xhigh'] },
        { id: 'gpt-9-future', reasoningEfforts: ['medium', 'ultra'] },
      ],
    },
  };

  it('propagates future Codex models and advertised reasoning efforts as configured defaults and overrides', async () => {
    const configured = makeDispatcher(
      { 'roles.codex.model': '"gpt-9-future"', 'roles.codex.reasoning_effort': '"ultra"' },
      { agent: 'codex', modelOverride: null, reasoningOverride: null },
      discoveredCatalogue,
    );
    configured.dispatcher.start();
    await configured.dispatcher.stop();
    expect(configured.startTask).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ agent: 'codex', model: 'gpt-9-future', reasoning: 'ultra' }),
    );

    const overridden = makeDispatcher(
      { 'roles.codex.model': '"gpt-6.2-sol"' },
      { agent: 'codex', modelOverride: 'gpt-6.3-astra', reasoningOverride: 'high' },
      discoveredCatalogue,
    );
    overridden.dispatcher.start();
    await overridden.dispatcher.stop();
    expect(overridden.startTask).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ agent: 'codex', model: 'gpt-6.3-astra', reasoning: 'high' }),
    );
  });

  it('omits legacy unsupported none/minimal defaults instead of forwarding them to Codex ACP', async () => {
    for (const legacy of ['none', 'minimal']) {
      const { dispatcher, startTask } = makeDispatcher(
        { 'roles.codex.model': '"gpt-6.2-sol"', 'roles.codex.reasoning_effort': JSON.stringify(legacy) },
        { agent: 'codex', modelOverride: null, reasoningOverride: null },
        discoveredCatalogue,
      );
      dispatcher.start();
      await dispatcher.stop();
      expect(startTask).toHaveBeenCalledTimes(1);
      const sent = startTask.mock.calls[0]![0] as Record<string, unknown>;
      expect(sent.model).toBe('gpt-6.2-sol');
      expect(sent).not.toHaveProperty('reasoning');
    }
  });

  it('reads isolated codexModelCatalogue only for Codex non-default reasoning and never for Copilot', async () => {
    const codexRead = vi.fn(async () => ({ codex: discoveredCatalogue.codex! }));
    const runWithCodexReader = async (
      stored: Record<string, string>,
      task: { agent: 'codex' | 'copilot'; modelOverride: string | null; reasoningOverride: string | null },
    ) => {
      const store = {
        claimNext: vi.fn().mockResolvedValueOnce({ kind: 'claimed', task: {
          ...task, taskId: '1', request: 'Repair the tests',
          sandboxSize: '1x2', tech: 'node', repository: 'example/project', defaultBranch: 'main', branch: 'fix',
        } }).mockResolvedValue({ kind: 'idle', nextAttemptAt: null }),
        recordStarted: vi.fn().mockResolvedValue('sandbox'),
      } as unknown as DispatcherStore;
      const startTask = vi.fn().mockResolvedValue({ sessionId: 'session', invocationId: 'invocation' });
      const dispatcher = new TaskDispatcher(
        store,
        { transition: vi.fn().mockResolvedValue({ kind: 'ok' }) } as unknown as TaskStore,
        { read: async () => stored } as SettingsStore,
        () => ({ startTask, steer: vi.fn(), pause: vi.fn(), resume: vi.fn(), cancel: vi.fn(), deleteSession: vi.fn(), status: vi.fn() }),
        { setCompletionHandler: vi.fn(), track: vi.fn() } as unknown as SandboxHeartbeat,
        { subscribe: () => () => {} } as unknown as TaskEventHub,
        { codexModelCatalogue: { read: codexRead } },
      );
      dispatcher.start();
      await dispatcher.stop();
      return startTask;
    };

    await runWithCodexReader(
      { 'roles.copilot.model': '"gpt-6.2-sol"', 'roles.copilot.reasoning_effort': '"high"' },
      { agent: 'copilot', modelOverride: null, reasoningOverride: null },
    );
    expect(codexRead).not.toHaveBeenCalled();

    const startCodex = await runWithCodexReader(
      { 'roles.codex.model': '"gpt-9-future"', 'roles.codex.reasoning_effort': '"ultra"' },
      { agent: 'codex', modelOverride: null, reasoningOverride: null },
    );
    expect(codexRead).toHaveBeenCalledTimes(1);
    expect(startCodex).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ agent: 'codex', model: 'gpt-9-future', reasoning: 'ultra' }),
    );
  });
});
