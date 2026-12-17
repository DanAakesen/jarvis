import { ToolFailure, ToolRefusal, type RegisteredTool } from './tool-registry.js';
import { runWindowsChatControl } from './reflex.js';
import { blockWindowsActionsForTurn, windowsOwnerRequestForMessage, windowsTurn } from './windows-origin.js';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const VALID_MESSAGE_ID = /^[1-9]\d{0,18}$/u;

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
    if (request.jarvisPi !== 'turn' || !origin || !messageId || !ownerRequest || origin.ownerId !== request.server.ownerObjectId) {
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

    const { action, outcome, replayed } = await runWindowsChatControl(
      ownerRequest,
      classifier,
      requestText,
      messageId,
      origin,
      signal,
    );
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (replayed) {
      return {
        ok: replayed.outcome === 'ok',
        status: replayed.outcome === 'ok' ? 'completed' : replayed.outcome,
        tool: replayed.tool,
        dispatched: false,
        alreadyExecuted: true,
        message: replayed.note,
        note: replayed.note,
        result: replayed.result,
      };
    }
    if (!action) {
      return {
        ok: false,
        status: 'no_action',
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
        status: 'not_executed',
        dispatched: false,
        reason: action.safeConversationReason ?? 'decision_not_confirmed',
        message:
          'No Windows control action was executed because Decision did not confirm a safe Windows command. Nothing was changed.',
        note: action.note,
      };
    }
    if (action.outcome === 'ok') {
      return {
        ok: true,
        status: outcome.terminalStatus ?? 'completed',
        tool: action.tool,
        dispatched: true,
        message: outcome.reply ?? 'Done.',
        note: action.note,
        result: action.result,
      };
    }
    if (action.outcome === 'refused') {
      return {
        ok: false,
        status: outcome.terminalStatus ?? 'refused',
        tool: action.tool,
        dispatched: isObject(action.result) && action.result.dispatched === true,
        message: outcome.reply ?? action.note,
        note: action.note,
        result: action.result,
      };
    }
    const failureReason = (outcome.reply ?? action.note ?? 'The Windows control action failed.').slice(0, 480);
    throw new ToolFailure(
      failureReason,
      outcome.terminalStatus === 'unverified' ? { outcomeUnknown: true } : {},
    );
  },
};
