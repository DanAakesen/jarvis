import type { GithubWebhookMapping } from './github/webhook-mapping.js';
import { readFactoryDelivery } from './factory/delivery-summary.js';
import type { BackendLogAuthorizationProbe } from './operations/backend-log-authorization.js';
import { randomUUID } from 'node:crypto';
import Fastify, { LogController } from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import type { Logger } from 'pino';
import type { SystemSmokeCheckId } from '@jarvis/contracts';
import type { BackgroundJobEvent, JarvisActivityEvent, JarvisVoiceWakeEvent } from '@jarvis/contracts';
import { ConfigurationError, localWebOrigin, type BackendConfig } from './config.js';
import { createLogger, safeErrorFields } from './logging.js';
import { installAuthentication } from './auth/hook.js';
import { installWatchRateLimits } from './auth/watch-rate-limit.js';
import { installConditionalGet } from './conditional-get.js';
import { registerOwnerSessionRoutes } from './auth/session/routes.js';
import type { OwnerSessionService } from './auth/session/service.js';
import { OwnerSessionConnectionRegistry } from './auth/session/connections.js';
import type { TokenVerifier } from './auth/verify.js';
import { coreModule } from './core/index.js';
import { microsoftDecisionDeployment } from './core/decision-provider.js';
import { createEventHub } from './core/event-hub.js';
import type { JarvisActivityHub } from './core/activity.js';
import { BackgroundJobRegistry } from './core/jobs.js';
import type { ToolCallStore } from './core/tool-calls.js';
import { conversationModule } from './core/conversation.js';
import type { ConversationStore } from './core/conversation-store.js';
import type { ConversationAgent } from './core/chat-agent.js';
import type { ReflexClassifier } from './core/reflex.js';
import { createApprovalInterpreter, type ApprovalInterpreter } from './core/approval-interpreter.js';
import type { BrowserAgent } from './core/browser-agent.js';
import { factoryModule } from './factory/index.js';
import type { TaskController, TaskEventHub, TaskEventMessage, TaskStore } from './factory/task-store.js';
import { createGitHubFactoryBoardReader, FactoryBoardCache, type FactoryBoardReader } from './factory/board.js';
import { DeliveryEvidence } from './factory/delivery-evidence.js';
import type { GitHubAppTokenIssuer, GitHubRepositoryCatalog } from './github-app.js';
import type { ProjectStore } from './factory/projects.js';
import { createReleaseHistory, type ReleaseGraphReader, type ReleaseHistory, type ReleaseViewStore } from './factory/release-view.js';
import type { ReleaseTimelineStore } from './factory/release-timeline.js';
import type { ReleaseEvidenceReader } from './github/release-evidence.js';
import type { TestVerdictStore } from './factory/test-verdict-store.js';
import type { RepositoryCreator } from './factory/new-project.js';
import { registerModules, type BackendModule } from './modules.js';
import { registerHealthUploadRoutes,type HealthUploadOptions } from './health/health-upload/server.js';
import { ownerId } from './health/health-upload/contracts.js';
import { HealthProcessingWorker } from './health/health/worker.js';
import type { SqlHealthProcessor } from './health/health/processor.js';
import { registerHealthCapabilityRoutes } from './health/health-upload/capability-routes.js';
import type { SqlHealthCapabilities } from './health/health-upload/sql-capabilities.js';
import { createPiBudgetSettings, type PiBudgetSettings } from './pi/budget-settings.js';
import type { RuntimeModelAssignments, SettingsStore } from './core/settings.js';
import { fallbackModelCatalogue, type ModelCatalogueReader } from './core/model-catalog.js';
import type { CodexCatalogueReader } from './core/codex-model-catalog.js';
import type { NowFeedEventHub, NowFeedStore, NowFeedUpdate } from './core/now.js';
import type { CredentialStatusStore } from './credentials/credential-status.js';
import { SystemHealthDiagnostics } from './core/system-health.js';
import type { runCodexRenewalOnce } from './credentials/codex-renewal.js';
import type { UsageStore } from './core/usage.js';
import type { UsageBilling } from './core/usage-billing.js';
import type { BackgroundJobStore } from './database/background-job-store.js';
import type { SandboxHeartbeat } from './factory/heartbeat.js';
import type { ContainerAppScaler } from './operations/container-app-scale.js';
import { createSleepModule } from './operations/sleep.js';
import type { OwnerInteractionService } from './core/owner-interactions.js';
import type { PhoneSessionStore } from './database/phone-session-store.js';
import type { TaskStatusNotificationStore } from './database/task-status-notification-store.js';
import type { GitHubIssueClient } from './github/issues.js';
import { recordIssueTaskProgress } from './factory/issues.js';
import { WorkspaceCommandBroker } from './core/workspace-commands.js';
import { WindowsAppDecisionTurnLedger } from './core/windows-app-decision-adapter.js';
import { UiNavigationBroker } from './ui-navigation/index.js';
import type { DecisionResolver } from './core/decision-provider.js';
import type { AppleMapsServer } from './core/apple-maps-server.js';
import type { WorkspaceHtmlArtifactStore } from './database/workspace-html-artifact-store.js';
import type { ConversationAttachmentStore } from './database/conversation-attachment-store.js';
import type { AppearanceBackdropStore } from './database/appearance-backdrop-store.js';
import type { ConversationSummaryStore } from './database/conversation-summary-store.js';
import { startConversationAttachmentCleanupJob } from './core/conversation-attachment-cleanup.js';
import { createTaskStatusNotificationHandler } from './factory/task-status-notifications.js';
import type { FoundryAgentAdmin } from './core/foundry-agents.js';
import type { ModelDeploymentWorkflow } from './core/model-deployments.js';
import {
  createSystemSmokeReader, createSystemStatusReader, type SystemSmokeReader, type SystemStatusProbe,
  type SystemStatusReader,
} from './system-status.js';
import { registerWebSocketPlugin } from './websocket.js';
import { registerActivityKitRoutes, type ActivityKitServices } from './push/activitykit-routes.js';
import {
  registerApprovalNotificationRoutes,
  type ApprovalNotificationServices,
} from './push/approval-notifications.js';
import type {
  ReplyNotificationInput,
  ReplyNotificationWorker,
} from './push/reply-notifications.js';
import type { BrowserConfirmation } from './core/owner-interactions.js';
import { installWatchTranscriptionDeadline, registerWatchTranscriptionRoute } from './voice/watch-routes.js';
import type { VoiceLiveServerOptions } from './voice/settings.js';
import type { WatchTranscriber } from './voice/watch-transcription.js';
import type { WatchCredentials } from './auth/watch-credential.js';
import { installInboxCaptureLimits } from './auth/inbox-rate-limit.js';
import type { InboxCaptureCredentials } from './auth/inbox-capture-credential.js';
import type { PiAuth } from './auth/pi-credential.js';
import { ChatBlockBuffer } from './core/chat-blocks.js';
import { WorkContext } from './core/work-context.js';
import { DraftHandoffs } from './core/draft-handoff.js';
import { addBackgroundOwnerWork, createOwnerWork, type OwnerWorkRegistry } from './core/owner-work.js';
import type { CallPresence } from './core/call-presence.js';
import { NativeResultBuffer } from './core/native-results.js';

export interface BuildAppOptions {
  readonly watchTranscriber?: WatchTranscriber;
  readonly watchCredentials?: WatchCredentials;
  /** Present only when the inbox is enabled: installs the capture route's early rate limits and its write-only credential check. */
  readonly inboxCapture?: { readonly credentials?: InboxCaptureCredentials };
  readonly proactiveConversationContext?: import('./proactive/conversation-context.js').ProactiveConversationContext;
  readonly activityKit?: ActivityKitServices;
  readonly approvalNotifications?: ApprovalNotificationServices;
  readonly notifyApproval?: (confirmation: BrowserConfirmation) => void | Promise<void>;
  readonly awaitReplyNotificationApproval?: (turnMessageId: string) => Promise<void>;
  readonly notifyReply?: (reply: ReplyNotificationInput) => void;
  readonly replyNotificationWorker?: ReplyNotificationWorker;
  /** Test-only PI chat engine: its in-process credentials and the agent a turn that selects PI streams from. */
  readonly piAuth?: PiAuth;
  readonly piAgent?: ConversationAgent;
  readonly managedRuntime?: import('./core/managed-runtime-routes.js').ManagedRuntimeServices;
  /** Supplied only after managed definition, settings and application-policy verification. */
  readonly conversationRuntimeTests?: import('./core/runtime-test-availability.js').ConversationRuntimeTestReader;
  readonly databaseStatus?: () => boolean;
  readonly auth?: TokenVerifier;
  readonly nutritionExportAuth?: import('./health/nutrition-export/auth.js').NutritionExportCredentialVerifier;
  /** Default-off health upload composition; production supplies it only behind JARVIS_HEALTH_UPLOAD_ENABLED. */
  readonly healthUpload?: HealthUploadOptions;
  /** Owner session service; production supplies it only behind JARVIS_OWNER_SESSION_ENABLED. Ignored while the switch is off. */
  readonly ownerSessions?: OwnerSessionService;
  readonly healthProcessor?: Pick<SqlHealthProcessor, 'processNext'>;
  readonly healthCapabilities?: SqlHealthCapabilities;
  readonly modules?: readonly BackendModule[];
  readonly projectStore?: ProjectStore;
  readonly projectPolicyChanged?: (projectId: string) => Promise<void>;
  readonly releaseViewStore?: ReleaseViewStore;
  readonly releaseTimelineStore?: ReleaseTimelineStore;
  /** Replaces the GitHub reader of release jobs and changes; the app's GitHub App tokens are used otherwise. */
  readonly releaseEvidenceReader?: ReleaseEvidenceReader;
  readonly testVerdictStore?: TestVerdictStore;
  readonly releaseGraphReader?: ReleaseGraphReader;
  readonly projectRepositoryCreator?: RepositoryCreator;
  readonly toolCallStore?: ToolCallStore;
  readonly taskStore?: TaskStore;
  readonly githubAppTokenIssuer?: GitHubAppTokenIssuer;
  readonly githubIssueClient?: GitHubIssueClient;
  readonly issueProgressBoardUrl?: string;
  readonly factoryBoardReader?: FactoryBoardReader;
  readonly githubRepositoryCatalog?: GitHubRepositoryCatalog;
  readonly taskController?: TaskController;
  readonly eventHub?: TaskEventHub;
  readonly settingsStore?: SettingsStore;
  readonly modelCatalogue?: ModelCatalogueReader;
  readonly codexModelCatalogue?: CodexCatalogueReader;
  readonly runtimeModelAssignments?: () => RuntimeModelAssignments;
  readonly foundryAgentAdmin?: FoundryAgentAdmin | null;
  readonly piSettings?: import('./pi/settings.js').PiSettingsService | null;
  readonly piBackgroundSettings?: import('./pi/background-settings.js').PiBackgroundSettingsService | null;
  readonly modelDeploymentWorkflow?: ModelDeploymentWorkflow | null;
  readonly credentialStatusStore?: CredentialStatusStore;
  readonly renewCodexCredential?: () => ReturnType<typeof runCodexRenewalOnce>;
  readonly usageStore?: UsageStore;
  /** Which of Dan's calls are running, across processes; absent without a database. */
  readonly callPresence?: CallPresence;
  /** Azure bill and GitHub limits for Usage (#2300); absent answers "not connected". */
  readonly usageBilling?: UsageBilling;
  readonly backgroundJobStore?: BackgroundJobStore;
  readonly onEmbeddingModelChanged?: (jobs: BackgroundJobRegistry) => Promise<void>;
  readonly onCalendarWorkMirrorChanged?: (jobs: BackgroundJobRegistry) => Promise<void>;
  /** Runs in the background after a save that changes a Factory status colour. */
  readonly onFactoryColoursChanged?: () => void;
  readonly nowFeedStore?: NowFeedStore;
  readonly nowEventHub?: NowFeedEventHub;
  readonly jarvisActivityHub?: JarvisActivityHub;
  readonly conversationStore?: ConversationStore;
  readonly conversationAttachments?: ConversationAttachmentStore;
  readonly appearanceBackdrop?: AppearanceBackdropStore;
  readonly conversationSummaryStore?: ConversationSummaryStore;
  readonly attachmentVision?: {
    (image: Buffer, contentType: string, signal: AbortSignal): Promise<string>;
  };
  readonly onConversationSessionEnded?: (sessionId: string) => void;
  readonly sandboxHeartbeat?: SandboxHeartbeat;
  readonly conversationAgent?: ConversationAgent;
  readonly reflexClassifier?: ReflexClassifier;
  /** Decides what a verified Dan reply means for a staged action. Defaults to the deterministic fast path only. */
  readonly approvalInterpreter?: ApprovalInterpreter;
  readonly browserAgent?: BrowserAgent;
  readonly containerAppScaler?: ContainerAppScaler | null;
  readonly ownerInteractions?: OwnerInteractionService | null;
  readonly phoneSessionStore?: PhoneSessionStore | null;
  readonly taskStatusNotificationStore?: TaskStatusNotificationStore | null;
  readonly workspaceCommands?: WorkspaceCommandBroker;
  /** Shared per-app turn ledger for once-only Windows v2 fast-path dispatch across Chat and Voice (#2563). */
  readonly windowsAppTurnLedger?: WindowsAppDecisionTurnLedger;
  /** Contextual Jarvis UI navigation broker for iPhone and Windows sessions (#2611). */
  readonly uiNavigation?: UiNavigationBroker;
  /** Optional single-attempt Decision provider for ambiguous UI navigation disambiguation (#2611). */
  readonly uiNavigationDecisionProvider?: DecisionResolver;
  /** Canonical IANA time zone for owner-relative date resolution (defaults to config.googleTimeZone ?? 'Europe/Copenhagen'). */
  readonly ownerTimeZone?: string;
  /** Shared PI monthly budget settings resolver/editor for `/settings/pi-budget` and PI admission/status. */
  readonly piBudgetSettings?: PiBudgetSettings;
  /** Deployed PI monthly cap in DKK used when `piBudgetSettings` is not supplied directly. */
  readonly piDefaultMonthlyCapDkk?: number;
  /** Apple Maps Server API; production supplies it only when the APPLE_MAPS_* settings are present. */
  readonly appleMapsServer?: AppleMapsServer;
  readonly workspaceHtmlArtifacts?: Pick<WorkspaceHtmlArtifactStore, 'read'> & Partial<Pick<WorkspaceHtmlArtifactStore, 'readVersion' | 'create'>>;
  readonly systemStatusReader?: SystemStatusReader;
  readonly vaultMirrorStatusReader?: import('./vault-mirror-status.js').VaultMirrorStatusReader;
  readonly systemSmokeProbes?: Partial<Record<SystemSmokeCheckId, SystemStatusProbe>>;
  readonly backendLogAuthorizationProbe?: BackendLogAuthorizationProbe;
}

declare module 'fastify' {
  interface FastifyRequest {
    requestStartedAt: number;
  }
  interface FastifyInstance {
    ownerObjectId: string;
    voiceStartupGreetingDefault: boolean;
    /**
     * Shared by reference with every module context: set by the Live trial module once its call route is mounted.
     * `options` reports what that route can currently apply to a call.
     */
    liveVoiceAvailability: { enabled: boolean; options?: () => Promise<VoiceLiveServerOptions> };
    backendLogsConfigured: boolean;
    backendLogAuthorizationProbe: BackendLogAuthorizationProbe | null;
    ownerSessionConnections: OwnerSessionConnectionRegistry | null;
    databaseStatus: () => boolean;
    projectStore: ProjectStore | null;
    projectPolicyChanged: (projectId: string) => Promise<void>;
    releaseViewStore: ReleaseViewStore | null;
    releaseTimelineStore: ReleaseTimelineStore | null;
    releaseEvidenceReader: ReleaseEvidenceReader | null;
    testVerdictStore: TestVerdictStore | null;
    releaseHistory: ReleaseHistory | null;
    projectRepositoryCreator: RepositoryCreator | null;
    toolCallStore: ToolCallStore | null;
    taskStore: TaskStore | null;
    githubAppTokenIssuer: GitHubAppTokenIssuer | null;
    githubIssueClient: GitHubIssueClient | null;
    factoryBoardReader: FactoryBoardReader;
    factoryBoardCache: FactoryBoardCache;
    factoryDeliveryEvidence: DeliveryEvidence;
    publishFactoryBoardChange(
      projectId: string, origin: 'task_event' | 'github_webhook' | 'factory_action' | 'reconcile' | 'overview_ready', reqId?: string,
    ): void;
    githubRepositoryCatalog: GitHubRepositoryCatalog | null;
    taskController: TaskController | null;
    eventHub: TaskEventHub;
    settingsStore: SettingsStore | null;
    piBudgetSettings: PiBudgetSettings | null;
    modelCatalogue: ModelCatalogueReader;
    codexModelCatalogue: CodexCatalogueReader | null;
    runtimeModelAssignments: () => RuntimeModelAssignments;
    foundryAgentAdmin: FoundryAgentAdmin | null;
    piSettings: import('./pi/settings.js').PiSettingsService | null;
    piBackgroundSettings: import('./pi/background-settings.js').PiBackgroundSettingsService | null;
    modelDeploymentWorkflow: ModelDeploymentWorkflow | null;
    credentialStatusStore: CredentialStatusStore | null;
    renewCodexCredential: (() => ReturnType<typeof runCodexRenewalOnce>) | null;
    usageStore: UsageStore | null;
    callPresence: CallPresence | null;
    nowFeedStore: NowFeedStore | null;
    nowEventHub: NowFeedEventHub;
    jarvisActivityHub: JarvisActivityHub;
    conversationStore: ConversationStore | null;
    conversationAttachments: ConversationAttachmentStore | null;
    appearanceBackdrop: AppearanceBackdropStore | null;
    conversationSummaryStore: ConversationSummaryStore | null;
    attachmentVision: BuildAppOptions['attachmentVision'] | null;
    onConversationSessionEnded: (sessionId: string) => void;
    sandboxHeartbeat: SandboxHeartbeat | null;
    conversationAgent: ConversationAgent | null;
    proactiveConversationContext: import('./proactive/conversation-context.js').ProactiveConversationContext | null;
    conversationRuntimeTests: import('./core/runtime-test-availability.js').ConversationRuntimeTestReader | null;
    managedRuntime: import('./core/managed-runtime-routes.js').ManagedRuntimeServices | null;
    piAgent: ConversationAgent | null;
    reflexClassifier: ReflexClassifier | null;
    approvalInterpreter: ApprovalInterpreter;
    browserAgent: BrowserAgent | null;
    ownerInteractions: OwnerInteractionService | null;
    notifyApproval: (confirmation: BrowserConfirmation) => void | Promise<void>;
    awaitReplyNotificationApproval: (turnMessageId: string) => Promise<void>;
    notifyReply: (reply: ReplyNotificationInput) => void;
    replyNotificationsEnabled: boolean;
    phoneSessionStore: PhoneSessionStore | null;
    taskStatusNotificationStore: TaskStatusNotificationStore | null;
    reconcileFactoryDelivery: (mapping: GithubWebhookMapping) => Promise<void>;
    workspaceCommands: WorkspaceCommandBroker;
    windowsAppTurnLedger: WindowsAppDecisionTurnLedger;
    uiNavigation: UiNavigationBroker;
    uiNavigationDecisionProvider: DecisionResolver | undefined;
    ownerTimeZone: string;
    appleMapsServer: AppleMapsServer | null;
    workspaceHtmlArtifacts: NonNullable<BuildAppOptions['workspaceHtmlArtifacts']> | null;
    backgroundJobs: BackgroundJobRegistry;
    ownerWork: OwnerWorkRegistry;
    onEmbeddingModelChanged: ((jobs: BackgroundJobRegistry) => Promise<void>) | null;
    onCalendarWorkMirrorChanged: ((jobs: BackgroundJobRegistry) => Promise<void>) | null;
    onFactoryColoursChanged: (() => void) | null;
    systemStatusReader: SystemStatusReader;
    vaultMirrorStatusReader: import('./vault-mirror-status.js').VaultMirrorStatusReader | null;
    systemHealthDiagnostics: SystemHealthDiagnostics;
    systemSmokeReader: SystemSmokeReader;
    shutdownConnections: Set<() => void | Promise<void>>;
    shutdownErrors: unknown[];
    isStopping: boolean;
  }
}

export function buildApp(config: BackendConfig, logger: Logger = createLogger(config), options: BuildAppOptions = {}) {
  const app = Fastify({
    loggerInstance: logger,
    logController: new LogController({ disableRequestLogging: true }),
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    bodyLimit: 1024 * 1024,
    requestTimeout: 30_000,
    forceCloseConnections: 'idle',
  });
  const registerWebSocketShutdown = registerWebSocketPlugin(app);
  const origins = new Set([localWebOrigin, config.staticWebAppOrigin].filter((origin) => origin !== undefined));
  app.decorate('shutdownConnections', new Set<() => void | Promise<void>>());
  app.decorate('shutdownErrors', []);
  app.decorate('isStopping', false);
  app.addHook('preClose', async () => {
    app.isStopping = true;
    app.ownerSessionConnections?.close();
    // Stop accepting connections before draining streams; onClose runs only after HTTP drains.
    if (app.server.listening) app.server.close();
    const results = await Promise.allSettled([...app.shutdownConnections].map(async (close) => close()));
    for (const result of results) {
      if (result.status === 'rejected') app.shutdownErrors.push(result.reason);
    }
    app.shutdownConnections.clear();
    app.eventHub.close();
    app.nowEventHub.close();
    app.jarvisActivityHub.close();
  });
  // Fastify discards preClose errors; propagate drain failures after resource cleanup instead.
  app.addHook('onClose', async () => {
    if (app.shutdownErrors.length) throw app.shutdownErrors[0];
  });

  app.decorateRequest('requestStartedAt', 0);
  app.addHook('onRequest', async (request, reply) => {
    request.requestStartedAt = performance.now();
    if (request.routeOptions.url?.startsWith('/mail/')) reply.header('Cache-Control','private, no-store');
    request.log.info({
      method: request.method,
      ...(request.routeOptions.url === undefined ? {} : { route: request.routeOptions.url }),
    }, 'request.started');
    const origin = request.headers.origin;
    if (origin !== undefined && !origins.has(origin)) {
      request.log.warn('request.origin_denied');
      return reply.code(403).send({ error: 'Origin not allowed' });
    }
  });
  installWatchTranscriptionDeadline(app);
  // Authenticate before CORS can finish OPTIONS requests in its onRequest hook.
  if (options.healthUpload?.buffer && options.healthUpload.buffer.owner !== ownerId(config.auth.ownerObjectId)) throw new Error('Health upload owner mismatch');
  if (config.ownerSessionEnabled && !options.ownerSessions) {
    throw new ConfigurationError('JARVIS_OWNER_SESSION_ENABLED requires the owner session service');
  }
  const ownerSessions = config.ownerSessionEnabled ? options.ownerSessions : undefined;
  app.decorate('ownerSessionConnections', ownerSessions
    ? new OwnerSessionConnectionRegistry({ verifier: ownerSessions })
    : null);
  installWatchRateLimits(app, config.auth.ownerObjectId);
  // After the Watch limiter, which registers the rate-limit plugin; before authentication, so unknown tokens cannot reach SQL.
  if (options.inboxCapture) installInboxCaptureLimits(app, config.auth.ownerObjectId);
  installAuthentication(app, config, options.auth, options.nutritionExportAuth, options.healthUpload?.enabled === true, ownerSessions, options.watchCredentials, options.inboxCapture?.credentials, options.piAuth);
  app.decorate('ownerObjectId', config.auth.ownerObjectId);
  app.decorate('voiceStartupGreetingDefault', config.voiceStartupGreetingEnabled);
  app.decorate('liveVoiceAvailability', { enabled: false });
  app.decorate('notifyApproval', options.notifyApproval ?? (() => {}));
  app.decorate('awaitReplyNotificationApproval', options.awaitReplyNotificationApproval ?? (async () => {}));
  app.decorate('notifyReply', options.notifyReply ?? (() => {}));
  app.decorate('replyNotificationsEnabled', options.notifyReply !== undefined);
  app.decorate('backendLogsConfigured', config.backendLogs !== undefined);
  app.decorate('backendLogAuthorizationProbe', options.backendLogAuthorizationProbe ?? null);
  app.register(cors, {
    origin: (origin, callback) => callback(null, origin === undefined || origins.has(origin)),
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Last-Event-ID', 'X-Jarvis-Turn-Id'],
    credentials: false,
    strictPreflight: true,
  });
  app.register(multipart, {
    limits: { files: 1, fields: 0, parts: 1, fileSize: 20 * 1024 * 1024 },
  });
  installConditionalGet(app);
  app.addHook('onResponse', async (request, reply) => {
    request.log.info({
      method: request.method,
      route: request.routeOptions.url,
      statusCode: reply.statusCode,
      responseTime: reply.elapsedTime,
    }, 'request.completed');
  });
  const systemStatusReader = options.systemStatusReader ??
    createSystemStatusReader({}, process.env.JARVIS_DEPLOYED_COMMIT);
  app.decorate('systemStatusReader', systemStatusReader);
  app.decorate('vaultMirrorStatusReader', options.vaultMirrorStatusReader ?? null);
  app.decorate('systemHealthDiagnostics', new SystemHealthDiagnostics());
  app.decorate('systemSmokeReader', createSystemSmokeReader(
    systemStatusReader,
    options.systemSmokeProbes ?? {},
  ));
  app.setErrorHandler((error, request, reply) => {
    const candidate = (error as { statusCode?: number }).statusCode;
    const statusCode = candidate && Number.isInteger(candidate) && candidate >= 400 && candidate < 500 ? candidate : 500;
    systemStatusReader.recordError(request.routeOptions.url, statusCode);
    request.log.error({
      ...safeErrorFields(error),
      statusCode,
      ...(request.routeOptions.url === undefined ? {} : { route: request.routeOptions.url }),
    }, 'request.failed');
    reply.code(statusCode).send({ error: statusCode < 500 ? 'Invalid request' : 'Internal server error' });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'Not found' }));
  app.decorate('databaseStatus', options.databaseStatus ?? (() => false));
  app.decorate('projectStore', options.projectStore ?? null);
  app.decorate('projectPolicyChanged', options.projectPolicyChanged ?? (async () => {}));
  app.decorate('releaseViewStore', options.releaseViewStore ?? null);
  app.decorate('releaseTimelineStore', options.releaseTimelineStore ?? null);
  app.decorate('releaseEvidenceReader', options.releaseEvidenceReader ?? null);
  app.decorate('testVerdictStore', options.testVerdictStore ?? null);
  app.decorate('releaseHistory', options.releaseGraphReader ? createReleaseHistory(options.releaseGraphReader) : null);
  app.decorate('projectRepositoryCreator', options.projectRepositoryCreator ?? null);
  app.decorate('toolCallStore', options.toolCallStore ?? null);
  app.decorate('taskStore', options.taskStore ?? null);
  app.decorate('githubAppTokenIssuer', options.githubAppTokenIssuer ?? null);
  app.decorate('githubIssueClient', options.githubIssueClient ?? null);
  app.decorate('githubRepositoryCatalog', options.githubRepositoryCatalog ?? null);
  app.decorate('taskController', options.taskController ?? null);
  app.decorate('eventHub', options.eventHub ?? createEventHub<TaskEventMessage>());
  app.decorate('factoryBoardReader', options.factoryBoardReader ?? createGitHubFactoryBoardReader());
  app.decorate('factoryBoardCache', new FactoryBoardCache());
  app.decorate('factoryDeliveryEvidence', new DeliveryEvidence());
  app.decorate('nowFeedStore', options.nowFeedStore ?? null);
  app.decorate('nowEventHub', options.nowEventHub ?? createEventHub<NowFeedUpdate>());
  const factoryBoardVersions = new Map<string, number>();
  app.decorate('publishFactoryBoardChange', (
    projectId: string,
    origin: 'task_event' | 'github_webhook' | 'factory_action' | 'reconcile' | 'overview_ready',
    reqId?: string,
  ) => {
    const version = (factoryBoardVersions.get(projectId) ?? 0) + 1;
    factoryBoardVersions.set(projectId, version);
    // A finished overview that says nothing new does not make the board old.
    if (origin !== 'overview_ready') app.factoryBoardCache.invalidate(projectId);
    app.nowEventHub.publish({ type: 'board', projectId, version });
    app.log.info({
      origin,
      ...(/^[1-9]\d{0,18}$/u.test(projectId) ? { projectId } : {}),
      ...(Number.isSafeInteger(version) && version <= 1_000_000_000 ? { version } : {}),
      ...(reqId === undefined ? {} : { reqId }),
    }, 'factory.board_invalidated');
  });
  const unsubscribeFactoryBoardEvents = app.eventHub.subscribe((event) => {
    void (async () => {
      const task = await app.taskStore?.get(event.taskId, 0, 0);
      if (!task) throw new Error('Task project unavailable');
      app.publishFactoryBoardChange(task.projectId, 'task_event');
    })().catch((error: unknown) => app.log.warn(safeErrorFields(error), 'factory.board_task_event_failed'));
  });
  app.addHook('onClose', async () => { unsubscribeFactoryBoardEvents(); });
  app.decorate('jarvisActivityHub', options.jarvisActivityHub ??
    createEventHub<JarvisActivityEvent | JarvisVoiceWakeEvent | BackgroundJobEvent>());
  const backgroundJobs = new BackgroundJobRegistry(app.jarvisActivityHub, Date.now, options.backgroundJobStore);
  app.decorate('backgroundJobs', backgroundJobs);
  app.decorate('onEmbeddingModelChanged', options.onEmbeddingModelChanged ?? null);
  app.decorate('onCalendarWorkMirrorChanged', options.onCalendarWorkMirrorChanged ?? null);
  app.decorate('onFactoryColoursChanged', options.onFactoryColoursChanged ?? null);
  app.addHook('onReady', async () => { await backgroundJobs.initialize(); });
  const refreshFactoryActivity = registerActivityKitRoutes(app, options.activityKit);
  registerApprovalNotificationRoutes(app, options.approvalNotifications);
  if (options.replyNotificationWorker) {
    app.addHook('onReady', async () => { options.replyNotificationWorker!.start(); });
    app.addHook('preClose', async () => { await options.replyNotificationWorker!.stop(); });
  }
  app.decorate('onConversationSessionEnded', options.onConversationSessionEnded ?? (() => {}));
  const workspaceCommands = options.workspaceCommands ?? new WorkspaceCommandBroker();
  app.decorate('workspaceCommands', workspaceCommands);
  // Each Windows internal-browser frame is logged by fixed kind and outcome only (#2553).
  workspaceCommands.windowsBrowser.log ??= app.log;
  const uiNavigation = options.uiNavigation ?? new UiNavigationBroker({ logger: app.log });
  app.decorate('uiNavigation', uiNavigation);
  app.decorate('uiNavigationDecisionProvider', options.uiNavigationDecisionProvider);
  app.decorate('appleMapsServer', options.appleMapsServer ?? null);
  app.decorate('workspaceHtmlArtifacts', options.workspaceHtmlArtifacts ?? null);
  app.addHook('onClose', async () => { workspaceCommands.dispose(); });
  app.decorate('settingsStore', options.settingsStore ?? null);
  app.decorate('piBudgetSettings', options.piBudgetSettings ?? (options.settingsStore
    ? createPiBudgetSettings({
      settingsStore: options.settingsStore,
      defaultCapDkk: options.piDefaultMonthlyCapDkk ?? config.pi?.monthlyCapDkk ?? 100,
    })
    : null));
  app.decorate('modelCatalogue', options.modelCatalogue ?? { read: async () => fallbackModelCatalogue() });
  app.decorate('codexModelCatalogue', options.codexModelCatalogue ?? null);
  const foundryConfigured = Boolean(config.foundryEndpoints || config.foundryProjectEndpoint);
  app.decorate('runtimeModelAssignments', options.runtimeModelAssignments ?? (() => ({
    ...(config.foundryVoiceDeploymentName ? { voice: config.foundryVoiceDeploymentName } : {}),
    ...(config.voiceTranscriptionModel ? { transcription: config.voiceTranscriptionModel } : {}),
    ...(foundryConfigured || config.microsoftDecisionDeploymentName
      ? {
        decision: config.microsoftDecisionDeploymentName ?? microsoftDecisionDeployment,
        decisionProviderConfigured: foundryConfigured,
      }
      : {}),
  })));
  app.decorate('foundryAgentAdmin', options.foundryAgentAdmin ?? null);
  app.decorate('piSettings', options.piSettings ?? null);
  app.decorate('piBackgroundSettings', options.piBackgroundSettings ?? null);
  app.decorate('modelDeploymentWorkflow', options.modelDeploymentWorkflow ?? null);
  app.decorate('credentialStatusStore', options.credentialStatusStore ?? null);
  app.decorate('renewCodexCredential', options.renewCodexCredential ?? null);
  app.decorate('usageStore', options.usageStore ?? null);
  app.decorate('callPresence', options.callPresence ?? null);
  app.decorate('usageBilling', options.usageBilling ?? null);
  if (options.usageBilling) app.addHook('onClose', () => options.usageBilling!.close());
  app.decorate('conversationStore', options.conversationStore ?? null);
  app.decorate('chatBlocks', new ChatBlockBuffer());
  app.decorate('workContext', new WorkContext());
  app.decorate('draftHandoffs', new DraftHandoffs());
  app.decorate('ownerWork', createOwnerWork());
  addBackgroundOwnerWork(app);
  // Every confirmed Windows scroll stop reaches the owner's work context, including one a Voice command made that no Chat turn saw.
  workspaceCommands.windowsBrowser.onScrollStopped = ({ owner, motion, stopId, evidence }) => {
    app.workContext.recordScrollStop(owner, { motion, stopId, ...(evidence ? { evidence } : {}) });
  };
  app.decorate('nativeResults', new NativeResultBuffer());
  app.decorate('proactiveConversationContext', options.proactiveConversationContext ?? null);
  app.decorate('conversationRuntimeTests', options.conversationRuntimeTests ?? null);
  app.decorate('managedRuntime', options.managedRuntime ?? null);
  app.decorate('piAgent', options.piAgent ?? null);
  app.decorate('conversationAttachments', options.conversationAttachments ?? null);
  app.decorate('appearanceBackdrop', options.appearanceBackdrop ?? null);
  app.decorate('conversationSummaryStore', options.conversationSummaryStore ?? null);
  if (options.conversationAttachments) {
    const store = options.conversationAttachments;
    let stopAttachmentCleanup: (() => void) | undefined;
    app.addHook('onClose', async () => { stopAttachmentCleanup?.(); });
    app.addHook('onReady', async () => {
      stopAttachmentCleanup = startConversationAttachmentCleanupJob(
        store,
        () => app.log.warn('conversation_attachments.cleanup_failed'),
      );
    });
  }
  app.decorate('attachmentVision', options.attachmentVision ?? null);
  app.decorate('sandboxHeartbeat', options.sandboxHeartbeat ?? null);
  if (options.sandboxHeartbeat) {
    app.addHook('onClose', async () => { await options.sandboxHeartbeat!.stop(); });
  }
  app.decorate('conversationAgent', options.conversationAgent ?? null);
  app.decorate('reflexClassifier', options.reflexClassifier ?? null);
  app.decorate('windowsAppTurnLedger', options.windowsAppTurnLedger ?? new WindowsAppDecisionTurnLedger());
  app.decorate('ownerTimeZone', options.ownerTimeZone ?? config.googleTimeZone ?? 'Europe/Copenhagen');
  app.decorate('approvalInterpreter', options.approvalInterpreter ?? createApprovalInterpreter());
  app.decorate('browserAgent', options.browserAgent ?? null);
  app.decorate('ownerInteractions', options.ownerInteractions ?? null);
  app.decorate('phoneSessionStore', options.phoneSessionStore ?? null);
  app.decorate('taskStatusNotificationStore', options.taskStatusNotificationStore ?? null);
  const notifyTaskStatus = app.taskStatusNotificationStore && app.taskStore && app.conversationStore
    ? createTaskStatusNotificationHandler({
      tasks: app.taskStore,
      conversations: app.conversationStore,
      notifications: app.taskStatusNotificationStore,
      onMessage: () => app.jarvisActivityHub.publish({ type: 'ended', activityId: randomUUID(), source: 'chat' }),
      onError: () => app.log.warn('task_status_notification.failed'),
    })
    : undefined;
  app.decorate('reconcileFactoryDelivery', async (mapping: GithubWebhookMapping) => {
    await notifyTaskStatus?.webhook(mapping, (id) => readFactoryDelivery(app, id), refreshFactoryActivity);
  });
  const issueProgressQueues = new Map<string, Promise<void>>();
  const unsubscribeTaskEvents = app.eventHub.subscribe((event) => {
    const tasks = app.taskStore;
    const projects = app.projectStore;
    const github = app.githubIssueClient;
    if (github && tasks && projects &&
      (event.type === 'created' || event.type === 'pull_request_opened' || event.type === 'state_changed')) {
      const previous = issueProgressQueues.get(event.taskId) ?? Promise.resolve();
      const pending = previous.then(() => recordIssueTaskProgress({
          event,
          tasks,
          projects,
          github,
          ...(options.issueProgressBoardUrl ? { boardUrl: options.issueProgressBoardUrl } : {}),
        }))
        .catch(() => app.log.warn('github.issue_progress_failed'));
      issueProgressQueues.set(event.taskId, pending);
      void pending.finally(() => {
        if (issueProgressQueues.get(event.taskId) === pending) issueProgressQueues.delete(event.taskId);
      });
    }
    app.nowEventHub.publish({ type: 'refresh' });
    void notifyTaskStatus?.taskEvent(event);
  });
  app.addHook('onClose', async () => {
    unsubscribeTaskEvents();
    issueProgressQueues.clear();
  });
  if (options.healthUpload?.enabled === true) {
    const worker = options.healthProcessor ? new HealthProcessingWorker(options.healthProcessor, state => {
      if (state === 'retry') app.log.warn('daily.health_processing_retry');
    }) : undefined;
    if (worker) {
      app.addHook('onReady', async () => worker.start());
      app.shutdownConnections.add(() => worker.stop());
      app.addHook('onClose', async () => worker.stop());
    }
    const shutdown = new AbortController();
    app.shutdownConnections.add(() => shutdown.abort());
    app.register(registerHealthUploadRoutes,{ ...options.healthUpload,shutdownSignal: AbortSignal.any([
      shutdown.signal,...(options.healthUpload.shutdownSignal ? [options.healthUpload.shutdownSignal] : []),
    ]),wakeProcessing: () => worker?.wake() });
    if (options.healthCapabilities) app.register(registerHealthCapabilityRoutes,options.healthCapabilities);
  }
  // With the switch off these routes are not registered at all, so the paths answer 404.
  if (ownerSessions) app.register(registerOwnerSessionRoutes, { service: ownerSessions });
  registerWatchTranscriptionRoute(app, options.watchTranscriber, options.watchCredentials);
  registerModules(app, options.modules ?? [
    coreModule,
    conversationModule,
    factoryModule,
    createSleepModule(options.containerAppScaler ?? null),
  ]);
  registerWebSocketShutdown();
  return app;
}
