import { describe, expect, it, vi } from 'vitest';
import type { ReflexClassification, ReflexClassifier, ReflexTarget } from '../core/reflex.js';
import type { TurnScrollStopResult } from '../core/scroll-stop.js';
import type { StopMotion } from '../core/work-context.js';
import {
  createVisualConditions, judgeWithClassifier,
  type ConditionJudge, type ModelObservation, type Verdict, type VisualSource, type VisualWatchRequest,
} from './live-visual-condition.js';

const motion = (motionId: string): StopMotion => ({ workspaceSessionId: 'ws-1', tabId: 'tab-1', motionId });
const M1 = motion('m1');
const M2 = motion('m2');
const epoch = 3;
const words = 'Scroll down until you reach Pricing, then stop.';
const stopped = (at: StopMotion): TurnScrollStopResult => ({
  status: 'stopped',
  outcome: { stopped: true, wholeRequest: false, reply: 'Stopped scrolling.', note: 'confirmed', tabId: at.tabId, motion: at, stopId: 'stop-1' },
});

/** One deferred answer, so a test can end the share, the scroll or the watch while the judge is still working. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/**
 * The model stand-in. The judge is scripted by exact observation text, because a test has to say what each report means; the
 * module under test never reads a word of it.
 */
function rig(options: { answers?: Record<string, Verdict | Promise<Verdict>>; max?: number; ttlMs?: number } = {}) {
  const state = { sharing: new Set<VisualSource>(['screen', 'camera']), motion: M1 as StopMotion | null | undefined, now: 1_000 };
  const calls: Array<{ words: string; observation: string; source: VisualSource; signal: AbortSignal }> = [];
  const judge: ConditionJudge = {
    judge: async (input, signal) => {
      calls.push({ ...input, signal });
      return (await options.answers?.[input.observation]) ?? 'not_met';
    },
  };
  const stopScroll = vi.fn(async (watch: { action: { motion: StopMotion } }) => stopped(watch.action.motion));
  const respond = vi.fn(async () => ({ delivered: true }));
  let ids = 0;
  const conditions = createVisualConditions({
    judge, reactions: { stopScroll, respond }, isSharing: (source) => state.sharing.has(source),
    currentMotion: () => state.motion, now: () => state.now, newId: () => `w${++ids}`,
  }, {
    ...(options.ttlMs ? { ttlMs: options.ttlMs } : {}), ...(options.max ? { maxObservations: options.max } : {}),
  });
  const request = (overrides: Partial<VisualWatchRequest> = {}): VisualWatchRequest => ({
    source: 'screen', epoch, turnId: 'turn-1', words, action: { kind: 'stop_scroll', motion: M1 }, ...overrides,
  });
  const arm = (overrides: Partial<VisualWatchRequest> = {}) => {
    const registration = conditions.register(request(overrides));
    if (registration.status !== 'armed') throw new Error(`not armed: ${registration.reason}`);
    return registration.watch;
  };
  let calling = 0;
  const report = (watchId: string, text: string, overrides: Partial<ModelObservation> = {}): ModelObservation =>
    ({ watchId, source: 'screen', epoch, callId: `call-${++calling}`, text, ...overrides });
  return { conditions, state, calls, stopScroll, respond, arm, report };
}

describe('a visual condition for a Live share', () => {
  it('stops once, on the scroll it belongs to, when an observation of that watch meets Dan\'s words', async () => {
    const { conditions, arm, report, calls, stopScroll } = rig({ answers: { 'The Pricing heading is at the top of the page.': 'met' } });
    const watch = arm();
    // Registering acts on nothing.
    expect(stopScroll).not.toHaveBeenCalled();
    expect(conditions.active()).toEqual([watch]);

    expect(await conditions.observe(report(watch.id, 'A hero banner and a sign-up form.'))).toEqual({ status: 'waiting', verdict: 'not_met' });
    expect(stopScroll).not.toHaveBeenCalled();

    const result = await conditions.observe(report(watch.id, 'The Pricing heading is at the top of the page.'));
    expect(result).toMatchObject({
      status: 'met',
      reaction: { action: 'stop_scroll', scopedTo: M1, stop: { status: 'stopped', outcome: { motion: M1, stopId: 'stop-1' } } },
    });
    expect(stopScroll).toHaveBeenCalledTimes(1);
    expect(stopScroll.mock.calls[0]![0]).toMatchObject({ id: watch.id, action: { kind: 'stop_scroll', motion: M1 } });
    // The judge read Dan's words and the observation as two separate things, and the receipt keeps them apart.
    expect(calls.at(-1)).toMatchObject({ words, observation: 'The Pricing heading is at the top of the page.', source: 'screen' });
    expect(result).toMatchObject({ evidence: { words, observation: { text: 'The Pricing heading is at the top of the page.' } } });

    // The watch is spent: a later report of the same page stops nothing.
    expect(conditions.active()).toEqual([]);
    expect(await conditions.observe(report(watch.id, 'The Pricing heading is at the top of the page.'))).toEqual({ status: 'ignored', reason: 'no_watch' });
    expect(stopScroll).toHaveBeenCalledTimes(1);
  });

  it('never judges a call that is not an observation of the armed watch, so a silent or unrelated call is never evidence', async () => {
    const { conditions, arm, report, calls, stopScroll, state } = rig({ answers: { 'Pricing is on screen.': 'met' } });
    const early = report('w1', 'Pricing is on screen.');
    expect(await conditions.observe(early)).toEqual({ status: 'ignored', reason: 'no_watch' });

    const watch = arm();
    const refused: Array<[ModelObservation, string]> = [
      [report(watch.id, ''), 'empty'],
      [report(watch.id, '   \n'), 'empty'],
      [report('another-watch', 'Pricing is on screen.'), 'wrong_watch'],
      [report(watch.id, 'Pricing is on screen.', { epoch: epoch - 1 }), 'stale_epoch'],
      [report(watch.id, 'Pricing is on screen.', { source: 'camera' }), 'no_watch'],
      [report(watch.id, 'x'.repeat(601)), 'too_long'],
    ];
    for (const [observation, reason] of refused) expect(await conditions.observe(observation)).toEqual({ status: 'ignored', reason });
    expect(calls).toEqual([]);
    expect(stopScroll).not.toHaveBeenCalled();

    // A redelivered call is judged once.
    const first = report(watch.id, 'Something else.', { callId: 'call-repeat' });
    expect(await conditions.observe(first)).toMatchObject({ status: 'waiting' });
    expect(await conditions.observe(first)).toEqual({ status: 'ignored', reason: 'duplicate_call' });
    expect(calls).toHaveLength(1);

    // A real observation of a share that has ended is no evidence either, and costs no judge call.
    state.sharing.delete('screen');
    expect(await conditions.observe(report(watch.id, 'Pricing is on screen.'))).toEqual({ status: 'dropped', reason: 'share_ended' });
    expect(calls).toHaveLength(1);
    expect(stopScroll).not.toHaveBeenCalled();
  });

  it('drops a delayed observation: one that outlived the watch, or whose scroll ended or was replaced', async () => {
    const met = { 'Pricing is on screen.': 'met' as const };
    const late = rig({ ttlMs: 30_000, answers: met });
    const expiring = late.arm();
    late.state.now += 30_001;
    expect(await late.conditions.observe(late.report(expiring.id, 'Pricing is on screen.'))).toEqual({ status: 'dropped', reason: 'expired' });

    const ended = rig({ answers: met });
    const watched = ended.arm();
    ended.state.motion = null;
    expect(await ended.conditions.observe(ended.report(watched.id, 'Pricing is on screen.'))).toEqual({ status: 'dropped', reason: 'scroll_ended' });

    // Dan stopped it himself and scrolled again: the new scroll is not the one this watch was for.
    const replaced = rig({ answers: met });
    const replacedWatch = replaced.arm();
    replaced.state.motion = M2;
    expect(await replaced.conditions.observe(replaced.report(replacedWatch.id, 'Pricing is on screen.'))).toEqual({ status: 'dropped', reason: 'scroll_changed' });

    // Each of those was refused before a judge was asked, so none cost a Decision call.
    for (const { calls, stopScroll } of [late, ended, replaced]) {
      expect(calls).toEqual([]);
      expect(stopScroll).not.toHaveBeenCalled();
    }

    // The scroll ended while the judge was answering: its verdict is about a page that is no longer scrolling.
    const slow = deferred<Verdict>();
    const during = rig({ answers: { 'Pricing is on screen.': slow.promise } });
    const duringWatch = during.arm();
    const pending = during.conditions.observe(during.report(duringWatch.id, 'Pricing is on screen.'));
    await vi.waitFor(() => expect(during.calls).toHaveLength(1));
    during.state.motion = null;
    slow.resolve('met');
    expect(await pending).toEqual({ status: 'dropped', reason: 'scroll_ended' });
    expect(during.stopScroll).not.toHaveBeenCalled();
  });

  it('does not stop the next scroll after a confirmed stop: the old watch is spent and a restart needs its own request', async () => {
    const { conditions, arm, report, state, stopScroll, calls } = rig({ answers: { 'Pricing is on screen.': 'met' } });
    const first = arm();
    expect(await conditions.observe(report(first.id, 'Pricing is on screen.'))).toMatchObject({ status: 'met', reaction: { stop: { status: 'stopped' } } });

    state.motion = M2;
    expect(await conditions.observe(report(first.id, 'Pricing is on screen.'))).toEqual({ status: 'ignored', reason: 'no_watch' });
    expect(stopScroll).toHaveBeenCalledTimes(1);

    const second = arm({ turnId: 'turn-2', action: { kind: 'stop_scroll', motion: M2 } });
    expect(await conditions.observe(report(first.id, 'Pricing is on screen.'))).toEqual({ status: 'ignored', reason: 'wrong_watch' });
    expect(await conditions.observe(report(second.id, 'Pricing is on screen.'))).toMatchObject({
      status: 'met', reaction: { scopedTo: M2, stop: { outcome: { motion: M2 } } },
    });
    expect(stopScroll).toHaveBeenCalledTimes(2);
    expect(stopScroll.mock.calls.map(([watch]) => watch.action.motion)).toEqual([M1, M2]);
    expect(calls).toHaveLength(2);
  });

  it('ends at the end of the share: an in-flight judge is aborted, its late verdict is dropped, and a new request is refused', async () => {
    const slow = deferred<Verdict>();
    const { conditions, arm, report, calls, stopScroll, state } = rig({ answers: { 'Pricing is on screen.': slow.promise } });
    const watch = arm();
    const pending = conditions.observe(report(watch.id, 'Pricing is on screen.'));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(conditions.shareEnded('screen')).toBe(1);
    expect(calls[0]!.signal.aborted).toBe(true);
    slow.resolve('met');
    expect(await pending).toEqual({ status: 'dropped', reason: 'share_ended' });
    expect(stopScroll).not.toHaveBeenCalled();
    expect(conditions.active()).toEqual([]);

    state.sharing.delete('screen');
    expect(conditions.register({ source: 'screen', epoch, turnId: 'turn-2', words, action: { kind: 'stop_scroll', motion: M1 } }))
      .toEqual({ status: 'refused', reason: 'not_sharing' });
  });

  it('responds once to a camera cue without a stop or a new utterance, and leaves the screen watch alone', async () => {
    const { conditions, arm, report, respond, stopScroll, calls } = rig({ answers: { 'Dan is waving at the camera.': 'met' } });
    expect(conditions.register({ source: 'camera', epoch, turnId: 'turn-1', words: 'Say hi when I wave.', action: { kind: 'stop_scroll', motion: M1 } }))
      .toEqual({ status: 'refused', reason: 'action_not_for_source' });
    const screen = arm();
    const camera = arm({ source: 'camera', turnId: 'turn-2', words: 'Say hi when I wave.', action: { kind: 'respond' } });
    expect(conditions.active()).toEqual([screen, camera]);

    expect(await conditions.observe(report(camera.id, 'A kitchen with nobody in view.', { source: 'camera' }))).toEqual({ status: 'waiting', verdict: 'not_met' });
    const result = await conditions.observe(report(camera.id, 'Dan is waving at the camera.', { source: 'camera' }));
    expect(result).toMatchObject({
      status: 'met', reaction: { action: 'respond', delivered: true },
      evidence: { words: 'Say hi when I wave.', observation: { text: 'Dan is waving at the camera.' } },
    });
    expect(respond).toHaveBeenCalledTimes(1);
    const [respondedWatch, respondedEvidence] = respond.mock.calls[0]!;
    expect(respondedWatch).toMatchObject({ id: camera.id, source: 'camera' });
    expect(respondedEvidence).toMatchObject({ words: 'Say hi when I wave.' });
    expect(stopScroll).not.toHaveBeenCalled();
    expect(calls.at(-1)).toMatchObject({ source: 'camera', words: 'Say hi when I wave.' });

    expect(await conditions.observe(report(camera.id, 'Dan is waving at the camera.', { source: 'camera' }))).toEqual({ status: 'ignored', reason: 'no_watch' });
    expect(respond).toHaveBeenCalledTimes(1);
    expect(conditions.active()).toEqual([screen]);

    // Ending the camera share ends only camera watches.
    arm({ source: 'camera', turnId: 'turn-3', action: { kind: 'respond' } });
    expect(conditions.shareEnded('camera')).toBe(1);
    expect(conditions.active()).toEqual([screen]);
  });

  it('keeps one watch per source and ends it when it is replaced, cancelled, or the epoch or the call ends', async () => {
    const slow = deferred<Verdict>();
    const { conditions, arm, report, calls } = rig({ answers: { 'Pricing is on screen.': slow.promise } });
    const first = arm();
    const pending = conditions.observe(report(first.id, 'Pricing is on screen.'));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const second = arm({ turnId: 'turn-2' });
    expect(calls[0]!.signal.aborted).toBe(true);
    slow.resolve('met');
    expect(await pending).toEqual({ status: 'dropped', reason: 'replaced' });
    expect(await conditions.observe(report(first.id, 'x'))).toEqual({ status: 'ignored', reason: 'wrong_watch' });

    expect(conditions.cancel('unknown')).toBe(false);
    expect(conditions.cancel(second.id)).toBe(true);
    expect(await conditions.observe(report(second.id, 'x'))).toEqual({ status: 'ignored', reason: 'no_watch' });

    const third = arm({ turnId: 'turn-3' });
    expect(conditions.epochChanged(epoch + 1)).toBe(1);
    expect(await conditions.observe(report(third.id, 'x'))).toEqual({ status: 'ignored', reason: 'no_watch' });
    expect(conditions.register({ source: 'screen', epoch, turnId: 'turn-4', words, action: { kind: 'stop_scroll', motion: M1 } }))
      .toEqual({ status: 'refused', reason: 'stale_epoch' });

    // A request from a newer epoch ends what an older one left.
    const older = arm({ epoch: epoch + 1, turnId: 'turn-5' });
    const camera = arm({ source: 'camera', epoch: epoch + 2, turnId: 'turn-6', action: { kind: 'respond' } });
    expect(conditions.active()).toEqual([camera]);
    expect(older.epoch).toBe(epoch + 1);

    expect(conditions.end()).toBe(1);
    expect(conditions.register({ source: 'screen', epoch: epoch + 2, turnId: 'turn-7', words, action: { kind: 'stop_scroll', motion: M1 } }))
      .toEqual({ status: 'refused', reason: 'closed' });
    expect(await conditions.observe(report(camera.id, 'x', { source: 'camera', epoch: epoch + 2 }))).toEqual({ status: 'ignored', reason: 'closed' });
  });

  it('keeps waiting when the judge cannot say, bounds what a watch may cost, and judges one observation at a time', async () => {
    const throwing = vi.fn(async () => { throw new Error('Decision is down'); });
    const down = createVisualConditions({
      judge: { judge: throwing }, reactions: { stopScroll: vi.fn(), respond: vi.fn() }, isSharing: () => true,
    });
    const registration = down.register({ source: 'screen', epoch, turnId: 't', words, action: { kind: 'stop_scroll', motion: M1 } });
    if (registration.status !== 'armed') throw new Error('not armed');
    expect(await down.observe({ watchId: registration.watch.id, source: 'screen', epoch, callId: 'a', text: 'Pricing' })).toEqual({ status: 'waiting', verdict: 'unavailable' });
    expect(down.active()).toEqual([registration.watch]);

    const limited = rig({ max: 2 });
    const bounded = limited.arm();
    for (const text of ['one', 'two']) expect(await limited.conditions.observe(limited.report(bounded.id, text))).toMatchObject({ status: 'waiting' });
    expect(await limited.conditions.observe(limited.report(bounded.id, 'three'))).toEqual({ status: 'dropped', reason: 'observation_limit' });
    expect(limited.calls).toHaveLength(2);

    // Two reports arrive together; the second waits for the first and, when the first met, is never judged.
    const gate = deferred<Verdict>();
    const ordered = rig({ answers: { first: gate.promise, second: 'met' } });
    const watch = ordered.arm();
    const one = ordered.conditions.observe(ordered.report(watch.id, 'first'));
    const two = ordered.conditions.observe(ordered.report(watch.id, 'second'));
    await vi.waitFor(() => expect(ordered.calls).toHaveLength(1));
    gate.resolve('met');
    expect(await one).toMatchObject({ status: 'met' });
    expect(await two).toEqual({ status: 'dropped', reason: 'reacted' });
    expect(ordered.calls).toHaveLength(1);
    expect(ordered.stopScroll).toHaveBeenCalledTimes(1);
  });

  it('spends the watch when the reaction fails, and reports the failure and the app\'s own receipt without claiming a stop', async () => {
    const { conditions, arm, report, stopScroll } = rig({ answers: { met: 'met' } });
    stopScroll.mockRejectedValueOnce(new Error('transport closed'));
    const failing = arm();
    expect(await conditions.observe(report(failing.id, 'met'))).toMatchObject({ status: 'reaction_failed', action: 'stop_scroll' });
    expect(conditions.active()).toEqual([]);

    const unconfirmed: TurnScrollStopResult = {
      status: 'unconfirmed', outcomeUnknown: true,
      outcome: { stopped: false, wholeRequest: false, reply: 'Not confirmed.', note: 'unconfirmed' },
    };
    stopScroll.mockResolvedValueOnce(unconfirmed);
    const next = arm({ turnId: 'turn-2' });
    expect(await conditions.observe(report(next.id, 'met'))).toMatchObject({ status: 'met', reaction: { stop: { status: 'unconfirmed', outcomeUnknown: true } } });
    expect(conditions.active()).toEqual([]);
  });
});

describe('judging an observation with the Decision call the host already has', () => {
  const target = { choice: 'observation_meets_request', tool: {}, arguments: {} } as unknown as ReflexTarget;
  const answer = (overrides: Partial<ReflexClassification> = {}): ReflexClassification => ({
    addressed: true, intent: 'other', confidence: 0.96, needsConfirmation: false, target, ...overrides,
  });
  const input = { words, observation: 'Pricing is on screen.', source: 'screen' as const };
  const judgeOf = (classify: ReflexClassifier['classify']) =>
    judgeWithClassifier({ classify }, { target, frame: ({ words: asked, observation }) => `Request: ${asked}\nReported: ${JSON.stringify(observation)}` });

  it('says met only for an addressed, unambiguous, confident pick of its one target, and never for a missing, failed or thrown answer', async () => {
    const signal = new AbortController().signal;
    const cases: Array<[string, ReflexClassifier['classify'], Verdict]> = [
      ['the target', async () => answer(), 'met'],
      ['another target', async () => answer({ target: { ...target, choice: 'other' } }), 'not_met'],
      ['no target', async () => answer({ target: null }), 'not_met'],
      ['not addressed', async () => answer({ addressed: false }), 'not_met'],
      ['low confidence', async () => answer({ confidence: 0.6 }), 'not_met'],
      ['needs confirmation', async () => answer({ needsConfirmation: true }), 'not_met'],
      ['no answer', async () => null, 'unavailable'],
      ['a failure', async () => ({ failure: 'timeout' as const }), 'unavailable'],
      ['a throw', async () => { throw new Error('down'); }, 'unavailable'],
    ];
    for (const [name, classify, expected] of cases) expect(await judgeOf(classify).judge(input, signal), name).toBe(expected);
  });

  it('shows Decision one framed message with the single target, honours the caller\'s signal, and asks nothing for an empty frame', async () => {
    const classify = vi.fn<ReflexClassifier['classify']>(async () => answer());
    const controller = new AbortController();
    await judgeOf(classify).judge(input, controller.signal);
    const [text, targets, signal] = classify.mock.calls[0]!;
    expect(text).toBe(`Request: ${words}\nReported: "Pricing is on screen."`);
    expect(targets).toEqual([target]);
    expect(signal.aborted).toBe(false);
    controller.abort();
    expect(signal.aborted).toBe(true);

    const none = vi.fn<ReflexClassifier['classify']>(async () => answer());
    expect(await judgeWithClassifier({ classify: none }, { target, frame: () => '  ' }).judge(input, new AbortController().signal)).toBe('unavailable');
    expect(none).not.toHaveBeenCalled();
  });
});
