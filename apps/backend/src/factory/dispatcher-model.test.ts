import { describe, expect, it, vi } from 'vitest';
import type { SettingsStore } from '../core/settings.js';
import { TaskDispatcher, type DispatcherStore } from './dispatcher.js';
import type { SandboxHeartbeat } from './heartbeat.js';
import type { TaskEventHub, TaskStore } from './task-store.js';

describe.each(['codex', 'copilot'] as const)('%s coding task model delivery', (agent) => {
  it.each([
    { label: 'new job', configured: undefined, override: null, expected: 'gpt-6.2-sol' },
    { label: 'legacy automatic default', configured: 'default', override: 'default', expected: 'gpt-6.2-sol' },
    { label: 'stale global Astra', configured: 'gpt-6.2-astra', override: null, expected: 'gpt-6.2-sol' },
    { label: 'explicit task Astra', configured: 'gpt-6.2-sol', override: 'gpt-6.2-astra', expected: 'gpt-6.2-astra' },
  ])('sends the selected model with a $label', async ({ configured, override, expected }) => {
    const store = {
      claimNext: vi.fn().mockResolvedValueOnce({ kind: 'claimed', task: {
        agent, taskId: '1', modelOverride: override, reasoningOverride: null, request: 'Repair the tests',
        sandboxSize: '1x2', tech: 'node', repository: 'example/project', defaultBranch: 'main', branch: 'fix',
      } }).mockResolvedValue({ kind: 'idle', nextAttemptAt: null }),
      recordStarted: vi.fn().mockResolvedValue('sandbox'),
    } as unknown as DispatcherStore;
    const startTask = vi.fn().mockResolvedValue({ sessionId: 'session', invocationId: 'invocation' });
    const dispatcher = new TaskDispatcher(
      store,
      { transition: vi.fn().mockResolvedValue({ kind: 'ok' }) } as unknown as TaskStore,
      { read: async () => configured ? { [`roles.${agent}.model`]: JSON.stringify(configured) } : {} } as SettingsStore,
      () => ({ startTask, steer: vi.fn(), pause: vi.fn(), resume: vi.fn(), cancel: vi.fn(), deleteSession: vi.fn(), status: vi.fn() }),
      { setCompletionHandler: vi.fn(), track: vi.fn() } as unknown as SandboxHeartbeat,
      { subscribe: () => () => {} } as unknown as TaskEventHub,
    );
    dispatcher.start();
    await dispatcher.stop();
    expect(startTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agent, model: expected }));
  });
});
