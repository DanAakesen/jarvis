import { selectedMailForMessage, verifySelection } from '../google/mail-selection.js';
import { backendLogAuthorizationSchema } from '../operations/backend-log-authorization.js';
import { randomUUID } from 'node:crypto';
import { generatedViewSchema, isGeneratedView, type JarvisToolCallStatus } from '@jarvis/contracts';
import { isOpenedUnverifiedBrowserResult } from './browser-agent.js';
import { pcTurn, isChromeStep, paneRequests } from '../pc/pc-tools.js';
import { classifyResult, classifyResultStatus, receiptOutcome } from '../pi/action-outcome.js';
import { isPiDispatch } from './pi-authority.js';
import type { BackendModule } from '../modules.js';
import { calendarTravelGap, confirmToolCall, isOpenedUnverifiedPcResult, unexpectedToolFailure, type ToolCallOutcome } from './tool-calls.js';
import { declaredEffectOf, dispatchFieldsOf, effectOf, isCurrentAssistantTool, ToolFailure, ToolRefusal } from './tool-registry.js';
import { registerSettingsRoutes } from './settings.js';
import {
  draftMessageTool, messageDraftAudit, messageDraftWords, registerMessageDraftReceipt, releaseMessageDraftReceipts,
} from './messages.js';
import { registerSettingsLocationRoutes } from './settings-location.js';
import { registerVoiceSettingsRoutes } from '../voice/settings.js';
import { registerPiBudgetRoutes } from '../pi/budget-settings.js';
import { setThemeTool } from './theme.js';
import { registerNowRoutes } from './now.js';
import { getUsageTool, registerUsageRoutes } from './usage.js';
import { registerUsageBillingRoutes } from './usage-billing.js';
import { setJarvisModelTool } from './model-tools.js';
import { getCurrentLocationTool, getSettingsTool, updateProfileTool, updateSettingsTool } from './settings-tools.js';
import { proactiveXWatchTool } from '../proactive/x-watch-tool.js';
import { renewCredentialTool } from './credential-tools.js';
import { manageFoundryAgentTool } from './foundry-agents.js';
import { manageModelDeploymentTool, registerModelDeploymentRoutes } from './model-deployments.js';
import { getStatusSummaryTool } from './status.js';
import { getSystemHealthTool } from './system-health.js';
import { generatedViewValidationOptions } from './generated-view-validation.js';
import { appleMapsTool } from './apple-maps.js';
import { workspaceCommandTool, registerWorkspaceCommandRoutes } from './workspace-commands.js';
import { controlWindowsTool } from './windows-control-tool.js';
import { addWindowsPassageToDraftTool } from './windows-passage-tool.js';
import { navigateJarvisUiTool } from '../ui-navigation/tool.js';
import { registerUiNavigationRoutes } from '../ui-navigation/routes.js';
import { readWindowTool } from './read-window.js';
import { cancelJobTool, getJobTool, listJobsTool, registerJobRoutes } from './jobs.js';
import { findChatReflexReplay } from './reflex.js';
import {
  isWindowsActionsBlockedForMessage,
  isWindowsScopeUnboundForMessage,
  movesOwnerScreen,
  scrollStopCue,
  scrollStopCueForMessage,
  sharedVoiceTab,
  toolCancel,
  windowsActionsBlockedToolRefusal,
  windowsActionsBlockedTurn,
  windowsOriginForMessage,
  windowsTurn,
  windowsUnboundTurn,
} from './windows-origin.js';
import { phoneOriginForMessage, phoneTurn } from './phone-origin.js';
import { sharedScreenForMessage } from './shared-screen.js';
import { executePhoneTool } from '../phone/approval.js';
import { systemSmokeHttpResponse, systemSmokeResponseSchema, systemStatusResponseSchema } from '../system-status.js';
import { toolArgumentRefusal, unexpectedToolArgument } from './tool-arguments.js';
import { startWorkPresentation, type PresentationOutcome } from './work-presentation.js';
import { archiveVoiceWindow, voiceWindowTurn } from './chat-blocks.js';
import {
  extractCalendarResultTitles,
  nativeResultTurn,
  visualAttachedNote,
  type NativeResultTurnContext,
  type VoiceCalendarArchiveInput,
} from './native-results.js';
import { withConfirmationTurn } from './owner-interactions.js';
import { safeErrorFields } from '../logging.js';

const readOnlyToolsWithoutMessage = new Set(['memory_search', 'vault_search', 'vault_read']);
const smokeTools = new Set(['get_system_health', 'github_read', 'list_jobs', 'workspace_command']);

function smokeToolAllowed(toolName: string, input: unknown): boolean {
  if (!smokeTools.has(toolName)) return false;
  if (toolName === 'github_read') {
    return isObject(input) && input.operation === 'issue_get' && input.number === 700 &&
      Object.keys(input).every((key) => ['operation', 'number'].includes(key));
  }
  if (toolName === 'workspace_command') {
    return isObject(input) && input.operation === 'navigate' && input.page === 'settings';
  }
  if (toolName === 'get_system_health') {
    return isObject(input) && ['list_capabilities', 'confirmation_test'].includes(String(input.operation)) &&
      Object.keys(input).every((key) => key === 'operation');
  }
  return toolName === 'list_jobs';
}

// Keep deletable memory content, free-text Windows control requests, and UI draft text out of the durable generic tool-call audit.
function auditToolArguments(toolName: string, value: unknown): unknown {
  if (toolName.startsWith('memory_')) return {};
  if (toolName === 'control_windows' || toolName === 'navigate_jarvis_ui') return { redacted: true };
  return value;
}

function auditToolResult(toolName: string, outcome: ToolCallOutcome, result: unknown): unknown {
  if (toolName === 'control_windows' || toolName === 'navigate_jarvis_ui') {
    if (!isObject(result)) return { redacted: true };
    return {
      redacted: true,
      ...(typeof result.ok === 'boolean' ? { ok: result.ok } : {}),
      ...(typeof result.status === 'string' ? { status: result.status } : {}),
      ...(typeof result.outcome === 'string' ? { outcome: result.outcome } : {}),
      ...(typeof result.action === 'string' ? { action: result.action } : {}),
      ...(typeof result.tool === 'string' ? { tool: result.tool } : {}),
      ...(typeof result.dispatched === 'boolean' ? { dispatched: result.dispatched } : {}),
      ...(result.alreadyExecuted === true ? { alreadyExecuted: true } : {}),
    };
  }
  if (toolName === 'image_generation') {
    const artifactId = isObject(result) && typeof result.artifactId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(result.artifactId)
      ? result.artifactId
      : undefined;
    return outcome === 'ok' && artifactId ? { artifactId } : {};
  }
  if (!toolName.startsWith('memory_')) return result;
  return {
    confirmation: outcome === 'ok'
      ? 'Memory operation completed.'
      : outcome === 'refused'
        ? 'Memory operation was refused.'
        : 'Memory operation failed.',
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const coreModule: BackendModule = {
  id: 'core',
  tools: [setThemeTool, getCurrentLocationTool, draftMessageTool, getSettingsTool, updateSettingsTool, updateProfileTool, proactiveXWatchTool, renewCredentialTool, setJarvisModelTool, manageModelDeploymentTool, manageFoundryAgentTool, getStatusSummaryTool, getSystemHealthTool, workspaceCommandTool, controlWindowsTool, addWindowsPassageToDraftTool, navigateJarvisUiTool, appleMapsTool, readWindowTool, listJobsTool, getJobTool, cancelJobTool, getUsageTool],
  registerRoutes: async (app) => {
    await registerSettingsRoutes(app);
    registerSettingsLocationRoutes(app);
    registerVoiceSettingsRoutes(app, { runtimeStartupGreetingDefault: app.voiceStartupGreetingDefault });
    registerPiBudgetRoutes(app);
    registerModelDeploymentRoutes(app);
    registerNowRoutes(app);
    await registerUsageRoutes(app);
    registerUsageBillingRoutes(app);
    registerWorkspaceCommandRoutes(app);
    registerMessageDraftReceipt(app);
    registerUiNavigationRoutes(app);
    registerJobRoutes(app);
    app.get('/database/status', {
      schema: { response: { 200: { type: 'object', properties: { waking: { type: 'boolean' } }, required: ['waking'], additionalProperties: false } } },
    }, async (_request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return { waking: app.databaseStatus() };
    });
    app.get('/status', { schema: { response: {
      200: systemStatusResponseSchema,
      401: {
        type: 'object',
        properties: { error: { type: 'string', const: 'Unauthorized' } },
        required: ['error'],
        additionalProperties: false,
      },
    } } }, async (request, reply) => {
      if (!request.principal) return reply.code(401).send({ error: 'Unauthorized' });
      reply.header('Cache-Control', 'no-store');
      const [snapshot, vaultMirror] = await Promise.all([
        app.systemStatusReader.read(),
        app.vaultMirrorStatusReader?.readForStatus(),
      ]);
      return {
        ...snapshot,
        ...(vaultMirror ? { vaultMirror } : {}),
        ...(snapshot.smoke ? { smoke: systemSmokeHttpResponse(snapshot.smoke) } : {}),
      };
    });
    app.get('/status/smoke', {
      config: { jarvisDeploySmoke: true },
      schema: { response: {
        200: { ...systemSmokeResponseSchema, properties: { ...systemSmokeResponseSchema.properties, backendLogAuthorization: backendLogAuthorizationSchema } },
        401: {
          type: 'object',
          properties: { error: { type: 'string', const: 'Unauthorized' } },
          required: ['error'],
          additionalProperties: false,
        },
      } },
    }, async (request, reply) => {
      if (!request.principal && !request.deployPrincipal) return reply.code(401).send({ error: 'Unauthorized' });
      reply.header('Cache-Control', 'no-store');
      const [report, observations] = await Promise.all([
        app.systemSmokeReader.run(), app.backendLogAuthorizationProbe?.read(),
      ]);
      for (const entry of report.entries) {
        request.log.info({
          checkId: entry.id, status: entry.status, reason: entry.reason,
        }, 'system.smoke_check');
      }
      return { ...systemSmokeHttpResponse(report), ...(observations ? { backendLogAuthorization: observations } : {}) };
    });
    app.get('/health', {
      schema: { response: { 200: { type: 'object', properties: { status: { type: 'string', const: 'ok' } }, required: ['status'], additionalProperties: false } } },
    }, async (_request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return { status: 'ok' };
    });
    app.get('/me', {
      schema: {
        response: {
          200: {
            type: 'object',
            properties: { name: { type: 'string', minLength: 1, maxLength: 200 } },
            required: ['name'],
            additionalProperties: false,
          },
          401: {
            type: 'object',
            properties: { error: { type: 'string', const: 'Unauthorized' } },
            required: ['error'],
            additionalProperties: false,
          },
        },
      },
    }, async (request, reply) => {
      if (!request.principal) return reply.code(401).send({ error: 'Unauthorized' });
      return { name: request.principal.displayName };
    });
    app.get('/tools', { config: { jarvisAgent: true } }, async (request, reply) => {
      const smoke = request.headers['x-jarvis-smoke'] === 'true';
      if (smoke && !request.agentPrincipal) return reply.code(403).send({ error: 'Smoke tools are unavailable' });
      return app.jarvisTools.list()
        .filter(({ name }) => isCurrentAssistantTool(name) && (!smoke || smokeTools.has(name)))
        .map(({ name, description, inputSchema, execution }) => ({
          name, description, inputSchema, ...(execution ? { execution } : {}),
        }));
    });
    // Only Health is advertised. Retain the old tool HTTP addresses for cached clients.
    const toolRoutes = app.jarvisTools.list().flatMap(tool => {
      const legacy = tool.name === 'health_history' ? 'daily_health_history'
        : tool.name === 'health_summary' ? 'daily_health_summary' : `daily_${tool.name.slice(7)}`;
      const names = tool.moduleId === 'health' && tool.name.startsWith('health_') ? [tool.name, legacy] : [tool.name];
      return names.map(routeName => ({ tool, routeName }));
    });
    for (const { tool, routeName } of toolRoutes) {
      app.post(`/tools/${routeName}`, {
        config: { jarvisAgent: true },
        ...(tool.bodyLimit ? { bodyLimit: tool.bodyLimit } : {}),
        schema: { body: tool.inputSchema },
        preValidation: async (request, reply) => {
          if (toolCancel.getStore()?.aborted) return reply.code(408).send({ error: 'Turn ended before dispatch' });
          // Fastify otherwise silently removes unknown root properties.
          const error = unexpectedToolArgument(request.body, tool.inputSchema) ??
            (tool.validateInput?.(request.body) === false
              ? { keyword: 'schema', instancePath: '', schemaPath: '#/strictInput', params: {} }
              : undefined);
          if (error) {
            app.systemHealthDiagnostics.record('invalid');
            const result = toolArgumentRefusal(tool, error, request.log, { input: request.body, app });
            return reply.send({ tool: tool.name, outcome: 'refused', result, confirmation: confirmToolCall(tool.name, 'refused', result) });
          }
        },
        errorHandler: (error, request, reply) => {
          if (!error.validation || error.validationContext !== 'body') return reply.send(error);
          app.systemHealthDiagnostics.record('invalid');
          const result = toolArgumentRefusal(tool, error.validation, request.log, { input: request.body, app });
          return reply.code(200).send({
            tool: tool.name, outcome: 'refused', result, confirmation: confirmToolCall(tool.name, 'refused', result),
          });
        },
      }, async (request, reply) => {
        const smoke = request.headers['x-jarvis-smoke'] === 'true';
        if (smoke && (!request.agentPrincipal || !smokeToolAllowed(tool.name, request.body))) {
          return reply.code(403).send({ error: 'Tool is unavailable to the read-only smoke role' });
        }
        // A PI brain wake has no owner message. Only the agent principal may say so; the brain's own tools prove the wake themselves.
        const brain = typeof request.headers['x-jarvis-brain'] === 'string';
        const piHeader = request.headers['x-jarvis-pi'];
        if ((brain || piHeader !== undefined) && !isPiDispatch(request)) {
          return reply.code(403).send({ error: 'Tool is unavailable to a background wake' });
        }
        if (piHeader === 'turn' || piHeader === 'wake') request.jarvisPi = piHeader;
        const messageHeader = request.headers['x-jarvis-message-id'];
        const voiceItemHeader = request.headers['x-jarvis-voice-item-id'];
        const phoneSessionHeader = request.headers['x-jarvis-phone-session-id'];
        if (phoneSessionHeader !== undefined &&
            (typeof phoneSessionHeader !== 'string' ||
             !/^[1-9]\d{0,18}$/u.test(phoneSessionHeader) ||
             BigInt(phoneSessionHeader) > 9_223_372_036_854_775_807n)) {
          return reply.code(403).send({ error: 'Phone session unavailable' });
        }
        const phoneSessionId = typeof phoneSessionHeader === 'string' ? phoneSessionHeader : undefined;
        let messageId = typeof messageHeader === 'string' ? messageHeader : undefined;
        if (messageHeader === undefined && typeof voiceItemHeader === 'string' &&
            /^[A-Za-z0-9_-]{1,128}$/u.test(voiceItemHeader)) {
          messageId = await app.conversationStore?.getDanMessageIdBySourceItemId(voiceItemHeader) ?? undefined;
        }
        const validMessageId = messageId !== undefined &&
          /^[1-9]\d{0,18}$/u.test(messageId) && BigInt(messageId) <= 9_223_372_036_854_775_807n;
        const unrecordedRead = messageId === undefined && request.agentPrincipal !== null &&
          (readOnlyToolsWithoutMessage.has(tool.name) || smoke || brain);
        if (!validMessageId && !unrecordedRead) {
          return reply.code(400).send({ error: 'Invalid message ID' });
        }
        if (messageHeader === undefined && messageId !== undefined && validMessageId) {
          request.jarvisMemorySourceMessageId = messageId;
        }
        // The page Dan shares with a chat message belongs to the PI turn for that message, never to anything a caller sends.
        // When a Windows turn fell back to PI for safe conversation only (unclassified pre-dispatch failure or close noncommand),
        // Windows app, browser, and PC action tools are blocked server-side and refused with an audit record.
        const windowsActionsBlocked = validMessageId
          ? isWindowsActionsBlockedForMessage(app.ownerObjectId, messageId!)
          : undefined;
        const windowsOrigin = windowsActionsBlocked === undefined && request.jarvisPi === 'turn' && validMessageId
          ? windowsOriginForMessage(app.ownerObjectId, messageId!)
          : undefined;
        const phoneOrigin = !windowsOrigin && windowsActionsBlocked === undefined && request.jarvisPi === 'turn' && validMessageId
          ? phoneOriginForMessage(app.ownerObjectId, messageId!, tool.name)
          : undefined;
        const selectedMail = windowsOrigin?.mail ?? (request.jarvisPi === 'turn' && validMessageId
          ? selectedMailForMessage(app.ownerObjectId, messageId!) : undefined);
        const sharedScreen = windowsActionsBlocked === undefined
          ? (sharedVoiceTab(windowsOrigin) ??
            (request.jarvisPi === 'turn' && validMessageId ? sharedScreenForMessage(messageId!) : undefined))
          : undefined;
        if (sharedScreen) {
          request.requireSharedScreenContext = true;
          request.sharedScreenContext = sharedScreen;
        }
        if (validMessageId && !app.toolCallStore) return reply.code(503).send({ error: 'Tool execution unavailable' });
        if (windowsActionsBlocked === undefined && validMessageId && phoneSessionId === undefined && voiceItemHeader === undefined &&
            (tool.reflexSafe || tool.name === 'workspace_command' || tool.name === 'browser_do_shared')) {
          const reflex = await findChatReflexReplay(messageId!, tool.name, request.body);
          if (reflex) {
            return {
              tool: tool.name,
              outcome: reflex.outcome,
              result: reflex.result,
              confirmation: reflex.note,
            };
          }
        }

        // The turn can end in preHandler or while resolving the owner message or an earlier receipt.
        const turnSignal = toolCancel.getStore();
        if (turnSignal?.aborted) return reply.code(408).send({ error: 'Turn ended before dispatch' });
        const activityId = randomUUID();
        // The PI door says a call belongs to a spoken turn; only its in-process identity gets this far with a PI header.
        const source = voiceItemHeader !== undefined || (piHeader === 'turn' && request.headers['x-jarvis-pi-channel'] === 'voice') ? 'voice' : 'chat';
        const activityMessage = validMessageId ? { messageId: messageId! } : {};
        const activity = (type: 'tool-call-started' | 'tool-call-finished' | 'failed', outcome?: ToolCallOutcome,
          details?: { status?: JarvisToolCallStatus; outcomeUnknown?: true; itemNames?: string[]; incomplete?: true }) => {
          if (type === 'tool-call-started') {
            app.jarvisActivityHub.publish({ type, activityId, source, toolName: tool.name, ...activityMessage });
          } else if (type === 'tool-call-finished') {
            app.jarvisActivityHub.publish({
              type, activityId, source, toolName: tool.name, outcome: outcome ?? 'error',
              ...details,
              ...activityMessage,
            });
          } else {
            app.jarvisActivityHub.publish({ type, activityId, source });
          }
        };
        if (validMessageId) activity('tool-call-started');
        const controller = new AbortController();
        const abortOnRequest = () => controller.abort();
        const abortOnClose = () => {
          if (!reply.raw.writableEnded) controller.abort();
        };
        request.raw.once('aborted', abortOnRequest);
        reply.raw.once('close', abortOnClose);
        // Only screen controls follow turn cancellation once execution has started.
        const cancel = movesOwnerScreen(tool) ? turnSignal : undefined;
        if (cancel?.aborted) controller.abort();
        else cancel?.addEventListener('abort', abortOnRequest, { once: true });
        const isVoiceTurn = request.jarvisPi === 'turn' && request.headers['x-jarvis-pi-channel'] === 'voice' && validMessageId;
        const carPlay = request.jarvisPi === 'turn' && request.headers['x-jarvis-pi-channel'] === 'voice' &&
          request.headers['x-jarvis-voice-surface'] === 'carplay';
        const presentationSurface = carPlay
          ? 'carplay'
          : isVoiceTurn || voiceItemHeader !== undefined || phoneSessionId !== undefined
            ? 'voice'
            : 'chat';
        const presentation = smoke || brain || windowsActionsBlocked !== undefined
          ? undefined
          : windowsTurn.run(windowsOrigin, () => phoneTurn.run(phoneOrigin, () => startWorkPresentation(tool.name, request.body, request, activityId,
            messageId ?? (typeof voiceItemHeader === 'string' ? voiceItemHeader : activityId), controller.signal,
            presentationSurface)));
        const archiveVoiceResult = (isVoiceTurn || (voiceItemHeader !== undefined && validMessageId)) && phoneSessionId === undefined;
        const nativeTurnContext: NativeResultTurnContext | undefined = validMessageId && !smoke && !brain
          ? { ownerId: app.ownerObjectId, turnId: messageId!, staged: [], deletedCalendarEvents: [] }
          : undefined;
        const effect = declaredEffectOf(tool, request.body);
        let outcome: ToolCallOutcome = 'ok';
        let result: unknown;
        // `automaticVisual`: Jarvis derived a visual from this result (a task card, a usage summary). `attachedVisual`: any visual for Dan.
        let automaticVisual = false;
        let attachedVisual = false;
        let phoneVisual: PresentationOutcome | undefined;
        let committedCalendarResult: VoiceCalendarArchiveInput | undefined;
        let dispatched = false;
        try {
          const blockedRefusal = windowsActionsBlocked !== undefined
            ? windowsActionsBlockedToolRefusal(tool, request.body)
            : undefined;
          if (blockedRefusal) {
            throw new ToolRefusal(blockedRefusal);
          }
          if (selectedMail) await verifySelection(request, selectedMail, tool, controller.signal);
          // Mail verification and phone confirmation can both yield. Check again in the callback that actually
          // starts the tool. Once it starts, its own result decides what happened, even if Stop arrives.
          const dispatch = async () => {
            turnSignal?.throwIfAborted();
            controller.signal.throwIfAborted();
            dispatched = true;
            return tool.execute(request.body, request, controller.signal);
          };
          const execute = async () => phoneSessionId === undefined
            ? dispatch()
            : executePhoneTool({
              tool,
              sessionId: phoneSessionId,
              callerId: app.ownerObjectId,
              store: app.phoneSessionStore,
              notifications: app.ownerInteractions,
              signal: controller.signal,
              execute: dispatch,
            });
          const withNativeTurn = nativeTurnContext
            ? () => nativeResultTurn.run(nativeTurnContext, execute)
            : execute;
          const withVoiceTurn = isVoiceTurn
            ? () => voiceWindowTurn.run({ app, turnId: messageId!, carPlay }, withNativeTurn) : withNativeTurn;
          const blockedContext = windowsActionsBlocked !== undefined
            ? { ownerId: app.ownerObjectId, reason: windowsActionsBlocked }
            : undefined;
          const unboundContext = request.jarvisPi === 'turn' && validMessageId &&
            isWindowsScopeUnboundForMessage(app.ownerObjectId, messageId!)
            ? { ownerId: app.ownerObjectId }
            : undefined;
          const run = () => windowsActionsBlockedTurn.run(blockedContext, () => windowsUnboundTurn.run(unboundContext, withVoiceTurn));
          // PI's browser tools stop only the scroll that ran when Dan's message was accepted, or one this turn started.
          const stopCue = windowsOrigin ? scrollStopCueForMessage(messageId!) : undefined;
          result = validMessageId
            ? await windowsTurn.run(windowsOrigin, () => scrollStopCue.run(stopCue,
              () => phoneTurn.run(phoneOrigin, () => withConfirmationTurn(messageId!, run))))
            : await run();
          if (smoke && tool.name === 'github_read') {
            const issue = isObject(result) ? result : {};
            result = {
              ...(typeof issue.number === 'number' ? { number: issue.number } : {}),
              ...(typeof issue.title === 'string' ? { title: issue.title.slice(0, 500) } : {}),
            };
          }
          if (isObject(result) && result.type === 'generated-view') {
            const validateView = request.compileValidationSchema(generatedViewSchema, 'body');
            if (!validateView(result.view) || !isGeneratedView(result.view, {
              ...generatedViewValidationOptions(app),
            })) throw new Error('Tool returned an invalid generated view');
          }
          const serialized = JSON.stringify(result);
          if (serialized === undefined || Buffer.byteLength(serialized) > 1024 * 1024) {
            throw new Error('Tool result is not serializable or exceeds the size limit');
          }
        } catch (error) {
          if (!dispatched && (turnSignal?.aborted || controller.signal.aborted)) {
            outcome = 'refused';
            result = { refused: 'Turn ended before dispatch' };
          } else if (error instanceof ToolRefusal && !controller.signal.aborted) {
            outcome = 'refused';
            result = { refused: error.message, ...dispatchFieldsOf(error) };
          } else if (error instanceof ToolFailure && !controller.signal.aborted) {
            outcome = 'error';
            result = { error: error.message, ...(error.outcomeUnknown ? { outcomeUnknown: true } : {}), ...dispatchFieldsOf(error) };
          } else {
            const unexpected = unexpectedToolFailure(error, controller.signal.aborted, effectOf(tool, request.body));
            outcome = 'error';
            result = unexpected.result;
            request.log.warn({ tool: tool.name, ...unexpected.log }, 'tool.execution_failed');
          }
        } finally {
          if (outcome === 'error') app.systemHealthDiagnostics.record('failed');
          if (outcome === 'ok' && nativeTurnContext) {
            const committed = app.nativeResults?.recordToolResult({
              ownerId: nativeTurnContext.ownerId,
              turnId: nativeTurnContext.turnId,
              toolName: tool.name,
              toolInput: request.body,
              result,
              staged: nativeTurnContext.staged,
              deletedCalendarEvents: nativeTurnContext.deletedCalendarEvents,
            });
            committedCalendarResult = committed?.calendarResult;
            // A task card derives from a write, which always needs its receipt in words, so only a read's summary counts as the answer.
            if (committed?.voiceArchive?.payload?.kind === 'cost') automaticVisual = true;
            if (committedCalendarResult?.payload.kind === 'calendar-schedule') attachedVisual = true;
            // Only a staged calendar visual can be repeated by a model-authored list; a plain read leaves no view.
            if (archiveVoiceResult && committedCalendarResult?.payload.kind === 'calendar-schedule') {
              const titles = extractCalendarResultTitles(result, committedCalendarResult?.fallbackView);
              if (titles) {
                app.nativeResults?.recordVoiceCalendarView(
                  nativeTurnContext.ownerId,
                  nativeTurnContext.turnId,
                  `google-${messageId!}`,
                  titles,
                );
              }
            }
            if (archiveVoiceResult && committed?.voiceArchive && app.conversationStore?.saveVoiceWindow) {
              void archiveVoiceWindow(
                { app, turnId: messageId! },
                committed.voiceArchive.viewId,
                committed.voiceArchive.view,
                committed.voiceArchive.payload,
              ).catch(() => {});
            }
          }
          // Only the phone calendar visual returns a result here: the model is told whether the asking phone showed it.
          phoneVisual = await presentation?.finish(result, outcome === 'ok', archiveVoiceResult ? committedCalendarResult : undefined) ?? undefined;
          request.raw.removeListener('aborted', abortOnRequest);
          reply.raw.removeListener('close', abortOnClose);
          cancel?.removeEventListener('abort', abortOnRequest);
        }
        // A structured Google result can carry verified items for the native calendar even
        // when the overall request failed. Keep those items and report failure before audit.
        if (outcome === 'ok' && isObject(result) && request.jarvisPi !== 'wake') {
          if (tool.name === 'calendar_create_events' && result.status === 'partial' && typeof result.error === 'string') {
            outcome = 'error';
          } else if ((tool.name === 'calendar_create_event' || tool.name === 'mail_send') &&
              result.status === 'unverified' && typeof result.detail === 'string') {
            outcome = 'error';
            result = { ...result, error: result.detail, outcomeUnknown: true };
          }
        }
        if (validMessageId) {
          const toolCallStatus: JarvisToolCallStatus | undefined = outcome === 'ok' &&
            (((tool.name === 'browser_do' || tool.name === 'browser_do_shared') && isOpenedUnverifiedBrowserResult(result)) ||
              isOpenedUnverifiedPcResult(tool.name, result))
            ? 'opened_unverified'
            : undefined;
          // The handler may return or throw after some writes. A batch with
          // completed and rejected items is partial, but has no unknown effect.
          const action = effect === 'action' && outcome !== 'refused' && !toolCallStatus && isObject(result) ? result : undefined;
          const category = action && classifyResult(action);
          const batch = category === 'partial' && Array.isArray(action?.items) && action.items.length > 0
            ? action.items.map((item: unknown) => isObject(item) ? classifyResultStatus(item.status) : undefined)
            : undefined;
          const travelGap = outcome === 'ok' ? calendarTravelGap(tool.name, result) : undefined;
          const unknown = (outcome === 'error' && isObject(result) && result.outcomeUnknown === true) || travelGap === 'unverified' ||
            (batch ? batch.includes('unverified') : category === 'unverified' || category === 'partial' ||
              (outcome === 'ok' && action && tool.receipt && receiptOutcome(tool.receipt, request.body, action).kind === 'unconfirmed'));
          const status: JarvisToolCallStatus | undefined = travelGap || batch?.includes('done_with_proof') ? 'partial'
            : batch && !unknown && batch.every(item => item === 'not_done') ? 'not_completed' : toolCallStatus;
          const work = request.jarvisPi === 'wake' ? undefined : presentation?.evidence(
            outcome === 'ok' ? result : undefined, outcome === 'ok' || status === 'partial' ? committedCalendarResult : undefined,
          );
          const details = {
            ...(status ? { status } : {}),
            ...(unknown ? { outcomeUnknown: true as const } : {}),
          };
          const draft = messageDraftAudit(request, outcome);
          const announce = () => activity('tool-call-finished', outcome, {
            ...details,
            ...(work?.itemNames ? { itemNames: work.itemNames } : {}),
            // The live step carries History's words; a bare success would read as a sent message.
            ...(draft ? { itemNames: [messageDraftWords(draft.messageDraft)!] } : {}),
            ...(outcome === 'ok' && work?.incomplete ? { incomplete: true } : {}),
          });
          // The phone's receipt can settle a stored draft row at once. Announced first, its pending step never follows an outcome.
          if (draft) announce();
          try {
            // Keep the original result status in non-private audits. A tool can
            // report a partial read without having attempted any change.
            const redact = selectedMail || (tool.sensitive && tool.name !== 'image_generation');
            const audit = redact ? { redacted: true, ...details, ...draft } : auditToolResult(tool.name, outcome, result);
            await app.toolCallStore!.record({
              messageId: messageId!,
              tool: tool.name,
              arguments: tool.sensitive || selectedMail ? { redacted: true } : auditToolArguments(tool.name, request.body),
              result: !redact && isObject(audit) && (status || details.outcomeUnknown)
                ? { ...audit, ...(status ? { activityStatus: status } : {}), ...(details.outcomeUnknown ? { outcomeUnknown: true } : {}) }
                : audit,
              outcome,
            }, work);
          } catch (error) {
            // The tool has already run. Failing the reply now would tell the caller that nothing happened and invite a retry of a
            // write that went through, so the reply stays what the tool made it and the lost audit row is reported here.
            request.log.error({ tool: tool.name, outcome, ...safeErrorFields(error) }, 'tool.audit_failed');
          }
          releaseMessageDraftReceipts(request);
          if (!draft) announce();
        }
        const confirmation = confirmToolCall(tool.name, outcome, result, {
          effect,
          ...(tool.receipt ? { receipt: tool.receipt } : {}),
          input: request.body,
        });
        // PI's words stand beside Chrome's account only for what another tool actually produced; a batch that says which
        // items it attempted is such a result even when none succeeded. Otherwise a failed action is told with that account
        // in its own confirmation, and a failed read produced nothing.
        const turn = pcTurn.getStore();
        if (turn && (paneRequests.has(request) || !isChromeStep(tool.name, request.body))) {
          const category = isObject(result) ? classifyResult(result) : undefined;
          if (category !== 'not_done' && (outcome === 'ok' || category === 'partial')) turn.elsewhere = true;
          else if (effect === 'action') (turn.failed ??= new Set()).add(confirmation);
        }
        // Voice counts only a window a client confirmed: a staged card or schedule may exist only in the archive there, and CarPlay
        // has no screen. In Chat every attached visual counts.
        const visual = outcome === 'ok' && !carPlay &&
          (nativeTurnContext?.visual === true || phoneVisual?.shown === true || (presentationSurface === 'chat' && (automaticVisual || attachedVisual)));
        const derivedNote = outcome === 'ok' && !carPlay && automaticVisual && presentationSurface === 'chat' && nativeTurnContext?.visual !== true
          ? ` ${visualAttachedNote}`
          : '';
        const phoneNote = outcome === 'ok' && phoneVisual?.note ? ` ${phoneVisual.note}` : '';
        // What typed Chat shows incompletely must not stand alone. The PI door takes this field off before the model reads it.
        const partialVisual = outcome !== 'ok' || presentationSurface !== 'chat' ? undefined
          : nativeTurnContext?.partialVisual ??
            (committedCalendarResult?.payload.kind === 'calendar-schedule' && !committedCalendarResult.payload.complete
              ? committedCalendarResult.incompleteReason ?? '' : undefined);
        return { tool: tool.name, outcome, result, confirmation: `${confirmation}${derivedNote}${phoneNote}`, ...(visual ? { visual: true } : {}),
          ...(partialVisual !== undefined ? { partialVisual } : {}) };
      });
    }
  },
};
