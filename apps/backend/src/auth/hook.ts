import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import { localWebOrigin, type BackendConfig } from '../config.js';
import { exportDevicePaths, validateExportDevice, verifyExportCredential, type NutritionExportCredentialVerifier } from '../health/nutrition-export/auth.js';
import { healthUploadRoutes } from '../health/health-upload/server.js';
import { healthMcpMetadataPaths, healthMcpPaths } from '../health/mcp/paths.js';
import {
  AuthenticationDenied, createTokenVerifier, isAgentPrincipal, isRunnerPrincipal,
  isPcBridgePrincipal, isPhoneEventGridPrincipal, isDeployPrincipal,
  isHealthConnectorPrincipal, type HealthConnectorPrincipal,
  type AgentPrincipal, type DeployPrincipal, type PcBridgePrincipal, type PhoneEventGridPrincipal, type RunnerPrincipal,
  type TokenVerifier, type UserPrincipal,
} from './verify.js';
import { auditOwnerSessionRefreshFailed, auditOwnerSessionRejected } from './session/audit.js';
import { ownerSessionPolicy } from './session/config.js';
import { OwnerSessionThrottled, OwnerSessionUnavailable, type OwnerSessionContext, type OwnerSessionVerifier } from './session/service.js';
import { ownerSessionTokenPrefix } from './session/token.js';
import { watchCredentialPrefix, watchTranscriptionPath, WatchCredentialUnavailable, type WatchCredentials } from './watch-credential.js';
import { inboxCapturePath, inboxCapturePrefix, inboxMcpPath, InboxCaptureCredentialUnavailable, type InboxCaptureCredentials } from './inbox-capture-credential.js';
import { piMcpCredential, piMcpPath, piMcpPrefix, secretsMatch, type PiAuth } from './pi-credential.js';
import { VOICE_SUBPROTOCOL } from '../websocket.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** True only on the PI MCP route, after the managed agent presented the static PI credential. */
    piMcpAccess: boolean;
    principal: UserPrincipal | null;
    agentPrincipal: AgentPrincipal | null;
    runnerPrincipal: RunnerPrincipal | null;
    pcBridgePrincipal: PcBridgePrincipal | null;
    phoneEventGridPrincipal: PhoneEventGridPrincipal | null;
    deployPrincipal: DeployPrincipal | null;
    healthConnectorPrincipal: HealthConnectorPrincipal | null;
    // Set only when the request authenticated with an owner session token instead of an Entra token.
    ownerSession: OwnerSessionContext | null;
    /** Stored Dan message used to attribute and authorize Personal Memory writes. */
    jarvisMemorySourceMessageId?: string;
  }
  // Service identities may call only the routes that explicitly opt in.
  interface FastifyContextConfig {
    jarvisAgent?: boolean;
    jarvisRunner?: boolean;
    jarvisPcBridge?: boolean;
    githubWebhook?: boolean;
    jarvisPhoneEvents?: boolean;
    jarvisPhoneMedia?: boolean;
    jarvisPhoneCallback?: boolean;
    jarvisDeploySmoke?: boolean;
    jarvisHealthMcp?: boolean;
    jarvisHealthMcpMetadata?: boolean;
    jarvisHealthMcpMetadataUrl?: string;
  }
}

const VOICE_AUTH_PREFIX = 'jarvis.auth.';
const VOICE_ROUTES = new Set(['/voice', '/voice/live']);

function voiceWebsocketToken(request: FastifyRequest): string | undefined {
  if (request.method !== 'GET' || !VOICE_ROUTES.has(request.routeOptions.url ?? '') ||
      request.headers.upgrade?.toLowerCase() !== 'websocket') return undefined;
  const rawHeaders = request.raw.rawHeaders;
  const duplicates = rawHeaders.filter((_value, index) =>
    index % 2 === 0 && rawHeaders[index]?.toLowerCase() === 'sec-websocket-protocol').length > 1;
  const header = request.headers['sec-websocket-protocol'];
  if (duplicates || typeof header !== 'string' || header.length > 16_384) return undefined;
  const protocols = header.split(',').map((protocol) => protocol.trim());
  if (protocols.length !== 2 || new Set(protocols).size !== 2 ||
      !protocols.includes(VOICE_SUBPROTOCOL) || protocols.includes('jarvis.voice.v1')) return undefined;
  const tokenProtocol = protocols.find((protocol) => protocol.startsWith(VOICE_AUTH_PREFIX));
  const token = tokenProtocol?.slice(VOICE_AUTH_PREFIX.length);
  return token && /^[\w-]+\.[\w-]+\.[\w-]+$/u.test(token) ? token : undefined;
}

export function installAuthentication<Logger extends FastifyBaseLogger>(app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>, config: BackendConfig, verify: TokenVerifier = createTokenVerifier(config.auth), exportDeviceVerifier?: NutritionExportCredentialVerifier, healthUploadEnabled = false, ownerSessions?: OwnerSessionVerifier, watchCredentials?: WatchCredentials, inboxCredentials?: InboxCaptureCredentials, piAuth?: PiAuth) {
  app.decorateRequest('piMcpAccess', false);
  app.decorateRequest('principal', null);
  app.decorateRequest('agentPrincipal', null);
  app.decorateRequest('runnerPrincipal', null);
  app.decorateRequest('pcBridgePrincipal', null);
  app.decorateRequest('phoneEventGridPrincipal', null);
  app.decorateRequest('deployPrincipal', null);
  app.decorateRequest('healthConnectorPrincipal', null);
  app.decorateRequest('nutritionExportPrincipal', null);
  app.decorateRequest('ownerSession', null);
  // Owner session tokens carry the `js.` prefix, which no Entra or service token has. With the feature switch
  // off no verifier is installed, so such a token is refused like any other invalid one.
  const verifyOwnerSession = async (request: FastifyRequest, token: string): Promise<UserPrincipal> => {
    if (!ownerSessions) {
      auditOwnerSessionRejected(request, 'disabled', { statusCode: 401 });
      throw new AuthenticationDenied(401);
    }
    const verdict = await ownerSessions.verify(token);
    if (!verdict.ok) {
      auditOwnerSessionRejected(request, verdict.reason, { statusCode: 401, sessionPrefix: verdict.prefix });
      throw new AuthenticationDenied(401);
    }
    if (verdict.refresh === 'failed') auditOwnerSessionRefreshFailed(request, verdict.session.prefix);
    request.ownerSession = verdict.session;
    return verdict.principal;
  };
  app.addHook('onRequest', async (request, reply) => {
    if (request.routeOptions.url === '/health' && ['GET', 'HEAD'].includes(request.method)) return;
    if (request.routeOptions.config?.jarvisHealthMcpMetadata === true &&
        healthMcpMetadataPaths.has(request.routeOptions.url ?? '') && ['GET', 'HEAD'].includes(request.method)) return;
    if (request.routeOptions.config?.githubWebhook === true) return;
    if (request.method === 'GET' && request.routeOptions.url === '/phone/media' &&
        request.routeOptions.config?.jarvisPhoneMedia === true) return;
    if (request.method === 'POST' && request.routeOptions.url === '/phone/callback' &&
        request.routeOptions.config?.jarvisPhoneCallback === true) return;
    // Only the explicitly installed upload plugin owns these exact POST paths.
    // Its rate/concurrency guards run BEFORE its capability verifier/SQL calls.
    if (healthUploadEnabled && request.routeOptions.config?.jarvisHealthUpload === true && request.method === 'POST' &&
        Object.hasOwn(healthUploadRoutes,request.routeOptions.url ?? '')) return;
    // Only the CORS plugin's generated OPTIONS route may run without a token.
    // Explicit business OPTIONS endpoints still require authentication.
    const origin = request.headers.origin;
    if (request.method === 'OPTIONS' && request.routeOptions.url === '*' &&
      (origin === localWebOrigin || (config.staticWebAppOrigin !== undefined && origin === config.staticWebAppOrigin))) return;
    const header = request.headers.authorization;
    const rawHeaders = request.raw.rawHeaders;
    const duplicate = rawHeaders.filter((_value, index) => index % 2 === 0 && rawHeaders[index]?.toLowerCase() === 'authorization').length > 1;
    const match = typeof header === 'string' && header.length <= 16_384 ? /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(header) : null;
    // Logged on denial so a refused request can be traced without logging any credential.
    let reason = 'invalid_token';
    try {
      if (request.routeOptions.config?.jarvisNutritionExport === true) {
        reason = 'nutrition_export_capability_denied';
        if (duplicate || request.method !== 'POST' || !exportDevicePaths.has(request.routeOptions.url ?? '') || !exportDeviceVerifier ||
            typeof header !== 'string' || !/^Bearer [A-Za-z0-9_-]{43,256}$/u.test(header)) throw new AuthenticationDenied(403);
        const device = await verifyExportCredential(exportDeviceVerifier,header.slice(7));
        request.nutritionExportPrincipal = validateExportDevice(device,config.auth.ownerObjectId);
        return;
      }
      const watchToken = typeof header === 'string' && header.length <= 128 &&
        header.slice(0, 7).toLowerCase() === ['bear', 'er '].join('') &&
        /^jw\.[A-Za-z0-9_-]{43}$/u.test(header.slice(7)) ? header.slice(7) : undefined;
      const inboxToken = typeof header === 'string' && header.length <= 128 &&
        header.slice(0, 7).toLowerCase() === ['bear', 'er '].join('') &&
        /^ji\.[A-Za-z0-9_-]{43}$/u.test(header.slice(7)) ? header.slice(7) : undefined;
      const piSecret = piMcpCredential(header);
      const token = header === undefined && !duplicate ? voiceWebsocketToken(request) : match?.[1] ?? watchToken ?? inboxToken ??
        (piSecret === undefined ? undefined : `${piMcpPrefix}${piSecret}`);
      if (duplicate) reason = 'duplicate_authorization';
      else if (!token) reason = header === undefined ? 'missing_token' : 'malformed_authorization';
      if (duplicate || !token) throw new AuthenticationDenied(401);
      if (token.startsWith(watchCredentialPrefix)) {
        if (request.method !== 'POST' || request.routeOptions.url !== watchTranscriptionPath) throw new AuthenticationDenied(403);
        if (!watchCredentials || !await watchCredentials.verify(token)) throw new AuthenticationDenied(401);
        request.watchCredentialHash = createHash('sha256').update(token).digest('hex');
        request.log.info({
          stage: 'credential_verified', durationMs: Math.round(performance.now() - request.requestStartedAt),
        }, 'watch_transcription.stage');
        return;
      }
      if (token.startsWith(inboxCapturePrefix)) {
        // An inbox credential opens the capture route and the inbox MCP route, nothing else; its scope limits what it can do there.
        const url = request.routeOptions.url;
        if (!(request.method === 'POST' && url === inboxCapturePath) &&
            !(url === inboxMcpPath && ['POST', 'GET', 'DELETE'].includes(request.method))) throw new AuthenticationDenied(403);
        const access = inboxCredentials ? await inboxCredentials.verify(token) : null;
        if (!access) throw new AuthenticationDenied(401);
        request.inboxCredentialAccess = access;
        request.inboxCaptureCredentialHash = createHash('sha256').update(token).digest('hex');
        return;
      }
      if (token.startsWith(piMcpPrefix) && piSecret !== undefined) {
        // The static PI credential opens the PI MCP route and nothing else. It proves the caller is our managed agent;
        // each tool call is then authorized by the per-turn reference that route checks.
        if (request.routeOptions.url !== piMcpPath || !['POST', 'GET', 'DELETE'].includes(request.method)) {
          throw new AuthenticationDenied(403);
        }
        if (piAuth?.mcpSecret === undefined || !secretsMatch(piAuth.mcpSecret, piSecret)) throw new AuthenticationDenied(401);
        request.piMcpAccess = true;
        return;
      }
      const principal = piAuth !== undefined && secretsMatch(piAuth.dispatch.token, token) ? piAuth.dispatch.principal
        : token.startsWith(ownerSessionTokenPrefix) ? await verifyOwnerSession(request, token) : await verify(token);
      reason = 'principal_not_allowed_on_route';
      if (isHealthConnectorPrincipal(principal)) {
        if (request.routeOptions.config?.jarvisHealthMcp !== true || !healthMcpPaths.has(request.routeOptions.url ?? '') ||
            !['POST', 'GET', 'DELETE'].includes(request.method)) throw new AuthenticationDenied(403);
        request.healthConnectorPrincipal = principal;
      } else if (isAgentPrincipal(principal)) {
        if (request.routeOptions.config?.jarvisAgent !== true) throw new AuthenticationDenied(403);
        request.agentPrincipal = principal;
      } else if (isRunnerPrincipal(principal)) {
        if (request.routeOptions.config?.jarvisRunner !== true) throw new AuthenticationDenied(403);
        request.runnerPrincipal = principal;
      } else if (isPcBridgePrincipal(principal)) {
        if (request.routeOptions.config?.jarvisPcBridge !== true) throw new AuthenticationDenied(403);
        request.pcBridgePrincipal = principal;
      } else if (isPhoneEventGridPrincipal(principal)) {
        if (request.method !== 'POST' || request.routeOptions.url !== '/phone/events' ||
            request.routeOptions.config?.jarvisPhoneEvents !== true) {
          throw new AuthenticationDenied(403);
        }
        request.phoneEventGridPrincipal = principal;
      } else if (isDeployPrincipal(principal)) {
        const deployRoute = (request.method === 'GET' && request.routeOptions.url === '/status/smoke') ||
          (request.method === 'POST' && request.routeOptions.url === '/pi/smoke');
        if (!deployRoute || request.routeOptions.config?.jarvisDeploySmoke !== true) {
          throw new AuthenticationDenied(403);
        }
        request.deployPrincipal = principal;
      } else {
        if (request.routeOptions.config?.jarvisRunner === true ||
            request.routeOptions.config?.jarvisPcBridge === true ||
            request.routeOptions.config?.jarvisPhoneEvents === true) throw new AuthenticationDenied(403);
        // The deploy smoke route exists for the deployment identity. An owner session never satisfies it.
        if (request.ownerSession !== null && request.routeOptions.config?.jarvisDeploySmoke === true) throw new AuthenticationDenied(403);
        request.principal = principal;
      }
    } catch (error) {
      const throttled = error instanceof OwnerSessionThrottled;
      const unavailable = error instanceof OwnerSessionUnavailable || error instanceof WatchCredentialUnavailable ||
        error instanceof InboxCaptureCredentialUnavailable;
      const statusCode = throttled ? 429 : unavailable ? 503 : error instanceof AuthenticationDenied ? error.statusCode : 401;
      const path = (request.raw.url ?? '').split('?')[0]?.slice(0, 200);
      if (error instanceof OwnerSessionThrottled) auditOwnerSessionRejected(request, 'throttled', { statusCode });
      else if (error instanceof OwnerSessionUnavailable) auditOwnerSessionRejected(request, 'store_unavailable', { statusCode });
      else request.log.warn({ statusCode, reason, method: request.method, route: path }, 'request.auth_denied');
      // Denials precede the CORS hook; let the approved browser read 401/403.
      if (origin === localWebOrigin || (config.staticWebAppOrigin !== undefined && origin === config.staticWebAppOrigin)) {
        reply.header('Access-Control-Allow-Origin', origin).header('Vary', 'Origin');
      }
      if (statusCode === 401) {
        const metadata = request.routeOptions.config?.jarvisHealthMcp === true && healthMcpPaths.has(request.routeOptions.url ?? '')
          ? request.routeOptions.config.jarvisHealthMcpMetadataUrl : undefined;
        reply.header('WWW-Authenticate', metadata ? `Bearer resource_metadata="${metadata}"` : 'Bearer');
      }
      if (error instanceof OwnerSessionThrottled) {
        // The token was not judged: this replica is shedding lookups of ids it does not know. Retry, never sign out.
        reply.header('Retry-After', String(error.retryAfterSeconds));
        return reply.code(429).send({ error: 'Too many requests' });
      }
      if (unavailable) {
        // The session store could not be read. Tell the client to retry instead of treating it as a sign-out.
        reply.header('Retry-After', String(ownerSessionPolicy.unavailableRetryAfterSeconds));
        return reply.code(503).send({ error: 'Service unavailable' });
      }
      return reply.code(statusCode).send({ error: statusCode === 401 ? 'Unauthorized' : 'Forbidden' });
    }
  });
}
