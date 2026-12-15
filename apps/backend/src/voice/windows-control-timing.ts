import type { FastifyBaseLogger } from 'fastify';
import type { WindowsFastPathOutcome } from '../core/reflex.js';

/** Proposed P0 Voice control timing contract version negotiated on initial Windows audio append. */
export const WINDOWS_VOICE_CONTROL_TIMING_VERSION = 1 as const;

/**
 * Closed outcome set for P0 timing contract v1: measures genuine intercepts while distinguishing
 * unavailable Decision/dispatch states, superseded turns, and unknown/unverified outcomes.
 */
export type WindowsVoiceControlTimingOutcome =
  | 'intercepted'
  | 'intercepted_no_exec'
  | 'pi_handoff'
  | 'superseded'
  | 'unavailable'
  | 'unknown';

/**
 * Optional outbound event for Windows clients that negotiated `timingVersion: 1` when backend
 * timing is opted in. All durations come from one server monotonic clock; `deltaToDecisionMs`
 * may be negative when speculative Decision work starts before a later delta arrives.
 */
export interface WindowsVoiceControlTimingEvent {
  readonly type: 'jarvis.voice.control_timing';
  readonly itemId: string;
  readonly revision: number;
  readonly deltaToDecisionMs: number;
  readonly decisionMs: number;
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
  | { readonly kind: 'superseded' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'unknown' };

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
  if (fastPath?.reply) {
    switch (fastPath.terminalStatus) {
      case 'unverified':
        return 'unknown';
      case 'completed':
        return 'intercepted';
      case 'failed':
        if (!state.dispatched) return 'unavailable';
        return state.hasReceipt ? 'intercepted' : 'unknown';
      case 'missing':
      case 'ambiguous':
      case 'unsupported':
      case 'refused':
      case 'stale':
        return state.dispatched ? 'intercepted' : 'intercepted_no_exec';
      default:
        return 'intercepted';
    }
  }
  if (fastPath?.note) return 'intercepted';
  if (state.decisionUnavailable) return 'unavailable';
  if (!state.decisionStarted) return 'unknown';
  return 'pi_handoff';
}

export interface WindowsVoiceControlTimingTracker {
  /** Evaluates optional `timingVersion` on the initial Windows `jarvis.voice.input_audio.append` frame. */
  readonly negotiate: (rawTimingVersion: unknown, isWindowsOrigin: boolean) => boolean;
  /** True only when backend opt-in AND Windows `timingVersion: 1` negotiation both succeeded. */
  readonly canEmitClientEvent: () => boolean;
  /** Records a `session.input_transcript.delta` for `itemId` on the server monotonic clock and returns its 1-based revision. */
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
  /** Finishes any unfinished active attempt without sending frames to a closing socket. */
  readonly close: () => void;
}

export function createWindowsVoiceControlTiming(
  options: WindowsVoiceControlTimingOptions,
): WindowsVoiceControlTimingTracker {
  const { enabled, now, sendClient, log } = options;
  const items = new Map<string, ItemDeltaState>();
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
    boundWindows = isWindowsOrigin;
    negotiated = isWindowsOrigin && rawTimingVersion === WINDOWS_VOICE_CONTROL_TIMING_VERSION;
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

        const completedAt = now();
        const latestDelta = items.get(itemId) ?? initialDelta;
        const revision = Math.max(1, latestDelta?.revision ?? 1);
        const effectiveDecisionStart = decisionStartAt ?? completedAt;
        const effectiveDecisionEnd = decisionEndAt ?? (decisionStartAt !== undefined ? completedAt : effectiveDecisionStart);
        const referenceDeltaAt = latestDelta?.latestDeltaAt ?? effectiveDecisionStart;

        const deltaToDecisionMs = Math.round(effectiveDecisionStart - referenceDeltaAt);
        const decisionMs = Math.max(0, Math.round(effectiveDecisionEnd - effectiveDecisionStart));
        const decisionToDispatchMs = dispatchAt !== undefined
          ? Math.max(0, Math.round(dispatchAt - effectiveDecisionEnd))
          : undefined;
        const dispatchToReceiptMs = dispatchAt !== undefined && receiptAt !== undefined
          ? Math.max(0, Math.round(receiptAt - dispatchAt))
          : undefined;

        const outcome: WindowsVoiceControlTimingOutcome =
          resolution.kind === 'superseded'
            ? 'superseded'
            : resolution.kind === 'unavailable'
              ? 'unavailable'
              : resolution.kind === 'unknown'
                ? 'unknown'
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
          deltaToDecisionMs,
          decisionMs,
          ...(decisionToDispatchMs !== undefined ? { decisionToDispatchMs } : {}),
          ...(dispatchToReceiptMs !== undefined ? { dispatchToReceiptMs } : {}),
          outcome,
        };

        // Never log IDs (itemId/sessionId/groupId/delegationId/tabId/grant), payloads, URLs, or labels.
        log.info({
          revision,
          deltaToDecisionMs,
          decisionMs,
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
    activeAttempt?.attempt.finish({ kind: 'unknown' }, { emitToClient: false });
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
