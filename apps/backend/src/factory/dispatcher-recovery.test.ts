import { describe, expect, it, vi } from 'vitest';
import type { SettingsStore } from '../core/settings.js';
import { TaskDispatcher, type DispatcherStore } from './dispatcher.js';
import type { SandboxHeartbeat } from './heartbeat.js';
import type { TaskEventHub, TaskStore } from './task-store.js';

describe('continuing a Factory task that needs attention', () => {
  it.each([
    { latestSessionEndReason: 'crashed', recover: true },
    { latestSessionEndReason: 'idle_expired', recover: true },
    { latestSessionEndReason: 'done', recover: false },
  ])('handles an ended sandbox with reason $latestSessionEndReason', async ({ latestSessionEndReason, recover }) => {
    const workspace = { repository: 'example/project', defaultBranch: 'main', branch: 'factory/25' };
    const task = { id: '25', agent: 'codex', state: 'NeedsAttention', request: 'Fix the health check', latestSessionEndReason, events: [] };
    const claimRecovery = vi.fn().mockResolvedValue({
      kind: 'claimed', task: { ...task, ...workspace, taskId: task.id, sandboxSize: '1x2', tech: 'node' },
    });
    const accept = { sessionId: 'new-session', invocationId: 'new-invocation' };
    const startTask = vi.fn().mockResolvedValue(accept);
    const resume = vi.fn();
    const recordStarted = vi.fn().mockResolvedValue('new-sandbox');
    const dispatcher = new TaskDispatcher(
      { getControlTarget: vi.fn().mockResolvedValue(null), recordStarted } as unknown as DispatcherStore,
      { get: vi.fn().mockResolvedValue(task) } as unknown as TaskStore,
      { read: async () => ({}) } as SettingsStore,
      () => ({ startTask, resume, steer: vi.fn(), pause: vi.fn(), cancel: vi.fn(), deleteSession: vi.fn(), status: vi.fn() }),
      { setCompletionHandler: vi.fn(), track: vi.fn() } as unknown as SandboxHeartbeat,
      { subscribe: () => () => {} } as unknown as TaskEventHub,
      { recoveryStore: { claimRecovery, getRunningTaskForSession: vi.fn() }, workspaceFor: async () => workspace },
    );
    const result = await dispatcher.control(task.id, { action: 'resume' });
    expect(resume).not.toHaveBeenCalled();
    if (!recover) {
      expect(result.kind).toBe('invalid-transition');
      expect(claimRecovery).not.toHaveBeenCalled();
      expect(startTask).not.toHaveBeenCalled();
      return;
    }
    expect(result).toMatchObject({ kind: 'ok', task: { id: task.id, state: 'Running' } });
    expect(claimRecovery).toHaveBeenCalledExactlyOnceWith(task.id, expect.any(String), expect.any(Number));
    expect(startTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ...workspace, taskId: task.id, agent: task.agent, task: expect.stringContaining(task.request),
    }));
    expect(recordStarted).toHaveBeenCalledOnce();
  });
});
