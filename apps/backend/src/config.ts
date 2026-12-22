import type { Level } from 'pino';
import { loadAuthConfig, type AuthConfig } from './auth/config.js';
import { ConfigurationError } from './configuration-error.js';
import { defaultWebSearchDailyCreditCap, defaultWebSearchMonthlyCreditCap } from './core/web-search.js';
import { loadBackendLogsConfig, type BackendLogsConfig } from './operations/backend-logs.js';
import { loadBackendLogProbeConfig, type BackendLogProbeConfig } from './operations/backend-log-authorization.js';
import { GPT_REALTIME_DEPLOYMENT, MAI_TRANSCRIBE_DEPLOYMENT, normalizeFoundryProjectEndpoint } from './voice/realtime-protocol.js';
export { ConfigurationError } from './configuration-error.js';

export interface BackendConfig {
  port: number;
  staticWebAppOrigin?: string;
  logLevel: Level;
  applicationInsightsConnectionString?: string;
  backendLogs?: BackendLogsConfig;
  backendLogProbe?: BackendLogProbeConfig;
  keyVaultUri?: string;
  foundryVoiceDeploymentName?: string;
  voiceTranscriptionModel?: string;
  microsoftDecisionDeploymentName?: string;
  /** The opt-in GPT-Live trial (`JARVIS_LIVE_TRIAL_DEPLOYMENT` and `JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT`, both or neither). Absent: no `/voice/live` route. */
  liveTrial?: { deployment: string; backendDeployment: string };
  foundryEndpoints?: {
    admin: string;
    runtime: string;
  };
  foundryAccountResourceId?: string;
  foundryRunnerAgentName?: string;
  foundryChatAgentName?: string;
  foundryCopilot?: { agentName: string; version: string; fingerprint: string };
  foundryCopilotPolicyCompatibility?: string;
  /** PI chat engine (managed Copilot-harness agent). Present only when its agent name and MCP secret are both set. */
  pi?: { agentName: string; mcpSecret: string; monthlyCapDkk: number; githubToken?: string; azureMcp?: { url: string; clientId: string } };
  foundryProjectEndpoint?: string;
  foundryMemoryEmbeddingDeploymentName?: string;
  githubAppId?: string;
  googleTimeZone?: string;
  /** Google Drive caps (#2414): largest file read or filed, PDF pages read per file and bytes downloaded per UTC day. */
  googleDrive: { maxFileBytes: number; maxPdfPages: number; dailyDownloadBytes: number };
  /** Web search: the Tavily key (absent means the tool reports itself unavailable) and the monthly and daily provider credit caps. */
  webSearch: { tavilyApiKey?: string; monthlyCreditCap: number; dailyCreditCap: number };
  monthlyBudgetResourceId?: string;
  /** GitHub billing for Usage (#2300): the fine-grained token it reads with (JARVIS_PI_GITHUB_TOKEN) and optional overrides of the published plan allowances; nothing requires them. */
  githubUsage?: { token?: string; included: { premiumRequests?: number; actionsComputeUsd?: number; storageGb?: number } };
  pushEnabled: boolean;
  proactiveEnabled: boolean;
  proactiveTodoWritesEnabled: boolean;
  proactiveAlertsEnabled: boolean;
  proactiveEventsEnabled: boolean;
  healthUploadEnabled: boolean;
  /** Loose Ends inbox tools and nudges; only the exact string "true" in JARVIS_INBOX_ENABLED turns them on. */
  inboxEnabled: boolean;
  /** Inbox follow-up nudges inside the proactive slots; needs JARVIS_INBOX_ENABLED and JARVIS_PROACTIVE_ENABLED. Exact "true" only. */
  inboxNudgesEnabled: boolean;
  /**
   * Durable Mail mirror (JARVIS_MAIL_MIRROR_ENABLED). Only the exact string "true" mounts it; the default is off, so a deploy
   * alone leaves `/mail/sync/*`, the PI port, start-up resume, refresh and write hooks unmounted and starts no import.
   */
  mailMirrorEnabled: boolean;
  /** Owner session tokens (JARVIS_OWNER_SESSION_ENABLED). False keeps the backend accepting Entra tokens only. */
  ownerSessionEnabled: boolean;
  /** Backend Voice startup greeting announcement (`JARVIS_VOICE_STARTUP_GREETING === 'true'`). */
  voiceStartupGreetingEnabled: boolean;
  /** P0 Windows Voice control timing v1 (JARVIS_VOICE_CONTROL_TIMING_ENABLED). Default true; set false to roll back. */
  voiceControlTimingEnabled: boolean;
  phone?: {
    acsEndpoint: string;
    acsResourceId: string;
    teamsResourceAccountObjectId: string;
    publicOrigin: string;
  };
  /** Present only when JARVIS_HEALTH_ENABLED (or the retired JARVIS_DAILY_ENABLED while the new name is absent) is exactly "true". Absent means Health is off and Jarvis is unchanged. */
  healthEnabled?: true;
  auth: AuthConfig;
}

export const localWebOrigin = 'http://localhost:5173';

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BackendConfig {
  const port = env.PORT ?? '3000';
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new ConfigurationError('PORT must be an integer from 1 to 65535');
  }
  const logLevel = env.LOG_LEVEL ?? 'info';
  if (!['trace', 'debug', 'info', 'warn', 'error', 'fatal'].includes(logLevel)) {
    throw new ConfigurationError('LOG_LEVEL must be a supported Pino level');
  }
  const origin = env.STATIC_WEB_APP_ORIGIN;
  if (origin !== undefined) {
    let valid = false;
    try {
      const url = new URL(origin);
      valid = url.protocol === 'https:' && url.origin === origin;
    } catch { /* Report only the setting name, never its value. */ }
    if (!valid) throw new ConfigurationError('STATIC_WEB_APP_ORIGIN must be an HTTPS origin without a path');
  } else if (env.NODE_ENV === 'production' || env.JARVIS_PUSH_ENABLED === 'true') {
    throw new ConfigurationError(env.NODE_ENV === 'production'
      ? 'STATIC_WEB_APP_ORIGIN is required in production'
      : 'STATIC_WEB_APP_ORIGIN is required when JARVIS_PUSH_ENABLED is true');
  }

  const foundryAdminEndpoint = env.FOUNDRY_ADMIN_ENDPOINT;
  const foundryRuntimeEndpoint = env.FOUNDRY_RUNTIME_ENDPOINT;
  if ((foundryAdminEndpoint === undefined) !== (foundryRuntimeEndpoint === undefined)) {
    throw new ConfigurationError('FOUNDRY_ADMIN_ENDPOINT and FOUNDRY_RUNTIME_ENDPOINT must be configured together');
  }
  if (foundryAdminEndpoint !== undefined && foundryRuntimeEndpoint !== undefined) {
    validateFoundryEndpoint(foundryAdminEndpoint, '.services.ai.azure.com', 'FOUNDRY_ADMIN_ENDPOINT');
    validateFoundryEndpoint(foundryRuntimeEndpoint, '.cognitiveservices.azure.com', 'FOUNDRY_RUNTIME_ENDPOINT');
  }
  const foundryAccountResourceId = env.FOUNDRY_ACCOUNT_RESOURCE_ID;
  if (foundryAccountResourceId !== undefined &&
      !/^\/subscriptions\/[a-f\d-]+\/resourceGroups\/[a-z\d._()-]+\/providers\/Microsoft\.CognitiveServices\/accounts\/[a-z\d-]+$/iu.test(foundryAccountResourceId)) {
    throw new ConfigurationError('FOUNDRY_ACCOUNT_RESOURCE_ID must identify a Foundry account');
  }

  const connectionString = env.APPLICATIONINSIGHTS_CONNECTION_STRING;
  if (connectionString !== undefined) {
    const fields = new Map(connectionString.split(';').filter(Boolean).map((field) => {
      const separator = field.indexOf('=');
      return [field.slice(0, separator).toLowerCase(), field.slice(separator + 1)];
    }));
    const key = fields.get('instrumentationkey') ?? '';
    let valid = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(key);
    for (const name of ['ingestionendpoint', 'liveendpoint']) {
      const endpoint = fields.get(name);
      if (endpoint === undefined) continue;
      try {
        const url = new URL(endpoint);
        valid &&= url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
      } catch { valid = false; }
    }
    if (!valid) throw new ConfigurationError('APPLICATIONINSIGHTS_CONNECTION_STRING is invalid');
  }

  let keyVaultUri: string | undefined;
  if (env.KEY_VAULT_URI !== undefined) {
    try {
      const url = new URL(env.KEY_VAULT_URI);
      if (url.protocol !== 'https:' || !/^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]\.vault\.azure\.net$/iu.test(url.hostname) ||
          url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        throw new Error();
      }
      keyVaultUri = url.origin + '/';
    } catch {
      throw new ConfigurationError('KEY_VAULT_URI must be a secure Azure Key Vault URL');
    }
  }

  let foundryProjectEndpoint: string | undefined;
  if (env.FOUNDRY_PROJECT_ENDPOINT !== undefined) {
    try {
      foundryProjectEndpoint = normalizeFoundryProjectEndpoint(env.FOUNDRY_PROJECT_ENDPOINT.trim());
    } catch {
      throw new ConfigurationError('FOUNDRY_PROJECT_ENDPOINT must be a secure Azure AI project URL');
    }
  }
  const foundryChatAgentName = env.JARVIS_CHAT_AGENT_NAME;
  if (foundryChatAgentName !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(foundryChatAgentName)) {
    throw new ConfigurationError('JARVIS_CHAT_AGENT_NAME must be a valid agent name');
  }
  if (foundryChatAgentName !== undefined && foundryProjectEndpoint === undefined) {
    throw new ConfigurationError('FOUNDRY_PROJECT_ENDPOINT is required when JARVIS_CHAT_AGENT_NAME is configured');
  }
  const foundryVoiceDeploymentName = env.JARVIS_VOICE_DEPLOYMENT_NAME || undefined;
  if (foundryVoiceDeploymentName !== undefined && foundryVoiceDeploymentName !== GPT_REALTIME_DEPLOYMENT) {
    throw new ConfigurationError(`JARVIS_VOICE_DEPLOYMENT_NAME must be ${GPT_REALTIME_DEPLOYMENT}`);
  }
  if (foundryVoiceDeploymentName !== undefined && foundryProjectEndpoint === undefined) {
    throw new ConfigurationError('FOUNDRY_PROJECT_ENDPOINT is required when JARVIS_VOICE_DEPLOYMENT_NAME is configured');
  }
  const voiceTranscriptionModel = env.JARVIS_VOICE_TRANSCRIPTION_MODEL?.trim() ||
    (foundryVoiceDeploymentName ? MAI_TRANSCRIBE_DEPLOYMENT : undefined);
  if (voiceTranscriptionModel !== undefined &&
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(voiceTranscriptionModel)) {
    throw new ConfigurationError('JARVIS_VOICE_TRANSCRIPTION_MODEL must be a valid deployment name');
  }
  if (voiceTranscriptionModel !== undefined && foundryProjectEndpoint === undefined) {
    throw new ConfigurationError('FOUNDRY_PROJECT_ENDPOINT is required when JARVIS_VOICE_TRANSCRIPTION_MODEL is configured');
  }
  const microsoftDecisionDeploymentName = env.JARVIS_DECISION_DEPLOYMENT_NAME?.trim() || undefined;
  if (microsoftDecisionDeploymentName !== undefined &&
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(microsoftDecisionDeploymentName)) {
    throw new ConfigurationError('JARVIS_DECISION_DEPLOYMENT_NAME must be a valid deployment name');
  }
  // The opt-in GPT-Live trial: both deployments or neither, never the production Realtime deployment, and only with a project to reach.
  const liveTrialDeployment = env.JARVIS_LIVE_TRIAL_DEPLOYMENT?.trim() || undefined;
  const liveTrialBackendDeployment = env.JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT?.trim() || undefined;
  if ((liveTrialDeployment === undefined) !== (liveTrialBackendDeployment === undefined)) {
    throw new ConfigurationError('JARVIS_LIVE_TRIAL_DEPLOYMENT and JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT must be configured together');
  }
  for (const [name, value] of [['JARVIS_LIVE_TRIAL_DEPLOYMENT', liveTrialDeployment], ['JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT', liveTrialBackendDeployment]] as const) {
    if (value !== undefined && (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value) || value === GPT_REALTIME_DEPLOYMENT)) {
      throw new ConfigurationError(`${name} must be a valid deployment name other than ${GPT_REALTIME_DEPLOYMENT}`);
    }
  }
  if (liveTrialDeployment !== undefined && foundryProjectEndpoint === undefined) {
    throw new ConfigurationError('FOUNDRY_PROJECT_ENDPOINT is required when the Live trial deployments are configured');
  }
  const copilotAgentName = env.FOUNDRY_COPILOT_AGENT_NAME || undefined;
  const copilotVersion = env.FOUNDRY_COPILOT_AGENT_VERSION || undefined;
  const copilotFingerprint = env.FOUNDRY_COPILOT_DEFINITION_SHA256 || undefined;
  const copilotConfigured = [copilotAgentName, copilotVersion, copilotFingerprint].some(value => value !== undefined);
  if (copilotConfigured && (!copilotAgentName || !copilotVersion || !copilotFingerprint || !foundryProjectEndpoint ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(copilotAgentName) ||
      copilotAgentName === (foundryChatAgentName ?? 'jarvis') ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(copilotVersion) ||
      !/^[0-9a-f]{64}$/u.test(copilotFingerprint))) {
    throw new ConfigurationError('Copilot tests require a separate agent name, pinned version, definition SHA256 and existing Foundry project endpoint');
  }
  const policyReceipt = env.FOUNDRY_COPILOT_POLICY_COMPATIBILITY;
  const foundryCopilotPolicyCompatibility = typeof policyReceipt === 'string' && /^[0-9a-f]{64}$/u.test(policyReceipt)
    ? policyReceipt : undefined;
  const foundryCopilot = copilotConfigured
    ? { agentName: copilotAgentName!, version: copilotVersion!, fingerprint: copilotFingerprint! }
    : undefined;
  const piAgentName = env.JARVIS_PI_AGENT_NAME || undefined;
  const piMcpSecret = env.JARVIS_PI_MCP_SECRET || undefined;
  const piCapSetting = env.JARVIS_PI_MONTHLY_CAP_DKK;
  const piMonthlyCapDkk = piCapSetting === undefined || piCapSetting === '' ? 100 : Number(piCapSetting);
  if (piAgentName !== undefined && (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(piAgentName) ||
      piAgentName === (foundryChatAgentName ?? 'jarvis') || piAgentName === copilotAgentName)) {
    throw new ConfigurationError('JARVIS_PI_AGENT_NAME must be a valid agent name separate from the other agents');
  }
  if (piMcpSecret !== undefined && !/^[A-Za-z0-9_-]{43,128}$/u.test(piMcpSecret)) {
    throw new ConfigurationError('JARVIS_PI_MCP_SECRET must be a 43 to 128 character URL-safe secret');
  }
  if (!Number.isFinite(piMonthlyCapDkk) || piMonthlyCapDkk <= 0 || piMonthlyCapDkk > 100_000) {
    throw new ConfigurationError('JARVIS_PI_MONTHLY_CAP_DKK must be a positive number of at most 100000');
  }
  if (piAgentName !== undefined && foundryProjectEndpoint === undefined) {
    throw new ConfigurationError('FOUNDRY_PROJECT_ENDPOINT is required when JARVIS_PI_AGENT_NAME is configured');
  }
  const piGithubToken = env.JARVIS_PI_GITHUB_TOKEN || undefined;
  if (piGithubToken !== undefined && !/^github_pat_[A-Za-z0-9_]{50,255}$/u.test(piGithubToken)) {
    throw new ConfigurationError('JARVIS_PI_GITHUB_TOKEN must be a fine-grained GitHub token');
  }
  const piAzureMcpUrl = env.JARVIS_PI_AZURE_MCP_URL || undefined;
  const piAzureMcpClientId = env.JARVIS_PI_AZURE_MCP_CLIENT_ID || undefined;
  if ((piAzureMcpUrl === undefined) !== (piAzureMcpClientId === undefined) ||
      (piAzureMcpUrl !== undefined && !/^https:\/\/[A-Za-z0-9.-]+\/?$/u.test(piAzureMcpUrl)) ||
      (piAzureMcpClientId !== undefined && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(piAzureMcpClientId))) {
    throw new ConfigurationError('JARVIS_PI_AZURE_MCP_URL (an https URL) and JARVIS_PI_AZURE_MCP_CLIENT_ID (a GUID) must be set together');
  }
  const pi = piAgentName !== undefined && piMcpSecret !== undefined
    ? {
      agentName: piAgentName, mcpSecret: piMcpSecret, monthlyCapDkk: piMonthlyCapDkk,
      ...(piGithubToken ? { githubToken: piGithubToken } : {}),
      ...(piAzureMcpUrl && piAzureMcpClientId ? { azureMcp: { url: piAzureMcpUrl, clientId: piAzureMcpClientId } } : {}),
    } : undefined;
  const tavilyApiKey = env.TAVILY_API_KEY?.trim() || undefined;
  const webSearchCap = (name: string, setting: string | undefined, fallback: number): number => {
    const value = setting === undefined || setting === '' ? fallback : Number(setting);
    if (!Number.isInteger(value) || value < 1 || value > 1_000_000) throw new ConfigurationError(`${name} must be a whole number from 1 to 1000000`);
    return value;
  };
  const webSearchMonthlyCreditCap = webSearchCap('JARVIS_WEB_SEARCH_MONTHLY_CREDIT_CAP', env.JARVIS_WEB_SEARCH_MONTHLY_CREDIT_CAP, defaultWebSearchMonthlyCreditCap);
  const webSearchDailyCreditCap = webSearchCap('JARVIS_WEB_SEARCH_DAILY_CREDIT_CAP', env.JARVIS_WEB_SEARCH_DAILY_CREDIT_CAP, defaultWebSearchDailyCreditCap);
  const foundryMemoryEmbeddingDeploymentName = env.JARVIS_MEMORY_EMBEDDING_DEPLOYMENT_NAME;
  if (foundryMemoryEmbeddingDeploymentName !== undefined &&
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(foundryMemoryEmbeddingDeploymentName)) {
    throw new ConfigurationError('JARVIS_MEMORY_EMBEDDING_DEPLOYMENT_NAME must be a valid deployment name');
  }
  if (foundryMemoryEmbeddingDeploymentName !== undefined && foundryProjectEndpoint === undefined) {
    throw new ConfigurationError('FOUNDRY_PROJECT_ENDPOINT is required when memory embeddings are configured');
  }
  const foundryRunnerAgentName = env.FOUNDRY_RUNNER_AGENT_NAME;
  if (foundryRunnerAgentName !== undefined && !/^[A-Za-z0-9._-]{1,128}$/u.test(foundryRunnerAgentName)) {
    throw new ConfigurationError('FOUNDRY_RUNNER_AGENT_NAME must be a valid agent name');
  }
  const githubAppId = env.GITHUB_APP_ID;
  if (githubAppId !== undefined && !/^[1-9][0-9]{0,19}$/u.test(githubAppId)) {
    throw new ConfigurationError('GITHUB_APP_ID must be a positive decimal identifier');
  }
  if (githubAppId !== undefined && keyVaultUri === undefined) {
    throw new ConfigurationError('KEY_VAULT_URI is required when GITHUB_APP_ID is configured');
  }
  const googleTimeZone = env.JARVIS_GOOGLE_TIME_ZONE;
  if (googleTimeZone !== undefined && keyVaultUri === undefined) {
    throw new ConfigurationError('KEY_VAULT_URI is required when JARVIS_GOOGLE_TIME_ZONE is configured');
  }
  if (googleTimeZone !== undefined) {
    try { new Intl.DateTimeFormat('en-GB', { timeZone: googleTimeZone }); }
    catch { throw new ConfigurationError('JARVIS_GOOGLE_TIME_ZONE must be a supported time zone'); }
  }
  const driveCap = (name: string, fallback: number, max: number): number => {
    const setting = env[name];
    const value = setting === undefined || setting === '' ? fallback : Number(setting);
    if (!Number.isInteger(value) || value < 1 || value > max) throw new ConfigurationError(`${name} must be a whole number from 1 to ${max}`);
    return value;
  };
  const googleDrive = {
    maxFileBytes: driveCap('JARVIS_GOOGLE_DRIVE_MAX_FILE_MB', 20, 100) * 1024 * 1024,
    maxPdfPages: driveCap('JARVIS_GOOGLE_DRIVE_MAX_PDF_PAGES', 100, 1000),
    dailyDownloadBytes: driveCap('JARVIS_GOOGLE_DRIVE_DAILY_DOWNLOAD_MB', 200, 10_000) * 1024 * 1024,
  };
  const phoneEndpoint = env.JARVIS_PHONE_ACS_ENDPOINT;
  const phoneResourceId = env.JARVIS_PHONE_ACS_RESOURCE_ID;
  const teamsResourceAccountObjectId = env.JARVIS_PHONE_TEAMS_RESOURCE_ACCOUNT_OBJECT_ID;
  const phonePublicOrigin = env.JARVIS_PHONE_PUBLIC_ORIGIN;
  const phoneValues = [phoneEndpoint, phoneResourceId, teamsResourceAccountObjectId, phonePublicOrigin];
  if (phoneValues.some((value) => value !== undefined) &&
      phoneValues.some((value) => value === undefined)) {
    throw new ConfigurationError('ACS endpoint, resource ID, Teams resource-account object ID, and public origin must be configured together');
  }
  let phone: BackendConfig['phone'];
  if (phoneEndpoint !== undefined && phoneResourceId !== undefined &&
      teamsResourceAccountObjectId !== undefined) {
    let endpoint: URL;
    try { endpoint = new URL(phoneEndpoint); }
    catch { throw new ConfigurationError('JARVIS_PHONE_ACS_ENDPOINT must be a secure ACS endpoint'); }
    if (endpoint.protocol !== 'https:' || endpoint.port || endpoint.username || endpoint.password ||
        endpoint.search || endpoint.hash || endpoint.pathname !== '/' ||
        !(endpoint.hostname.endsWith('.communication.azure.com') ||
          endpoint.hostname.endsWith('.communications.azure.net'))) {
      throw new ConfigurationError('JARVIS_PHONE_ACS_ENDPOINT must be a secure ACS endpoint');
    }
    if (!/^\/subscriptions\/[\da-f-]+\/resourceGroups\/[a-z\d._()-]+\/providers\/Microsoft\.Communication\/communicationServices\/[a-z\d-]+$/iu.test(phoneResourceId)) {
      throw new ConfigurationError('JARVIS_PHONE_ACS_RESOURCE_ID must be an Azure Communication Services resource ID');
    }
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(teamsResourceAccountObjectId)) {
      throw new ConfigurationError('JARVIS_PHONE_TEAMS_RESOURCE_ACCOUNT_OBJECT_ID must be a UUID');
    }
    if (!keyVaultUri || !foundryProjectEndpoint || !env.ENTRA_PHONE_EVENT_GRID_OBJECT_ID) {
      throw new ConfigurationError('Phone calling requires Key Vault, the Foundry project, and Event Grid identity configuration');
    }
    let publicOrigin: URL;
    try { publicOrigin = new URL(phonePublicOrigin!); }
    catch { throw new ConfigurationError('JARVIS_PHONE_PUBLIC_ORIGIN must be a secure HTTPS origin'); }
    if (publicOrigin.protocol !== 'https:' || publicOrigin.port || publicOrigin.username || publicOrigin.password ||
        publicOrigin.pathname !== '/' || publicOrigin.search || publicOrigin.hash) {
      throw new ConfigurationError('JARVIS_PHONE_PUBLIC_ORIGIN must be a secure HTTPS origin');
    }
    phone = {
      acsEndpoint: endpoint.origin,
      acsResourceId: phoneResourceId.toLowerCase(),
      teamsResourceAccountObjectId: teamsResourceAccountObjectId.toLowerCase(),
      publicOrigin: publicOrigin.origin,
    };
  }
  const monthlyBudgetResourceId = env.JARVIS_MONTHLY_BUDGET_RESOURCE_ID;
  if (monthlyBudgetResourceId !== undefined &&
    !/^\/subscriptions\/[\da-f-]+\/resourceGroups\/[a-z\d._()-]+\/providers\/Microsoft\.Consumption\/budgets\/[a-z\d._()-]+$/iu.test(monthlyBudgetResourceId)) {
    throw new ConfigurationError('JARVIS_MONTHLY_BUDGET_RESOURCE_ID must be an Azure budget resource ID');
  }
  const githubIncluded = (name: string, setting: string | undefined): number | undefined => {
    if (setting === undefined || setting === '') return undefined;
    const value = Number(setting);
    if (!/^\d+(\.\d+)?$/u.test(setting) || !(value > 0) || value > 1_000_000) {
      throw new ConfigurationError(`${name} must be a positive number of at most 1000000`);
    }
    return value;
  };
  const githubUsageIncluded = {
    premiumRequests: githubIncluded('JARVIS_GITHUB_INCLUDED_PREMIUM_REQUESTS', env.JARVIS_GITHUB_INCLUDED_PREMIUM_REQUESTS),
    actionsComputeUsd: githubIncluded('JARVIS_GITHUB_INCLUDED_ACTIONS_COMPUTE_USD', env.JARVIS_GITHUB_INCLUDED_ACTIONS_COMPUTE_USD),
    storageGb: githubIncluded('JARVIS_GITHUB_INCLUDED_STORAGE_GB', env.JARVIS_GITHUB_INCLUDED_STORAGE_GB),
  };
  const githubUsage = piGithubToken !== undefined || Object.values(githubUsageIncluded).some(value => value !== undefined)
    ? {
      ...(piGithubToken ? { token: piGithubToken } : {}),
      included: Object.fromEntries(Object.entries(githubUsageIncluded).filter(([, value]) => value !== undefined)),
    } : undefined;
  const healthSetting = env.JARVIS_HEALTH_ENABLED ?? env.JARVIS_DAILY_ENABLED;
  if (healthSetting !== undefined && healthSetting !== 'true' && healthSetting !== 'false') {
    throw new ConfigurationError('JARVIS_HEALTH_ENABLED must be true or false');
  }
  const healthUploadSetting = env.JARVIS_HEALTH_UPLOAD_ENABLED;
  if (healthUploadSetting !== undefined && healthUploadSetting !== 'true' && healthUploadSetting !== 'false') {
    throw new ConfigurationError('JARVIS_HEALTH_UPLOAD_ENABLED must be true or false');
  }
  const ownerSessionSetting = env.JARVIS_OWNER_SESSION_ENABLED;
  if (ownerSessionSetting !== undefined && ownerSessionSetting !== 'true' && ownerSessionSetting !== 'false') {
    throw new ConfigurationError('JARVIS_OWNER_SESSION_ENABLED must be true or false');
  }
  const mailMirrorSetting = env.JARVIS_MAIL_MIRROR_ENABLED;
  if (mailMirrorSetting !== undefined && mailMirrorSetting !== 'true' && mailMirrorSetting !== 'false') {
    throw new ConfigurationError('JARVIS_MAIL_MIRROR_ENABLED must be true or false');
  }
  const voiceStartupGreetingSetting = env.JARVIS_VOICE_STARTUP_GREETING;
  if (voiceStartupGreetingSetting !== undefined && voiceStartupGreetingSetting !== 'true' && voiceStartupGreetingSetting !== 'false') {
    throw new ConfigurationError('JARVIS_VOICE_STARTUP_GREETING must be true or false');
  }
  const voiceControlTimingSetting = env.JARVIS_VOICE_CONTROL_TIMING_ENABLED;
  if (voiceControlTimingSetting !== undefined && voiceControlTimingSetting !== 'true' && voiceControlTimingSetting !== 'false') {
    throw new ConfigurationError('JARVIS_VOICE_CONTROL_TIMING_ENABLED must be true or false');
  }
  const auth = loadAuthConfig(env);
  const backendLogs = loadBackendLogsConfig(env);
  const backendLogProbe = loadBackendLogProbeConfig(env);

  return {
    auth,
    ...(backendLogs ? { backendLogs } : {}),
    ...(backendLogProbe ? { backendLogProbe } : {}),
    port: Number(port),
    logLevel: logLevel as Level,
    ...(origin === undefined ? {} : { staticWebAppOrigin: origin }),
    ...(connectionString === undefined ? {} : { applicationInsightsConnectionString: connectionString }),
    ...(keyVaultUri === undefined ? {} : { keyVaultUri }),
    ...(foundryVoiceDeploymentName === undefined ? {} : { foundryVoiceDeploymentName }),
    ...(voiceTranscriptionModel === undefined ? {} : { voiceTranscriptionModel }),
    ...(microsoftDecisionDeploymentName === undefined ? {} : { microsoftDecisionDeploymentName }),
    ...(liveTrialDeployment === undefined || liveTrialBackendDeployment === undefined ? {} : {
      liveTrial: { deployment: liveTrialDeployment, backendDeployment: liveTrialBackendDeployment },
    }),
    ...(foundryAdminEndpoint === undefined || foundryRuntimeEndpoint === undefined ? {} : {
      foundryEndpoints: { admin: foundryAdminEndpoint, runtime: foundryRuntimeEndpoint },
    }),
    ...(foundryAccountResourceId === undefined ? {} : { foundryAccountResourceId }),
    ...(foundryRunnerAgentName === undefined ? {} : { foundryRunnerAgentName }),
    ...(foundryChatAgentName === undefined ? {} : { foundryChatAgentName }),
    ...(foundryCopilot === undefined ? {} : { foundryCopilot }),
    ...(foundryCopilotPolicyCompatibility === undefined ? {} : { foundryCopilotPolicyCompatibility }),
    ...(pi === undefined ? {} : { pi }),
    ...(foundryProjectEndpoint === undefined ? {} : { foundryProjectEndpoint }),
    ...(foundryMemoryEmbeddingDeploymentName === undefined ? {} : { foundryMemoryEmbeddingDeploymentName }),
    ...(githubAppId === undefined ? {} : { githubAppId }),
    webSearch: { ...(tavilyApiKey ? { tavilyApiKey } : {}), monthlyCreditCap: webSearchMonthlyCreditCap, dailyCreditCap: webSearchDailyCreditCap },
    ...(googleTimeZone === undefined ? {} : { googleTimeZone }),
    googleDrive,
    ...(monthlyBudgetResourceId === undefined ? {} : { monthlyBudgetResourceId }),
    ...(githubUsage === undefined ? {} : { githubUsage }),
    pushEnabled: env.JARVIS_PUSH_ENABLED === 'true',
    proactiveEnabled: env.JARVIS_PROACTIVE_ENABLED === 'true',
    proactiveTodoWritesEnabled: env.JARVIS_PROACTIVE_TODO_WRITES_ENABLED === 'true',
    proactiveAlertsEnabled: env.JARVIS_PROACTIVE_ALERTS_ENABLED === 'true',
    proactiveEventsEnabled: env.JARVIS_PROACTIVE_EVENTS_ENABLED === 'true',
    healthUploadEnabled: healthUploadSetting === 'true',
    inboxEnabled: env.JARVIS_INBOX_ENABLED === 'true',
    inboxNudgesEnabled: env.JARVIS_INBOX_NUDGES_ENABLED === 'true',
    mailMirrorEnabled: mailMirrorSetting === 'true',
    ownerSessionEnabled: ownerSessionSetting === 'true',
    voiceStartupGreetingEnabled: voiceStartupGreetingSetting === 'true',
    voiceControlTimingEnabled: voiceControlTimingSetting !== 'false',
    ...(phone ? { phone } : {}),
    ...(healthSetting === 'true' ? { healthEnabled: true as const } : {}),
  };
}

function validateFoundryEndpoint(value: string, hostSuffix: string, name: string): void {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new ConfigurationError(`${name} must be a valid Foundry project endpoint`); }
  if (url.protocol !== 'https:' || !url.hostname.endsWith(hostSuffix) || url.port ||
      url.username || url.password || url.search || url.hash ||
      !/^\/api\/projects\/[^/]+\/?$/u.test(url.pathname)) {
    throw new ConfigurationError(`${name} must be a secure Foundry project endpoint`);
  }
}
