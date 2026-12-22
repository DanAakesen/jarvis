import {
  uiNavigationCommands,
  uiNavigationEditableFields,
  uiNavigationHeaders,
  uiNavigationLimits,
  uiNavigationRoutes,
  type UiNavigationCommandAction as UiNavigationAction,
  type UiNavigationDraftStatus,
  type UiNavigationRoute,
} from '@jarvis/contracts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ToolRefusal, type RegisteredTool } from '../core/tool-registry.js';
import type { DecisionResolver } from '../core/decision-provider.js';
import {
  resolveUiNavigationIntent,
  type UiNavigationDisambiguator,
  type UiNavigationResolveInput,
} from './resolver.js';
import { uiNavigationTurn, type UiNavigationDispatchResult } from './broker.js';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface ExecuteUiNavigationToolOptions {
  readonly app: FastifyInstance;
  readonly ownerId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly bindingToken?: string;
  readonly deviceInstanceId?: string;
  readonly ownerSessionId?: string;
  readonly freshContextTimeoutMs?: number;
  readonly rawInput: unknown;
  readonly decisionProvider?: DecisionResolver | undefined;
  readonly disambiguator?: UiNavigationDisambiguator;
  readonly signal?: AbortSignal;
}

export interface UiNavigationToolResult {
  readonly ok: boolean;
  readonly outcome: UiNavigationDispatchResult['outcome'] | 'defer_to_pi';
  readonly action?: UiNavigationAction;
  readonly route?: UiNavigationRoute;
  readonly targetRef?: string;
  readonly activeRoute?: UiNavigationRoute;
  readonly nextRevision?: string;
  readonly draftStatus?: UiNavigationDraftStatus;
  readonly draftRevision?: string;
  readonly canUndo?: boolean;
  readonly saved: false;
  readonly reason?: string;
  readonly candidates?: readonly string[];
  readonly deduplicated?: boolean;
  readonly outcomeUnknown?: boolean;
  readonly decisionCalled: boolean;
  readonly message: string;
}

/**
 * Shared execution core for both Chat (`navigate_jarvis_ui` MCP tool) and Realtime Voice
 * (`navigate_jarvis_ui` server tool). Strictly validates owner + session binding, one execution
 * owner per turn, utterance-start snapshot pinning, deterministic-first resolution, and
 * receipt-backed delivery to ONLY the bound foreground device.
 */
export async function executeUiNavigationToolRequest(
  options: ExecuteUiNavigationToolOptions,
): Promise<UiNavigationToolResult> {
  const { app, ownerId, sessionId, turnId, rawInput, signal } = options;
  const bound = options.bindingToken !== undefined || options.deviceInstanceId !== undefined
    ? app.uiNavigation.validateSessionBinding(
        ownerId,
        sessionId,
        options.deviceInstanceId,
        options.bindingToken,
        options.ownerSessionId,
      )
    : app.uiNavigation.getBoundSession(ownerId, sessionId);
  if (!bound) {
    return {
      ok: false,
      outcome: 'unsupported',
      saved: false,
      reason: 'unbound_session',
      decisionCalled: false,
      message: 'Contextual UI navigation is not enabled on this Jarvis client session. Nothing was changed.',
    };
  }

  // Enforce one execution owner per turn across navigate_jarvis_ui, control_windows, and ask_jarvis.
  const claim = app.uiNavigation.claimTurnExecution(ownerId, turnId, 'navigate_jarvis_ui');
  if (!claim.allowed) {
    return {
      ok: false,
      outcome: 'unsupported',
      saved: false,
      reason: `turn_already_owned_by_${claim.existingOwner}`,
      decisionCalled: false,
      message: `Skipped UI navigation because this turn is already owned by ${claim.existingOwner}. Nothing new was changed.`,
    };
  }

  const snapshot = app.uiNavigation.getPinnedSnapshot(ownerId, turnId) ??
    app.uiNavigation.getFreshSnapshot(ownerId, sessionId);
  if (!snapshot) {
    return {
      ok: false,
      outcome: 'stale',
      saved: false,
      reason: 'snapshot_expired_or_missing',
      decisionCalled: false,
      message: 'The current screen context is stale or unavailable. Refresh the view and try again.',
    };
  }

  const liveSnapshot = app.uiNavigation.getFreshSnapshot(ownerId, sessionId);
  if (!liveSnapshot || liveSnapshot.revision !== snapshot.revision) {
    return {
      ok: false,
      outcome: 'stale',
      saved: false,
      reason: 'view_changed_since_utterance_start',
      decisionCalled: false,
      message: 'The screen changed after you started speaking, so nothing was selected or changed.',
    };
  }

  const input = parseResolveInput(rawInput);
  const resolved = await resolveUiNavigationIntent(input, bound.capability, snapshot, {
    decisionProvider: options.decisionProvider ?? app.uiNavigationDecisionProvider,
    ...(options.disambiguator ? { disambiguator: options.disambiguator } : {}),
    ...(signal ? { signal } : {}),
  });

  if (resolved.kind === 'defer_to_pi') {
    return {
      ok: false,
      outcome: 'defer_to_pi',
      saved: false,
      reason: resolved.reason,
      decisionCalled: false,
      message: 'This request asks for data or a persistent change rather than screen navigation. Handle it through ordinary Jarvis tools instead.',
    };
  }

  if (resolved.kind === 'unsupported') {
    return {
      ok: false,
      outcome: 'unsupported',
      saved: false,
      reason: resolved.reason,
      decisionCalled: resolved.decisionCalled,
      message: 'That view or UI action is not supported on this Jarvis client. Nothing was changed.',
    };
  }

  if (resolved.kind === 'ambiguous') {
    return {
      ok: false,
      outcome: 'ambiguous',
      saved: false,
      reason: resolved.reason,
      ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
      decisionCalled: resolved.decisionCalled,
      message: 'More than one view or item could match. Please clarify which one you want.',
    };
  }

  if (resolved.kind === 'compound') {
    const preNavSequence = liveSnapshot.sequence;
    const firstResult = await app.uiNavigation.dispatchCommand(
      ownerId,
      {
        sessionId,
        turnId,
        stepKey: 'step_0',
        ...(options.bindingToken ? { bindingToken: options.bindingToken } : {}),
        action: resolved.first.action,
        ...(resolved.first.route ? { route: resolved.first.route } : {}),
        ...(resolved.first.targetRef ? { targetRef: resolved.first.targetRef } : {}),
        ...(resolved.first.ordinal !== undefined ? { ordinal: resolved.first.ordinal } : {}),
        ...(resolved.first.filter ? { filter: resolved.first.filter } : {}),
        ...(resolved.first.range ? { range: resolved.first.range } : {}),
        ...(resolved.first.sort ? { sort: resolved.first.sort } : {}),
        ...(resolved.first.view ? { view: resolved.first.view } : {}),
        decisionCalled: resolved.decisionCalled,
      },
      signal,
    );
    if (!firstResult.ok) {
      return firstResult;
    }

    const freshAfterNav = await app.uiNavigation.waitForFreshContext(ownerId, sessionId, {
      ...(options.bindingToken ? { bindingToken: options.bindingToken } : {}),
      afterSequence: preNavSequence,
      timeoutMs: options.freshContextTimeoutMs ?? 2_500,
      ...(signal ? { signal } : {}),
    });
    if (!freshAfterNav) {
      return {
        ok: false,
        outcome: 'stale',
        action: resolved.first.action,
        ...(resolved.first.route ? { route: resolved.first.route } : {}),
        ...(firstResult.activeRoute ? { activeRoute: firstResult.activeRoute } : {}),
        ...(firstResult.nextRevision ? { nextRevision: firstResult.nextRevision } : {}),
        saved: false,
        reason: 'fresh_context_unavailable_after_navigation',
        decisionCalled: resolved.decisionCalled,
        message: 'Completed the navigation step, but fresh screen context did not arrive in time for the follow-up action. Please repeat the follow-up once the screen settles.',
      };
    }

    const reportedRoute = firstResult.activeRoute;
    // Navigate has an exact requested screen; Back and open report theirs, and a Back that reported nothing must at least have moved.
    const expectedDestination = resolved.first.action === 'navigate' ? resolved.first.route : reportedRoute;
    const destinationWrong = expectedDestination
      ? freshAfterNav.activeRoute !== expectedDestination || (reportedRoute !== undefined && reportedRoute !== expectedDestination)
      : resolved.first.action === 'back' && freshAfterNav.activeRoute === liveSnapshot.activeRoute;
    if (destinationWrong) {
      return {
        ok: false,
        outcome: 'stale',
        action: resolved.first.action,
        ...(resolved.first.route ? { route: resolved.first.route } : {}),
        activeRoute: freshAfterNav.activeRoute,
        nextRevision: freshAfterNav.revision,
        saved: false,
        reason: 'unexpected_destination_after_navigation',
        decisionCalled: resolved.decisionCalled,
        message: `The app is showing ${freshAfterNav.activeRoute} instead of the screen that was requested, so the follow-up was not applied. Nothing else was changed.`,
      };
    }
    const expectedFollowUp = { route: freshAfterNav.activeRoute, revision: freshAfterNav.revision };

    if (resolved.followUpAction) {
      const followAction = resolved.followUpAction;
      if (
        !bound.capability.supportedCommands.includes(followAction.action) ||
        !freshAfterNav.allowedCommands.includes(followAction.action)
      ) {
        return {
          ok: false,
          outcome: 'unsupported',
          action: followAction.action,
          activeRoute: freshAfterNav.activeRoute,
          nextRevision: freshAfterNav.revision,
          saved: false,
          reason: 'follow_up_action_unsupported_on_target_view',
          decisionCalled: resolved.decisionCalled,
          message: `Opened ${freshAfterNav.activeRoute}, but that view does not support ${followAction.action}. Please clarify what you want to do next.`,
        };
      }
      return app.uiNavigation.dispatchCommand(
        ownerId,
        {
          sessionId,
          turnId,
          stepKey: 'step_1',
          ...(options.bindingToken ? { bindingToken: options.bindingToken } : {}),
          skipPinnedRevisionCheck: true,
          expectedFollowUp,
          action: followAction.action,
          ...(followAction.filter ? { filter: followAction.filter } : {}),
          ...(followAction.range ? { range: followAction.range } : {}),
          ...(followAction.sort ? { sort: followAction.sort } : {}),
          ...(followAction.view ? { view: followAction.view } : {}),
          decisionCalled: resolved.decisionCalled,
        },
        signal,
      );
    }

    const secondResolved = await resolveUiNavigationIntent(
      { request: resolved.followUpRequest },
      bound.capability,
      freshAfterNav,
      {
        decisionProvider: options.decisionProvider ?? app.uiNavigationDecisionProvider,
        ...(options.disambiguator ? { disambiguator: options.disambiguator } : {}),
        ...(signal ? { signal } : {}),
      },
    );
    const anyDecisionCalled = resolved.decisionCalled || secondResolved.decisionCalled;
    if (secondResolved.kind === 'command') {
      return app.uiNavigation.dispatchCommand(
        ownerId,
        {
          sessionId,
          turnId,
          stepKey: 'step_1',
          ...(options.bindingToken ? { bindingToken: options.bindingToken } : {}),
          skipPinnedRevisionCheck: true,
          expectedFollowUp,
          action: secondResolved.action,
          ...(secondResolved.route ? { route: secondResolved.route } : {}),
          ...(secondResolved.targetRef ? { targetRef: secondResolved.targetRef } : {}),
          ...(secondResolved.ordinal !== undefined ? { ordinal: secondResolved.ordinal } : {}),
          ...(secondResolved.filter ? { filter: secondResolved.filter } : {}),
          ...(secondResolved.range ? { range: secondResolved.range } : {}),
          ...(secondResolved.sort ? { sort: secondResolved.sort } : {}),
          ...(secondResolved.view ? { view: secondResolved.view } : {}),
          ...(secondResolved.draft ? { draft: secondResolved.draft } : {}),
          ...(secondResolved.draftUndo ? { draftUndo: secondResolved.draftUndo } : {}),
          decisionCalled: anyDecisionCalled,
        },
        signal,
      );
    }
    if (secondResolved.kind === 'defer_to_pi') {
      return {
        ok: false,
        outcome: 'defer_to_pi',
        activeRoute: freshAfterNav.activeRoute,
        nextRevision: freshAfterNav.revision,
        saved: false,
        reason: secondResolved.reason,
        decisionCalled: anyDecisionCalled,
        message: 'Completed the navigation step; the follow-up requires ordinary Jarvis tools instead of UI navigation.',
      };
    }
    if (secondResolved.kind === 'unsupported') {
      return {
        ok: false,
        outcome: 'unsupported',
        activeRoute: freshAfterNav.activeRoute,
        nextRevision: freshAfterNav.revision,
        saved: false,
        reason: secondResolved.reason,
        decisionCalled: anyDecisionCalled,
        message: `Navigated to ${freshAfterNav.activeRoute}, but that view does not support the requested follow-up action. Please clarify what you want to do next.`,
      };
    }
    return {
      ok: false,
      outcome: 'ambiguous',
      activeRoute: freshAfterNav.activeRoute,
      nextRevision: freshAfterNav.revision,
      saved: false,
      reason: secondResolved.kind === 'compound' ? 'compound_depth_limit' : secondResolved.reason,
      ...(secondResolved.kind === 'ambiguous' && secondResolved.candidates ? { candidates: secondResolved.candidates } : {}),
      decisionCalled: anyDecisionCalled,
      message: `Navigated to ${freshAfterNav.activeRoute}, but the follow-up request needs clarification.`,
    };
  }

  return app.uiNavigation.dispatchCommand(
    ownerId,
    {
      sessionId,
      turnId,
      ...(options.bindingToken ? { bindingToken: options.bindingToken } : {}),
      action: resolved.action,
      ...(resolved.route ? { route: resolved.route } : {}),
      ...(resolved.targetRef ? { targetRef: resolved.targetRef } : {}),
      ...(resolved.ordinal !== undefined ? { ordinal: resolved.ordinal } : {}),
      ...(resolved.filter ? { filter: resolved.filter } : {}),
      ...(resolved.range ? { range: resolved.range } : {}),
      ...(resolved.sort ? { sort: resolved.sort } : {}),
      ...(resolved.view ? { view: resolved.view } : {}),
      ...(resolved.draft ? { draft: resolved.draft } : {}),
      ...(resolved.draftUndo ? { draftUndo: resolved.draftUndo } : {}),
      decisionCalled: resolved.decisionCalled,
    },
    signal,
  );
}

function parseResolveInput(raw: unknown): UiNavigationResolveInput {
  if (!isObject(raw)) return {};
  const draftRaw = isObject(raw.draft) ? raw.draft : undefined;
  const draftUndoRaw = isObject(raw.draftUndo) ? raw.draftUndo : undefined;
  return {
    ...(typeof raw.request === 'string' ? { request: raw.request } : {}),
    ...(typeof raw.action === 'string' && (uiNavigationCommands as readonly string[]).includes(raw.action)
      ? { action: raw.action as UiNavigationAction }
      : {}),
    ...(typeof raw.route === 'string' && (uiNavigationRoutes as readonly string[]).includes(raw.route)
      ? { route: raw.route as UiNavigationRoute }
      : {}),
    ...(typeof raw.targetRef === 'string' ? { targetRef: raw.targetRef } : {}),
    ...(typeof raw.ordinal === 'number' && Number.isInteger(raw.ordinal) ? { ordinal: raw.ordinal } : {}),
    ...(typeof raw.filter === 'string' ? { filter: raw.filter } : {}),
    ...(typeof raw.range === 'string' ? { range: raw.range } : {}),
    ...(typeof raw.sort === 'string' ? { sort: raw.sort } : {}),
    ...(typeof raw.view === 'string' ? { view: raw.view } : {}),
    ...(draftRaw && typeof draftRaw.text === 'string'
      ? {
          draft: {
            ...(typeof draftRaw.field === 'string' ? { field: draftRaw.field } : {}),
            ...(typeof draftRaw.targetRef === 'string' ? { targetRef: draftRaw.targetRef } : {}),
            text: draftRaw.text,
            ...(typeof draftRaw.expectedDraftRevision === 'string'
              ? { expectedDraftRevision: draftRaw.expectedDraftRevision }
              : {}),
          },
        }
      : {}),
    ...(draftUndoRaw
      ? {
          draftUndo: {
            ...(typeof draftUndoRaw.field === 'string' ? { field: draftUndoRaw.field } : {}),
            ...(typeof draftUndoRaw.targetRef === 'string' ? { targetRef: draftUndoRaw.targetRef } : {}),
            ...(typeof draftUndoRaw.expectedDraftRevision === 'string'
              ? { expectedDraftRevision: draftUndoRaw.expectedDraftRevision }
              : {}),
          },
        }
      : {}),
  };
}

function resolveTurnBinding(
  request: FastifyRequest,
): {
  readonly ownerId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly deviceInstanceId?: string;
  readonly bindingToken?: string;
} | undefined {
  const fromContext = uiNavigationTurn.getStore();
  if (fromContext && fromContext.ownerId.toLowerCase() === request.server.ownerObjectId.toLowerCase()) {
    const bound = request.server.uiNavigation.getBoundSession(fromContext.ownerId, fromContext.sessionId);
    return {
      ownerId: fromContext.ownerId,
      sessionId: fromContext.sessionId,
      turnId: fromContext.turnId,
      ...(bound ? { deviceInstanceId: bound.deviceInstanceId, bindingToken: bound.bindingToken } : {}),
    };
  }
  const headers = request?.headers ?? {};
  const messageHeader = headers['x-jarvis-message-id'];
  const messageId = typeof messageHeader === 'string' && messageHeader.trim() ? messageHeader.trim() : undefined;
  // A message ID alone is a bearer of nothing: only the verified PI dispatch of that turn may resolve its binding by it.
  if (messageId && request.jarvisPi === 'turn') {
    const ownerCandidates = [request.principal?.objectId, request.server.ownerObjectId].filter(
      (candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0,
    );
    for (const candidateOwner of ownerCandidates) {
      const record = request.server.uiNavigation.getChatTurnBindingRecord(candidateOwner, messageId);
      if (record) {
        return {
          ownerId: candidateOwner,
          sessionId: record.sessionId,
          turnId: messageId,
          deviceInstanceId: record.deviceInstanceId,
          bindingToken: record.bindingToken,
        };
      }
    }
  }
  // Direct owner calls (non-PI) MUST present matching server-bound sessionId + deviceInstanceId + bindingToken.
  if (request.principal?.objectId.toLowerCase() === request.server.ownerObjectId.toLowerCase()) {
    const sessionHeader = headers[uiNavigationHeaders.session];
    const deviceHeader = headers[uiNavigationHeaders.device];
    const bindingHeader = headers[uiNavigationHeaders.binding];
    const turnHeader = headers['x-jarvis-ui-turn-id'] ?? messageHeader;
    if (
      typeof sessionHeader === 'string' && sessionHeader.trim() &&
      typeof deviceHeader === 'string' && deviceHeader.trim() &&
      typeof bindingHeader === 'string' && bindingHeader.trim() &&
      typeof turnHeader === 'string' && turnHeader.trim()
    ) {
      const bound = request.server.uiNavigation.validateSessionBinding(
        request.server.ownerObjectId,
        sessionHeader.trim(),
        deviceHeader.trim(),
        bindingHeader.trim(),
        request.ownerSession?.id,
      );
      if (bound && bound.snapshot?.foreground !== false) {
        return {
          ownerId: request.server.ownerObjectId,
          sessionId: bound.sessionId,
          turnId: turnHeader.trim(),
          deviceInstanceId: bound.deviceInstanceId,
          bindingToken: bound.bindingToken,
        };
      }
    }
  }
  return undefined;
}

/**
 * Narrow interactive-only Jarvis tool for navigating, filtering, selecting visible items, and staging
 * local non-submitted drafts inside the bound foreground Jarvis iPhone or Windows app.
 * Fail-closed unless this turn is bound to an authenticated, negotiated UI navigation session.
 */
export const navigateJarvisUiTool: RegisteredTool = {
  name: 'navigate_jarvis_ui',
  moduleId: 'core',
  description:
    'Navigate, go back, filter, sort, change range/view, select/open a visible item, stage a local undoable non-submitted draft ' +
    'in a supported editable field, or undo a staged local draft inside Dan’s bound foreground Jarvis iPhone or Windows app. ' +
    'Presentation and local-preview only: never saves, submits, sends, deletes, overwrites unsaved edits, or controls other iPhone apps. ' +
    'Acknowledge filled drafts only as staged locally (not saved). Route "save that" and all persistent changes through PI tools. ' +
    'Naviger i Jarvis-appen (åbn side, tilbage, filtrer, vælg element, udfyld eller fortryd udkast).',
  inputSchema: {
    type: 'object',
    properties: {
      request: {
        type: 'string',
        minLength: 1,
        maxLength: 500,
        description: 'Natural-language UI navigation, selection, filtering, or local draft staging/undo request in English or Danish.',
      },
      action: {
        type: 'string',
        enum: [...uiNavigationCommands],
        description: 'Optional explicit UI action when already known.',
      },
      route: {
        type: 'string',
        enum: [...uiNavigationRoutes],
        description: 'Typed Jarvis screen route when action is navigate.',
      },
      targetRef: {
        type: 'string',
        minLength: 1,
        maxLength: uiNavigationLimits.maxTokenChars,
        description: 'Exact visible row ref from the current screen snapshot.',
      },
      ordinal: {
        type: 'integer',
        minimum: 1,
        maximum: uiNavigationLimits.maxRowRefs,
        description: '1-based visible list ordinal (e.g. 2 for "the second one").',
      },
      filter: {
        type: 'string',
        minLength: 1,
        maxLength: uiNavigationLimits.maxFilterChars,
      },
      range: {
        type: 'string',
        minLength: 1,
        maxLength: uiNavigationLimits.maxTokenChars,
      },
      sort: {
        type: 'string',
        minLength: 1,
        maxLength: uiNavigationLimits.maxTokenChars,
      },
      view: {
        type: 'string',
        minLength: 1,
        maxLength: uiNavigationLimits.maxTokenChars,
      },
      draft: {
        type: 'object',
        properties: {
          field: { type: 'string', enum: [...uiNavigationEditableFields] },
          targetRef: { type: 'string', minLength: 1, maxLength: uiNavigationLimits.maxTokenChars },
          text: { type: 'string', minLength: 1, maxLength: uiNavigationLimits.maxDraftChars },
          expectedDraftRevision: { type: 'string', minLength: 1, maxLength: uiNavigationLimits.maxTokenChars },
        },
        required: ['text'],
        additionalProperties: false,
      },
      draftUndo: {
        type: 'object',
        properties: {
          field: { type: 'string', enum: [...uiNavigationEditableFields] },
          targetRef: { type: 'string', minLength: 1, maxLength: uiNavigationLimits.maxTokenChars },
          expectedDraftRevision: { type: 'string', minLength: 1, maxLength: uiNavigationLimits.maxTokenChars },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
  wakeRefusal: () =>
    'Jarvis UI navigation is only available during an authenticated interactive session on a connected app. Nothing was changed.',
  execute: async (rawInput, request, signal) => {
    const binding = resolveTurnBinding(request);
    const isInteractivePiTurn = request.jarvisPi === 'turn';
    const isDirectOwner = request.principal?.objectId.toLowerCase() === request.server.ownerObjectId.toLowerCase();
    if ((!isInteractivePiTurn && !isDirectOwner) || !binding) {
      throw new ToolRefusal(
        'Jarvis UI navigation is only available on an authenticated bound foreground Jarvis app session. Nothing was changed.',
      );
    }
    const bound = request.server.uiNavigation.getBoundSession(binding.ownerId, binding.sessionId);
    if (!bound) {
      throw new ToolRefusal(
        'Jarvis UI navigation is not negotiated for this session. Nothing was changed.',
      );
    }

    return executeUiNavigationToolRequest({
      app: request.server,
      ownerId: binding.ownerId,
      sessionId: binding.sessionId,
      turnId: binding.turnId,
      ...(binding.deviceInstanceId ? { deviceInstanceId: binding.deviceInstanceId } : {}),
      ...(binding.bindingToken ? { bindingToken: binding.bindingToken } : {}),
      rawInput,
      signal,
    });
  },
};
