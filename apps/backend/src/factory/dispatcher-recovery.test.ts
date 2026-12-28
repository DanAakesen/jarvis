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

  it('pauses a start under way once it has a session, and leaves later starts alone', async () => {
    let accept!: (value: { sessionId: string; invocationId: string }) => void;
    const startTask = vi.fn().mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }))
      .mockResolvedValue({ sessionId: 'next', invocationId: 'next' });
    const claim = (taskId: string) => ({ kind: 'claimed', task: {
      taskId, agent: 'codex', request: 'Fix it', modelOverride: null, reasoningOverride: null,
      sandboxSize: '1x2', tech: 'node', repository: 'example/project', defaultBranch: 'main', branch: 'fix',
    } });
    const claimNext = vi.fn().mockResolvedValueOnce(claim('1')).mockResolvedValueOnce(claim('2'))
      .mockResolvedValue({ kind: 'idle', nextAttemptAt: null });
    const pause = vi.fn().mockResolvedValue({ status: 'idle' });
    const transition = vi.fn(async (taskId: string, state: string) => ({ kind: 'ok', task: { id: taskId, state } }));
    const dispatcher = new TaskDispatcher(
      { claimNext, recordStarted: vi.fn().mockResolvedValue('sandbox'), endTaskSessions: vi.fn().mockResolvedValue([]),
        getControlTarget: vi.fn().mockResolvedValue({ sessionStatus: 'Active', invocationId: 'i', foundrySessionId: 's', agentName: 'a' }),
      } as unknown as DispatcherStore,
      { get: vi.fn(async (id: string) => ({ id, state: 'Running' })), transition } as unknown as TaskStore,
      { read: async () => ({}) } as SettingsStore,
      () => ({ startTask, pause, resume: vi.fn(), steer: vi.fn(), cancel: vi.fn(), deleteSession: vi.fn(), status: vi.fn() }),
      { setCompletionHandler: vi.fn(), track: vi.fn(), untrack: vi.fn(), hasTrackedSessions: () => false } as unknown as SandboxHeartbeat,
      { subscribe: () => () => {} } as unknown as TaskEventHub,
    );
    dispatcher.start();
    await vi.waitFor(() => expect(startTask).toHaveBeenCalledOnce());
    expect(dispatcher.pauseStarting()).toEqual(['1']);
    accept({ sessionId: 'first', invocationId: 'first' });
    await vi.waitFor(() => expect(startTask).toHaveBeenCalledTimes(2));
    await dispatcher.stop();
    expect(pause).toHaveBeenCalledExactlyOnceWith('s');
    expect(transition).toHaveBeenCalledWith('1', 'Paused');
    expect(transition).not.toHaveBeenCalledWith('2', 'PauseRequested');
    expect(dispatcher.pauseStarting()).toEqual([]);
  });

  it('starts again only for a NeedsAttention task that ended normally without a pull request', async () => {
    const workspace = { repository: 'example/project', defaultBranch: 'main', branch: 'jarvis/task-25' };
    const stoppedTask = {
      id: '25', agent: 'codex', state: 'NeedsAttention', request: 'Implement feature',
      workerFinished: true, latestSessionEndReason: 'done', pullRequest: null, events: [],
    };
    const claimRecovery = vi.fn().mockResolvedValue({
      kind: 'claimed', task: { ...stoppedTask, ...workspace, taskId: stoppedTask.id, sandboxSize: '1x2', tech: 'node' },
    });
    const startTask = vi.fn().mockResolvedValue({ sessionId: 'new-session', invocationId: 'new-invocation' });
    const recordStarted = vi.fn().mockResolvedValue('new-sandbox');
    const getTask = vi.fn().mockResolvedValue(stoppedTask);
    const dispatcher = new TaskDispatcher(
      { getControlTarget: vi.fn().mockResolvedValue(null), recordStarted } as unknown as DispatcherStore,
      { get: getTask } as unknown as TaskStore,
      { read: async () => ({}) } as SettingsStore,
      () => ({ startTask, resume: vi.fn(), steer: vi.fn(), pause: vi.fn(), cancel: vi.fn(), deleteSession: vi.fn(), status: vi.fn() }),
      { setCompletionHandler: vi.fn(), track: vi.fn() } as unknown as SandboxHeartbeat,
      { subscribe: () => () => {} } as unknown as TaskEventHub,
      { recoveryStore: { claimRecovery, getRunningTaskForSession: vi.fn() }, workspaceFor: async () => workspace },
    );

    const started = await dispatcher.control('25', { action: 'start_again' });
    expect(started).toMatchObject({ kind: 'ok', task: { id: '25', state: 'Running' } });
    expect(claimRecovery).toHaveBeenCalledExactlyOnceWith('25', expect.any(String), expect.any(Number));
    expect(startTask).toHaveBeenCalledOnce();

    // Task with an existing PR cannot use start_again
    getTask.mockResolvedValueOnce({ ...stoppedTask, pullRequest: { number: 7, url: 'https://github.com/example/project/pull/7', state: 'open' } });
    expect(await dispatcher.control('25', { action: 'start_again' })).toMatchObject({ kind: 'invalid-transition' });
  });
});
