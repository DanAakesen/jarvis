import { request as httpRequest } from 'node:http';
import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createLogger } from '../logging.js';
import { AuthenticationDenied, type TokenVerifier } from '../auth/verify.js';
import type { OwnerSessionService } from '../auth/session/service.js';
import { ownerSessionTokenPrefix } from '../auth/session/token.js';
import { watchCredentialPrefix, type WatchCredentials } from '../auth/watch-credential.js';
import { inboxCapturePrefix, type InboxCaptureCredentials } from '../auth/inbox-capture-credential.js';
import { piMcpPrefix, type PiAuth } from '../auth/pi-credential.js';
import { coreModule } from './index.js';
import type { SettingsStore } from './settings.js';
import { getCurrentLocationTool } from './settings-tools.js';
import { registerSettingsLocationRoutes } from './settings-location.js';
import { ToolFailure, ToolRefusal } from './tool-registry.js';
import { WorkspaceCommandBroker, type CurrentLocationReceipt } from './workspace-commands.js';

const config = loadConfig({
  STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net',
  JARVIS_OWNER_SESSION_ENABLED: 'true',
});
const ownerId = config.auth.ownerObjectId;
const tenantId = config.auth.tenantId;
const apps: ReturnType<typeof buildApp>[] = [];
const bareApps: ReturnType<typeof Fastify>[] = [];
const brokers: WorkspaceCommandBroker[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(bareApps.splice(0).map((app) => app.close()));
  for (const broker of brokers.splice(0)) broker.dispose();
});

const validWatchToken = `${watchCredentialPrefix}${'a'.repeat(43)}`;
const validInboxToken = `${inboxCapturePrefix}${'b'.repeat(43)}`;
const validPiMcpToken = `${piMcpPrefix}${'c'.repeat(43)}`;
const validOwnerSessionToken = `${ownerSessionTokenPrefix}owner.session`;
const validPiDispatchToken = 'pi.dispatch.token';

type SyntheticPrincipal = Awaited<ReturnType<TokenVerifier>>;

function createSyntheticTokens(): {
  tokens: Record<string, SyntheticPrincipal>;
  auth: TokenVerifier;
  ownerSessions: OwnerSessionService;
  watchCredentials: WatchCredentials;
  inboxCredentials: InboxCaptureCredentials;
  piAuth: PiAuth;
} {
  const tokens: Record<string, SyntheticPrincipal> = {
    'owner.entra.token': { objectId: ownerId, tenantId, displayName: 'Owner' },
    'other.user.token': { objectId: '00000000-0000-0000-0000-000000000001', tenantId, displayName: 'Other' },
    'jarvis.agent.token': { kind: 'jarvis-agent', objectId: '00000000-0000-0000-0000-000000000002', tenantId },
    'jarvis.runner.token': { kind: 'jarvis-runner', objectId: '00000000-0000-0000-0000-000000000003', tenantId },
    'jarvis.pcbridge.token': { kind: 'jarvis-pc-bridge', objectId: ownerId, tenantId },
    'jarvis.phone.token': { kind: 'jarvis-phone-event-grid', objectId: '00000000-0000-0000-0000-000000000004', tenantId },
    'jarvis.deploy.token': { kind: 'jarvis-deploy', objectId: config.auth.deployObjectId, tenantId },
    'jarvis.daily.token': { kind: 'jarvis-daily-connector', objectId: ownerId, tenantId, clientId: 'daily-client', scopes: [] },
  };
  const auth: TokenVerifier = async (token) => {
    const match = tokens[token];
    if (!match) throw new AuthenticationDenied(401);
    return match;
  };
  const ownerSessions = {
    verify: async (token: string) => token === validOwnerSessionToken
      ? {
          ok: true as const,
          principal: { objectId: ownerId, tenantId, displayName: 'Owner' },
          session: { id: 'sess-1', prefix: 'js.owner', deviceName: 'Windows', refresh: 'ok' as const },
          refresh: 'ok' as const,
        }
      : { ok: false as const, reason: 'invalid' as const, prefix: 'js.bad' },
  } as unknown as OwnerSessionService;
  const watchCredentials = {
    verify: async (token: string) => token === validWatchToken,
  } as unknown as WatchCredentials;
  const inboxCredentials = {
    verify: async (token: string) => token === validInboxToken ? { scope: 'capture' } : null,
  } as unknown as InboxCaptureCredentials;
  const piAuth: PiAuth = {
    mcpSecret: 'c'.repeat(43),
    dispatch: {
      token: validPiDispatchToken,
      principal: { kind: 'jarvis-agent', objectId: '00000000-0000-0000-0000-000000000002', tenantId },
    },
  };
  return { tokens, auth, ownerSessions, watchCredentials, inboxCredentials, piAuth };
}

function createFixture() {
  const logs: string[] = [];
  const output = new Writable({
    write(chunk: Buffer, _enc, done) {
      logs.push(chunk.toString());
      done();
    },
  });
  const broker = new WorkspaceCommandBroker();
  brokers.push(broker);
  const settingsWrite = vi.fn(async () => {
    throw new Error('settingsStore.write must never be called by /settings/location/current');
  });
  const settingsStore = {
    read: vi.fn(async () => ({})),
    write: settingsWrite,
  } as unknown as SettingsStore;
  const creds = createSyntheticTokens();
  const app = buildApp(config, createLogger(config, undefined, output), {
    auth: creds.auth,
    ownerSessions: creds.ownerSessions,
    watchCredentials: creds.watchCredentials,
    inboxCapture: { credentials: creds.inboxCredentials },
    piAuth: creds.piAuth,
    workspaceCommands: broker,
    settingsStore,
    modules: [coreModule],
  });
  apps.push(app);
  return { app, broker, logs, settingsWrite };
}

function connectPhone(
  broker: WorkspaceCommandBroker,
  options: { preciseLocation?: boolean; onCommand?: (commandId: string, sessionId: string) => void; onCancel?: (commandId: string) => void } = {},
) {
  const receivedCommands: string[] = [];
  const cancelledCommands: string[] = [];
  const connection = broker.connect(ownerId, (event, data) => {
    if (event === 'workspace-command') {
      receivedCommands.push(data.command.commandId);
      options.onCommand?.(data.command.commandId, connection.sessionId);
    } else if (event === 'workspace-cancel') {
      cancelledCommands.push(data.commandId);
      options.onCancel?.(data.commandId);
    }
    return true;
  });
  broker.updateSnapshot(ownerId, connection.sessionId, {
    windows: [],
    contextPanelOpen: false,
    device: { kind: 'phone', ...(options.preciseLocation === false ? {} : { preciseLocation: true as const }) },
  });
  return { connection, receivedCommands, cancelledCommands };
}

describe('POST /settings/location/current', () => {
  it('allows owner Entra and owner session tokens, and rejects unauthenticated, non-owner, service, delegated, deploy, watch, inbox, and PI credentials', async () => {
    const { app, broker } = createFixture();
    const observedAt = new Date().toISOString();
    const { receivedCommands } = connectPhone(broker, {
      onCommand: (commandId, sessionId) => {
        queueMicrotask(() => {
          broker.acknowledge(ownerId, sessionId, commandId, true, undefined, undefined, undefined, {
            latitude: 12.3456,
            longitude: -45.6789,
            accuracyMeters: 8.5,
            observedAt,
            streetAddress: '100 Synthetic Way',
          });
        });
      },
    });

    const entra = await app.inject({
      method: 'POST',
      url: '/settings/location/current',
      headers: { authorization: 'Bearer owner.entra.token' },
      payload: {},
    });
    expect(entra.statusCode).toBe(200);
    expect(entra.headers['cache-control']).toBe('no-store');
    expect(entra.json()).toEqual({
      latitude: 12.3456,
      longitude: -45.6789,
      accuracyMeters: 8.5,
      observedAt,
      streetAddress: '100 Synthetic Way',
    });

    const session = await app.inject({
      method: 'POST',
      url: '/settings/location/current',
      headers: { authorization: `Bearer ${validOwnerSessionToken}` },
      payload: {},
    });
    expect(session.statusCode).toBe(200);
    expect(session.headers['cache-control']).toBe('no-store');
    expect(receivedCommands).toHaveLength(2);

    const unauthenticated = await app.inject({
      method: 'POST',
      url: '/settings/location/current',
      payload: {},
    });
    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.headers['cache-control']).toBe('no-store');

    const forbiddenHeaders = [
      'Bearer other.user.token',
      'Bearer jarvis.agent.token',
      'Bearer jarvis.runner.token',
      'Bearer jarvis.pcbridge.token',
      'Bearer jarvis.phone.token',
      'Bearer jarvis.deploy.token',
      'Bearer jarvis.daily.token',
      `Bearer ${validWatchToken}`,
      `Bearer ${validInboxToken}`,
      `Bearer ${validPiMcpToken}`,
      `Bearer ${validPiDispatchToken}`,
    ];
    for (const authorization of forbiddenHeaders) {
      const response = await app.inject({
        method: 'POST',
        url: '/settings/location/current',
        headers: { authorization },
        payload: {},
      });
      expect(response.statusCode, authorization).toBe(403);
      expect(response.headers['cache-control'], authorization).toBe('no-store');
    }
    expect(receivedCommands).toHaveLength(2);
  });

  it('requires an empty JSON object body and does not invoke the phone on invalid input', async () => {
    const { app, broker } = createFixture();
    const { receivedCommands } = connectPhone(broker);
    const headers = { authorization: 'Bearer owner.entra.token', 'content-type': 'application/json' };

    for (const payload of ['{"extra":true}', '[]', 'null', '"text"', '']) {
      const response = await app.inject({
        method: 'POST',
        url: '/settings/location/current',
        headers,
        payload,
      });
      expect(response.statusCode, payload || '<empty>').toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
    }

    const noBody = await app.inject({
      method: 'POST',
      url: '/settings/location/current',
      headers: { authorization: 'Bearer owner.entra.token' },
    });
    expect(noBody.statusCode).toBe(400);
    expect(noBody.headers['cache-control']).toBe('no-store');

    const textPlain = await app.inject({
      method: 'POST',
      url: '/settings/location/current',
      headers: { authorization: 'Bearer owner.entra.token', 'content-type': 'text/plain' },
      payload: '{}',
    });
    expect(textPlain.statusCode).toBe(400);
    expect(textPlain.headers['cache-control']).toBe('no-store');

    const unsupportedType = await app.inject({
      method: 'POST',
      url: '/settings/location/current',
      headers: { authorization: 'Bearer owner.entra.token', 'content-type': 'application/xml' },
      payload: '<empty/>',
    });
    expect(unsupportedType.statusCode).toBe(415);
    expect(unsupportedType.headers['cache-control']).toBe('no-store');
    expect(receivedCommands).toHaveLength(0);
  });

  it('omits streetAddress when absent, allows normal phone/geocoding time, and never writes settings or logs precise data', async () => {
    const { app, broker, logs, settingsWrite } = createFixture();
    const observedAt = new Date(Date.now() - 24_000).toISOString();
    connectPhone(broker, {
      onCommand: (commandId, sessionId) => {
        queueMicrotask(() => {
          broker.acknowledge(ownerId, sessionId, commandId, true, undefined, undefined, undefined, {
            latitude: 23.4567,
            longitude: 56.7891,
            accuracyMeters: 14,
            observedAt,
          });
        });
      },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/settings/location/current',
      headers: { authorization: 'Bearer owner.entra.token' },
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      latitude: 23.4567,
      longitude: 56.7891,
      accuracyMeters: 14,
      observedAt,
    });
    expect('streetAddress' in response.json()).toBe(false);
    expect(settingsWrite).not.toHaveBeenCalled();

    const joinedLogs = logs.join('\n');
    expect(joinedLogs).not.toContain('23.4567');
    expect(joinedLogs).not.toContain('56.7891');
    expect(joinedLogs).not.toContain(observedAt);
  });

  it('maps unavailable phone, refusal, timeout, and phone error to fixed safe wording without echoing or logging raw errors', async () => {
    const { app, broker, logs } = createFixture();

    const noPhone = await app.inject({
      method: 'POST',
      url: '/settings/location/current',
      headers: { authorization: 'Bearer owner.entra.token' },
      payload: {},
    });
    expect(noPhone.statusCode).toBe(409);
    expect(noPhone.headers['cache-control']).toBe('no-store');
    expect(noPhone.json()).toEqual({
      error: 'Open Jarvis on your iPhone and make sure Precise Location is turned on, then try again.',
      code: 'phone_unavailable',
    });

    const coarseOnly = connectPhone(broker, { preciseLocation: false });
    const noPrecisePhone = await app.inject({
      method: 'POST',
      url: '/settings/location/current',
      headers: { authorization: 'Bearer owner.entra.token' },
      payload: {},
    });
    expect(noPrecisePhone.statusCode).toBe(409);
    expect(noPrecisePhone.json().code).toBe('phone_unavailable');
    coarseOnly.connection.close();

    const refusedPhone = connectPhone(broker, {
      onCommand: (commandId, sessionId) => {
        queueMicrotask(() => {
          broker.acknowledge(ownerId, sessionId, commandId, false, 'SECRET_REFUSAL_DETAIL_123', 'refused');
        });
      },
    });
    const refused = await app.inject({
      method: 'POST',
      url: '/settings/location/current',
      headers: { authorization: 'Bearer owner.entra.token' },
      payload: {},
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.headers['cache-control']).toBe('no-store');
    expect(refused.json()).toEqual({
      error: 'Open Jarvis on your iPhone and make sure Precise Location is turned on, then try again.',
      code: 'phone_unavailable',
    });
    refusedPhone.connection.close();

    const errorPhone = connectPhone(broker, {
      onCommand: (commandId, sessionId) => {
        queueMicrotask(() => {
          broker.acknowledge(ownerId, sessionId, commandId, false, 'SECRET_CORELOCATION_ERROR_456', 'error');
        });
      },
    });
    const errored = await app.inject({
      method: 'POST',
      url: '/settings/location/current',
      headers: { authorization: 'Bearer owner.entra.token' },
      payload: {},
    });
    expect(errored.statusCode).toBe(503);
    expect(errored.headers['cache-control']).toBe('no-store');
    expect(errored.json()).toEqual({
      error: 'Could not get a fresh precise location from the iPhone. Try again.',
      code: 'location_unavailable',
    });
    errorPhone.connection.close();

    const droppingPhone = connectPhone(broker, {
      onCommand: () => {
        queueMicrotask(() => droppingPhone.connection.close());
      },
    });
    const dropped = await app.inject({
      method: 'POST',
      url: '/settings/location/current',
      headers: { authorization: 'Bearer owner.entra.token' },
      payload: {},
    });
    expect(dropped.statusCode).toBe(503);
    expect(dropped.headers['cache-control']).toBe('no-store');
    expect(dropped.json().code).toBe('location_unavailable');

    vi.useFakeTimers();
    const stalledPhone = connectPhone(broker);
    const pendingTimeout = app.inject({
      method: 'POST',
      url: '/settings/location/current',
      headers: { authorization: 'Bearer owner.entra.token' },
      payload: {},
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const timedOut = await pendingTimeout;
    expect(timedOut.statusCode).toBe(504);
    expect(timedOut.headers['cache-control']).toBe('no-store');
    expect(timedOut.json()).toEqual({
      error: 'The iPhone did not return a current location in time. Try again.',
      code: 'location_timeout',
    });
    stalledPhone.connection.close();

    const joinedLogs = logs.join('\n');
    expect(joinedLogs).not.toContain('SECRET_REFUSAL_DETAIL_123');
    expect(joinedLogs).not.toContain('SECRET_CORELOCATION_ERROR_456');
  });

  it('rejects stale, future, coarse, or malformed receipts and maps queue-full to 503 location_unavailable', async () => {
    const fixedNow = Date.parse('2026-06-01T12:00:00.000Z');
    let nextResult: () => Promise<CurrentLocationReceipt> = async () => ({
      latitude: 10,
      longitude: 20,
      accuracyMeters: 10,
      observedAt: new Date(fixedNow - 34_000).toISOString(),
    });

    const bare = Fastify();
    bareApps.push(bare);
    bare.decorate('ownerObjectId', ownerId);
    bare.decorate('workspaceCommands', {
      currentLocation: async () => nextResult(),
    } as unknown as WorkspaceCommandBroker);
    bare.decorateRequest('principal', null);
    bare.addHook('onRequest', async (request) => {
      request.principal = { objectId: ownerId, tenantId, displayName: 'Owner' };
    });
    registerSettingsLocationRoutes(bare, { timeoutMs: 200, now: () => fixedNow });

    const freshEnough = await bare.inject({ method: 'POST', url: '/settings/location/current', payload: {} });
    expect(freshEnough.statusCode).toBe(200);

    const badReceipts: unknown[] = [
      { latitude: 10, longitude: 20, accuracyMeters: 10, observedAt: new Date(fixedNow - 36_000).toISOString() },
      { latitude: 10, longitude: 20, accuracyMeters: 10, observedAt: new Date(fixedNow + 6_000).toISOString() },
      { latitude: 10, longitude: 20, accuracyMeters: 65, observedAt: new Date(fixedNow).toISOString() },
      { latitude: 10, longitude: 20, accuracyMeters: 10, observedAt: new Date(fixedNow).toISOString(), extra: 'leak' },
    ];
    for (const candidate of badReceipts) {
      nextResult = async () => candidate as CurrentLocationReceipt;
      const response = await bare.inject({ method: 'POST', url: '/settings/location/current', payload: {} });
      expect(response.statusCode).toBe(503);
      expect(response.json().code).toBe('location_unavailable');
    }

    nextResult = async () => {
      throw new ToolRefusal('The workspace command queue is full. Try again shortly.');
    };
    const queueFull = await bare.inject({ method: 'POST', url: '/settings/location/current', payload: {} });
    expect(queueFull.statusCode).toBe(503);
    expect(queueFull.json().code).toBe('location_unavailable');

    nextResult = async () => {
      throw new ToolFailure('The iPhone did not return a current location within 30 seconds.');
    };
    const brokerTimeout = await bare.inject({ method: 'POST', url: '/settings/location/current', payload: {} });
    expect(brokerTimeout.statusCode).toBe(504);
    expect(brokerTimeout.json().code).toBe('location_timeout');
  });

  it('cancels the in-flight phone lookup when the client disconnects', async () => {
    const { app, broker, logs } = createFixture();
    let resolveCommand!: (commandId: string) => void;
    let resolveCancel!: (commandId: string) => void;
    const commandReceived = new Promise<string>((resolve) => { resolveCommand = resolve; });
    const commandCancelled = new Promise<string>((resolve) => { resolveCancel = resolve; });

    connectPhone(broker, {
      onCommand: (commandId) => resolveCommand(commandId),
      onCancel: (commandId) => resolveCancel(commandId),
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('No listener address');

    const req = httpRequest({
      host: '127.0.0.1',
      port: address.port,
      path: '/settings/location/current',
      method: 'POST',
      headers: {
        authorization: 'Bearer owner.entra.token',
        'content-type': 'application/json',
        'content-length': '2',
      },
    });
    req.on('error', () => { /* expected ECONNRESET after client destroy */ });
    req.end('{}');

    const commandId = await commandReceived;
    req.destroy();

    const cancelledId = await commandCancelled;
    expect(cancelledId).toBe(commandId);
    expect(logs.join('\n')).not.toContain('workspace-cancel');
  });

  it('keeps the existing Chat/Voice get_current_location tool intact', async () => {
    const broker = new WorkspaceCommandBroker();
    brokers.push(broker);
    const observedAt = new Date().toISOString();
    connectPhone(broker, {
      onCommand: (commandId, sessionId) => {
        queueMicrotask(() => {
          broker.acknowledge(ownerId, sessionId, commandId, true, undefined, undefined, undefined, {
            latitude: 34.5678,
            longitude: -12.3456,
            accuracyMeters: 6,
            observedAt,
            streetAddress: '200 Tool Way',
          });
        });
      },
    });

    const result = await getCurrentLocationTool.execute(
      {},
      {
        jarvisPi: 'turn',
        server: { workspaceCommands: broker, ownerObjectId: ownerId },
      } as unknown as Parameters<typeof getCurrentLocationTool.execute>[1],
      new AbortController().signal,
    );
    expect(result).toEqual({
      latitude: 34.5678,
      longitude: -12.3456,
      accuracyMeters: 6,
      observedAt,
      streetAddress: '200 Tool Way',
    });
  });
});
