import { describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import type { ReflexClassification, ReflexClassifier, ReflexTarget } from '../core/reflex.js';
import type { TurnScrollStopResult } from '../core/scroll-stop.js';
import type { StopMotion } from '../core/work-context.js';
import {
  confirmedStopClassifier, createVisualConditions, judgeWithClassifier, scrollStopReaction,
  type ConditionJudge, type ModelObservation, type Verdict, type VisualSource, type VisualWatchRequest,
} from './live-visual-condition.js';
import type { LiveLifecycleEvent } from './live-webrtc.js';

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
function rig(options: { answers?: Record<string, Verdict | Promise<Verdict>> } = {}) {
  const state = { sharing: new Set<VisualSource>(['screen', 'camera']), motion: M1 as StopMotion | null | undefined };
  const calls: Array<{ words: string; observation: string; source: VisualSource; action: string; signal: AbortSignal }> = [];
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
    currentMotion: () => state.motion, newId: () => `w${++ids}`,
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
    // The judge read Dan's words, the armed action and the observation as separate things, and the receipt keeps them apart.
    expect(calls.at(-1)).toMatchObject({ words, observation: 'The Pricing heading is at the top of the page.', source: 'screen', action: 'stop_scroll' });
    expect(result).toMatchObject({ evidence: { words, observation: { text: 'The Pricing heading is at the top of the page.' } } });

    // The watch is spent: a later report of the same page is only noted, so it stops nothing.
    expect(conditions.active()).toEqual([]);
    expect(await conditions.observe(report(watch.id, 'The Pricing heading is at the top of the page.'))).toEqual({ status: 'noted', why: 'no_watch' });
    expect(stopScroll).toHaveBeenCalledTimes(1);
  });

  it('never judges a call that is not an observation for the armed watch, so a silent or unrelated call is never evidence', async () => {
    const { conditions, arm, report, calls, stopScroll, state } = rig({ answers: { 'Pricing is on screen.': 'met' } });
    // With no request at all, a report is accepted and noted: it needs no registration and judges nothing.
    expect(await conditions.observe(report('w1', 'Pricing is on screen.'))).toEqual({ status: 'noted', why: 'no_watch' });

    const watch = arm();
    const refused: Array<[ModelObservation, unknown]> = [
      [report(watch.id, ''), { status: 'ignored', reason: 'empty' }],
      [report(watch.id, '   \n'), { status: 'ignored', reason: 'empty' }],
      [report('another-watch', 'Pricing is on screen.'), { status: 'noted', why: 'other_watch' }],
      [report(watch.id, 'Pricing is on screen.', { epoch: epoch - 1 }), { status: 'ignored', reason: 'stale_epoch' }],
      [report(watch.id, 'Pricing is on screen.', { source: 'camera' }), { status: 'noted', why: 'no_watch' }],
    ];
    for (const [observation, result] of refused) expect(await conditions.observe(observation)).toEqual(result);
    expect(calls).toEqual([]);
    expect(stopScroll).not.toHaveBeenCalled();

    // A redelivered call is judged once.
    const first = report(watch.id, 'Something else.', { callId: 'call-repeat' });
    expect(await conditions.observe(first)).toMatchObject({ status: 'waiting' });
    expect(await conditions.observe(first)).toEqual({ status: 'ignored', reason: 'duplicate_call' });
    expect(calls).toHaveLength(1);

    // A report of a share that has ended is no evidence either, and costs no judge call.
    state.sharing.delete('screen');
    expect(await conditions.observe(report(watch.id, 'Pricing is on screen.'))).toEqual({ status: 'ignored', reason: 'not_sharing' });
    expect(calls).toHaveLength(1);
    expect(stopScroll).not.toHaveBeenCalled();
  });

  it('drops a delayed observation: one whose scroll ended or was replaced, or ended while the judge answered', async () => {
    const met = { 'Pricing is on screen.': 'met' as const };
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
    for (const { calls, stopScroll } of [ended, replaced]) {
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
    expect(await conditions.observe(report(first.id, 'Pricing is on screen.'))).toEqual({ status: 'noted', why: 'no_watch' });
    expect(stopScroll).toHaveBeenCalledTimes(1);

    const second = arm({ turnId: 'turn-2', action: { kind: 'stop_scroll', motion: M2 } });
    expect(await conditions.observe(report(first.id, 'Pricing is on screen.'))).toEqual({ status: 'noted', why: 'other_watch' });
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

    expect(await conditions.observe(report(camera.id, 'Dan is waving at the camera.', { source: 'camera' }))).toEqual({ status: 'noted', why: 'no_watch' });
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
    expect(await conditions.observe(report(first.id, 'x'))).toEqual({ status: 'noted', why: 'other_watch' });

    expect(conditions.cancel('unknown')).toBe(false);
    expect(conditions.cancel(second.id)).toBe(true);
    expect(await conditions.observe(report(second.id, 'x'))).toEqual({ status: 'noted', why: 'no_watch' });

    const third = arm({ turnId: 'turn-3' });
    expect(conditions.epochChanged(epoch + 1)).toBe(1);
    expect(await conditions.observe(report(third.id, 'x'))).toEqual({ status: 'ignored', reason: 'stale_epoch' });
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

  it('keeps waiting when the judge cannot say, and judges one observation at a time', async () => {
    const throwing = vi.fn(async () => { throw new Error('Decision is down'); });
    const down = createVisualConditions({
      judge: { judge: throwing }, reactions: { stopScroll: vi.fn(), respond: vi.fn() }, isSharing: () => true,
    });
    const registration = down.register({ source: 'screen', epoch, turnId: 't', words, action: { kind: 'stop_scroll', motion: M1 } });
    if (registration.status !== 'armed') throw new Error('not armed');
    expect(await down.observe({ watchId: registration.watch.id, source: 'screen', epoch, callId: 'a', text: 'Pricing' })).toEqual({ status: 'waiting', verdict: 'unavailable' });
    expect(down.active()).toEqual([registration.watch]);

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

  it('follows the scene for as long as the share lasts: no time limit, no cap on reports or their length, until the request is met', async () => {
    const long = `A long page of plans and prices. ${'Feature row. '.repeat(400)}`;
    const { conditions, arm, report, calls, stopScroll } = rig({ answers: { 'Pricing is on screen.': 'met' } });
    const watch = arm();
    // Far more reports than any plausible quota, one of them very long: each is judged, and the watch still waits.
    for (let n = 0; n < 200; n += 1) {
      expect(await conditions.observe(report(watch.id, n === 100 ? long : `Section ${n}.`))).toEqual({ status: 'waiting', verdict: 'not_met' });
    }
    expect(calls).toHaveLength(200);
    expect(calls[100]!.observation).toBe(long.trim());
    expect(conditions.active()).toEqual([watch]);
    expect(stopScroll).not.toHaveBeenCalled();

    expect(await conditions.observe(report(watch.id, 'Pricing is on screen.'))).toMatchObject({ status: 'met', reaction: { stop: { status: 'stopped' } } });
    expect(stopScroll).toHaveBeenCalledTimes(1);
  });

  it('follows the transport\'s own events: a stopped or revoked share, a replaced or ended epoch and the end of the call each end the watch', async () => {
    const live = (event: LiveLifecycleEvent) => event;
    const slow = deferred<Verdict>();
    const { conditions, arm, report, calls, stopScroll, state } = rig({ answers: { 'Pricing is on screen.': slow.promise } });
    const watch = arm();
    const pending = conditions.observe(report(watch.id, 'Pricing is on screen.'));
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    // Events that say nothing about this share or epoch change nothing, whatever they are about.
    conditions.lifecycle(live({ kind: 'share', epoch, source: 'camera', state: 'stopped' }));
    conditions.lifecycle(live({ kind: 'share', epoch: epoch - 1, source: 'screen', state: 'revoked' }));
    conditions.lifecycle(live({ kind: 'share', epoch, source: 'screen', state: 'started' }));
    conditions.lifecycle(live({ kind: 'degraded', epoch }));
    conditions.lifecycle(live({ kind: 'recovered', epoch }));
    conditions.lifecycle(live({ kind: 'ended', epoch: epoch - 1, reason: 'peer_lost', reconnectable: true, closeSent: true, unfinishedCallIds: [], retainedCallIds: [] }));
    expect(conditions.active()).toEqual([watch]);
    expect(calls[0]!.signal.aborted).toBe(false);

    // The device stopped the share while the judge was answering: its late verdict is dropped and nothing is stopped.
    conditions.lifecycle(live({ kind: 'share', epoch, source: 'screen', state: 'stopped' }));
    expect(calls[0]!.signal.aborted).toBe(true);
    slow.resolve('met');
    expect(await pending).toEqual({ status: 'dropped', reason: 'share_ended' });
    expect(conditions.active()).toEqual([]);

    // A revoked share ends the same way, and Dan sharing again in the same epoch is a new request, not the old one.
    const revoked = arm({ turnId: 'turn-2' });
    conditions.lifecycle(live({ kind: 'share', epoch, source: 'screen', state: 'revoked' }));
    expect(await conditions.observe(report(revoked.id, 'Pricing is on screen.'))).toEqual({ status: 'noted', why: 'no_watch' });
    const again = arm({ turnId: 'turn-3' });
    expect(conditions.active()).toEqual([again]);

    // A replacement ends the old epoch; the old epoch's watch and a late registration on it are refused, a request on the new epoch is not.
    conditions.lifecycle(live({ kind: 'ended', epoch, reason: 'replaced', reconnectable: false, closeSent: true, unfinishedCallIds: [], retainedCallIds: [] }));
    conditions.lifecycle(live({ kind: 'ready', epoch: epoch + 1, video: true, providerSessionId: 'provider-2' }));
    expect(conditions.active()).toEqual([]);
    expect(await conditions.observe(report(again.id, 'Pricing is on screen.'))).toEqual({ status: 'ignored', reason: 'stale_epoch' });
    expect(conditions.register({ source: 'screen', epoch, turnId: 'turn-4', words, action: { kind: 'stop_scroll', motion: M1 } }))
      .toEqual({ status: 'refused', reason: 'stale_epoch' });
    const next = arm({ epoch: epoch + 1, turnId: 'turn-5' });
    expect(conditions.active()).toEqual([next]);

    // The call ends: nothing of its epoch survives, and the host closing the component refuses everything after.
    conditions.lifecycle(live({ kind: 'ended', epoch: epoch + 1, reason: 'hangup', reconnectable: false, closeSent: true, unfinishedCallIds: [], retainedCallIds: [] }));
    expect(conditions.active()).toEqual([]);
    expect(conditions.register({ source: 'screen', epoch: epoch + 1, turnId: 'turn-6', words, action: { kind: 'stop_scroll', motion: M1 } }))
      .toEqual({ status: 'refused', reason: 'stale_epoch' });
    expect(conditions.end()).toBe(0);
    expect(conditions.register({ source: 'screen', epoch: epoch + 2, turnId: 'turn-7', words, action: { kind: 'stop_scroll', motion: M1 } }))
      .toEqual({ status: 'refused', reason: 'closed' });
    expect(state.sharing.has('screen')).toBe(true);
    expect(stopScroll).not.toHaveBeenCalled();
  });

  it('does not retry an uncertain or refused stop: the match is spent once, the receipt is handed back as it is, and a later report sends nothing', async () => {
    const receipts: TurnScrollStopResult[] = [
      { status: 'unconfirmed', outcomeUnknown: true, outcome: { stopped: false, wholeRequest: false, reply: 'Not confirmed.', note: 'unconfirmed' } },
      { status: 'unconfirmed', outcomeUnknown: false, outcome: { stopped: false, wholeRequest: false, reply: 'Not confirmed.', note: 'unconfirmed' } },
      { status: 'not_stopped', reason: 'tab_busy' },
    ];
    for (const receipt of receipts) {
      const { conditions, arm, report, stopScroll } = rig({ answers: { 'Pricing is on screen.': 'met' } });
      stopScroll.mockResolvedValue(receipt);
      const watch = arm();
      expect(await conditions.observe(report(watch.id, 'Pricing is on screen.'))).toMatchObject({ status: 'met', reaction: { action: 'stop_scroll', stop: receipt } });
      expect(conditions.active()).toEqual([]);
      expect(await conditions.observe(report(watch.id, 'Pricing is on screen.'))).toEqual({ status: 'noted', why: 'no_watch' });
      expect(stopScroll).toHaveBeenCalledTimes(1);
    }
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

describe('what Jarvis notices on a share without being asked', () => {
  it('accepts a report with no request and no registration, notes it, and moves nothing: it judges nothing and grants no control', async () => {
    const { conditions, report, calls, stopScroll, respond } = rig({ answers: { 'A pricing page is on screen.': 'met' } });
    expect(conditions.active()).toEqual([]);
    expect(await conditions.observe({ source: 'screen', epoch, callId: 'unprompted-1', text: 'A pricing page is on screen.' })).toEqual({ status: 'noted', why: 'no_watch' });
    expect(await conditions.observe({ source: 'camera', epoch, callId: 'unprompted-2', text: 'Someone walked into the room.' })).toEqual({ status: 'noted', why: 'no_watch' });
    expect(await conditions.observe(report('made-up-watch', 'A pricing page is on screen.'))).toEqual({ status: 'noted', why: 'no_watch' });
    // Even a "met"-sounding report is no authority: nothing was judged, so nothing was stopped or answered.
    expect(calls).toEqual([]);
    expect(stopScroll).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalled();
    expect(conditions.active()).toEqual([]);
  });

  it('judges an unprompted report only against the armed watch of its own source, once, and notes the other source\'s reports', async () => {
    const { conditions, arm, calls, stopScroll } = rig({ answers: { 'Pricing is on screen.': 'met' } });
    arm();
    expect(await conditions.observe({ source: 'camera', epoch, callId: 'c1', text: 'Pricing is on screen.' })).toEqual({ status: 'noted', why: 'no_watch' });
    expect(calls).toEqual([]);
    // No watch id named: the report is still read against the one watch Dan armed on this source.
    expect(await conditions.observe({ source: 'screen', epoch, callId: 's1', text: 'The navigation bar.' })).toEqual({ status: 'waiting', verdict: 'not_met' });
    expect(await conditions.observe({ source: 'screen', epoch, callId: 's2', text: 'Pricing is on screen.' })).toMatchObject({ status: 'met', reaction: { stop: { status: 'stopped' } } });
    expect(await conditions.observe({ source: 'screen', epoch, callId: 's3', text: 'Pricing is on screen.' })).toEqual({ status: 'noted', why: 'no_watch' });
    expect(calls.map((call) => call.observation)).toEqual(['The navigation bar.', 'Pricing is on screen.']);
    expect(stopScroll).toHaveBeenCalledTimes(1);
  });

  it('drops a report that was formed before its share stopped, was revoked or changed, or its call ended, by the scene it arrived in', async () => {
    const { conditions } = rig();
    const arrived = (source: VisualSource) => conditions.stamp(source);
    const fresh = (source: VisualSource, scene: number, callId: string): ModelObservation => ({ source, epoch, callId, text: 'Something happened.', scene });

    const screen = arrived('screen');
    const camera = arrived('camera');
    expect(await conditions.observe(fresh('screen', screen, 'a'))).toEqual({ status: 'noted', why: 'no_watch' });

    // A stop of the screen share changes the screen's scene and leaves the camera's alone.
    conditions.lifecycle({ kind: 'share', epoch, source: 'screen', state: 'stopped' });
    expect(await conditions.observe(fresh('screen', screen, 'b'))).toEqual({ status: 'ignored', reason: 'stale_scene' });
    expect(await conditions.observe(fresh('camera', camera, 'c'))).toEqual({ status: 'noted', why: 'no_watch' });

    // The same share starting again, or being revoked, is another scene.
    const restarted = arrived('screen');
    conditions.lifecycle({ kind: 'share', epoch, source: 'screen', state: 'started' });
    expect(await conditions.observe(fresh('screen', restarted, 'd'))).toEqual({ status: 'ignored', reason: 'stale_scene' });
    const again = arrived('screen');
    conditions.lifecycle({ kind: 'share', epoch, source: 'screen', state: 'revoked' });
    expect(await conditions.observe(fresh('screen', again, 'e'))).toEqual({ status: 'ignored', reason: 'stale_scene' });

    // A replacement moves every source to a new scene; so does a lost session.
    const before = { screen: arrived('screen'), camera: arrived('camera') };
    conditions.lifecycle({ kind: 'ready', epoch: epoch + 1, video: true, providerSessionId: 'provider-2' });
    expect(await conditions.observe({ ...fresh('screen', before.screen, 'f'), epoch: epoch + 1 })).toEqual({ status: 'ignored', reason: 'stale_scene' });
    expect(await conditions.observe({ ...fresh('camera', before.camera, 'g'), epoch: epoch + 1 })).toEqual({ status: 'ignored', reason: 'stale_scene' });
    expect(await conditions.observe({ ...fresh('camera', arrived('camera'), 'h'), epoch: epoch + 1 })).toEqual({ status: 'noted', why: 'no_watch' });

    // The end of the call closes everything: no report is accepted, stamped or not.
    const last = arrived('camera');
    conditions.end();
    expect(await conditions.observe({ ...fresh('camera', last, 'i'), epoch: epoch + 1 })).toEqual({ status: 'ignored', reason: 'closed' });
  });

  it('arms one watch for one request: a repeat in the same verified turn never arms another, even after the first was spent', async () => {
    const { conditions, arm, report, stopScroll } = rig({ answers: { 'Pricing is on screen.': 'met' } });
    const first = arm();
    expect(conditions.register({ source: 'screen', epoch, turnId: 'turn-1', words, action: { kind: 'stop_scroll', motion: M1 } }))
      .toEqual({ status: 'refused', reason: 'already_registered', watchId: first.id });
    expect(conditions.active()).toEqual([first]);

    expect(await conditions.observe(report(first.id, 'Pricing is on screen.'))).toMatchObject({ status: 'met' });
    expect(conditions.register({ source: 'screen', epoch, turnId: 'turn-1', words, action: { kind: 'stop_scroll', motion: M1 } }))
      .toEqual({ status: 'refused', reason: 'already_registered', watchId: first.id });
    expect(conditions.active()).toEqual([]);
    expect(await conditions.observe(report(first.id, 'Pricing is on screen.'))).toEqual({ status: 'noted', why: 'no_watch' });
    expect(stopScroll).toHaveBeenCalledTimes(1);

    // Another request of Dan's, in another turn, is a new watch.
    expect(arm({ turnId: 'turn-2' }).id).not.toBe(first.id);
  });
});

describe('judging an observation with the Decision call the host already has', () => {
  const target = { choice: 'observation_meets_request', tool: {}, arguments: {} } as unknown as ReflexTarget;
  const answer = (overrides: Partial<ReflexClassification> = {}): ReflexClassification => ({
    addressed: true, intent: 'other', confidence: 0.96, needsConfirmation: false, target, ...overrides,
  });
  const input = { words, observation: 'Pricing is on screen.', source: 'screen' as const, action: 'stop_scroll' as const };
  const judgeOf = (classify: ReflexClassifier['classify']) =>
    judgeWithClassifier({ classify }, {
      target, frame: ({ words: asked, observation, action }) => `Request: ${asked}\nThen: ${action}\nReported: ${JSON.stringify(observation)}`,
    });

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
    expect(text).toBe(`Request: ${words}\nThen: stop_scroll\nReported: "Pricing is on screen."`);
    expect(targets).toEqual([target]);
    expect(signal.aborted).toBe(false);
    controller.abort();
    expect(signal.aborted).toBe(true);

    const none = vi.fn<ReflexClassifier['classify']>(async () => answer());
    expect(await judgeWithClassifier({ classify: none }, { target, frame: () => '  ' }).judge(input, new AbortController().signal)).toBe('unavailable');
    expect(none).not.toHaveBeenCalled();
  });
});

describe('the stop after a confirmed match', () => {
  it('offers the executor back the one target it asks about, makes no model call, and answers nothing for any other question', async () => {
    const stop = { choice: 'browser_shared_scroll_stop', tool: {}, arguments: {} } as unknown as ReflexTarget;
    const other = { ...stop, choice: 'other' } as unknown as ReflexTarget;
    const signal = new AbortController().signal;
    const classifier = confirmedStopClassifier();
    expect(await classifier.classify('Scroll until Pricing, then stop.', [stop], signal)).toEqual({
      addressed: true, intent: 'action', confidence: 1, needsConfirmation: false, target: stop,
    });
    expect(await classifier.classify('Scroll until Pricing, then stop.', [], signal)).toBeNull();
    expect(await classifier.classify('Scroll until Pricing, then stop.', [stop, other], signal)).toBeNull();
  });

  it('sends no stop and no request at all when the share\'s origin is gone, and answers revoked', async () => {
    const reaction = scrollStopReaction({ request: {} as FastifyRequest, origin: () => undefined });
    const watch = { id: 'w1', source: 'screen', epoch, turnId: 'turn-1', words, action: { kind: 'stop_scroll', motion: M1 } } as const;
    expect(await reaction(watch, new AbortController().signal)).toEqual({ status: 'not_stopped', reason: 'revoked' });
  });
});

describe('what the caller of an observation can see and cancel', () => {
  it('tells the caller once, just before the reaction, and only for a met verdict; a hook that throws never prevents the reaction', async () => {
    const { conditions, arm, report, stopScroll } = rig({ answers: { 'Pricing is on screen.': 'met' } });
    const watch = arm();
    const beforeReaction = vi.fn(() => { throw new Error('the caller broke'); });
    expect(await conditions.observe(report(watch.id, 'A hero banner.'), { beforeReaction })).toEqual({ status: 'waiting', verdict: 'not_met' });
    expect(beforeReaction).not.toHaveBeenCalled();
    expect(await conditions.observe(report(watch.id, 'Pricing is on screen.'), { beforeReaction })).toMatchObject({ status: 'met' });
    expect(beforeReaction).toHaveBeenCalledTimes(1);
    expect(stopScroll).toHaveBeenCalledTimes(1);
  });

  it('abandons a report whose caller was stopped before or while the judge worked: nothing is spent, so the watch is still Dan\'s', async () => {
    const slow = deferred<Verdict>();
    const { conditions, arm, report, calls, stopScroll } = rig({ answers: { 'Pricing is on screen.': slow.promise } });
    const watch = arm();

    const early = new AbortController();
    early.abort();
    expect(await conditions.observe(report(watch.id, 'Pricing is on screen.'), { signal: early.signal })).toEqual({ status: 'abandoned' });
    expect(calls).toEqual([]);

    const late = new AbortController();
    const pending = conditions.observe(report(watch.id, 'Pricing is on screen.'), { signal: late.signal });
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    late.abort();
    expect(calls[0]!.signal.aborted).toBe(true);
    slow.resolve('met');
    expect(await pending).toEqual({ status: 'abandoned' });
    expect(stopScroll).not.toHaveBeenCalled();
    expect(conditions.active()).toEqual([watch]);
  });
});
