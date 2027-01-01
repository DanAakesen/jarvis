import type { SystemSmokeCheckId } from '@jarvis/contracts';
import { createConversationModule } from '../../../core/conversation.js';
import { foundryProjectFixture } from '../../../core/foundry-agents.testkit.js';
import { PiSettingsError, type PiSettingsService } from '../../settings.js';
import { coreModule } from '../../../core/index.js';
import { createRecipeModule } from '../../../core/recipe-management.js';
import type { BackendModule } from '../../../modules.js';
import { createBackendLogsModule, loadBackendLogsConfig } from '../../../operations/backend-logs.js';
import { createSleepModule } from '../../../operations/sleep.js';
import { createPhoneStatusModule } from '../../../phone/status.js';
import { createGithubWebhookModule } from '../../../github/webhook.js';
import { createNotesPreferencesModule } from '../../../vault/notes-preferences.js';
import { createNotesPreferencesFake } from '../../../vault/notes-preferences.testkit.js';
import { createNotesFolderOrderModule } from '../../../vault/folder-order.js';
import { createGroceriesModule } from '../../../groceries/index.js';
import { createMemoryGroceryStore } from '../../../groceries/groceries.testkit.js';
import { emptyGroceryRecord, groceryKeyHash } from '../../../groceries/state.js';
import type { SystemStatusProbe } from '../../../system-status.js';
import type { GroupFactory, ToolCase } from '../types.testkit.js';
import {
  attachmentIds, attachmentVisionFake, createAttachmentsFake, createBackgroundJobFake, createCodexRenewalFake,
  createContainerAppScalerFake, createConversationSummaryFake, createCredentialStatusFake, createLogAnalyticsFetch, createModelCatalogueFake,
  createModelDeploymentFake, createNotesFolderOrderFake, createNowFeedFake, createOwnerInteractionsFake, createPhoneSessionFake,
  createSettingsFake, createSystemStatusFake, createTaskStatusNotificationFake, createUiNavigationFake, createUsageFake, createWebhookDeliveryFake,
  createWorkspaceTabFake, installConversationSearch, seededJobIds, startRunningJobs, systemSmokeProbesFake, tabWindows,
} from './core-stubs.testkit.js';

const logsAppName = 'ca-jarvis-backend-test';

const chartView = (title: string, points: readonly { x: string; y: number }[]) => ({
  version: 1, title, renderer: 'chart', source: { id: 'now', status: 'complete' }, data: { kind: 'line', series: [{ name: 'Temperature (°C)', points }] },
});
const listView = (title: string, items: readonly { title: string; description?: string }[]) => ({
  version: 1, title, renderer: 'list', source: { id: 'now', status: 'complete' }, data: { items },
});

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const expectFields = (result: unknown, fields: Readonly<Record<string, unknown>>) => {
  if (!isObject(result)) throw new Error(`expected an object result, got ${JSON.stringify(result)?.slice(0, 120)}`);
  for (const [key, value] of Object.entries(fields)) {
    if (JSON.stringify(result[key]) !== JSON.stringify(value)) throw new Error(`expected ${key} = ${JSON.stringify(value)}, got ${JSON.stringify(result[key])}`);
  }
};
const expectList = (result: unknown, key: string) => {
  if (!isObject(result) || !Array.isArray(result[key]) || result[key].length === 0) throw new Error(`expected a non-empty ${key} list`);
};

/**
 * Settings, status, jobs, usage, workspace commands, theme, conversation search and attachments, and the
 * backend log reader and sleep switch, plus the route-only recipes compatibility, phone status, GitHub webhook and folder order modules.
 * Every store is in memory; Dan's browser tab is a fake tab that acknowledges every workspace command.
 */
export const coreGroup: GroupFactory = (context) => {
  const settingsStore = createSettingsFake();
  // Serving assignment is separate from the legacy role in SettingsStore.
  const models = ['gpt-6.1-terra', 'gpt-6-luna'];
  let serving = { model: models[0]!, reasoningEffort: 'medium', version: '1', models,
    reasoningEffortsByModel: Object.fromEntries(models.map(model => [model, ['low', 'medium', 'high']])) };
  const piSettings: PiSettingsService = {
    read: async () => structuredClone(serving),
    async update({ expectedVersion, model, reasoningEffort }) {
      if (expectedVersion !== serving.version) throw new PiSettingsError(409, 'conflict', 'Serving assignment changed.');
      serving = { ...serving, model, reasoningEffort, version: String(Number(serving.version) + 1) };
      return structuredClone(serving);
    },
    activeSelection: () => ({ ...serving, underlyingModel: serving.model, effort: serving.reasoningEffort }),
    readLiveServing: async () => ({ ...serving, underlyingModel: serving.model, effort: serving.reasoningEffort, pinned: true }),
    readServingInstructions: async () => { throw new Error('Unexpected instruction read'); },
    observeActiveSelection() { throw new Error('Unexpected external activation'); },
    syncFromFoundry: async () => false,
    syncFromFoundryWithRetry: async () => false,
  };
  const modelCatalogue = createModelCatalogueFake();
  const ownerInteractions = createOwnerInteractionsFake(context.owner);
  const credentialStatusStore = createCredentialStatusFake();
  const scaler = createContainerAppScalerFake();
  const workspaceCommands = createWorkspaceTabFake(context);
  const uiNavigation = createUiNavigationFake(context);
  const logsConfig = loadBackendLogsConfig({
    JARVIS_BACKEND_LOGS_ENABLED: 'true',
    JARVIS_BACKEND_LOGS_WORKSPACE_ID: '00000000-0000-4000-8000-000000000001',
    JARVIS_BACKEND_LOGS_APP_NAME: logsAppName,
  });

  /** The arguments of the case that cancels a job by id; the id exists only once the registry has started the job. */
  const cancelById: Record<string, unknown> = {};

  /** What a running backend has by the time Dan asks: probes read, deploy smoke run, jobs started. */
  const core: BackendModule = {
    ...coreModule,
    registerServices: (app) => {
      app.addHook('onReady', async () => {
        await app.systemStatusReader.read();
        await app.systemSmokeReader.run();
        cancelById.jobId = (await startRunningJobs(app)).cancellableJobId;
      });
    },
  };
  const groceries = createMemoryGroceryStore(context.owner);
  const groceryItem = (suffix: string, title: string, completed = false) =>
    ({ id: `00000000-0000-4000-8000-0000000000${suffix}`, title, completed, revision: '1' });
  groceries.rows.set(`grocery.list.${context.owner.toLowerCase()}`, JSON.stringify({
    ...emptyGroceryRecord(),
    link: { id: '00000000-0000-4000-8000-000000000041', name: 'Groceries', status: 'linked', syncedAt: new Date().toISOString(), keyHash: groceryKeyHash('k'.repeat(32)) },
    items: [groceryItem('01', 'Milk'), groceryItem('02', 'Bread'), groceryItem('03', 'Coffee', true), groceryItem('04', 'Apples')],
  }));
  const conversation: BackendModule = { ...createConversationModule(), registerServices: (app) => installConversationSearch(app.conversationStore) };

  const isoSecondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1_000).toISOString();

  const cases: Record<string, readonly ToolCase[]> = {
    grocery_list: [
      { label: 'read the linked list', arguments: { operation: 'read' }, check: (result) => expectList(result, 'items') },
      { label: 'add an item', arguments: { operation: 'add', titles: ['Eggs'] }, check: (result) => expectFields(result, { queued: true, outcomes: [{ title: 'Eggs', status: 'queued' }] }) },
      { label: 'add an item already on the list', arguments: { operation: 'add', titles: ['Milk'] }, check: (result) => expectFields(result, { status: 'already_exists' }) },
      { label: 'tick an item off', arguments: { operation: 'complete', item: 'Bread' }, check: (result) => expectFields(result, { queued: true }) },
      { label: 'untick an item', arguments: { operation: 'reopen', item: 'Coffee' }, check: (result) => expectFields(result, { queued: true }) },
      { label: 'rename an item', arguments: { operation: 'rename', item: 'Apples', title: 'Green apples' }, check: (result) => expectFields(result, { queued: true }) },
    ],
    backend_sleep: [
      { label: 'read backend minimum replicas', arguments: { operation: 'read' }, check: (result) => expectFields(result, { minimumReplicas: 1 }) },
      { label: 'keep the backend awake', arguments: { operation: 'wake' }, check: (result) => expectFields(result, { status: 'requested', requestedMinimumReplicas: 1 }) },
    ],
    set_theme: [
      { label: 'dark appearance', arguments: { tokens: { appearance: 'dark' } }, check: (result) => expectFields(result, { updated: true }) },
      { label: 'accent colour and glow', arguments: { tokens: { accent: '#3366ff', glow: 0.4 } } },
      { label: 'reset the colour overrides', arguments: { tokens: { reset: true } } },
    ],
    draft_message: [
      { label: 'a turn without a bound iPhone', arguments: { recipient: 'Alex', body: 'I’ll be ten minutes late.' }, expect: 'refused' },
    ],
    get_current_location: [
      { label: 'current precise iPhone location', arguments: {}, check: (result) => {
        expectFields(result, { latitude: 12.3456, longitude: 23.4567, accuracyMeters: 8, streetAddress: 'Example Street 4' });
        if (!isObject(result) || typeof result.observedAt !== 'string' || !Number.isFinite(Date.parse(result.observedAt))) throw new Error('expected a timestamped fix');
      } },
    ],
    get_settings: [
      { label: 'last observed iPhone location', arguments: { area: 'location' }, check: (result) => {
        if (!isObject(result) || result.state !== 'ok' || !JSON.stringify(result.facts).includes('Aarhus') || !result.observedAt) throw new Error('expected a timestamped device observation');
      } },
      { label: 'every area', arguments: {}, check: (result) => { if (!isObject(result) || !isObject(result.settings) || !isObject(result.options)) throw new Error('expected settings and options'); } },
      { label: 'roles', arguments: { area: 'roles' } },
      { label: 'appearance', arguments: { area: 'appearance' } },
      { label: 'home brief', arguments: { area: 'homeBrief' } },
      { label: 'home briefing', arguments: { area: 'homeBriefing' } },
    ],
    update_profile: [
      { label: 'update the owner profile', arguments: { aboutMe: 'Short project updates are useful.' },
        check: (result) => expectFields(result, { updated: ['About me'] }) },
      { label: 'stop profile questions', arguments: { interview: false },
        check: (result) => expectFields(result, { updated: ['Morning questions'] }) },
    ],
    update_settings: [
      { label: 'presentation', arguments: { settings: { presentation: { showWork: false } } } },
      { label: 'chat reasoning role', arguments: { settings: { roles: { chat: { reasoningEffort: 'low' } } } } },
      { label: 'vision budget', arguments: { settings: { global: { visionDailyBudgetUsd: 2 } } } },
      { label: 'response length', arguments: { settings: { personality: { responseStyle: 'balanced' } } } },
    ],
    proactive_x_watch: [
      { label: 'list watched people and topics', arguments: { operation: 'list' },
        check: (result) => expectList(result, 'watches') },
      { label: 'add a verified handle with push delivery',
        arguments: { operation: 'add', kind: 'person', handle: '@example', interest: 'Codex release dates', delivery: 'push' },
        check: (result) => expectFields(result, { status: 'saved' }) },
      { label: 'add a topic to Inbox',
        arguments: { operation: 'add', kind: 'topic', interest: 'Local train service closures' },
        check: (result) => expectFields(result, { status: 'saved' }) },
    ],
    set_jarvis_model: [
      { label: 'another chat model', arguments: { model: 'gpt-6-luna' }, check: (result) => expectFields(result, { model: 'gpt-6-luna' }) },
      { label: 'reasoning only', arguments: { reasoning: 'low' }, check: (result) => expectFields(result, { reasoning: 'low' }) },
      { label: 'model and reasoning', arguments: { model: 'gpt-6.1-terra', reasoning: 'medium' } },
    ],
    manage_foundry_agent: [
      { label: 'show project agents', arguments: { operation: 'list' }, check: (result) => expectList(result, 'entries') },
      { label: 'list agent versions', arguments: { operation: 'list_versions', agent: 'fixture-agent' }, check: (result) => expectList(result, 'entries') },
      { label: 'read model and instructions', arguments: { operation: 'read', agent: 'fixture-agent', version: '1' }, check: (result) => expectFields(result, { version: '1', model: 'model-a' }) },
      { label: 'create a version using another deployment', arguments: { operation: 'create_version', agent: 'fixture-agent', expectedServingVersion: '1', expectedLatestVersion: '1', model: 'model-b' }, check: (result) => expectFields(result, { version: '2', servingVersion: '1' }) },
      { label: 'pin the existing active version', arguments: { operation: 'activate', agent: 'fixture-agent', expectedServingVersion: '1', version: '1' }, check: (result) => expectFields(result, { servingVersion: '1', pinned: true }) },
    ],
    manage_model_deployment: [
      { label: 'list live models and deployments', arguments: { action: 'list' }, check: (result) => expectList(result, 'deployments') },
      {
        label: 'create a deployment of a catalogue model',
        arguments: { action: 'create', model: 'gpt-6-luna', version: '2026-10-15', sku: 'GlobalStandard', capacity: 10 },
        check: (result) => expectFields(result, { name: 'gpt-6-luna-2026-10-15', status: 'accepted' }),
      },
      { label: 'delete an unused deployment', arguments: { action: 'delete', name: 'text-embedding-3-large' }, check: (result) => expectFields(result, { status: 'accepted' }) },
    ],
    get_usage: ['today', '7d', '30d', '90d', 'all', 'current_month', 'last_month'].map((period) => ({
      label: `period ${period}`, arguments: { period },
      check: (result: unknown) => { expectFields(result, { period }); if (!isObject(result) || !isObject(result.total)) throw new Error('expected a spend total'); },
    })),
    apple_maps: [
      { label: 'find a nearby station on a connected iPhone', arguments: { query: 'station', nearby: 'category', mode: 'walking' },
        check: (result) => expectFields(result, { matches: 1, nearbyRadiusMeters: 10_000 }) },
    ],
    control_windows: [
      { label: 'refuse unbound non-Windows turn fail-closed', arguments: { request: 'Open settings' }, expect: 'refused' },
    ],
    add_windows_passage_to_draft: [
      { label: 'refuse when no Windows stop was confirmed', arguments: {}, expect: 'refused' },
    ],
    navigate_jarvis_ui: [
      {
        label: 'navigate bound foreground Jarvis app to Health',
        arguments: { request: 'Open Health' },
        turn: 'ui_navigation',
        check: (result) => expectFields(result, { ok: true, outcome: 'applied', action: 'navigate', route: 'health', saved: false }),
      },
    ],
    workspace_command: [
      { label: 'navigate to a settings section', arguments: { commandId: 'nav-settings', operation: 'navigate', page: 'settings', section: 'appearance' } },
      { label: 'navigate to the home page', arguments: { commandId: 'nav-home', operation: 'navigate', page: 'home' } },
      { label: 'navigate to a factory task', arguments: { commandId: 'nav-task', operation: 'navigate', page: 'factory', taskId: '5' } },
      {
        label: 'create a chart view', arguments: { commandId: 'create-forecast', operation: 'create', viewId: 'forecast-view', view: chartView('Today', [{ x: '08:00', y: 2.4 }, { x: '09:00', y: 3.1 }]) },
        check: (result) => expectFields(result, { type: 'generated-view' }),
      },
      {
        label: 'create a list view', arguments: { commandId: 'create-hotels', operation: 'create', viewId: 'hotels-found', view: listView('Hotels found', [{ title: 'Hotel Alpha', description: 'Booked 12 Nov, 3 nights' }]) },
      },
      { label: 'update a view', arguments: { commandId: 'update-forecast', operation: 'update', viewId: 'forecast-view', view: chartView('Today', [{ x: '08:00', y: 2.4 }, { x: '09:00', y: 3.3 }]) } },
      { label: 'show a window', arguments: { commandId: 'show-chart', operation: 'show', viewId: tabWindows.chart } },
      { label: 'focus a window', arguments: { commandId: 'focus-chart', operation: 'focus', viewId: tabWindows.chart } },
      { label: 'minimise a window', arguments: { commandId: 'minimise-notes', operation: 'minimise', viewId: tabWindows.notes } },
      { label: 'restore a window', arguments: { commandId: 'restore-notes', operation: 'restore', viewId: tabWindows.notes } },
      { label: 'move a window', arguments: { commandId: 'move-chart', operation: 'move', viewId: tabWindows.chart, x: 0.2, y: 0.1 } },
      { label: 'resize a window', arguments: { commandId: 'resize-chart', operation: 'resize', viewId: tabWindows.chart, width: 0.5, height: 0.5 } },
      { label: 'place a window in a region', arguments: { commandId: 'place-chart', operation: 'place', viewId: tabWindows.chart, region: 'left' } },
      { label: 'arrange side by side', arguments: { commandId: 'arrange-pair', operation: 'arrange', layout: 'side-by-side', viewIds: [tabWindows.chart, tabWindows.notes] } },
      { label: 'tidy up automatically', arguments: { commandId: 'arrange-auto', operation: 'arrange', layout: 'auto' } },
      { label: 'tile the layout', arguments: { commandId: 'layout-tiled', operation: 'layout', arrangement: 'tiled' } },
      { label: 'pin a window', arguments: { commandId: 'pin-chart', operation: 'pin', viewId: tabWindows.chart } },
      { label: 'unpin a window', arguments: { commandId: 'unpin-chart', operation: 'unpin', viewId: tabWindows.chart } },
      { label: 'minimise everything', arguments: { commandId: 'minimise-everything', operation: 'minimise-all' } },
      { label: 'restore everything', arguments: { commandId: 'restore-everything', operation: 'restore-all' } },
      { label: 'show the conversation', arguments: { commandId: 'conversation-show', operation: 'conversation', action: 'show' } },
      { label: 'turn the camera off', arguments: { commandId: 'session-camera', operation: 'session', action: 'camera', value: 'off' } },
      { label: 'end the voice session', arguments: { commandId: 'session-voice', operation: 'session', action: 'voice', value: 'end' } },
      { label: 'open the context panel on a view', arguments: { commandId: 'panel-open', operation: 'context-panel', action: 'open', view: listView('Context', [{ title: 'Agenda', description: 'Budget review' }]) } },
      { label: 'close the context panel', arguments: { commandId: 'panel-close', operation: 'context-panel', action: 'close' } },
      { label: 'close a window', arguments: { commandId: 'close-notes', operation: 'close', viewId: tabWindows.notes } },
      { label: 'close everything', arguments: { commandId: 'close-everything', operation: 'close-all' } },
    ],
    read_window: [
      { label: 'a window with page-reported content', arguments: { viewId: tabWindows.chart }, check: (result) => expectFields(result, { viewId: tabWindows.chart, untrusted: true }) },
      { label: 'a window with a selection only', arguments: { viewId: tabWindows.notes } },
    ],
    get_job: [
      { label: 'a finished HTML job', arguments: { jobId: seededJobIds.done }, check: (result) => { if (!isObject(result) || !isObject(result.job)) throw new Error('expected the job'); } },
      { label: 'a failed job without a retry', arguments: { jobId: seededJobIds.failed }, check: (result) => expectFields(result, { retryable: false }) },
    ],
    cancel_job: [
      { label: 'by words from the title', arguments: { query: 'Cheap flights' }, check: (result) => expectFields(result, { cancelled: 'Cheap flights to Lisbon' }) },
      { label: 'by job id', arguments: cancelById },
    ],
    conversation_search: [
      { label: 'keywords', arguments: { query: 'dentist' }, check: (result) => expectList(result, 'results') },
      { label: 'with a source and a date range', arguments: { query: 'weather', source: 'voice', from: '2026-11-01', to: '2026-11-30', limit: 5 } },
    ],
    attachment_read: [
      { label: 'the first page of a text file', arguments: { id: attachmentIds.budget }, check: (result) => { if (!isObject(result) || typeof result.content !== 'string' || !result.content.includes('Rent')) throw new Error('expected the file text'); } },
      { label: 'a search snippet', arguments: { id: attachmentIds.budget, query: 'Savings' } },
      { label: 'the description of an image', arguments: { id: attachmentIds.receipt } },
    ],
    show_in_chat: [
      {
        label: 'a forecast',
        arguments: {
          version: 1, type: 'forecast', title: 'Aarhus tomorrow', source: { label: 'Open-Meteo', status: 'complete' },
          summary: 'Cloudy in Aarhus tomorrow, high 9 °C, low 4 °C, 30% chance of rain.',
          data: { place: 'Aarhus', date: '2026-11-22', conditions: 'Cloudy', symbol: 'cloudy', highC: 9, lowC: 4, rainChancePercent: 30 },
        },
        check: (result) => { if (!isObject(result) || typeof result.blockId !== 'string') throw new Error('expected a block id'); },
      },
      {
        label: 'a chart',
        arguments: {
          version: 1, type: 'chart', title: 'Temperature this week', source: { label: 'Open-Meteo', status: 'complete' },
          summary: 'Temperature in Aarhus rises from 4 °C on Monday to 9 °C on Wednesday.',
          data: { xLabel: 'Day', panels: [{ title: 'Temperature', unit: '°C', kind: 'line', series: [{ name: 'Aarhus', points: [{ x: 'Mon', y: 4 }, { x: 'Tue', y: 6 }, { x: 'Wed', y: 9 }] }] }] },
        },
      },
      {
        label: 'a view',
        arguments: {
          version: 1, type: 'view', title: 'Open tasks', source: { label: 'Jarvis tasks', status: 'complete' },
          summary: 'Two open tasks: buy milk and book the dentist.',
          data: { view: listView('Open tasks', [{ title: 'Buy milk' }, { title: 'Book the dentist' }]) },
        },
      },
    ],
    read_backend_logs: [
      { label: 'the last 15 minutes', arguments: {}, check: (result) => expectFields(result, { status: 'ok', trust: 'untrusted_evidence' }) },
      { label: 'a window of one hour with a limit', arguments: { start: isoSecondsAgo(2 * 3_600), end: isoSecondsAgo(3_600), limit: 10 }, check: (result) => expectFields(result, { status: 'ok' }) },
    ],
  };

  return {
    id: 'core',
    covers: ['core', 'conversation', 'sleep', 'recipes', 'backendLogs', 'phoneStatus', 'githubWebhook', 'notesFolderOrder', 'notesPreferences', 'groceries'],
    modules: [
      core,
      createGroceriesModule({ store: groceries.store }),
      conversation,
      createSleepModule(scaler),
      createRecipeModule(),
      createBackendLogsModule({
        config: logsConfig,
        getToken: async () => 'conformance-log-analytics-token',
        fetch: createLogAnalyticsFetch(logsAppName),
      }),
      createPhoneStatusModule({ configured: true, store: createPhoneSessionFake() }),
      createGithubWebhookModule({
        deliveryStore: createWebhookDeliveryFake(), getSecret: async () => 'conformance-webhook-secret',
        isTrackedRepository: (repository) => repository === 'DanAakesen/jarvis', onMapping: async () => {},
      }),
      createNotesFolderOrderModule(createNotesFolderOrderFake()),
      createNotesPreferencesModule(createNotesPreferencesFake()),
    ],
    appOptions: {
      settingsStore, piSettings,
      modelCatalogue,
      foundryAgentAdmin: foundryProjectFixture().admin,
      modelDeploymentWorkflow: createModelDeploymentFake(modelCatalogue, settingsStore, ownerInteractions),
      credentialStatusStore,
      renewCodexCredential: createCodexRenewalFake(credentialStatusStore),
      usageStore: createUsageFake(),
      backgroundJobStore: createBackgroundJobFake(),
      nowFeedStore: createNowFeedFake(),
      conversationAttachments: createAttachmentsFake(),
      conversationSummaryStore: createConversationSummaryFake(),
      attachmentVision: attachmentVisionFake,
      ownerInteractions: {
        ...ownerInteractions,
        async requestConfirmation(kind, ...args) {
          if (kind === 'delete') return;
          return ownerInteractions.requestConfirmation(kind, ...args);
        },
      },
      workspaceCommands,
      uiNavigation,
      systemStatusReader: createSystemStatusFake(),
      systemSmokeProbes: systemSmokeProbesFake as Partial<Record<SystemSmokeCheckId, SystemStatusProbe>>,
      phoneSessionStore: createPhoneSessionFake(),
      taskStatusNotificationStore: createTaskStatusNotificationFake(),
      containerAppScaler: scaler,
    },
    cases,
  };
};
