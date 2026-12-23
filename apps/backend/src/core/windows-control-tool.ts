import { dispatchFieldsOf, ToolFailure, ToolRefusal, type RegisteredTool } from './tool-registry.js';
import { WorkspaceDispatchError, type WindowsV2DispatchReason } from './workspace-commands.js';
import type { ToolCallOutcome } from './tool-calls.js';
import { runWindowsChatControl, type WindowsCommandTerminalStatus } from './reflex.js';
import { blockWindowsActionsForTurn, windowsOwnerRequestForMessage, windowsScrollCueForMessage, windowsTurn } from './windows-origin.js';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const VALID_MESSAGE_ID = /^[1-9]\d{0,18}$/u;

export type ControlWindowsToolStatus =
  | 'completed'
  | 'unverified'
  | 'refused'
  | 'unsupported'
  | 'not_found'
  | 'needs_clarification'
  | 'stale'
  | 'failed'
  | 'not_attempted';

interface NormalizedControlStatus {
  readonly status: ControlWindowsToolStatus;
  readonly reason?: string;
}

/**
 * Normalizes Windows terminal statuses at the `control_windows` tool boundary so every returned `status`
 * is recognized by `classifyResultStatus` while preserving specific Windows reasons separately.
 */
function normalizeWindowsTerminalStatus(
  terminalStatus: WindowsCommandTerminalStatus | undefined,
  outcome: ToolCallOutcome,
  result: unknown,
): NormalizedControlStatus {
  if (terminalStatus) {
    switch (terminalStatus) {
      case 'completed':
        return { status: 'completed' };
      case 'unverified':
        return { status: 'unverified' };
      case 'refused':
        return { status: 'refused' };
      case 'unsupported':
        return { status: 'unsupported' };
      case 'stale':
        return { status: 'stale' };
      case 'failed':
        return { status: 'failed' };
      case 'missing':
        return { status: 'not_found', reason: 'missing' };
      case 'ambiguous':
        return { status: 'needs_clarification', reason: 'ambiguous' };
    }
  }
  const resultRecord = isObject(result) ? result : undefined;
  if (resultRecord?.status === 'unverified' || resultRecord?.outcomeUnknown === true) {
    return { status: 'unverified' };
  }
  if (outcome === 'ok') return { status: 'completed' };
  if (outcome === 'refused') return { status: 'refused' };
  return { status: 'failed' };
}

/**
 * Explicit PI tool for controlling Dan's connected Jarvis Windows desktop app (v2 Home controls,
 * show-data, navigation, and shared internal browser controls) via the shared validated Decision
 * and execution pipeline. Fail-closed unless this turn is bound to an authenticated Windows session.
 */
export const controlWindowsTool: RegisteredTool = {
  name: 'control_windows',
  moduleId: 'core',
  description:
    'Control Jarvis on Dan’s connected Windows desktop (v2 Home controls like enable/disable/recent/resume/show-data, ' +
    'app navigation, and shared internal browser controls like scroll, stop scrolling, click, or open). ' +
    'Use only on a connected Windows conversation when Dan asks for a Windows app or shared-browser control action; ' +
    'pass the resolved self-contained request. Never use for ordinary chat, mail, calendar, notes, or non-Windows devices. ' +
    'Styr Jarvis på Windows (hjem, navigation, delt browser, rul, stop).',
  inputSchema: {
    type: 'object',
    properties: {
      request: {
        type: 'string',
        minLength: 1,
        maxLength: 2000,
        description:
          'The exact, self-contained Windows app, Home, navigation, or shared-browser control request to execute.',
      },
    },
    required: ['request'],
    additionalProperties: false,
  },
  wakeRefusal: () =>
    'Windows control is only available during an authenticated interactive Windows conversation. Nothing was changed.',
  execute: async (rawInput, request, signal) => {
    const origin = windowsTurn.getStore();
    const messageHeader = request.headers['x-jarvis-message-id'];
    const messageId = typeof messageHeader === 'string' && VALID_MESSAGE_ID.test(messageHeader)
      ? messageHeader
      : undefined;
    const ownerRequest = messageId ? windowsOwnerRequestForMessage(request.server.ownerObjectId, messageId) : undefined;
    if (request.jarvisPi !== 'turn' || !origin || !messageId || !ownerRequest || origin.ownerId !== request.server.ownerObjectId ||
        origin.held?.() === false) {
      // Which binding piece was missing, never content: a refusal here is otherwise indistinguishable from a wrong surface.
      request.log.warn({
        piTurn: request.jarvisPi === 'turn',
        originBound: Boolean(origin),
        messageIdValid: Boolean(messageId),
        ownerRequestBound: Boolean(ownerRequest),
        ownerMatches: origin ? origin.ownerId === request.server.ownerObjectId : false,
      }, 'windows.control_refused');
      throw new ToolRefusal(
        'Windows control is only available on an authenticated connected Windows session. Nothing was changed.',
      );
    }
    const classifier = request.server.reflexClassifier;
    if (!classifier) {
      throw new ToolRefusal('Windows control is not configured on this backend. Nothing was changed.');
    }
    const input = isObject(rawInput) ? rawInput : {};
    const requestText = typeof input.request === 'string' ? input.request.trim() : '';
    if (!requestText) {
      throw new ToolRefusal('Provide a non-empty Windows control request. Nothing was changed.');
    }

    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const turnClaim = request.server.uiNavigation.claimTurnExecution(
      request.server.ownerObjectId,
      messageId,
      'control_windows',
    );
    if (!turnClaim.allowed) {
      return {
        ok: false,
        status: 'refused',
        reason: `turn_already_owned_by_${turnClaim.existingOwner}`,
        dispatched: false,
        alreadyExecuted: true,
        message: `Not run: this turn already executed via ${turnClaim.existingOwner}. Nothing new was changed.`,
      };
    }

    const expectedMotion = windowsScrollCueForMessage(messageId);
    const { action, outcome, replayed } = await runWindowsChatControl(
      ownerRequest,
      classifier,
      requestText,
      messageId,
      origin,
      signal,
      expectedMotion === undefined ? {} : { expectedMotion },
    );
    if (!replayed && !action && signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (replayed) {
      const prior = replayed.replay;
      const normalized = normalizeWindowsTerminalStatus(prior.terminalStatus, prior.outcome, prior.result);
      if (!replayed.sameRequest) {
        const priorSummary = prior.reply ?? prior.note;
        const priorDelivery = dispatchFieldsOf(prior.result);
        return {
          ok: false,
          status: 'refused',
          reason: 'different_request_same_turn',
          tool: prior.tool,
          dispatched: false,
          ...(priorDelivery?.dispatched ? { doNotRetry: true, previousDispatchState: priorDelivery.dispatchState } : {}),
          alreadyExecuted: true,
          replayed: false,
          previousStatus: normalized.status,
          ...(normalized.reason ? { previousReason: normalized.reason } : {}),
          message: `Not run: this turn already handled another Windows action (${priorSummary}). Nothing new was changed.`,
          note: prior.note,
        };
      }
      if (prior.safeConversationOnly) {
        return {
          ok: false,
          status: 'refused',
          reason: prior.safeConversationReason ?? 'decision_not_confirmed',
          dispatched: false,
          alreadyExecuted: true,
          replayed: true,
          message:
            'No Windows control action was executed because Decision did not confirm a safe Windows command. Nothing was changed.',
          note: prior.note,
        };
      }
      const isCompleted = normalized.status === 'completed';
      const isUnverified = normalized.status === 'unverified';
      const priorDelivery = dispatchFieldsOf(prior.result);
      return {
        ok: isCompleted,
        status: normalized.status,
        ...(normalized.reason ? { reason: normalized.reason } : {}),
        ...(isUnverified ? { outcomeUnknown: true, uncertainEffect: true, doNotRetry: true } : {}),
        ...(priorDelivery?.dispatched ? { doNotRetry: true, previousDispatchState: priorDelivery.dispatchState } : {}),
        tool: prior.tool,
        dispatched: false,
        alreadyExecuted: true,
        replayed: true,
        message: prior.reply ?? prior.note,
        note: prior.note,
        result: prior.result,
      };
    }
    if (!action) {
      return {
        ok: false,
        status: 'not_attempted',
        reason: 'no_matching_action',
        dispatched: false,
        message: 'No Windows control action matched this request. Nothing was changed.',
      };
    }
    if (action.safeConversationOnly) {
      blockWindowsActionsForTurn(
        messageId,
        origin.ownerId,
        action.safeConversationReason ?? 'safe_conversation',
      );
      return {
        ok: false,
        status: 'refused',
        reason: action.safeConversationReason ?? 'decision_not_confirmed',
        dispatched: false,
        message:
          'No Windows control action was executed because Decision did not confirm a safe Windows command. Nothing was changed.',
        note: action.note,
      };
    }
    const normalized = normalizeWindowsTerminalStatus(
      outcome.terminalStatus ?? action.terminalStatus,
      action.outcome,
      action.result,
    );
    if (action.outcome === 'ok') {
      const isCompleted = normalized.status === 'completed';
      const isUnverified = normalized.status === 'unverified';
      return {
        ok: isCompleted,
        status: normalized.status,
        ...(normalized.reason ? { reason: normalized.reason } : {}),
        ...(isUnverified ? { outcomeUnknown: true, uncertainEffect: true, doNotRetry: true } : {}),
        tool: action.tool,
        dispatched: true,
        message: outcome.reply ?? action.reply ?? (isCompleted ? 'Done.' : action.note),
        note: action.note,
        result: action.result,
      };
    }
    if (action.outcome === 'refused') {
      // Whether the command reached the app comes from the broker's typed delivery state, never from the outer outcome.
      const delivery = dispatchFieldsOf(action.result);
      return {
        ok: false,
        status: normalized.status,
        ...(normalized.reason ? { reason: normalized.reason } : {}),
        tool: action.tool,
        dispatched: delivery?.dispatched ?? (isObject(action.result) && action.result.dispatched === true),
        ...(delivery ? { dispatchState: delivery.dispatchState } : {}),
        ...(delivery?.dispatched ? { doNotRetry: true } : {}),
        message: outcome.reply ?? action.reply ?? action.note,
        note: action.note,
        result: action.result,
      };
    }
    const failureReason = (outcome.reply ?? action.reply ?? action.note ?? 'The Windows control action failed.').slice(0, 480);
    const delivery = dispatchFieldsOf(action.result);
    if (delivery) {
      throw new WorkspaceDispatchError(
        delivery.dispatchState,
        (delivery.dispatchReason ?? 'client_error') as WindowsV2DispatchReason,
        failureReason,
      );
    }
    throw new ToolFailure(
      failureReason,
      normalized.status === 'unverified' ? { outcomeUnknown: true } : {},
    );
  },
};
