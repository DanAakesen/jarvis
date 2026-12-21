import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { isJevFailure, reflexAddressedThreshold } from '../core/jev.js';
import type { ReflexClassifier, ReflexTarget } from '../core/reflex.js';
import { stopSharedScrollForTurn, type TurnScrollStopResult } from '../core/scroll-stop.js';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import type { StopMotion } from '../core/work-context.js';
import type { LiveShareSource } from './live-webrtc.js';

/**
 * A standing visual condition for a Live share: "scroll until Pricing, then stop", "say hi when I wave". Dan's words are
 * registered against the source he shares; the model later reports what it sees; an existing Decision call judges whether that
 * report meets his words; only a "met" verdict reacts, and the reaction is the one stop path the host already has.
 *
 * This module is not wired into the host, adds no tool and no prompt, and calls no model of its own. Every model-facing text is
 * the integrator's to supply. It holds these rules:
 *
 *  - Dan's words and the model's observation are two different things. `words` come from the verified turn and are the only
 *    authority; an observation is data a judge reads, never an instruction, and never reaches a reaction as Dan's words.
 *  - Only an explicit observation, naming the watch it answers, is evidence. A tool call that carries none (a silent `ask_jarvis`)
 *    never reaches the judge, and an observation never meets a watch it does not name, another source or another epoch.
 *  - A watch is spent once. A met verdict, a confirmed or failed stop, the end of the share, a newer epoch, the end of the call,
 *    a replacement watch, the scroll ending or being replaced, and the time limit each end it, and an in-flight judge is aborted.
 *    A verdict that arrives after any of these is dropped, never acted on.
 *  - A stop is bound to the scroll that ran when the watch was armed (`expectedMotion`), so it never stops a newer one. Only the
 *    app's confirmed receipt counts as stopped; the receipt is handed back unchanged.
 *  - No word lists. The only reading of anyone's words is the judge port.
 *
 * LIVE ASSUMPTION (unverified): nothing documented carries a visual observation from the model to the host except the arguments
 * of an explicit function call. See the proposal that accompanies this module.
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
  readonly armedAt: number;
}

type StopScrollWatch = VisualWatch & { readonly action: Extract<VisualAction, { kind: 'stop_scroll' }> };

export type RegisterRefusal = 'closed' | 'stale_epoch' | 'no_words' | 'not_sharing' | 'action_not_for_source';

/** Registering acts on nothing: the watch only waits for evidence. */
export type Registration =
  | { readonly status: 'armed'; readonly watch: VisualWatch }
  | { readonly status: 'refused'; readonly reason: RegisterRefusal };

/** What the model reports it sees, from one explicit call. `callId` is that call's id. */
export interface ModelObservation {
  readonly watchId: string;
  readonly source: VisualSource;
  readonly epoch: number;
  readonly callId: string;
  readonly text: string;
}

export type Verdict = 'met' | 'not_met' | 'unavailable';

export interface ConditionJudge {
  /** Whether `observation` (data, quoted) meets `words` (Dan's request). Never throws; `unavailable` when it cannot say. */
  judge(
    input: { readonly words: string; readonly observation: string; readonly source: VisualSource },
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
  /** Whether Dan is sharing this source right now. */
  isSharing(source: VisualSource): boolean;
  /**
   * The scroll running on the shared tab now (`scrollMotionAtCue`): a motion, `null` for none, `undefined` when not known. Lets a
   * watch whose scroll ended or was replaced end before a judge is paid for; the stop path checks the same pin again at send time.
   */
  currentMotion?(watch: VisualWatch): StopMotion | null | undefined;
  now?(): number;
  newId?(): string;
}

export interface VisualConditionOptions {
  /** How long a watch waits for evidence. Default 120 s. */
  readonly ttlMs?: number;
  /** Judge calls one watch may cost. Default 20. */
  readonly maxObservations?: number;
  /** Longest observation accepted; a longer one is refused and never cut. Default 600. */
  readonly maxObservationChars?: number;
}

export type IgnoredReason = 'closed' | 'no_watch' | 'wrong_watch' | 'stale_epoch' | 'empty' | 'too_long' | 'duplicate_call';

export type EndedReason =
  | 'replaced' | 'cancelled' | 'share_ended' | 'epoch_changed' | 'ended'
  | 'scroll_ended' | 'scroll_changed' | 'expired' | 'observation_limit'
  /** The condition was met and the watch already reacted. */
  | 'reacted';

export type ReactionReceipt =
  | { readonly action: 'stop_scroll'; readonly scopedTo: StopMotion; readonly stop: TurnScrollStopResult }
  | { readonly action: 'respond'; readonly delivered: boolean };

export type ObservationResult =
  /** The observation was not evidence for any watch; nothing was judged and nothing changed. */
  | { readonly status: 'ignored'; readonly reason: IgnoredReason }
  /** Judged as not meeting the condition, or the judge could not say. The watch still waits. */
  | { readonly status: 'waiting'; readonly verdict: Exclude<Verdict, 'met'> }
  /** The watch had ended, before or while this was judged. Nothing was sent. */
  | { readonly status: 'dropped'; readonly reason: EndedReason }
  | { readonly status: 'met'; readonly evidence: VisualEvidence; readonly reaction: ReactionReceipt }
  /** Met, and the reaction threw. The condition is spent; whether anything took effect is not known. */
  | { readonly status: 'reaction_failed'; readonly evidence: VisualEvidence; readonly action: VisualAction['kind'] };

export interface VisualConditions {
  register(request: VisualWatchRequest): Registration;
  observe(observation: ModelObservation): Promise<ObservationResult>;
  /** Dan stopped sharing `source`, or the share was revoked. */
  shareEnded(source: VisualSource): number;
  /** The Live session moved to `epoch`: watches of any other epoch end. */
  epochChanged(epoch: number): number;
  /** Dan took the request back. */
  cancel(watchId: string): boolean;
  /** The call or the grant ended: everything ends and nothing more is accepted. */
  end(): number;
  /** The watches still waiting for evidence. */
  active(): readonly VisualWatch[];
}

interface Slot {
  readonly watch: VisualWatch;
  readonly controller: AbortController;
  readonly seen: Set<string>;
  judged: number;
  /** Why the watch no longer waits for evidence; the first reason stays. */
  ended: EndedReason | undefined;
  /** Observations of one watch are judged one at a time, in the order they arrived. */
  tail: Promise<unknown>;
}

const sameMotion = (left: StopMotion, right: StopMotion): boolean =>
  left.workspaceSessionId === right.workspaceSessionId && left.tabId === right.tabId && left.motionId === right.motionId;

const ignored = (reason: IgnoredReason): ObservationResult => ({ status: 'ignored', reason });
const dropped = (reason: EndedReason): ObservationResult => ({ status: 'dropped', reason });

export function createVisualConditions(ports: VisualConditionPorts, options: VisualConditionOptions = {}): VisualConditions {
  const ttlMs = options.ttlMs ?? 120_000;
  const maxObservations = options.maxObservations ?? 20;
  const maxChars = options.maxObservationChars ?? 600;
  const now = ports.now ?? Date.now;
  const newId = ports.newId ?? (() => randomUUID().replaceAll('-', '').slice(0, 12));
  /** One waiting watch per source: a new request replaces the old one. */
  const waiting = new Map<VisualSource, Slot>();
  /** Spent watches whose reaction is in flight. */
  const reacting = new Set<Slot>();
  let epoch: number | undefined;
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
    if (now() - watch.armedAt > ttlMs) return 'expired';
    if (watch.action.kind === 'stop_scroll') {
      const current = ports.currentMotion?.(watch);
      if (current === null) return 'scroll_ended';
      if (current && !sameMotion(current, watch.action.motion)) return 'scroll_changed';
    }
    return undefined;
  };

  const verdictFor = async (slot: Slot, observation: string): Promise<Verdict> => {
    try {
      const verdict = await ports.judge.judge(
        { words: slot.watch.words, observation, source: slot.watch.source }, slot.controller.signal);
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

  const evaluate = async (slot: Slot, observation: ModelObservation): Promise<ObservationResult> => {
    if (slot.ended) return dropped(slot.ended);
    const before = staleReason(slot);
    if (before) { finish(slot, before); return dropped(before); }
    if (slot.judged >= maxObservations) { finish(slot, 'observation_limit'); return dropped('observation_limit'); }
    slot.judged += 1;
    const verdict = await verdictFor(slot, observation.text);
    // The share, the scroll or the request may have ended while the judge worked; its answer is then about nothing.
    if (slot.ended) return dropped(slot.ended);
    const after = staleReason(slot);
    if (after) { finish(slot, after); return dropped(after); }
    if (verdict !== 'met') return { status: 'waiting', verdict };
    // Spent before anything is sent, so no other observation of this watch can react again.
    slot.ended = 'reacted';
    waiting.delete(slot.watch.source);
    reacting.add(slot);
    return react(slot, { words: slot.watch.words, observation: { callId: observation.callId, text: observation.text } });
  };

  return {
    register(request) {
      if (closed) return { status: 'refused', reason: 'closed' };
      if (epoch !== undefined && request.epoch < epoch) return { status: 'refused', reason: 'stale_epoch' };
      const words = request.words.trim();
      if (!words) return { status: 'refused', reason: 'no_words' };
      if (request.action.kind === 'stop_scroll' && request.source !== 'screen') return { status: 'refused', reason: 'action_not_for_source' };
      if (!ports.isSharing(request.source)) return { status: 'refused', reason: 'not_sharing' };
      if (epoch !== undefined && request.epoch > epoch) endMatching(() => true, 'epoch_changed');
      epoch = request.epoch;
      const previous = waiting.get(request.source);
      if (previous) finish(previous, 'replaced');
      const watch: VisualWatch = { ...request, words, id: newId(), armedAt: now() };
      waiting.set(watch.source, {
        watch, controller: new AbortController(), seen: new Set(), judged: 0, ended: undefined, tail: Promise.resolve(),
      });
      return { status: 'armed', watch };
    },

    observe(observation) {
      if (closed) return Promise.resolve(ignored('closed'));
      const slot = waiting.get(observation.source);
      if (!slot) return Promise.resolve(ignored('no_watch'));
      if (slot.watch.id !== observation.watchId) return Promise.resolve(ignored('wrong_watch'));
      if (slot.watch.epoch !== observation.epoch) return Promise.resolve(ignored('stale_epoch'));
      const text = observation.text.trim();
      if (!text) return Promise.resolve(ignored('empty'));
      if (text.length > maxChars) return Promise.resolve(ignored('too_long'));
      if (slot.seen.has(observation.callId)) return Promise.resolve(ignored('duplicate_call'));
      slot.seen.add(observation.callId);
      const run = slot.tail.then(() => evaluate(slot, { ...observation, text }));
      slot.tail = run.then(() => undefined, () => undefined);
      return run;
    },

    shareEnded: (source) => endMatching((slot) => slot.watch.source === source, 'share_ended'),

    epochChanged(next) {
      epoch = next;
      return endMatching((slot) => slot.watch.epoch !== next, 'epoch_changed');
    },

    cancel(watchId) {
      for (const slot of waiting.values()) if (slot.watch.id === watchId) return finish(slot, 'cancelled');
      return false;
    },

    end() {
      closed = true;
      return endMatching(() => true, 'ended');
    },

    active: () => [...waiting.values()].map(({ watch }) => watch),
  };
}

export interface ClassifierJudgeSpec {
  /** What Decision picks when the observation meets the condition. Its description is model-facing text, written by the host. */
  readonly target: ReflexTarget;
  /** The one message Decision reads: Dan's words, and the observation quoted as data. Written by the host, never by this module. */
  readonly frame: (input: { readonly words: string; readonly observation: string; readonly source: VisualSource }) => string;
  /** Default 2.5 s, as the stop path allows Decision. */
  readonly timeoutMs?: number;
}

/**
 * Judges with the Decision call the host already has. It fails closed: a missing, failed or timed-out answer is `unavailable`
 * and never `met`, and `met` needs the same addressed, unambiguous and confident answer the stop path asks for. It does not ask
 * for `intent: action`, because the framed message is a report and not a command; the stop that follows asks again.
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

export interface ScrollStopReactionOptions {
  readonly request: FastifyRequest;
  readonly classifier: ReflexClassifier;
  /** The Windows origin of the shared tab: its owner, app, tab and share (and the Live call, when the stop belongs to one). */
  readonly origin: (watch: VisualWatch) => WindowsTurnOrigin;
  /**
   * What the stop path's Decision call reads. Defaults to Dan's own registered words. Whether Decision takes a conditional
   * sentence as a stop once its condition is met is a question for a trial against the real service.
   */
  readonly text?: (watch: VisualWatch) => string;
}

/**
 * The host's targeted stop, bound to the scroll the watch was armed on. The watch id is the turn id, so asking twice for one watch
 * never sends a second stop; `expectedMotion` is the watch's motion, so a newer scroll is never stopped.
 */
export function scrollStopReaction(options: ScrollStopReactionOptions): VisualReactions['stopScroll'] {
  return (watch, signal) => stopSharedScrollForTurn(options.request, options.classifier, {
    text: options.text?.(watch) ?? watch.words,
    origin: options.origin(watch),
    turnId: watch.id,
    signal,
    expectedMotion: watch.action.motion,
  });
}
