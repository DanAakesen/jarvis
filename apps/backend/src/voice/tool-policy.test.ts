import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  VOICE_TOOL_ASK_JARVIS,
  VOICE_TOOL_CONTROL_WINDOWS,
  VOICE_TOOL_NAVIGATE_JARVIS_UI,
  voiceToolIdentity,
  type VoiceToolRun,
  type VoiceToolSettlement,
} from './tool-contract.js';
import { planVoiceToolBatch, serializeAskJarvis, type AskJarvisLaneOptions } from './tool-policy.js';

const calls = (...names: string[]) => names.map(name => ({ name }));

describe('Voice tool batch plan', () => {
  it('runs one call, or one call next to a tool Jarvis does not offer', () => {
    expect(planVoiceToolBatch([])).toBe('run');
    expect(planVoiceToolBatch(calls(VOICE_TOOL_ASK_JARVIS))).toBe('run');
    expect(planVoiceToolBatch(calls(VOICE_TOOL_CONTROL_WINDOWS))).toBe('run');
    expect(planVoiceToolBatch(calls(VOICE_TOOL_ASK_JARVIS, 'get_weather'))).toBe('run');
    expect(planVoiceToolBatch(calls('get_weather', 'get_time'))).toBe('run');
  });

  it('refuses more than one call of a kind, or more than one kind', () => {
    expect(planVoiceToolBatch(calls(VOICE_TOOL_ASK_JARVIS, VOICE_TOOL_ASK_JARVIS))).toBe('refuse_all');
    expect(planVoiceToolBatch(calls(VOICE_TOOL_NAVIGATE_JARVIS_UI, VOICE_TOOL_NAVIGATE_JARVIS_UI))).toBe('refuse_all');
    expect(planVoiceToolBatch(calls(VOICE_TOOL_ASK_JARVIS, VOICE_TOOL_CONTROL_WINDOWS))).toBe('refuse_all');
    expect(planVoiceToolBatch(calls(VOICE_TOOL_CONTROL_WINDOWS, VOICE_TOOL_NAVIGATE_JARVIS_UI, 'get_weather'))).toBe('refuse_all');
  });
});

describe('ask_jarvis lane', () => {
  function lane(options: AskJarvisLaneOptions = {}) {
    const started: string[] = [];
    const finish = new Map<string, () => void>();
    const executor = serializeAskJarvis({
      execute(run) {
        started.push(run.request.callId);
        return new Promise<VoiceToolSettlement>(resolve => finish.set(run.request.callId, () => resolve(done(run))));
      },
    }, options);
    return { executor, started, finish: (callId: string) => finish.get(callId)?.() };
  }

  const done = (run: VoiceToolRun): VoiceToolSettlement => ({
    kind: 'output',
    identity: voiceToolIdentity(run.request),
    output: { ok: true, answer: run.request.callId },
    visualAnswer: false,
  });

  function runOf(callId: string, tool: string = VOICE_TOOL_ASK_JARVIS) {
    const controller = new AbortController();
    const run: VoiceToolRun = {
      request: { tool, callId, text: 'words', messageId: `m-${callId}`, turnId: `t-${callId}`, sessionId: 's', carPlay: false, typed: false } as VoiceToolRun['request'],
      signal: controller.signal,
      isCurrent: () => !controller.signal.aborted,
      dispatched: () => undefined,
    };
    return { run, controller };
  }

  const tick = () => new Promise<void>(resolve => setImmediate(resolve));

  it('runs ask_jarvis calls one at a time, in the order they arrived', async () => {
    const { executor, started, finish } = lane();
    const first = executor.execute(runOf('a').run);
    const second = executor.execute(runOf('b').run);
    const third = executor.execute(runOf('c').run);
    await tick();
    expect(started).toEqual(['a']);

    finish('a');
    await expect(first).resolves.toMatchObject({ kind: 'output', output: { answer: 'a' } });
    await tick();
    expect(started).toEqual(['a', 'b']);
    finish('b');
    await second;
    await tick();
    finish('c');
    await expect(third).resolves.toMatchObject({ kind: 'output', output: { answer: 'c' } });
    expect(started).toEqual(['a', 'b', 'c']);
  });

  it('lets every other tool through at once', async () => {
    const { executor, started } = lane();
    void executor.execute(runOf('a').run);
    void executor.execute(runOf('n', VOICE_TOOL_NAVIGATE_JARVIS_UI).run);
    void executor.execute(runOf('w', VOICE_TOOL_CONTROL_WINDOWS).run);
    await tick();
    expect(started.sort()).toEqual(['a', 'n', 'w']);
  });

  it('answers a queued call that is aborted as abandoned without reaching the executor, and the next one still runs after the one ahead', async () => {
    const { executor, started, finish } = lane();
    const first = executor.execute(runOf('a').run);
    const queued = runOf('b');
    const second = executor.execute(queued.run);
    const third = executor.execute(runOf('c').run);
    await tick();

    queued.controller.abort();
    await expect(second).resolves.toEqual({ kind: 'abandoned' });
    await tick();
    // The aborted call keeps its place: c must not overlap a, which is still running.
    expect(started).toEqual(['a']);

    finish('a');
    await first;
    await tick();
    expect(started).toEqual(['a', 'c']);
    finish('c');
    await expect(third).resolves.toMatchObject({ kind: 'output' });
  });

  it('does not start a call that was already stale when it reached the front', async () => {
    const { executor, started, finish } = lane();
    const first = executor.execute(runOf('a').run);
    const stale = runOf('b');
    stale.run.isCurrent = () => false;
    const second = executor.execute(stale.run);
    await tick();
    finish('a');
    await first;
    await expect(second).resolves.toEqual({ kind: 'abandoned' });
    expect(started).toEqual(['a']);
  });

  it('frees the lane when the call ahead throws', async () => {
    const started: string[] = [];
    const executor = serializeAskJarvis({
      execute(run) {
        started.push(run.request.callId);
        return run.request.callId === 'a' ? Promise.reject(new Error('boom')) : Promise.resolve(done(run));
      },
    });
    await expect(executor.execute(runOf('a').run)).rejects.toThrow('boom');
    await expect(executor.execute(runOf('b').run)).resolves.toMatchObject({ kind: 'output' });
    expect(started).toEqual(['a', 'b']);
  });

  it('keeps the lane until a stopped call has unwound by default, and frees it at the abort when asked', async () => {
    for (const freeLaneOn of ['settled', 'aborted'] as const) {
      const { executor, started, finish } = lane({ freeLaneOn });
      const running = runOf('a');
      const first = executor.execute(running.run);
      const second = executor.execute(runOf('b').run);
      await tick();
      expect(started).toEqual(['a']);

      // `a` ignores the abort, as slow work can: only its own end settles it.
      running.controller.abort();
      await tick();
      expect(started).toEqual(freeLaneOn === 'aborted' ? ['a', 'b'] : ['a']);

      finish('a');
      await first;
      await tick();
      expect(started).toEqual(['a', 'b']);
      finish('b');
      await expect(second).resolves.toMatchObject({ kind: 'output', output: { answer: 'b' } });
    }
  });

  it('frees an aborted lane once, and keeps the order of every call behind it', async () => {
    const { executor, started, finish } = lane({ freeLaneOn: 'aborted' });
    const running = runOf('a');
    const first = executor.execute(running.run);
    const second = executor.execute(runOf('b').run);
    const third = executor.execute(runOf('c').run);
    await tick();

    running.controller.abort();
    await tick();
    // `b` holds the lane now; `c` still waits for it, and `a` finishing late frees nothing a second time.
    expect(started).toEqual(['a', 'b']);
    finish('a');
    await first;
    await tick();
    expect(started).toEqual(['a', 'b']);
    finish('b');
    await second;
    await tick();
    expect(started).toEqual(['a', 'b', 'c']);
    finish('c');
    await third;
  });

  it('leaves no abort listener behind when the lane frees on abort', async () => {
    const { executor, finish } = lane({ freeLaneOn: 'aborted' });
    const call = runOf('a');
    const result = executor.execute(call.run);
    await tick();
    expect(getEventListeners(call.controller.signal, 'abort')).toHaveLength(1);
    finish('a');
    await result;
    expect(getEventListeners(call.controller.signal, 'abort')).toHaveLength(0);
  });

  it('leaves no abort listener behind once a call has started', async () => {
    const { executor, finish } = lane();
    const call = runOf('a');
    const result = executor.execute(call.run);
    await tick();
    expect(getEventListeners(call.controller.signal, 'abort')).toHaveLength(0);
    finish('a');
    await result;
    expect(getEventListeners(call.controller.signal, 'abort')).toHaveLength(0);

    const queued = runOf('c');
    const first = executor.execute(runOf('d').run);
    const second = executor.execute(queued.run);
    await tick();
    expect(getEventListeners(queued.controller.signal, 'abort')).toHaveLength(1);
    queued.controller.abort();
    await second;
    expect(getEventListeners(queued.controller.signal, 'abort')).toHaveLength(0);
    finish('d');
    await first;
  });
});
