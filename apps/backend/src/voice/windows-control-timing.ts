import type { FastifyBaseLogger } from 'fastify';
import type { WindowsFastPathOutcome } from '../core/reflex.js';

/** Proposed P0 Voice control timing contract version advertised on ready and negotiated on initial Windows audio append. */
export const WINDOWS_VOICE_CONTROL_TIMING_VERSION = 1 as const;

/**
 * Closed 12-code outcome set matching the Windows desktop voice timing client (`apps/windows/electron/voice-timing.mjs`).
 * Only `completed` represents proven execution success; failures, refusals, and unverified states remain distinct.
 */
export const WINDOWS_VOICE_CONTROL_TIMING_OUTCOMES = [
  'completed',
  'missing',
  'ambiguous',
  'unsupported',
  'stale',
  'refused',
  'failed',
  'unverified',
  'no_match',
  'decision_unavailable',
  'cancelled',
  'superseded',
] as const;

export type WindowsVoiceControlTimingOutcome = (typeof WINDOWS_VOICE_CONTROL_TIMING_OUTCOMES)[number];

/**
 * Optional outbound event for Windows clients that negotiated `timingVersion: 1` when backend
 * timing is opted in. All present durations come from one server monotonic clock; missing stages
 * are omitted rather than zero-filled. `deltaToDecisionMs` may be negative when speculative
 * Decision work starts before a later delta arrives.
 */
export interface WindowsVoiceControlTimingEvent {
  readonly type: 'jarvis.voice.control_timing';
  readonly itemId: string;
  readonly revision: number;
  readonly deltaToDecisionMs?: number;
  readonly decisionMs?: number;
  readonly decisionToDispatchMs?: number;
  readonly dispatchToReceiptMs?: number;
  readonly outcome: WindowsVoiceControlTimingOutcome;
}

/** Monotonic stage hooks threaded into the Windows Voice fast path and active scroll-stop path. */
export interface WindowsVoiceControlTimingHooks {
  readonly now: () => number;
  readonly onDecisionStart?: (at: number) => void;
  readonly onDecisionEnd?: (at: number) => void;
  readonly onDecisionUnavailable?: () => void;
  readonly onDispatchStart?: (at: number) => void;
  readonly onReceipt?: (at: number) => void;
}

export interface WindowsVoiceControlTimingAttemptMeta {
  readonly quietShortened?: boolean;
  readonly prepReused?: boolean;
}

export type WindowsVoiceControlTimingResolution =
  | { readonly kind: 'fast_path'; readonly fastPath: WindowsFastPathOutcome | undefined }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'superseded' }
  | { readonly kind: 'decision_unavailable' }
  | { readonly kind: 'unverified' };

export interface WindowsVoiceControlTimingAttempt {
  readonly hooks: WindowsVoiceControlTimingHooks;
  readonly setPrepReused: (reused: boolean) => void;
  /** Drops a speculative non-intercept check (e.g. non-matching pre-stop) without emitting or logging. */
  readonly abandon: () => void;
  readonly finish: (
    resolution: WindowsVoiceControlTimingResolution,
    options?: { readonly emitToClient?: boolean },
  ) => WindowsVoiceControlTimingEvent | undefined;
}

export interface WindowsVoiceControlTimingOptions {
  /** Local opt-in gate (default false). Keeps timing optional and separable until Desktop confirms. */
  readonly enabled: boolean;
  /** Single server monotonic clock shared across transcript deltas, Decision, dispatch, and receipt. */
  readonly now: () => number;
  readonly sendClient: (event: Record<string, unknown>) => void;
  readonly log: FastifyBaseLogger;
}

interface ItemDeltaState {
  revision: number;
  latestDeltaAt: number;
}

const MAX_TRACKED_ITEMS = 32;

export function classifyFastPathTimingOutcome(
  fastPath: WindowsFastPathOutcome | undefined,
  state: {
    readonly decisionStarted: boolean;
    readonly decisionUnavailable: boolean;
    readonly dispatched: boolean;
    readonly hasReceipt: boolean;
  },
): WindowsVoiceControlTimingOutcome {
  if (fastPath?.terminalStatus) {
    if (fastPath.terminalStatus === 'failed' && state.decisionUnavailable && !state.dispatched) {
      return 'decision_unavailable';
    }
    return fastPath.terminalStatus;
  }
  if (state.decisionUnavailable) return 'decision_unavailable';
  if (fastPath?.safeConversationOnly) return 'no_match';
  if (!state.decisionStarted) return 'unverified';
  if (fastPath?.reply || fastPath?.note) return 'unverified';
  return 'no_match';
}

export interface WindowsVoiceControlTimingTracker {
  /** Evaluates optional `timingVersion` on the initial Windows `jarvis.voice.input_audio.append` frame only. */
  readonly negotiate: (rawTimingVersion: unknown, isWindowsOrigin: boolean) => boolean;
  /** True only when backend opt-in AND Windows `timingVersion: 1` negotiation both succeeded. */
  readonly canEmitClientEvent: () => boolean;
  /** Records a `conversation.item.input_audio_transcription.delta` for `itemId` on the server monotonic clock and returns its 1-based revision. */
  readonly recordDelta: (itemId: string, at: number) => number;
  /** Returns the latest 1-based delta revision recorded for `itemId` (0 if none). */
  readonly latestRevision: (itemId: string) => number;
  /** Starts timing one Decision/dispatch attempt for an input group. */
  readonly beginAttempt: (
    itemId: string,
    meta?: WindowsVoiceControlTimingAttemptMeta,
  ) => WindowsVoiceControlTimingAttempt;
  /** Marks any unfinished active attempt (optionally excluding `exceptItemId`) as superseded. */
  readonly supersedeActive: (exceptItemId?: string) => void;
  /** Finishes any unfinished active attempt as cancelled without sending frames to a closing socket. */
  readonly close: () => void;
}

export function createWindowsVoiceControlTiming(
  options: WindowsVoiceControlTimingOptions,
): WindowsVoiceControlTimingTracker {
  const { enabled, now, sendClient, log } = options;
  const items = new Map<string, ItemDeltaState>();
  let negotiationSettled = false;
  let negotiated = false;
  let boundWindows = false;
  let activeAttempt: { readonly itemId: string; readonly attempt: WindowsVoiceControlTimingAttempt } | undefined;

  const rememberItem = (itemId: string, state: ItemDeltaState): void => {
    items.delete(itemId);
    items.set(itemId, state);
    while (items.size > MAX_TRACKED_ITEMS) {
      const oldest = items.keys().next().value;
      if (oldest === undefined) break;
      items.delete(oldest);
    }
  };

  const negotiate = (rawTimingVersion: unknown, isWindowsOrigin: boolean): boolean => {
    if (negotiationSettled) return false;
    negotiationSettled = true;
    boundWindows = isWindowsOrigin;
    negotiated = enabled &&
      isWindowsOrigin &&
      typeof rawTimingVersion === 'number' &&
      rawTimingVersion === WINDOWS_VOICE_CONTROL_TIMING_VERSION;
    return negotiated;
  };

  const canEmitClientEvent = (): boolean => enabled && boundWindows && negotiated;

  const recordDelta = (itemId: string, at: number): number => {
    const existing = items.get(itemId);
    const nextRevision = (existing?.revision ?? 0) + 1;
    rememberItem(itemId, { revision: nextRevision, latestDeltaAt: at });
    return nextRevision;
  };

  const latestRevision = (itemId: string): number => items.get(itemId)?.revision ?? 0;

  const beginAttempt = (
    itemId: string,
    meta?: WindowsVoiceControlTimingAttemptMeta,
  ): WindowsVoiceControlTimingAttempt => {
    const initialDelta = items.get(itemId);
    let decisionStartAt: number | undefined;
    let decisionEndAt: number | undefined;
    let decisionUnavailable = false;
    let dispatchAt: number | undefined;
    let receiptAt: number | undefined;
    let prepReused = meta?.prepReused;
    let finished = false;

    const hooks: WindowsVoiceControlTimingHooks = {
      now,
      onDecisionStart: (at: number) => {
        if (decisionStartAt === undefined) decisionStartAt = at;
      },
      onDecisionEnd: (at: number) => {
        if (decisionEndAt === undefined) decisionEndAt = at;
      },
      onDecisionUnavailable: () => {
        decisionUnavailable = true;
      },
      onDispatchStart: (at: number) => {
        if (dispatchAt === undefined) dispatchAt = at;
      },
      onReceipt: (at: number) => {
        if (receiptAt === undefined) receiptAt = at;
      },
    };

    const attempt: WindowsVoiceControlTimingAttempt = {
      hooks,
      setPrepReused: (reused: boolean) => {
        prepReused = reused;
      },
      abandon: () => {
        finished = true;
        if (activeAttempt?.attempt === attempt) activeAttempt = undefined;
      },
      finish: (resolution, finishOptions) => {
        if (finished) return undefined;
        finished = true;
        if (activeAttempt?.attempt === attempt) activeAttempt = undefined;
        if (!enabled) return undefined;

        const latestDelta = items.get(itemId) ?? initialDelta;
        const revision = Math.max(1, latestDelta?.revision ?? 1);

        // Omit unmeasured durations rather than inventing synthetic zeros.
        const deltaToDecisionMs = latestDelta !== undefined && decisionStartAt !== undefined
          ? Math.round(decisionStartAt - latestDelta.latestDeltaAt)
          : undefined;
        const decisionMs = decisionStartAt !== undefined && decisionEndAt !== undefined
          ? Math.max(0, Math.round(decisionEndAt - decisionStartAt))
          : undefined;
        const decisionToDispatchMs = decisionEndAt !== undefined && dispatchAt !== undefined
          ? Math.max(0, Math.round(dispatchAt - decisionEndAt))
          : undefined;
        const dispatchToReceiptMs = dispatchAt !== undefined && receiptAt !== undefined
          ? Math.max(0, Math.round(receiptAt - dispatchAt))
          : undefined;

        const outcome: WindowsVoiceControlTimingOutcome =
          resolution.kind === 'cancelled'
            ? 'cancelled'
            : resolution.kind === 'superseded'
              ? 'superseded'
              : resolution.kind === 'decision_unavailable'
                ? 'decision_unavailable'
                : resolution.kind === 'unverified'
                  ? 'unverified'
                  : classifyFastPathTimingOutcome(resolution.fastPath, {
                    decisionStarted: decisionStartAt !== undefined,
                    decisionUnavailable,
                    dispatched: dispatchAt !== undefined,
                    hasReceipt: receiptAt !== undefined,
                  });

        const event: WindowsVoiceControlTimingEvent = {
          type: 'jarvis.voice.control_timing',
          itemId,
          revision,
          ...(deltaToDecisionMs !== undefined ? { deltaToDecisionMs } : {}),
          ...(decisionMs !== undefined ? { decisionMs } : {}),
          ...(decisionToDispatchMs !== undefined ? { decisionToDispatchMs } : {}),
          ...(dispatchToReceiptMs !== undefined ? { dispatchToReceiptMs } : {}),
          outcome,
        };

        // Never log IDs (itemId/sessionId/groupId/delegationId/tabId/grant), payloads, URLs, or labels.
        log.info({
          revision,
          ...(deltaToDecisionMs !== undefined ? { deltaToDecisionMs } : {}),
          ...(decisionMs !== undefined ? { decisionMs } : {}),
          ...(decisionToDispatchMs !== undefined ? { decisionToDispatchMs } : {}),
          ...(dispatchToReceiptMs !== undefined ? { dispatchToReceiptMs } : {}),
          outcome,
          ...(meta?.quietShortened !== undefined ? { quietShortened: meta.quietShortened } : {}),
          ...(prepReused !== undefined ? { prepReused } : {}),
          clientTimingNegotiated: negotiated,
        }, 'voice.control_timing');

        if (finishOptions?.emitToClient !== false && canEmitClientEvent()) {
          sendClient({ ...event });
        }
        return event;
      },
    };

    activeAttempt = { itemId, attempt };
    return attempt;
  };

  const supersedeActive = (exceptItemId?: string): void => {
    if (!activeAttempt) return;
    if (exceptItemId !== undefined && activeAttempt.itemId === exceptItemId) return;
    activeAttempt.attempt.finish({ kind: 'superseded' });
  };

  const close = (): void => {
    activeAttempt?.attempt.finish({ kind: 'cancelled' }, { emitToClient: false });
    activeAttempt = undefined;
    items.clear();
  };

  return {
    negotiate,
    canEmitClientEvent,
    recordDelta,
    latestRevision,
    beginAttempt,
    supersedeActive,
    close,
  };
}
