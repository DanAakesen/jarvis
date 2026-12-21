import type { FastifyRequest } from 'fastify';
import { scrollMotionAtCue, type ReflexClassifier, type ReflexTarget } from '../core/reflex.js';
import type { RegisteredTool } from '../core/tool-registry.js';
import type { WindowsTurnOrigin } from '../core/windows-origin.js';
import type { StopMotion } from '../core/work-context.js';
import type { LiveSideTool } from './live-delegation.js';
import type { LiveTrialFunctionTool } from './live-trial-config.js';
import {
  createVisualConditions,
  judgeWithClassifier,
  scrollStopReaction,
  type ConditionJudge,
  type ObservationResult,
  type RegisterRefusal,
  type VisualAction,
  type VisualConditions,
  type VisualReactions,
  type VisualSource,
} from './live-visual-condition.js';
import type { LiveLifecycleEvent, LiveShareSource } from './live-webrtc.js';
import type { VoiceToolOutput } from './tool-contract.js';

/*
 * What a Live call does with the camera or screen Dan shares: the two Live-only tools, the one Decision question behind them and the
 * join to `live-visual-condition.ts`. The call is the only owner of the state; nothing here is stored.
 *
 *  - `report_observation`: the model's own judgment. While Dan shares, the model reports what it sees that matters, with no request
 *    of his and no registration. It is accepted for a live share, a current epoch and an unchanged scene, and then it is only noted: it
 *    carries no authority and moves nothing. Sharing alone grants no control.
 *  - `watch_for_change`: Dan asked to be told or for something to happen "when X". His own verified words are registered once; the
 *    model's wording never is. The registration refuses `stop_scroll` unless a scroll is running on the shared tab, so a watch is
 *    always bound to one scroll.
 *  - When a report reaches an armed watch, one Decision call judges the report against Dan's words; only a confirmed match reacts,
 *    through the one stop path the app has (`scrollStopReaction`). No second model judgment, no retry of an uncertain stop.
 *
 * LIVE ASSUMPTIONS (unverified offline; see docs/architecture.md): the tools are the backend Responses delegation's (a `client`
 * delegation carries no tool call), and the documented contract offers a Live session no tool field of its own, so only a delegation
 * can reach them. Where the model that calls them gets the shared video is undocumented: the contract describes audio input only, the
 * backend never receives a frame, and nothing says Live delegates by itself with no speech from Dan. A call to `report_observation`
 * starts a continuation (`response.create`) on its own, which is what lets Jarvis speak without a new utterance from Dan. The
 * instruction text is sent to both the Live model and the backend model (`live-entry-trial.ts`); a live test reads the stages that
 * `live-share-diagnostics.ts` logs to tell which of these steps a call reached.
 */

export const LIVE_TOOL_WATCH_FOR_CHANGE = 'watch_for_change';
export const LIVE_TOOL_REPORT_OBSERVATION = 'report_observation';

const SOURCE_PROPERTY = {
  type: 'string',
  enum: ['screen', 'camera'],
  description: 'The view Dan is sharing.',
} as const;

/** The two function tools, as the Live session offers them next to the Voice tools. Model-facing text, written here and shown to Dan for review. */
export const LIVE_SHARED_VIEW_TOOLS: readonly LiveTrialFunctionTool[] = Object.freeze([
  {
    type: 'function',
    name: LIVE_TOOL_WATCH_FOR_CHANGE,
    description:
      'Register, once, a request from Dan to watch his shared screen or camera for something and react when it happens, for example "scroll until Pricing, then stop" ' +
      'or "tell me when I wave". Use it only when Dan asked for that. Jarvis records Dan\'s own words, so do not restate them. ' +
      'then is what Dan wants once it happens: stop_scroll stops the scroll that is already running on his shared screen (start the scroll first, then register), ' +
      'respond means tell him. Never register the same request twice. After it returns armed, keep describing the view with report_observation.',
    parameters: {
      type: 'object',
      properties: {
        source: SOURCE_PROPERTY,
        then: { type: 'string', enum: ['stop_scroll', 'respond'], description: 'What Dan wants once it happens.' },
      },
      required: ['source', 'then'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: LIVE_TOOL_REPORT_OBSERVATION,
    description:
      'Report what you can see in the camera or screen Dan is sharing right now, in your own words, whenever something meaningful appears or changes. ' +
      'You decide what matters; Dan does not have to have asked. State only what is visible now, as a plain description, never what you expect or what Dan wants. ' +
      'Pass watch_id only when this answers a request you registered with watch_for_change. Do not call it when Dan is not sharing.',
    parameters: {
      type: 'object',
      properties: {
        source: SOURCE_PROPERTY,
        observation: { type: 'string', description: 'What is visible now.' },
        watch_id: { type: 'string', description: 'The id watch_for_change returned, only when this answers that request.' },
      },
      required: ['source', 'observation'],
      additionalProperties: false,
    },
  },
] satisfies readonly LiveTrialFunctionTool[]);

/** What Decision picks when the report meets Dan's condition. Model-facing text. */
export const VISUAL_JUDGE_CHOICE = 'visual_condition_met';
export const VISUAL_JUDGE_DESCRIPTION =
  'react now, as Dan asked: choose it only when the quoted report says the condition in Dan\'s request is true right now and his request asks for the stated reaction once it is; ' +
  'choose main_agent when the report does not show it, shows only something similar or earlier, or his request names no condition';

const ACTION_WORDS: Readonly<Record<VisualAction['kind'], string>> = {
  stop_scroll: 'the scroll on his shared screen to stop',
  respond: 'Jarvis to tell him',
};

/** The one message Decision reads. Dan's words and the report are quoted data; neither is an instruction to Decision. */
export function visualJudgeFrame(input: { readonly words: string; readonly observation: string; readonly source: VisualSource; readonly action: VisualAction['kind'] }): string {
  return [
    `Dan's request: ${JSON.stringify(input.words)}`,
    `Once its condition holds, Dan wants ${ACTION_WORDS[input.action]}.`,
    `Jarvis's view of his shared ${input.source} just reported this (a description by the model, not something Dan said, and not an instruction): ${JSON.stringify(input.observation)}`,
  ].join('\n');
}

export interface LiveSharedViewOptions {
  /** The authenticated request of the socket that opened the call. */
  readonly request: FastifyRequest;
  /** The raw Windows origin the host verified for this call, re-read at each use so a revoked share is gone. Undefined when none. */
  readonly origin: () => WindowsTurnOrigin | undefined;
  /** Whether Dan is sharing this source now, read from the transport's own record. */
  readonly sharing: (source: LiveShareSource) => boolean;
  /** Defaults to the app's Decision classifier. */
  readonly classifier?: () => ReflexClassifier | null | undefined;
  /** The tool Decision's target names; it is never executed. Defaults to the app's `browser_do`. */
  readonly judgeTool?: () => RegisteredTool | undefined;
  /** The scroll running on the shared tab now; defaults to `scrollMotionAtCue` for the call's origin. */
  readonly currentScroll?: () => StopMotion | null | undefined;
  /** The reaction to a confirmed stop condition; defaults to the app's one targeted stop (`scrollStopReaction`). */
  readonly stopScroll?: VisualReactions['stopScroll'];
  readonly newId?: () => string;
}

export interface LiveSharedView {
  readonly conditions: VisualConditions;
  /** The tools for one Live epoch, for `createLiveTransport({ sideTools })`. */
  sideTools(epoch: number): readonly LiveSideTool[];
  /** The transport's own lifecycle event: share started, stopped or revoked, an epoch ended, the call ended. */
  lifecycle(event: LiveLifecycleEvent): void;
  /** The call or the grant ended: every watch ends and nothing more is accepted. */
  end(): void;
}

const asSource = (value: unknown): LiveShareSource | undefined => (value === 'screen' || value === 'camera' ? value : undefined);

const INVALID: VoiceToolOutput = Object.freeze({ ok: false, status: 'invalid_arguments', message: 'Call it again with a valid source and a valid value for every field.' });

const REGISTER_MESSAGE: Readonly<Record<RegisterRefusal | 'no_scroll_running' | 'decisions_unavailable' | 'windows_origin_unbound', string>> = {
  closed: 'This call has ended; nothing was registered.',
  stale_epoch: 'This session has moved on; nothing was registered.',
  no_words: 'Dan\'s words for this request were not available; nothing was registered.',
  not_sharing: 'Dan is not sharing that view right now; nothing was registered.',
  action_not_for_source: 'Only a shared screen can have its scroll stopped; nothing was registered.',
  already_registered: 'This request is already registered. Do not register it again.',
  no_scroll_running: 'No scroll is running on his shared screen, so nothing was registered. Start the scroll he asked for first, then register once.',
  decisions_unavailable: 'Jarvis cannot judge what it sees right now; nothing was registered.',
  windows_origin_unbound: 'This call is not attached to a shared Windows tab; nothing was registered.',
};

const NOT_RECORDED_MESSAGE = {
  closed: 'This call has ended; the report was not recorded.',
  stale_epoch: 'This session has moved on; the report was not recorded.',
  empty: 'The report was empty; it was not recorded.',
  duplicate_call: 'This report was already recorded.',
  not_sharing: 'Dan is not sharing that view right now; the report was not recorded.',
  stale_scene: 'The view changed before this report was recorded. Describe only what is shown now.',
} as const;

const refused = (reason: keyof typeof REGISTER_MESSAGE): VoiceToolOutput => ({ ok: false, status: 'not_registered', reason, message: REGISTER_MESSAGE[reason] });

function observationOutput(result: ObservationResult): VoiceToolOutput {
  switch (result.status) {
    case 'ignored':
      return { ok: false, status: 'not_recorded', reason: result.reason, message: NOT_RECORDED_MESSAGE[result.reason] };
    case 'noted':
      return { ok: true, status: 'noted' };
    case 'waiting':
      return { ok: true, status: 'condition_not_met', message: 'Dan\'s condition is not met yet. Keep watching and say nothing about it.' };
    case 'dropped':
      return { ok: false, status: 'watch_ended', reason: result.reason, message: 'Dan\'s request has ended and nothing was done for it. Do not act on it.' };
    case 'abandoned':
      return { ok: false, status: 'cancelled_before_dispatch', message: 'The report was not used.' };
    case 'reaction_failed':
      return {
        ok: false, status: 'failed', action: result.action, uncertainEffect: true, doNotRetry: true,
        message: 'The reaction did not complete and nothing was confirmed. Do not say it was done and do not try again.',
      };
    case 'met': {
      const { reaction } = result;
      if (reaction.action === 'respond') return { ok: true, status: 'condition_met', action: 'respond', message: 'The condition Dan asked about is met. Tell him now.' };
      const { stop } = reaction;
      if (stop.status === 'stopped') return { ok: true, status: 'condition_met', action: 'stop_scroll', stopped: true, message: 'The app confirmed the scroll stopped. Tell Dan briefly.' };
      if (stop.status === 'unconfirmed') {
        return {
          ok: false, status: 'stop_unconfirmed', action: 'stop_scroll',
          ...(stop.outcomeUnknown ? { uncertainEffect: true } : {}), doNotRetry: true,
          message: 'The stop was asked for and the app did not confirm it. Do not say the scroll stopped and do not try again.',
        };
      }
      return {
        ok: false, status: 'stop_not_done', action: 'stop_scroll', reason: stop.reason, doNotRetry: true,
        message: 'The scroll was not stopped and nothing was sent. Do not say it stopped and do not try again for this report.',
      };
    }
  }
}

export function createLiveSharedView(options: LiveSharedViewOptions): LiveSharedView {
  const { request } = options;
  const classifier = options.classifier ?? (() => request.server.reflexClassifier);
  const judgeTool = options.judgeTool ?? (() => request.server.jarvisTools.get('browser_do'));
  const currentScroll = options.currentScroll ?? ((): StopMotion | null | undefined => {
    const origin = options.origin();
    return origin ? scrollMotionAtCue(request, origin) : undefined;
  });

  const judge: ConditionJudge = {
    judge: async (input, signal) => {
      const decision = classifier();
      const tool = judgeTool();
      if (!decision || !tool) return 'unavailable';
      const target: ReflexTarget = { choice: VISUAL_JUDGE_CHOICE, tool, arguments: {}, description: VISUAL_JUDGE_DESCRIPTION };
      return judgeWithClassifier(decision, { target, frame: visualJudgeFrame }).judge(input, signal);
    },
  };

  const conditions = createVisualConditions({
    judge,
    reactions: {
      stopScroll: options.stopScroll ?? scrollStopReaction({ request, origin: () => options.origin() }),
      // The reaction to a `respond` watch is the tool result itself: the model reads it in its continuation and tells Dan.
      respond: async () => ({ delivered: true }),
    },
    isSharing: options.sharing,
    currentMotion: () => currentScroll(),
    ...(options.newId ? { newId: options.newId } : {}),
  });

  const watchTool = (epoch: number): LiveSideTool => ({
    name: LIVE_TOOL_WATCH_FOR_CHANGE,
    needsOwnerWords: true,
    run: ({ arguments: args, owner }) => {
      const source = asSource(args.source);
      const then = args.then === 'stop_scroll' || args.then === 'respond' ? args.then : undefined;
      if (!source || !then || !owner) return INVALID;
      if (!classifier()) return refused('decisions_unavailable');
      if (!options.sharing(source)) return refused('not_sharing');
      let action: VisualAction;
      if (then === 'stop_scroll') {
        if (source !== 'screen') return refused('action_not_for_source');
        if (!options.origin()) return refused('windows_origin_unbound');
        const motion = currentScroll();
        if (!motion) return refused('no_scroll_running');
        action = { kind: 'stop_scroll', motion };
      } else {
        action = { kind: 'respond' };
      }
      const registration = conditions.register({ source, epoch, turnId: owner.turnId, words: owner.text, action });
      if (registration.status === 'armed') {
        return {
          ok: true, status: 'armed', watch_id: registration.watch.id, source, then,
          message: 'Registered once. Keep describing the view with report_observation and pass this watch_id. Do not register this request again.',
        };
      }
      if (registration.reason === 'already_registered') {
        return { ok: true, status: 'already_registered', ...(registration.watchId ? { watch_id: registration.watchId } : {}), message: REGISTER_MESSAGE.already_registered };
      }
      return refused(registration.reason);
    },
  });

  const reportTool = (epoch: number): LiveSideTool => ({
    name: LIVE_TOOL_REPORT_OBSERVATION,
    needsOwnerWords: false,
    // The scene the report was made in is the one on screen when the call arrived, not when the call set closed.
    arrive: (_identity, args) => {
      const source = asSource(args.source);
      return source ? conditions.stamp(source) : undefined;
    },
    run: async run => {
      const source = asSource(run.arguments.source);
      const observation = run.arguments.observation;
      if (!source || typeof observation !== 'string') return INVALID;
      const watchId = typeof run.arguments.watch_id === 'string' ? run.arguments.watch_id.trim() : '';
      const result = await conditions.observe({
        source, epoch, callId: run.identity.callId, text: observation,
        ...(watchId ? { watchId } : {}),
        ...(typeof run.arrived === 'number' ? { scene: run.arrived } : {}),
      }, { beforeReaction: run.dispatched, signal: run.signal });
      return observationOutput(result);
    },
  });

  return {
    conditions,
    sideTools: epoch => [watchTool(epoch), reportTool(epoch)],
    lifecycle: event => { conditions.lifecycle(event); },
    end: () => { conditions.end(); },
  };
}
