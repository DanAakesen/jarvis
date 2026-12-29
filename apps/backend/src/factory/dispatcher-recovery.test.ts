import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SettingsStore } from '../core/settings.js';
import { FoundryClientError } from '../foundry/client.js';
import { TaskDispatcher, type DispatcherStore } from './dispatcher.js';
import type { SandboxHeartbeat } from './heartbeat.js';
import type { TaskEventHub, TaskStore } from './task-store.js';

describe('continuing a Factory task that needs attention', () => {
  afterEach(() => { vi.useRealTimers(); });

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
    const atStop = dispatcher.pauseStarting();
    expect(atStop.starting).toEqual(['1']);
    accept({ sessionId: 'first', invocationId: 'first' });
    await vi.waitFor(() => expect(startTask).toHaveBeenCalledTimes(2));
    await dispatcher.stop();
    expect(pause).toHaveBeenCalledExactlyOnceWith('s');
    expect(transition).toHaveBeenCalledWith('1', 'Paused');
    expect(transition).not.toHaveBeenCalledWith('2', 'PauseRequested');
    expect([atStop.startedSince('1'), atStop.startedSince('2')]).toEqual([false, true]);
    expect(dispatcher.pauseStarting().starting).toEqual([]);
  });

  /** A real dispatcher over one queued task, with the queue claim released by the test. */
  const queued = () => {
    let release!: () => void;
    const answered = new Promise<void>(resolve => { release = resolve; });
    const claim = { kind: 'claimed', task: {
      taskId: '5', agent: 'codex', request: 'Fix it', modelOverride: null, reasoningOverride: null,
      sandboxSize: '1x2', tech: 'node', repository: 'example/project', defaultBranch: 'main', branch: 'fix',
    } };
    const claimNext = vi.fn().mockImplementationOnce(async () => { await answered; return claim; })
      .mockResolvedValue({ kind: 'idle', nextAttemptAt: null });
    const pause = vi.fn().mockResolvedValue({ status: 'idle' });
    const startTask = vi.fn().mockResolvedValue({ sessionId: 's', invocationId: 'i' });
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
    return { dispatcher, release, claimNext, pause, startTask, transition };
  };

  it('pauses the task a claim under way at Stop returns', async () => {
    const q = queued();
    q.dispatcher.start();
    await vi.waitFor(() => expect(q.claimNext).toHaveBeenCalled());
    const atStop = q.dispatcher.pauseStarting();
    q.release();
    await expect(atStop.claimed).resolves.toBe('5');
    await vi.waitFor(() => expect(q.transition).toHaveBeenCalledWith('5', 'Paused'));
    await q.dispatcher.stop();
    expect(q.pause).toHaveBeenCalledOnce();
  });

  it('leaves a task that was only queued at Stop running when it starts straight after', async () => {
    const q = queued();
    // Nothing was claiming when Dan said Stop: the task was waiting for a slot.
    const atStop = q.dispatcher.pauseStarting();
    q.release();
    q.dispatcher.start();
    await vi.waitFor(() => expect(q.startTask).toHaveBeenCalledOnce());
    await q.dispatcher.stop();
    await expect(atStop.claimed).resolves.toBeNull();
    expect(atStop.startedSince('5')).toBe(true);
    expect(q.pause).not.toHaveBeenCalled();
    expect(q.transition).not.toHaveBeenCalledWith('5', 'PauseRequested');
  });

  /** A real dispatcher over a queue with the store's start rules: task 1 fails its start as asked, task 2 is only waiting. */
  const failing = (behaviour: { claimRenewing?: boolean; whileQueuing?: () => void } = {}) => {
    const rows = new Map(['1', '2'].map(id => [id, {
      state: 'Ready', attemptCount: 0, nextAttemptAt: 0, generation: 0, leased: false,
    }]));
    let waitForClaim: Promise<void> | undefined;
    let releaseClaim = () => {};
    const claimNext = vi.fn(async () => {
      await waitForClaim;
      const found = [...rows].find(([, row]) => row.state === 'Ready' && !row.leased && row.nextAttemptAt <= Date.now());
      if (!found) {
        const next = [...rows.values()].filter(row => row.state === 'Ready' && !row.leased).map(row => row.nextAttemptAt);
        return { kind: 'idle' as const, nextAttemptAt: next.length ? new Date(Math.min(...next)).toISOString() : null };
      }
      const [taskId, row] = found;
      Object.assign(row, { leased: true, attemptCount: row.attemptCount + 1, generation: row.generation + 1 });
      return { kind: 'claimed' as const, task: {
        taskId, executionGeneration: String(row.generation), attemptCount: row.attemptCount, agent: 'codex', request: 'Fix it',
        modelOverride: null, reasoningOverride: null, sandboxSize: '1x2', tech: 'node', repository: 'example/project',
        defaultBranch: 'main', branch: 'fix',
      } };
    });
    const set = (taskId: string, change: Partial<NonNullable<ReturnType<typeof rows.get>>>) => Object.assign(rows.get(taskId)!, change);
    const store = {
      claimNext,
      recordStarted: vi.fn(async (_owner: string, task: { taskId: string }) => { set(task.taskId, { leased: false }); return 'sandbox'; }),
      failStart: vi.fn(async (_owner: string, task: { taskId: string }, retryAt: string | null) => {
        behaviour.whileQueuing?.();
        set(task.taskId, { state: retryAt ? 'Ready' : 'NeedsAttention', nextAttemptAt: retryAt ? Date.parse(retryAt) : 0, leased: false });
      }),
      deferClaim: vi.fn(async (_owner: string, task: { taskId: string }, delayMs: number) => {
        set(task.taskId, { attemptCount: 0, nextAttemptAt: Date.now() + delayMs, leased: false });
      }),
      holdStart: vi.fn(async (_owner: string, task: { taskId: string; executionGeneration: string; attemptCount: number }) => {
        if (rows.get(task.taskId)!.generation !== Number(task.executionGeneration)) return;
        set(task.taskId, { state: 'NeedsAttention', attemptCount: task.attemptCount, nextAttemptAt: 0, leased: false });
      }),
      endTaskSessions: vi.fn().mockResolvedValue([]),
      getControlTarget: vi.fn().mockResolvedValue({ sessionStatus: 'Active', invocationId: 'i', foundrySessionId: 's', agentName: 'a' }),
    };
    let renewing = behaviour.claimRenewing === true;
    const transition = vi.fn(async (taskId: string, state: string) => {
      if (renewing && state === 'Running') { renewing = false; return { kind: 'renewal-active' }; }
      set(taskId, { state });
      return { kind: 'ok', task: { id: taskId, state } };
    });
    let reject!: (error: Error) => void;
    const startTask = vi.fn(async (request: { taskId: string }) => ({ sessionId: `s${request.taskId}`, invocationId: 'i' }));
    if (!behaviour.claimRenewing) {
      startTask.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    }
    const pause = vi.fn().mockResolvedValue({ status: 'idle' });
    const dispatcher = new TaskDispatcher(
      store as unknown as DispatcherStore,
      { get: vi.fn(async (id: string) => ({ id, state: rows.get(id)!.state })), transition } as unknown as TaskStore,
      { read: async () => ({}) } as SettingsStore,
      () => ({ startTask, pause, resume: vi.fn(), steer: vi.fn(), cancel: vi.fn(), deleteSession: vi.fn(), status: vi.fn() }),
      { setCompletionHandler: vi.fn(), track: vi.fn(), untrack: vi.fn(), hasTrackedSessions: () => false } as unknown as SandboxHeartbeat,
      { subscribe: () => () => {} } as unknown as TaskEventHub,
    );
    return {
      dispatcher, rows, store, pause, startTask,
      started: () => startTask.mock.calls.map(([request]) => request.taskId),
      reject: () => reject(new FoundryClientError('http', 'busy', 429)),
      holdClaim: () => { waitForClaim = new Promise<void>(resolve => { releaseClaim = resolve; }); },
      releaseClaim: () => releaseClaim(),
    };
  };
  const tick = () => vi.advanceTimersByTimeAsync(0);
  const later = () => vi.advanceTimersByTimeAsync(10 * 60_000);

  it.each(['before the failure', 'while the retry is being queued'])('never starts a stopped task again by itself after a retryable failure, Stop %s', async when => {
    vi.useFakeTimers();
    let stop = () => {};
    const q = failing(when === 'before the failure' ? {} : { whileQueuing: () => stop() });
    q.dispatcher.start();
    await tick();
    expect(q.started()).toEqual(['1']);
    if (when === 'before the failure') q.dispatcher.pauseStarting();
    else stop = () => { q.dispatcher.pauseStarting(); };
    q.reject();
    await later();
    await q.dispatcher.stop();
    // Held for Dan's Retry; the waiting task started normally and was not paused.
    expect(q.rows.get('1')).toMatchObject({ state: 'NeedsAttention', attemptCount: 1 });
    expect(q.started()).toEqual(['1', '2']);
    expect(q.rows.get('2')!.state).toBe('Running');
    expect(q.pause).not.toHaveBeenCalled();
  });

  it('retries a failed start as before without a Stop', async () => {
    vi.useFakeTimers();
    const q = failing();
    q.dispatcher.start();
    await tick();
    q.reject();
    await later();
    await q.dispatcher.stop();
    expect(q.started()).toEqual(['1', '2', '1']);
    expect(q.store.holdStart).not.toHaveBeenCalled();
    expect(q.rows.get('1')!.state).toBe('Running');
  });

  it('holds a claim under way at Stop that would otherwise be deferred and started later', async () => {
    vi.useFakeTimers();
    const q = failing({ claimRenewing: true });
    q.holdClaim();
    q.dispatcher.start();
    await tick();
    q.dispatcher.pauseStarting();
    q.releaseClaim();
    await later();
    await q.dispatcher.stop();
    expect(q.store.deferClaim).not.toHaveBeenCalled();
    expect(q.rows.get('1')).toMatchObject({ state: 'NeedsAttention', attemptCount: 1 });
    expect(q.started()).toEqual(['2']);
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
