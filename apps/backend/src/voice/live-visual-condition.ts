import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { isJevFailure, reflexAddressedThreshold } from '../core/jev.js';
import type { ReflexClassifier, ReflexTarget } from '../core/reflex.js';
import { stopSharedScrollForTurn, type TurnScrollStopResult } from '../core/scroll-stop.js';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import type { StopMotion } from '../core/work-context.js';
import type { LiveLifecycleEvent, LiveShareSource } from './live-webrtc.js';

/**
 * What the model sees on a Live share, and what Jarvis does about it. Two paths share one lifecycle:
 *
 *  - Dan asks: "scroll until Pricing, then stop", "say hi when I wave". His words are registered against the source he shares; the
 *    model later reports what it sees; an existing Decision call judges whether that report meets his words; only a "met" verdict
 *    reacts, and the reaction is the one stop path the host already has.
 *  - Dan asks nothing: while he shares, the model uses its own judgment and reports what matters. Such an observation needs no
 *    registration and no request of his. It is accepted only for a live share, a current epoch and a scene that has not ended, and it
 *    is only noted: it carries no authority, is never judged against Dan's words and moves nothing. Sharing alone grants no control.
 *
 * This module calls no model of its own, writes no model-facing text and writes no context record; the host supplies the tools, the
 * instruction and the judge. Nothing here depends on the transport's `shareContext` record (W4a), which stays off until it has a proven
 * production caller and verified handling of a refused write; were it turned on it would be the only writer of what the device
 * shares. The share lifecycle is the authority for what is shared: the one video sender means a switch arrives as the
 * `stopped` of the old source and then the `started` of the new one, and a reconnect is a new epoch. It holds these rules:
 *
 *  - Dan's words and the model's observation are two different things. `words` come from the verified turn and are the only
 *    authority; an observation is data a judge reads, never an instruction, and never reaches a reaction as Dan's words.
 *  - Only an explicit observation is evidence. A tool call that carries none (a silent `ask_jarvis`) never reaches the judge. An
 *    observation is judged only against the armed watch of its own source and epoch (and the one it names, when it names one);
 *    one that names another watch is noted and never judged against this one.
 *  - A request is registered once per verified turn and source: a repeat of it never arms a second watch, so one request cannot
 *    react twice. A call is accepted once per epoch, whatever it reports.
 *  - Every source has a scene stamp that changes when its share starts, stops or is revoked and when the epoch or the call ends.
 *    The host reads it when a call arrives; an observation stamped with an older scene is dropped, so a report formed before the
 *    share changed never reaches a new scene.
 *  - A watch follows the shared scene until Dan's request is satisfied or the scene ends. It has no time limit, no cap on the
 *    observations it may judge and no cap on their length: none is a protocol constraint, and Dan did not set one. What ends it:
 *    a met verdict (spent once, before anything is sent), the end of the share, the end of its Live epoch (a replacement, a hangup, a
 *    revoked grant or a lost session), the end of the call, a replacement watch, Dan taking the request back, and the scroll it
 *    belongs to ending or being replaced. An in-flight judge or reaction is aborted, and a verdict that arrives after any of these is
 *    dropped, never acted on. `lifecycle` takes the transport's own events, so the host wires one callback and nothing else.
 *  - A stop is bound to the scroll that ran when the watch was armed (`expectedMotion`), so it never stops a newer one. Only the
 *    app's confirmed receipt counts as stopped; the receipt is handed back unchanged.
 *  - A reaction is never retried. Once a match is spent, an uncertain stop (sent, with no confirmed receipt) is reported as it is, and
 *    a refusal that sent nothing is reported too: the observation that matched is about a scene that has moved on.
 *  - One model judgment. The judge reads Dan's words, the armed action and the observation, and a `met` verdict is the only
 *    decision; the stop that follows asks the executor with `confirmedStopClassifier`, which makes no model call, and every gate and
 *    receipt check of the executor still applies.
 *  - No word lists. The only reading of anyone's words is the judge port.
 *
 * LIVE ASSUMPTION (unverified): nothing documented carries a visual observation from the model to the host except the arguments
 * of an explicit function call (`report_observation`). Whether the model perceives the share and calls it unprompted is not proven
 * offline.
 */

export type VisualSource = LiveShareSource;

export type VisualAction =
  /** Stop the continuous scroll Dan started on the shared tab; `motion` is the scroll this watch belongs to. Screen only. */
  | { readonly kind: 'stop_scroll'; readonly motion: StopMotion }
  /** Answer Dan without a new utterance from him. */
  | { readonly kind: 'respond' };

export interface VisualWatchRequest {
  readonly source: VisualSource;
  /** The Live session epoch the registering call belongs to. */
  readonly epoch: number;
  /** The verified turn whose words these are. */
  readonly turnId: string;
  /** Dan's own final words for that turn, never the model's paraphrase. */
  readonly words: string;
  readonly action: VisualAction;
}

export interface VisualWatch extends VisualWatchRequest {
  readonly id: string;
}

type StopScrollWatch = VisualWatch & { readonly action: Extract<VisualAction, { kind: 'stop_scroll' }> };

export type RegisterRefusal = 'closed' | 'stale_epoch' | 'no_words' | 'not_sharing' | 'action_not_for_source' | 'already_registered';

/** Registering acts on nothing: the watch only waits for evidence. */
export type Registration =
  | { readonly status: 'armed'; readonly watch: VisualWatch }
  /** `watchId` is the watch this turn already armed, when the refusal is `already_registered`. */
  | { readonly status: 'refused'; readonly reason: RegisterRefusal; readonly watchId?: string };

/** What the model reports it sees, from one explicit call. `callId` is that call's id. */
export interface ModelObservation {
  /** The watch it answers, when it names one. Left out, the observation is judged against the source's armed watch, if there is one. */
  readonly watchId?: string;
  readonly source: VisualSource;
  readonly epoch: number;
  readonly callId: string;
  readonly text: string;
  /** `stamp(source)` as read when the call arrived. An observation whose scene has changed since is dropped. */
  readonly scene?: number;
}

export type Verdict = 'met' | 'not_met' | 'unavailable';

export interface ConditionJudge {
  /**
   * Whether `observation` (data, quoted) meets `words` (Dan's request) for the armed `action`, in one reading: Dan's words must ask for
   * that action once the condition holds, and the observation must show that it does. Never throws; `unavailable` when it cannot say.
   */
  judge(
    input: { readonly words: string; readonly observation: string; readonly source: VisualSource; readonly action: VisualAction['kind'] },
    signal: AbortSignal,
  ): Promise<Verdict>;
}

export interface VisualEvidence {
  /** Dan's words. */
  readonly words: string;
  /** What the model reported, kept apart from his words. */
  readonly observation: { readonly callId: string; readonly text: string };
}

export interface VisualReactions {
  /** The host's targeted stop, bound to the watch's scroll. Returns the stop path's own receipt. */
  stopScroll(watch: StopScrollWatch, signal: AbortSignal): Promise<TurnScrollStopResult>;
  /** The spoken or written answer; `delivered` is whether the transport accepted it. */
  respond(watch: VisualWatch, evidence: VisualEvidence, signal: AbortSignal): Promise<{ readonly delivered: boolean }>;
}

export interface VisualConditionPorts {
  readonly judge: ConditionJudge;
  readonly reactions: VisualReactions;
  /** Whether Dan is sharing this source right now (the transport's `snapshot().sharing`). */
  isSharing(source: VisualSource): boolean;
  /**
   * The scroll running on the shared tab now (`scrollMotionAtCue`): a motion, `null` for none, `undefined` when not known. Lets a
   * watch whose scroll ended or was replaced end before a judge is paid for; the stop path checks the same pin again at send time.
   */
  currentMotion?(watch: VisualWatch): StopMotion | null | undefined;
  newId?(): string;
}

export type IgnoredReason = 'closed' | 'stale_epoch' | 'empty' | 'duplicate_call' | 'not_sharing' | 'stale_scene';

export type EndedReason =
  | 'replaced' | 'cancelled' | 'share_ended' | 'epoch_changed' | 'epoch_ended' | 'ended'
  | 'scroll_ended' | 'scroll_changed'
  /** The condition was met and the watch already reacted. */
  | 'reacted';

export type ReactionReceipt =
  | { readonly action: 'stop_scroll'; readonly scopedTo: StopMotion; readonly stop: TurnScrollStopResult }
  | { readonly action: 'respond'; readonly delivered: boolean };

export type ObservationResult =
  /** The report was not accepted (no live share, an old epoch or scene, a repeat); nothing was judged and nothing changed. */
  | { readonly status: 'ignored'; readonly reason: IgnoredReason }
  /**
   * Accepted, and not evidence for a watch: Jarvis's own observation of a live share (`no_watch`), one that names a watch that is not
   * the armed one (`other_watch`). Nothing was judged and nothing was done.
   */
  | { readonly status: 'noted'; readonly why: 'no_watch' | 'other_watch' }
  /** Judged as not meeting the condition, or the judge could not say. The watch still waits. */
  | { readonly status: 'waiting'; readonly verdict: Exclude<Verdict, 'met'> }
  /** The watch had ended, before or while this was judged. Nothing was sent. */
  | { readonly status: 'dropped'; readonly reason: EndedReason }
  /** The call that carried the report was stopped before its verdict was read. The watch is unchanged and nothing was sent. */
  | { readonly status: 'abandoned' }
  | { readonly status: 'met'; readonly evidence: VisualEvidence; readonly reaction: ReactionReceipt }
  /** Met, and the reaction threw. The condition is spent; whether anything took effect is not known. */
  | { readonly status: 'reaction_failed'; readonly evidence: VisualEvidence; readonly action: VisualAction['kind'] };

/** What the caller of `observe` can be told as it happens. */
export interface ObserveHooks {
  /** Called once, just before a reaction is sent, so a caller that is stopped afterwards can say the effect is uncertain. */
  readonly beforeReaction?: () => void;
  /**
   * The caller's own stop (Dan spoke over the call, the call set ended). An observation whose call is stopped before its verdict is
   * read is `abandoned`: nothing is spent, so the watch waits for the next report. A reaction already sent is never taken back.
   */
  readonly signal?: AbortSignal;
}

export interface VisualConditions {
  register(request: VisualWatchRequest): Registration;
  /** Works with no registration at all. */
  observe(observation: ModelObservation, hooks?: ObserveHooks): Promise<ObservationResult>;
  /** The scene of `source` now. It changes when the share starts, stops or is revoked and when the epoch or the call ends. */
  stamp(source: VisualSource): number;
  /**
   * Dan stopped sharing `source`, or the share was revoked. With `epoch`, only watches of that epoch or an earlier one end: a share
   * event of an older epoch says nothing about a newer one.
   */
  shareEnded(source: VisualSource, epoch?: number): number;
  /** The Live session moved to `epoch`: watches of an older epoch end. */
  epochChanged(epoch: number): number;
  /** The Live epoch `epoch` ended (a replacement, a hangup, a revoked grant, a lost session): its watches end and none is armed on it again. */
  epochEnded(epoch: number): number;
  /** The transport's own lifecycle event. Wire it to `onLifecycle`; events that say nothing about a share or an epoch change nothing. */
  lifecycle(event: LiveLifecycleEvent): void;
  /** Dan took the request back. */
  cancel(watchId: string): boolean;
  /** Dan's Stop all: every waiting watch and reaction ends; a new request may still arm one. */
  stopAll(): number;
  /** The call or the grant ended: everything ends and nothing more is accepted. */
  end(): number;
  /** The watches still waiting for evidence. */
  active(): readonly VisualWatch[];
}

interface Slot {
  readonly watch: VisualWatch;
  readonly controller: AbortController;
  /** Why the watch no longer waits for evidence; the first reason stays. */
  ended: EndedReason | undefined;
  /** Observations of one watch are judged one at a time, in the order they arrived. */
  tail: Promise<unknown>;
}

const sameMotion = (left: StopMotion, right: StopMotion): boolean =>
  left.workspaceSessionId === right.workspaceSessionId && left.tabId === right.tabId && left.motionId === right.motionId;

const ignored = (reason: IgnoredReason): ObservationResult => ({ status: 'ignored', reason });
const dropped = (reason: EndedReason): ObservationResult => ({ status: 'dropped', reason });

export function createVisualConditions(ports: VisualConditionPorts): VisualConditions {
  const newId = ports.newId ?? (() => randomUUID().replaceAll('-', '').slice(0, 12));
  /** One waiting watch per source: a new request replaces the old one. */
  const waiting = new Map<VisualSource, Slot>();
  /** Spent watches whose reaction is in flight. */
  const reacting = new Set<Slot>();
  /** The calls already accepted, by epoch: a call reports once whatever it says. */
  const calls = new Map<number, Set<string>>();
  /** The watch each verified turn armed, by `epoch|source|turn`: one request arms one watch. */
  const registered = new Map<string, string>();
  const scenes = new Map<VisualSource, number>();
  let allScenes = 0;
  const scene = (source: VisualSource): number => allScenes + (scenes.get(source) ?? 0);
  const bump = (source?: VisualSource): void => {
    if (source) scenes.set(source, (scenes.get(source) ?? 0) + 1);
    else allScenes += 1;
  };
  /** The newest epoch a watch was armed on or the transport reported ready, and the newest one that has ended. */
  let latest: number | undefined;
  let endedThrough = 0;
  let closed = false;

  const finish = (slot: Slot, reason: EndedReason): boolean => {
    if (slot.ended) return false;
    slot.ended = reason;
    if (waiting.get(slot.watch.source) === slot) waiting.delete(slot.watch.source);
    slot.controller.abort();
    return true;
  };

  /** Ends the waiting watches `match` selects and aborts the reactions of the same ones. */
  const endMatching = (match: (slot: Slot) => boolean, reason: EndedReason): number => {
    let count = 0;
    for (const slot of [...waiting.values()]) if (match(slot) && finish(slot, reason)) count += 1;
    for (const slot of reacting) if (match(slot)) slot.controller.abort();
    return count;
  };

  const staleReason = (slot: Slot): EndedReason | undefined => {
    const { watch } = slot;
    if (!ports.isSharing(watch.source)) return 'share_ended';
    if (watch.action.kind === 'stop_scroll') {
      const current = ports.currentMotion?.(watch);
      if (current === null) return 'scroll_ended';
      if (current && !sameMotion(current, watch.action.motion)) return 'scroll_changed';
    }
    return undefined;
  };

  const verdictFor = async (slot: Slot, observation: string, caller: AbortSignal | undefined): Promise<Verdict> => {
    try {
      const verdict = await ports.judge.judge(
        { words: slot.watch.words, observation, source: slot.watch.source, action: slot.watch.action.kind },
        caller ? AbortSignal.any([slot.controller.signal, caller]) : slot.controller.signal);
      return verdict === 'met' || verdict === 'not_met' ? verdict : 'unavailable';
    } catch {
      return 'unavailable';
    }
  };

  const react = async (slot: Slot, evidence: VisualEvidence): Promise<ObservationResult> => {
    const { watch } = slot;
    try {
      if (watch.action.kind === 'stop_scroll') {
        const stop = await ports.reactions.stopScroll(watch as StopScrollWatch, slot.controller.signal);
        return { status: 'met', evidence, reaction: { action: 'stop_scroll', scopedTo: watch.action.motion, stop } };
      }
      const { delivered } = await ports.reactions.respond(watch, evidence, slot.controller.signal);
      return { status: 'met', evidence, reaction: { action: 'respond', delivered } };
    } catch {
      return { status: 'reaction_failed', evidence, action: watch.action.kind };
    } finally {
      reacting.delete(slot);
    }
  };

  const evaluate = async (slot: Slot, observation: ModelObservation, hooks: ObserveHooks | undefined): Promise<ObservationResult> => {
    if (slot.ended) return dropped(slot.ended);
    if (hooks?.signal?.aborted) return { status: 'abandoned' };
    const before = staleReason(slot);
    if (before) { finish(slot, before); return dropped(before); }
    const verdict = await verdictFor(slot, observation.text, hooks?.signal);
    // The share, the scroll or the request may have ended while the judge worked; its answer is then about nothing.
    if (slot.ended) return dropped(slot.ended);
    const after = staleReason(slot);
    if (after) { finish(slot, after); return dropped(after); }
    if (hooks?.signal?.aborted) return { status: 'abandoned' };
    if (verdict !== 'met') return { status: 'waiting', verdict };
    // Spent before anything is sent, so no other observation of this watch can react again.
    slot.ended = 'reacted';
    waiting.delete(slot.watch.source);
    reacting.add(slot);
    try { hooks?.beforeReaction?.(); } catch { /* the hook only informs the caller */ }
    return react(slot, { words: slot.watch.words, observation: { callId: observation.callId, text: observation.text } });
  };

  const shareEnded = (source: VisualSource, epoch?: number): number => {
    if (epoch === undefined || latest === undefined || epoch >= latest) bump(source);
    return endMatching((slot) => slot.watch.source === source && (epoch === undefined || slot.watch.epoch <= epoch), 'share_ended');
  };

  /** The Live session moved on to `next`: what belongs to older epochs ends. A report is judged by what the share shows now, so this alone changes no scene. */
  const adopt = (next: number): number => {
    latest = Math.max(latest ?? next, next);
    for (const epoch of [...calls.keys()]) if (epoch < next) calls.delete(epoch);
    for (const key of [...registered.keys()]) if (!key.startsWith(`${next}|`)) registered.delete(key);
    return endMatching((slot) => slot.watch.epoch < next, 'epoch_changed');
  };

  const epochChanged = (next: number): number => {
    if (latest === undefined || next > latest) bump();
    return adopt(next);
  };

  const epochEnded = (ended: number): number => {
    endedThrough = Math.max(endedThrough, ended);
    if (latest === undefined || ended >= latest) bump();
    calls.delete(ended);
    for (const key of [...registered.keys()]) if (key.startsWith(`${ended}|`)) registered.delete(key);
    return endMatching((slot) => slot.watch.epoch <= ended, 'epoch_ended');
  };

  return {
    register(request) {
      if (closed) return { status: 'refused', reason: 'closed' };
      if (request.epoch <= endedThrough || (latest !== undefined && request.epoch < latest)) return { status: 'refused', reason: 'stale_epoch' };
      const words = request.words.trim();
      if (!words) return { status: 'refused', reason: 'no_words' };
      if (request.action.kind === 'stop_scroll' && request.source !== 'screen') return { status: 'refused', reason: 'action_not_for_source' };
      if (!ports.isSharing(request.source)) return { status: 'refused', reason: 'not_sharing' };
      const turnKey = `${request.epoch}|${request.source}|${request.turnId}`;
      const earlier = registered.get(turnKey);
      if (earlier !== undefined) return { status: 'refused', reason: 'already_registered', watchId: earlier };
      adopt(request.epoch);
      const previous = waiting.get(request.source);
      if (previous) finish(previous, 'replaced');
      const watch: VisualWatch = { ...request, words, id: newId() };
      registered.set(turnKey, watch.id);
      waiting.set(watch.source, {
        watch, controller: new AbortController(), ended: undefined, tail: Promise.resolve(),
      });
      return { status: 'armed', watch };
    },

    observe(observation, hooks) {
      if (closed) return Promise.resolve(ignored('closed'));
      const text = observation.text.trim();
      if (!text) return Promise.resolve(ignored('empty'));
      if (observation.epoch <= endedThrough || (latest !== undefined && observation.epoch < latest)) return Promise.resolve(ignored('stale_epoch'));
      if (!ports.isSharing(observation.source)) return Promise.resolve(ignored('not_sharing'));
      if (observation.scene !== undefined && observation.scene !== scene(observation.source)) return Promise.resolve(ignored('stale_scene'));
      const seen = calls.get(observation.epoch) ?? new Set<string>();
      if (seen.has(observation.callId)) return Promise.resolve(ignored('duplicate_call'));
      seen.add(observation.callId);
      calls.set(observation.epoch, seen);
      const slot = waiting.get(observation.source);
      if (!slot || slot.watch.epoch !== observation.epoch) return Promise.resolve({ status: 'noted', why: 'no_watch' });
      if (observation.watchId !== undefined && observation.watchId !== slot.watch.id) return Promise.resolve({ status: 'noted', why: 'other_watch' });
      const run = slot.tail.then(() => evaluate(slot, { ...observation, text }, hooks));
      slot.tail = run.then(() => undefined, () => undefined);
      return run;
    },

    stamp: scene,

    shareEnded,
    epochChanged,
    epochEnded,

    lifecycle(event) {
      if (event.kind === 'ready') epochChanged(event.epoch);
      else if (event.kind === 'ended') epochEnded(event.epoch);
      else if (event.kind === 'share') {
        if (event.state === 'started') {
          if (latest === undefined || event.epoch >= latest) bump(event.source);
        } else shareEnded(event.source, event.epoch);
      }
    },

    cancel(watchId) {
      for (const slot of waiting.values()) if (slot.watch.id === watchId) return finish(slot, 'cancelled');
      return false;
    },

    stopAll: () => endMatching(() => true, 'cancelled'),

    end() {
      closed = true;
      bump();
      calls.clear();
      registered.clear();
      return endMatching(() => true, 'ended');
    },

    active: () => [...waiting.values()].map(({ watch }) => watch),
  };
}

export interface ClassifierJudgeSpec {
  /** What Decision picks when the observation meets the condition. Its description is model-facing text, written by the host. */
  readonly target: ReflexTarget;
  /**
   * The one message Decision reads: Dan's words, the armed action and the observation quoted as data. Written by the host, never by
   * this module.
   */
  readonly frame: (input: { readonly words: string; readonly observation: string; readonly source: VisualSource; readonly action: VisualAction['kind'] }) => string;
  /** Default 2.5 s, as the stop path allows Decision. */
  readonly timeoutMs?: number;
}

/**
 * Judges with the Decision call the host already has. It fails closed: a missing, failed or timed-out answer is `unavailable`
 * and never `met`, and `met` needs the same addressed, unambiguous and confident answer the stop path asks for. It does not ask
 * for `intent: action`, because the framed message is a report and not a command. This one answer is the only model judgment of a
 * match: `scrollStopReaction` does not ask Decision again.
 */
export function judgeWithClassifier(classifier: ReflexClassifier, spec: ClassifierJudgeSpec): ConditionJudge {
  return {
    async judge(input, signal) {
      const text = spec.frame(input).trim();
      if (!text) return 'unavailable';
      let answer: Awaited<ReturnType<ReflexClassifier['classify']>>;
      try {
        answer = await classifier.classify(text, [spec.target], AbortSignal.any([signal, AbortSignal.timeout(spec.timeoutMs ?? 2_500)]));
      } catch {
        return 'unavailable';
      }
      if (!answer || isJevFailure(answer)) return 'unavailable';
      return answer.addressed && !answer.needsConfirmation && answer.confidence >= reflexAddressedThreshold &&
        answer.target?.choice === spec.target.choice
        ? 'met'
        : 'not_met';
    },
  };
}

/**
 * The answer the executor's own Decision step would give for a match the judge already confirmed: it offers the one target the
 * executor asks about, and returns nothing for any other question, so the executor reads it as `decision_unavailable` and sends no
 * stop. It makes no model call. The executor still checks the target it gets back, so a renamed choice there fails closed here.
 */
export function confirmedStopClassifier(): ReflexClassifier {
  return {
    async classify(_text, targets) {
      const [only] = targets;
      if (targets.length !== 1 || !only) return null;
      return { addressed: true, intent: 'action', confidence: 1, needsConfirmation: false, target: only };
    },
  };
}

export interface ScrollStopReactionOptions {
  readonly request: FastifyRequest;
  /**
   * The Windows origin of the shared tab: its owner, app, tab and share. `undefined` when the share is gone (a grant revoked since the
   * watch was armed), which is answered as `revoked` and sends nothing.
   */
  readonly origin: (watch: VisualWatch) => WindowsTurnOrigin | undefined;
}

/**
 * The host's targeted stop (`stopSharedScrollForTurn`), bound to the scroll the watch was armed on, with no second model judgment:
 * the judge already read Dan's words and the observation. Every gate of the executor still runs, before the stop and again in the
 * tick it is sent: the share and the Windows session, the scroll pin (`expectedMotion` is the watch's motion, so a newer scroll is
 * never stopped), a busy tab, and the app's confirmed receipt, which is handed back unchanged. The watch id is the turn id, so
 * asking twice for one watch never sends a second stop.
 */
export function scrollStopReaction(options: ScrollStopReactionOptions): VisualReactions['stopScroll'] {
  const classifier = confirmedStopClassifier();
  return async (watch, signal) => {
    const origin = options.origin(watch);
    if (!origin) return { status: 'not_stopped', reason: 'revoked' };
    return stopSharedScrollForTurn(options.request, classifier, {
      text: watch.words,
      origin,
      turnId: watch.id,
      signal,
      expectedMotion: watch.action.motion,
    });
  };
}
