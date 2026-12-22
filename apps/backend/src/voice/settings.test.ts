import { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import {
  isVoiceSettingsResponse,
  isVoiceSettingsResponseV2,
  isVoiceSettingsResponseV3,
  isVoiceSettingsResponseV4,
  voiceNoiseReductionOptions,
  voiceSpeedOptions,
  voiceSupportedVoices,
  voiceTurnDetectionEagernessOptions,
} from '@jarvis/contracts';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { AuthenticationDenied, type TokenVerifier } from '../auth/verify.js';
import { InMemoryOwnerSessionStore } from '../auth/session/memory-store.js';
import { OwnerSessionService } from '../auth/session/service.js';
import { ownerSessionTokenPrefix } from '../auth/session/token.js';
import { coreModule } from '../core/index.js';
import type { ConversationMessage, ConversationStore } from '../core/conversation-store.js';
import type { SettingsStore } from '../core/settings.js';
import { createLogger } from '../logging.js';
import type { OwnerGreetingContinuity } from '../pi/greeting-continuity.js';
import type { PiVoiceAgent } from './pi-voice.js';
import {
  GPT_REALTIME_DEPLOYMENT,
  VOICE_SAMPLE_RATE,
  type VoiceConnectionFactory,
} from './realtime-protocol.js';
import { createVoiceRelayModule, VOICE_SUBPROTOCOL } from './relay.js';
import { createLiveTrialModule } from './live-entry-trial.js';
import { createLiveFoundryTrialPorts } from './live-foundry-trial.js';
import { FAKE_API_KEY, FAKE_API_KEY_HEADER } from './live-foundry-fake.testkit.js';
import {
  VOICE_SETTINGS_STORAGE_KEY,
  DEFAULT_VOICE,
  WINDOWS_DEFAULT_VOICE,
} from './settings.js';
import { createVirtualClock, settle } from './virtual-clock.testkit.js';

const config = loadConfig({
  STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net',
  JARVIS_OWNER_SESSION_ENABLED: 'true',
});
const ownerId = config.auth.ownerObjectId;
const tenantId = config.auth.tenantId;
const windowsSessionToken = `${ownerSessionTokenPrefix}windows.session`;
const iphoneSessionToken = `${ownerSessionTokenPrefix}iphone.session`;
const cleanups: Array<() => Promise<void>> = [];
let clock = createVirtualClock();
let liveSockets: WebSocket[] = [];

beforeEach(() => {
  clock = createVirtualClock();
  liveSockets = [];
});

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

function createMemorySettingsStore(initial: Record<string, string> = {}, fail?: { read?: boolean; write?: boolean }) {
  const map = new Map<string, string>(Object.entries(initial));
  const writeSpy = vi.fn(async (key: string, value: string) => {
    if (fail?.write) throw new Error('store write failed');
    map.set(key, value);
  });
  return {
    map,
    writeSpy,
    store: {
      readInternal: async (key: string) => {
        if (fail?.read) throw new Error('store read failed');
        return map.get(key);
      },
      writeInternal: writeSpy,
      compareAndWriteInternal: async (key: string, expected: string | undefined, value: string) => {
        if (map.get(key) !== expected) return { ok: false as const, current: map.get(key) };
        await writeSpy(key, value);
        return { ok: true as const };
      },
    } as unknown as SettingsStore,
  };
}

function createAuthFixtures(): { auth: TokenVerifier; ownerSessions: OwnerSessionService } {
  const auth: TokenVerifier = async (token) => {
    if (token === 'owner.entra.token') return { objectId: ownerId, tenantId, displayName: 'Owner' };
    if (token === 'other.user.token') return { objectId: '00000000-0000-0000-0000-000000000099', tenantId, displayName: 'Other' };
    throw new AuthenticationDenied('invalid');
  };
  const ownerSessions = {
    verify: async (token: string) => {
      if (token === windowsSessionToken) {
        return {
          ok: true as const,
          principal: { objectId: ownerId, tenantId, displayName: 'Owner' },
          session: { id: 'session-win-1', prefix: 'win1', deviceLabel: 'Jarvis Windows' },
          refresh: false,
        };
      }
      if (token === iphoneSessionToken) {
        return {
          ok: true as const,
          principal: { objectId: ownerId, tenantId, displayName: 'Owner' },
          session: { id: 'session-ios-1', prefix: 'ios1', deviceLabel: 'iPhone' },
          refresh: false,
        };
      }
      return { ok: false as const, reason: 'unknown_session' as const, prefix: 'unk' };
    },
  } as unknown as OwnerSessionService;
  return { auth, ownerSessions };
}

function createConversationStore(sessionId = 'voice-session-1'): ConversationStore {
  let seq = 0;
  return {
    createSession: async () => ({
      id: sessionId,
      channel: 'voice',
      language: 'en',
      startedAt: new Date(),
      endedAt: null,
    }),
    endSession: async () => true,
    addMessage: async (input: {
      sessionId: string;
      role: string;
      text: string;
      model: string | null;
      sourceItemId?: string;
    }) => {
      seq += 1;
      return {
        id: `${sessionId}-${seq}`,
        sessionId: input.sessionId,
        role: input.role,
        text: input.text,
        model: input.model,
        at: new Date(),
      } as ConversationMessage;
    },
  } as unknown as ConversationStore;
}

async function until(check: () => boolean, label: string, attempts = 800) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (check()) return;
    await settle(liveSockets);
    if (check()) return;
    if (attempt >= 3) {
      const next = clock.nextDeadline();
      if (next !== undefined) clock.runTo(next);
    }
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const silentPcm = Buffer.alloc(960).toString('base64');
const audiblePcm = (() => {
  const buf = Buffer.alloc(960);
  for (let i = 0; i < buf.length; i += 2) buf.writeInt16LE(1500, i);
  return buf.toString('base64');
})();

describe('GET and PATCH /settings/voice (and /api/settings/voice alias)', () => {
  it('enforces owner authentication, no-store cache headers, and store failure handling on both mounts', async () => {
    const { auth, ownerSessions } = createAuthFixtures();
    const { store } = createMemorySettingsStore({}, { read: true });
    const app = buildApp(config, createLogger(config, new Writable({ write(_c, _e, cb) { cb(); } })), {
      auth,
      ownerSessions,
      settingsStore: store,
      modules: [coreModule],
    });
    cleanups.push(() => app.close());

    for (const basePath of ['/settings/voice', '/api/settings/voice'] as const) {
      const unauth = await app.inject({ method: 'GET', url: `${basePath}?scope=windows` });
      expect(unauth.statusCode).toBe(401);

      const nonOwner = await app.inject({
        method: 'GET',
        url: `${basePath}?scope=windows`,
        headers: { authorization: 'Bearer other.user.token' },
      });
      expect(nonOwner.statusCode).toBe(403);

      const readFailed = await app.inject({
        method: 'GET',
        url: `${basePath}?scope=windows`,
        headers: { authorization: 'Bearer owner.entra.token' },
      });
      expect(readFailed.statusCode).toBe(503);
      expect(readFailed.headers['cache-control']).toBe('private, no-store');
    }
  });

  it('echoes scope, treats omitted scope as shared even for Windows/iPhone tokens, defaults unset Windows voice to cedar without auto-writing, and keeps iPhone default marin', async () => {
    const { auth, ownerSessions } = createAuthFixtures();
    const { store, map, writeSpy } = createMemorySettingsStore();
    const app = buildApp(config, createLogger(config, new Writable({ write(_c, _e, cb) { cb(); } })), {
      auth,
      ownerSessions,
      settingsStore: store,
      modules: [coreModule],
    });
    cleanups.push(() => app.close());

    const winRes = await app.inject({
      method: 'GET',
      url: '/settings/voice?scope=windows',
      headers: { authorization: `Bearer ${windowsSessionToken}` },
    });
    expect(winRes.statusCode).toBe(200);
    expect(winRes.headers['cache-control']).toBe('private, no-store');
    const winBody = winRes.json();
    expect(isVoiceSettingsResponse(winBody)).toBe(true);
    expect(Object.keys(winBody).sort()).toEqual([
      'appliesTo',
      'interruptResponse',
      'noiseReduction',
      'options',
      'revision',
      'scope',
      'speed',
      'startupGreetingEnabled',
      'turnDetectionEagerness',
      'voice',
    ]);
    expect(winBody).toMatchObject({
      scope: 'windows',
      voice: WINDOWS_DEFAULT_VOICE,
      turnDetectionEagerness: 'auto',
      startupGreetingEnabled: false,
      noiseReduction: 'near_field',
      interruptResponse: true,
      speed: 1,
      appliesTo: 'next_session',
      options: {
        voices: [...voiceSupportedVoices],
        turnDetectionEagerness: [...voiceTurnDetectionEagernessOptions],
        noiseReduction: [...voiceNoiseReductionOptions],
        speed: { ...voiceSpeedOptions },
        interruptResponse: true,
      },
    });
    expect(winBody.revision).toMatch(/^[0-9a-f]{64}$/u);

    // Compatibility alias returns the exact same scope-echoed response
    const aliasWinRes = await app.inject({
      method: 'GET',
      url: '/api/settings/voice?scope=windows',
      headers: { authorization: `Bearer ${windowsSessionToken}` },
    });
    expect(aliasWinRes.statusCode).toBe(200);
    expect(aliasWinRes.json()).toEqual(winBody);

    // Omitting ?scope= ALWAYS resolves to shared defaults, even with a Windows or iPhone session token
    const noScopeWithWinToken = await app.inject({
      method: 'GET',
      url: '/settings/voice',
      headers: {
        authorization: `Bearer ${windowsSessionToken}`,
        'x-jarvis-windows-client': '1',
      },
    });
    expect(noScopeWithWinToken.statusCode).toBe(200);
    expect(noScopeWithWinToken.json()).toMatchObject({ scope: 'shared', voice: 'marin' });

    const iosRes = await app.inject({
      method: 'GET',
      url: '/settings/voice?scope=iphone',
      headers: { authorization: `Bearer ${iphoneSessionToken}` },
    });
    expect(iosRes.statusCode).toBe(200);
    expect(iosRes.json()).toMatchObject({ scope: 'iphone', voice: 'marin' });

    // Reading unset defaults must NEVER auto-write to storage
    expect(writeSpy).not.toHaveBeenCalled();
    expect(map.size).toBe(0);

    const badScope = await app.inject({
      method: 'GET',
      url: '/settings/voice?scope=carplay',
      headers: { authorization: 'Bearer owner.entra.token' },
    });
    expect(badScope.statusCode).toBe(400);
  });

  it('shares Windows preferences with iPhone, keeps noise reduction per device, never hides active marin, and enforces 409/400', async () => {
    const { auth, ownerSessions } = createAuthFixtures();
    const { store, map } = createMemorySettingsStore();
    const app = buildApp(config, createLogger(config, new Writable({ write(_c, _e, cb) { cb(); } })), {
      auth,
      ownerSessions,
      settingsStore: store,
      modules: [coreModule],
    });
    cleanups.push(() => app.close());

    const initialWin = (await app.inject({
      method: 'GET',
      url: '/settings/voice?scope=windows',
      headers: { authorization: `Bearer ${windowsSessionToken}` },
    })).json();
    expect(initialWin.scope).toBe('windows');
    expect(initialWin.voice).toBe('cedar');

    // Explicit Windows choice of 'marin' is returned verbatim on GET (never hidden or assumed cedar)
    const setMarinOnWin = await app.inject({
      method: 'PATCH',
      url: '/settings/voice?scope=windows',
      headers: { authorization: `Bearer ${windowsSessionToken}` },
      payload: { expectedRevision: initialWin.revision, voice: 'marin' },
    });
    expect(setMarinOnWin.statusCode).toBe(200);
    expect(setMarinOnWin.json()).toMatchObject({ scope: 'windows', voice: 'marin' });

    const getMarinOnWin = (await app.inject({
      method: 'GET',
      url: '/settings/voice?scope=windows',
      headers: { authorization: `Bearer ${windowsSessionToken}` },
    })).json();
    expect(getMarinOnWin).toMatchObject({ scope: 'windows', voice: 'marin' });

    // Partial Windows edit via /api/settings/voice alias shares storage & revision cleanly
    const patchWin = await app.inject({
      method: 'PATCH',
      url: '/api/settings/voice?scope=windows',
      headers: { authorization: `Bearer ${windowsSessionToken}` },
      payload: {
        expectedRevision: getMarinOnWin.revision,
        voice: 'ash',
        speed: 1.15,
        noiseReduction: 'far_field',
        interruptResponse: false,
      },
    });
    expect(patchWin.statusCode).toBe(200);
    const updatedWin = patchWin.json();
    expect(isVoiceSettingsResponse(updatedWin)).toBe(true);
    expect(updatedWin.revision).not.toBe(getMarinOnWin.revision);
    expect(updatedWin).toMatchObject({
      scope: 'windows',
      voice: 'ash',
      speed: 1.15,
      noiseReduction: 'far_field',
      interruptResponse: false,
      turnDetectionEagerness: 'auto',
      startupGreetingEnabled: false,
      appliesTo: 'next_session',
    });
    expect(map.has(VOICE_SETTINGS_STORAGE_KEY)).toBe(true);

    // iPhone reads the same preferences; the microphone's noise reduction stays on Windows
    const iosAfterWin = (await app.inject({
      method: 'GET',
      url: '/settings/voice?scope=iphone',
      headers: { authorization: `Bearer ${iphoneSessionToken}` },
    })).json();
    expect(iosAfterWin).toMatchObject({
      scope: 'iphone',
      voice: 'ash',
      speed: 1.15,
      noiseReduction: 'near_field',
      interruptResponse: false,
    });

    // Stale expectedRevision returns 409 with current settings echoing scope: 'windows'
    const stale = await app.inject({
      method: 'PATCH',
      url: '/settings/voice?scope=windows',
      headers: { authorization: `Bearer ${windowsSessionToken}` },
      payload: {
        expectedRevision: initialWin.revision,
        voice: 'echo',
      },
    });
    expect(stale.statusCode).toBe(409);
    const staleBody = stale.json();
    expect(staleBody.error).toBe('voice_settings_changed');
    expect(isVoiceSettingsResponse(staleBody.current)).toBe(true);
    expect(staleBody.current.scope).toBe('windows');
    expect(staleBody.current.revision).toBe(updatedWin.revision);
    expect(staleBody.current.voice).toBe('ash');

    // No-scope PATCH writes shared defaults
    const patchShared = await app.inject({
      method: 'PATCH',
      url: '/settings/voice',
      headers: { authorization: `Bearer ${windowsSessionToken}` },
      payload: {
        expectedRevision: updatedWin.revision,
        voice: 'verse',
        turnDetectionEagerness: 'low',
      },
    });
    expect(patchShared.statusCode).toBe(200);
    const afterShared = patchShared.json();
    expect(afterShared).toMatchObject({
      scope: 'shared',
      voice: 'verse',
      turnDetectionEagerness: 'low',
    });

    // The Windows choice is shared, so a later shared edit reaches Windows as well
    const winAfterShared = (await app.inject({
      method: 'GET',
      url: '/settings/voice?scope=windows',
      headers: { authorization: `Bearer ${windowsSessionToken}` },
    })).json();
    expect(winAfterShared).toMatchObject({
      scope: 'windows',
      voice: 'verse',
      turnDetectionEagerness: 'low',
    });

    // null from Windows stores its built-in voice as the one shared choice
    const clearWinVoice = await app.inject({
      method: 'PATCH',
      url: '/settings/voice?scope=windows',
      headers: { authorization: `Bearer ${windowsSessionToken}` },
      payload: {
        expectedRevision: winAfterShared.revision,
        voice: null,
      },
    });
    expect(clearWinVoice.statusCode).toBe(200);
    expect(clearWinVoice.json()).toMatchObject({ scope: 'windows', voice: 'cedar' });

    const winUnsetAgain = (await app.inject({
      method: 'GET',
      url: '/settings/voice?scope=windows',
      headers: { authorization: `Bearer ${windowsSessionToken}` },
    })).json();
    expect(winUnsetAgain).toMatchObject({ scope: 'windows', voice: 'cedar' });

    const iosUnsetAgain = (await app.inject({
      method: 'GET',
      url: '/settings/voice?scope=iphone',
      headers: { authorization: `Bearer ${iphoneSessionToken}` },
    })).json();
    expect(iosUnsetAgain).toMatchObject({ scope: 'iphone', voice: 'cedar' });

    // Query/body scope mismatch and invalid payloads rejected with 400
    const mismatch = await app.inject({
      method: 'PATCH',
      url: '/settings/voice?scope=windows',
      headers: { authorization: `Bearer ${windowsSessionToken}` },
      payload: {
        expectedRevision: winUnsetAgain.revision,
        scope: 'iphone',
        voice: 'cedar',
      },
    });
    expect(mismatch.statusCode).toBe(400);

    for (const badPayload of [
      { expectedRevision: winUnsetAgain.revision },
      { expectedRevision: winUnsetAgain.revision, voice: 'unknown-voice' },
      { expectedRevision: winUnsetAgain.revision, speed: 0.2 },
      { expectedRevision: winUnsetAgain.revision, speed: 1.55 },
      { expectedRevision: winUnsetAgain.revision, speed: 1.03 },
      { expectedRevision: winUnsetAgain.revision, unsupported: true },
      { expectedRevision: 'not-a-hex-revision', voice: 'cedar' },
    ]) {
      const bad = await app.inject({
        method: 'PATCH',
        url: '/settings/voice?scope=windows',
        headers: { authorization: `Bearer ${windowsSessionToken}` },
        payload: badPayload,
      });
      expect(bad.statusCode).toBe(400);
    }
  });

  it('lets exactly one of two backend instances accept the same Windows revision and returns the winner as 409 current', async () => {
    const { auth, ownerSessions } = createAuthFixtures();
    const { store } = createMemorySettingsStore();
    const instances = [0, 1].map(() => {
      const app = buildApp(config, createLogger(config, new Writable({ write(_c, _e, cb) { cb(); } })), {
        auth, ownerSessions, settingsStore: store, modules: [coreModule],
      });
      cleanups.push(() => app.close());
      return app;
    });
    const headers = { authorization: `Bearer ${windowsSessionToken}` };
    const initial = (await instances[0]!.inject({ method: 'GET', url: '/settings/voice?scope=windows', headers })).json();
    const results = await Promise.all(['ash', 'echo'].map((voice, index) => instances[index]!.inject({
      method: 'PATCH',
      url: '/settings/voice?scope=windows',
      headers,
      payload: { expectedRevision: initial.revision, voice },
    })));
    expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
    const winner = results.find((result) => result.statusCode === 200)!.json();
    const conflict = results.find((result) => result.statusCode === 409)!.json();
    expect(conflict).toMatchObject({ error: 'voice_settings_changed', current: { scope: 'windows', voice: winner.voice, revision: winner.revision } });
  });

  it('keeps v1 strictly six-field and rejects englishStyle, while opt-in v2 adds englishStyle to state, receipt and 409 current', async () => {
    const { auth, ownerSessions } = createAuthFixtures();
    const { store, map } = createMemorySettingsStore();
    const app = buildApp(config, createLogger(config, new Writable({ write(_c, _e, cb) { cb(); } })), {
      auth, ownerSessions, settingsStore: store, modules: [coreModule],
    });
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${windowsSessionToken}` };

    for (const prefix of ['/settings/voice', '/api/settings/voice']) {
      const v1 = (await app.inject({ method: 'GET', url: `${prefix}?scope=windows`, headers })).json();
      expect(isVoiceSettingsResponse(v1)).toBe(true);
      expect(v1).not.toHaveProperty('englishStyle');
      expect(v1.options).not.toHaveProperty('englishStyle');

      const v1Style = await app.inject({
        method: 'PATCH', url: `${prefix}?scope=windows`, headers,
        payload: { expectedRevision: v1.revision, englishStyle: 'natural' },
      });
      expect(v1Style.statusCode).toBe(400);

      const v2 = (await app.inject({ method: 'GET', url: `${prefix}?scope=windows&version=2`, headers })).json();
      expect(isVoiceSettingsResponseV2(v2)).toBe(true);
      expect(v2).toMatchObject({
        scope: 'windows', voice: 'cedar', englishStyle: 'british_masculine',
        options: { englishStyle: ['natural', 'british_masculine'] },
      });
      expect(v2.revision).toBe(v1.revision);
    }
    expect(map.size).toBe(0);

    const start = (await app.inject({ method: 'GET', url: '/settings/voice?scope=windows&version=2', headers })).json();
    const saved = await app.inject({
      method: 'PATCH', url: '/settings/voice?scope=windows&version=2', headers,
      payload: { expectedRevision: start.revision, englishStyle: 'natural' },
    });
    expect(saved.statusCode).toBe(200);
    expect(isVoiceSettingsResponseV2(saved.json())).toBe(true);
    expect(saved.json()).toMatchObject({ englishStyle: 'natural', voice: 'cedar' });
    expect(saved.json().revision).not.toBe(start.revision);

    // A v1 edit with the v1 decoder preserves the stored style and answers in the strict v1 shape.
    const v1Edit = await app.inject({
      method: 'PATCH', url: '/settings/voice?scope=windows', headers,
      payload: { expectedRevision: saved.json().revision, speed: 1.15 },
    });
    expect(v1Edit.statusCode).toBe(200);
    expect(isVoiceSettingsResponse(v1Edit.json())).toBe(true);
    expect(Object.keys(v1Edit.json())).not.toContain('englishStyle');
    const afterV1 = (await app.inject({ method: 'GET', url: '/settings/voice?scope=windows&version=2', headers })).json();
    expect(afterV1).toMatchObject({ englishStyle: 'natural', speed: 1.15 });

    // Stale revision conflicts in v2 shape, and null resets to the Windows default.
    const conflict = await app.inject({
      method: 'PATCH', url: '/settings/voice?scope=windows&version=2', headers,
      payload: { expectedRevision: start.revision, englishStyle: 'british_masculine' },
    });
    expect(conflict.statusCode).toBe(409);
    expect(isVoiceSettingsResponseV2(conflict.json().current)).toBe(true);
    expect(conflict.json().current).toMatchObject({ englishStyle: 'natural' });
    const reset = await app.inject({
      method: 'PATCH', url: '/settings/voice?scope=windows&version=2', headers,
      payload: { expectedRevision: afterV1.revision, englishStyle: null },
    });
    expect(reset.json()).toMatchObject({ englishStyle: 'british_masculine' });

    const badStyle = await app.inject({
      method: 'PATCH', url: '/settings/voice?scope=windows&version=2', headers,
      payload: { expectedRevision: reset.json().revision, englishStyle: 'american' },
    });
    expect(badStyle.statusCode).toBe(400);
  });

  it('rejects v2 outside the Windows scope and unknown versions, and leaves shared and iPhone unaffected', async () => {
    const { auth, ownerSessions } = createAuthFixtures();
    const { store } = createMemorySettingsStore();
    const app = buildApp(config, createLogger(config, new Writable({ write(_c, _e, cb) { cb(); } })), {
      auth, ownerSessions, settingsStore: store, modules: [coreModule],
    });
    cleanups.push(() => app.close());
    const headers = { authorization: `Bearer ${windowsSessionToken}` };
    for (const url of [
      '/settings/voice?version=2',
      '/settings/voice?scope=shared&version=2',
      '/settings/voice?scope=iphone&version=2',
      '/settings/voice?scope=windows&version=5',
    ]) {
      expect((await app.inject({ method: 'GET', url, headers })).statusCode).toBe(400);
    }
    const iphone = (await app.inject({ method: 'GET', url: '/settings/voice?scope=iphone', headers })).json();
    expect(isVoiceSettingsResponse(iphone)).toBe(true);
    const patch = await app.inject({
      method: 'PATCH', url: '/settings/voice?scope=iphone&version=2', headers,
      payload: { expectedRevision: iphone.revision, englishStyle: 'natural' },
    });
    expect(patch.statusCode).toBe(400);
  });
});

describe('One voice model choice for Windows and iPhone (settings v3 and v4)', () => {
  const ownerHeaders = { authorization: `Bearer ${windowsSessionToken}` };
  const v3 = (scope: string, prefix = '/settings/voice') => `${prefix}?scope=${scope}&version=3`;

  // `live: true` mounts the real Live trial entry (no call is made at registration), the only thing that reports Live available.
  function buildSettingsApp(store: SettingsStore, live: boolean, modelCatalogue?: NonNullable<Parameters<typeof buildApp>[2]>['modelCatalogue']) {
    const { auth, ownerSessions } = createAuthFixtures();
    const app = buildApp(config, createLogger(config, new Writable({ write(_c, _e, cb) { cb(); } })), {
      auth, ownerSessions, settingsStore: store,
      ...(modelCatalogue ? { modelCatalogue } : {}),
      ...(live ? { piAgent: { warm: async () => undefined, async *stream() { yield 'unused'; } } as never } : {}),
      modules: [
        coreModule,
        ...(live ? [createLiveTrialModule({
          trial: { deployment: 'gpt-live-1.2', backendDeployment: 'fake-backend-deployment' },
          ports: createLiveFoundryTrialPorts({ baseUrl: 'http://127.0.0.1:1', credential: () => ({ [FAKE_API_KEY_HEADER]: FAKE_API_KEY }) }),
        })] : []),
      ],
    });
    cleanups.push(() => app.close());
    return app;
  }

  type SettingsApp = ReturnType<typeof buildSettingsApp>;
  const read = async (app: SettingsApp, url: string) => (await app.inject({ method: 'GET', url, headers: ownerHeaders })).json();
  const patch = (app: SettingsApp, url: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'PATCH', url, headers: ownerHeaders, payload });

  it('defaults to realtime, and a choice on either device selects the model on both across a restart', async () => {
    const { store, map } = createMemorySettingsStore();
    const first = buildSettingsApp(store, true);

    const legacyRevision = (await read(first, '/settings/voice?scope=windows')).revision;
    const windows0 = await read(first, v3('windows'));
    const iphone0 = await read(first, v3('iphone'));
    expect(isVoiceSettingsResponseV3(windows0)).toBe(true);
    expect(isVoiceSettingsResponseV3(iphone0)).toBe(true);
    expect(windows0).toMatchObject({
      scope: 'windows', voiceModel: 'realtime', voiceModelShared: true, englishStyle: 'british_masculine',
      options: { voiceModels: [{ id: 'realtime', available: true }, { id: 'live', available: true }], englishStyle: ['natural', 'british_masculine'] },
    });
    expect(iphone0).toMatchObject({ scope: 'iphone', voiceModel: 'realtime', voiceModelShared: true });
    expect(iphone0).not.toHaveProperty('englishStyle');
    expect(iphone0.options).not.toHaveProperty('englishStyle');
    // A client that never asks for v3 sees the same revision as before this field existed.
    expect(windows0.revision).toBe(legacyRevision);
    expect(map.size).toBe(0);

    const winLive = await patch(first, v3('windows'), { expectedRevision: windows0.revision, voiceModel: 'live' });
    expect(winLive.statusCode).toBe(200);
    expect(isVoiceSettingsResponseV3(winLive.json())).toBe(true);
    expect(winLive.json()).toMatchObject({ scope: 'windows', voiceModel: 'live', voiceModelShared: true });
    expect(await read(first, v3('iphone'))).toMatchObject({ voiceModel: 'live', voiceModelShared: true });
    expect(await read(first, v4('iphone'))).toMatchObject({ voiceModel: 'live', voiceModelShared: true });

    // The iPhone's earlier revision is stale after the Windows save, so it cannot undo the choice without seeing it.
    const stale = await patch(first, v3('iphone'), { expectedRevision: iphone0.revision, voiceModel: 'realtime' });
    expect(stale.statusCode).toBe(409);
    expect(isVoiceSettingsResponseV3(stale.json().current)).toBe(true);
    expect(stale.json().current).toMatchObject({ scope: 'iphone', voiceModel: 'live' });

    const iphoneBack = await patch(first, v4('iphone'), { expectedRevision: stale.json().current.revision, voiceModel: 'realtime' });
    expect(iphoneBack.statusCode).toBe(200);
    expect(await read(first, v3('windows'))).toMatchObject({ voiceModel: 'realtime' });
    expect(await read(first, v4('windows'))).toMatchObject({ voiceModel: 'realtime' });

    const iphoneLive = await patch(first, v3('iphone', '/api/settings/voice'), { expectedRevision: iphoneBack.json().revision, voiceModel: 'live' });
    expect(iphoneLive.statusCode).toBe(200);

    // A restarted backend over the same store answers both devices with the one choice; shared never carries it.
    const second = buildSettingsApp(store, true);
    expect(await read(second, v3('windows'))).toMatchObject({ voiceModel: 'live' });
    expect(await read(second, v3('iphone'))).toMatchObject({ voiceModel: 'live' });
    const sharedV1 = await read(second, '/settings/voice');
    expect(isVoiceSettingsResponse(sharedV1)).toBe(true);
    expect(sharedV1).not.toHaveProperty('voiceModel');
    const stored = JSON.parse(map.get(VOICE_SETTINGS_STORAGE_KEY)!) as Record<string, Record<string, unknown>>;
    expect(stored).toMatchObject({ voiceModel: 'live' });
    for (const scope of ['shared', 'windows', 'iphone']) expect(stored[scope]).not.toHaveProperty('voiceModel');

    // Unrelated edits keep the choice: v1 for iPhone, v2 for Windows, a shared v1 edit and a v3 field edit.
    const iphoneV1 = await patch(second, '/settings/voice?scope=iphone', { expectedRevision: (await read(second, '/settings/voice?scope=iphone')).revision, speed: 1.1 });
    expect(iphoneV1.statusCode).toBe(200);
    expect(isVoiceSettingsResponse(iphoneV1.json())).toBe(true);
    expect(iphoneV1.json()).not.toHaveProperty('voiceModel');
    const winV2 = await patch(second, '/settings/voice?scope=windows&version=2', { expectedRevision: (await read(second, '/settings/voice?scope=windows')).revision, englishStyle: 'natural' });
    expect(winV2.statusCode).toBe(200);
    expect(winV2.json()).not.toHaveProperty('voiceModel');
    const sharedEdit = await patch(second, '/settings/voice', { expectedRevision: (await read(second, '/settings/voice')).revision, voice: 'ash' });
    expect(sharedEdit.statusCode).toBe(200);
    const fieldEdit = await patch(second, v3('windows'), { expectedRevision: (await read(second, v3('windows'))).revision, speed: 0.9 });
    expect(fieldEdit.statusCode).toBe(200);
    expect(await read(second, v3('iphone'))).toMatchObject({ voiceModel: 'live', speed: 0.9, voice: 'ash' });
    expect(await read(second, v3('windows'))).toMatchObject({ voiceModel: 'live', speed: 0.9, voice: 'ash', englishStyle: 'natural' });

    // null returns both devices to the default.
    const reset = await patch(second, v3('windows'), { expectedRevision: (await read(second, v3('windows'))).revision, voiceModel: null });
    expect(reset.json()).toMatchObject({ voiceModel: 'realtime', voiceModelShared: true });
    expect(await read(second, v3('iphone'))).toMatchObject({ voiceModel: 'realtime', speed: 0.9 });
  });

  it.each([['windows', 'iphone'], ['iphone', 'windows']] as const)(
    'shares every conversation preference saved on %s with %s, keeping Realtime and Live apart',
    async (from, to) => {
      const { store } = createMemorySettingsStore();
      const first = buildSettingsApp(store, true, backendCatalogue);
      const staleRevision = (await read(first, v4(to))).revision;
      const realtime = {
        voice: 'ash', speed: 1.2, turnDetectionEagerness: 'low', startupGreetingEnabled: true, interruptResponse: false,
      };
      const saved = await patch(first, v4(from), {
        expectedRevision: (await read(first, v4(from))).revision,
        ...realtime, noiseReduction: 'far_field', live: { voice: 'marin', reasoningEffort: 'high', verbosity: 'low' },
      });
      expect(saved.statusCode).toBe(200);

      // The other device still holds the revision from before that save, so it cannot overwrite it unseen.
      const stale = await patch(first, v4(to), { expectedRevision: staleRevision, voice: 'echo', live: { verbosity: 'high' } });
      expect(stale.statusCode).toBe(409);

      const reopened = buildSettingsApp(store, true, backendCatalogue);
      const other = await read(reopened, v4(to));
      expect(isVoiceSettingsResponseV4(other)).toBe(true);
      expect(other).toMatchObject({ ...realtime, noiseReduction: 'near_field' });
      expect(other.live).toEqual({ ...liveDefaults, reasoningEffort: 'high', verbosity: 'low' });
      expect((await read(reopened, v4(from))).noiseReduction).toBe('far_field');

      // Back the other way, one Live setting at a time: the rest of both profiles is untouched.
      const back = await patch(reopened, v4(to), { expectedRevision: other.revision, live: { verbosity: 'high' } });
      expect(back.statusCode).toBe(200);
      const again = await read(reopened, v4(from));
      expect(again).toMatchObject({ ...realtime, noiseReduction: 'far_field' });
      expect(again.live).toEqual({ ...liveDefaults, reasoningEffort: 'high', verbosity: 'high' });
    });

  it.each([
    ['v1', 'iphone', 'windows', '/settings/voice?scope=iphone', {}],
    ['v1', 'windows', 'iphone', '/settings/voice?scope=windows', {}],
    ['v2', 'windows', 'iphone', '/settings/voice?scope=windows&version=2', {}],
    // The released iPhone request shape names its scope in the body as well as the query.
    ['v3', 'iphone', 'windows', '/api/settings/voice?scope=iphone&version=3', { scope: 'iphone' }],
    ['v3', 'windows', 'iphone', '/settings/voice?scope=windows&version=3', {}],
  ] as const)(
    'refuses a stale %s save from %s after %s changed shared preferences, then keeps them',
    async (_version, from, other, url, extra) => {
      const { store } = createMemorySettingsStore();
      const app = buildSettingsApp(store, true, backendCatalogue);
      const heldRevision = (await read(app, url)).revision;
      const saved = await patch(app, v4(other), {
        expectedRevision: (await read(app, v4(other))).revision, voice: 'ash', live: { verbosity: 'high' },
      });
      expect(saved.statusCode).toBe(200);

      const stale = await patch(app, url, { ...extra, expectedRevision: heldRevision, speed: 1.3 });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().current).toMatchObject({ voice: 'ash', speed: 1 });

      const retried = await patch(app, url, { ...extra, expectedRevision: stale.json().current.revision, speed: 1.3 });
      expect(retried.statusCode).toBe(200);
      for (const device of [from, other]) {
        expect(await read(app, v4(device))).toMatchObject({ voice: 'ash', speed: 1.3, live: { verbosity: 'high' } });
      }
    });

  it('keeps differing earlier preferences until that one setting is changed, and leaves the rest alone', async () => {
    const earlier = {
      shared: { speed: 1.1 },
      windows: { voice: 'echo', noiseReduction: 'far_field', englishStyle: 'natural' },
      iphone: { voice: 'ash', interruptResponse: false },
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const { store, writeSpy } = createMemorySettingsStore({ [VOICE_SETTINGS_STORAGE_KEY]: JSON.stringify(earlier) });
    const app = buildSettingsApp(store, true, backendCatalogue);
    const windows = () => read(app, v4('windows'));
    const iphone = () => read(app, v4('iphone'));

    expect(await windows()).toMatchObject({
      voice: 'echo', speed: 1.1, interruptResponse: true, noiseReduction: 'far_field', englishStyle: 'natural',
    });
    expect(await iphone()).toMatchObject({ voice: 'ash', speed: 1.1, interruptResponse: false, noiseReduction: 'near_field' });
    expect(writeSpy).not.toHaveBeenCalled();

    // An unrelated save shares only what it names.
    await patch(app, v4('windows'), { expectedRevision: (await windows()).revision, turnDetectionEagerness: 'high' });
    expect(await windows()).toMatchObject({ voice: 'echo', turnDetectionEagerness: 'high', interruptResponse: true });
    expect(await iphone()).toMatchObject({ voice: 'ash', turnDetectionEagerness: 'high', interruptResponse: false });

    await patch(app, v4('iphone'), { expectedRevision: (await iphone()).revision, voice: 'ash', live: { verbosity: 'medium' } });
    const live = { ...liveDefaults, verbosity: 'medium' };
    expect(await windows()).toMatchObject({ voice: 'ash', interruptResponse: true, noiseReduction: 'far_field', live });
    expect(await iphone()).toMatchObject({ voice: 'ash', interruptResponse: false, noiseReduction: 'near_field', live });

    // A shared-scope save is a choice too, so it reaches both devices.
    await patch(app, '/settings/voice', { expectedRevision: (await read(app, '/settings/voice')).revision, interruptResponse: true });
    expect(await iphone()).toMatchObject({ interruptResponse: true });

    // "Use default" stores one value for both devices, because their built-in voices differ.
    await patch(app, v4('windows'), { expectedRevision: (await windows()).revision, voice: null });
    expect(await windows()).toMatchObject({ voice: WINDOWS_DEFAULT_VOICE });
    expect(await iphone()).toMatchObject({ voice: WINDOWS_DEFAULT_VOICE });
  });

  it('keeps differing earlier per-device choices until one device chooses, even when it re-selects what it has', async () => {
    const earlier = {
      shared: {}, windows: { voiceModel: 'live', speed: 1.2 }, iphone: { speed: 0.8 }, updatedAt: '2026-01-01T00:00:00.000Z',
    };
    for (const [device, choice] of [['windows', 'live'], ['iphone', 'realtime']] as const) {
      const { store, map } = createMemorySettingsStore({ [VOICE_SETTINGS_STORAGE_KEY]: JSON.stringify(earlier) });
      const app = buildSettingsApp(store, true);
      const before = await read(app, v3(device));
      expect(before).toMatchObject({ voiceModel: choice, voiceModelShared: false });

      const unrelated = await patch(app, v3(device), { expectedRevision: before.revision, voice: 'ash' });
      expect(unrelated.json()).toMatchObject({ voiceModel: choice, voiceModelShared: false });
      expect(await read(app, v3('windows'))).toMatchObject({ voiceModel: 'live', speed: 1.2 });
      expect(await read(app, v3('iphone'))).toMatchObject({ voiceModel: 'realtime', speed: 0.8 });
      expect(JSON.parse(map.get(VOICE_SETTINGS_STORAGE_KEY)!)).toMatchObject({ windows: { voiceModel: 'live' } });

      const chosen = await patch(app, v3(device), { expectedRevision: unrelated.json().revision, voiceModel: choice });
      expect(chosen.json()).toMatchObject({ voiceModel: choice, voiceModelShared: true });
      expect(await read(app, v3('windows'))).toMatchObject({ voiceModel: choice, speed: 1.2 });
      expect(await read(app, v3('iphone'))).toMatchObject({ voiceModel: choice, speed: 0.8 });
      const stored = JSON.parse(map.get(VOICE_SETTINGS_STORAGE_KEY)!) as Record<string, Record<string, unknown>>;
      expect(stored.windows).not.toHaveProperty('voiceModel');
      expect(stored.iphone).not.toHaveProperty('voiceModel');
    }
  });

  it.each([['windows', 'iphone'], ['iphone', 'windows']] as const)(
    'shares what %s re-picks unchanged with %s, one field at a time, and refuses a concurrent re-pick',
    async (from, to) => {
      const earlier = {
        windows: { voiceModel: 'live', voice: 'echo', speed: 1.2, turnDetectionEagerness: 'low', startupGreetingEnabled: false, interruptResponse: false },
        iphone: { voiceModel: 'realtime', voice: 'ash', speed: 0.8, turnDetectionEagerness: 'high', startupGreetingEnabled: true, interruptResponse: true },
      };
      const { store, writeSpy } = createMemorySettingsStore({
        [VOICE_SETTINGS_STORAGE_KEY]: JSON.stringify({ shared: {}, ...earlier, updatedAt: '2026-01-01T00:00:00.000Z' }),
      });
      const app = buildSettingsApp(store, true);
      const pick = async (device: typeof from, field: keyof typeof earlier.windows, expectedRevision?: string) => {
        const shown = await read(app, v4(device));
        return patch(app, v4(device), { expectedRevision: expectedRevision ?? shown.revision, [field]: shown[field] });
      };
      const expected = { windows: { ...earlier.windows }, iphone: { ...earlier.iphone } };
      const heldRevision = (await read(app, v4(to))).revision;
      // Both clients learn which settings a re-pick would still share; a switch cannot otherwise offer one.
      let unshared = ['voice', 'speed', 'turnDetectionEagerness', 'startupGreetingEnabled', 'interruptResponse'];
      expect((await read(app, v4(to))).unsharedSettings).toEqual(unshared);
      expect(writeSpy).not.toHaveBeenCalled();

      for (const field of Object.keys(earlier[from]) as (keyof typeof earlier.windows)[]) {
        expect((await pick(from, field)).statusCode).toBe(200);
        Object.assign(expected[to], { [field]: earlier[from][field] });
        unshared = unshared.filter(name => name !== field);
        expect(await read(app, v4('windows'))).toMatchObject(expected.windows);
        expect(await read(app, v4('iphone'))).toMatchObject(expected.iphone);
        expect((await read(app, v4(to))).unsharedSettings ?? []).toEqual(unshared);
      }

      // The other device picked from the screen it loaded before those saves.
      const stale = await patch(app, v4(to), { expectedRevision: heldRevision, voice: earlier[to].voice });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().current).toMatchObject({ voice: earlier[from].voice });

      // Picking an already shared value again moves no revision, so it cannot make the other device stale.
      const shared = (await read(app, v4(to))).revision;
      expect((await pick(from, 'voice')).json().revision).toBe(shared);
    });

  it('refuses to read or overwrite saved settings it cannot parse', async () => {
    const { store, map, writeSpy } = createMemorySettingsStore({ [VOICE_SETTINGS_STORAGE_KEY]: '{"shared":' });
    const app = buildSettingsApp(store, true);
    const got = await app.inject({ method: 'GET', url: v3('windows'), headers: ownerHeaders });
    expect(got.statusCode).toBe(503);
    const saved = await patch(app, v3('windows'), { expectedRevision: 'a'.repeat(64), voice: 'ash' });
    expect(saved.statusCode).toBe(503);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(map.get(VOICE_SETTINGS_STORAGE_KEY)).toBe('{"shared":');
  });

  it('lets one of two concurrent saves win and gives the other the current profile', async () => {
    const { store } = createMemorySettingsStore();
    const app = buildSettingsApp(store, true);
    const { revision } = await read(app, v3('windows'));
    const [windows, iphone] = await Promise.all([
      patch(app, v3('windows'), { expectedRevision: revision, voice: 'ash' }),
      patch(app, v3('iphone'), { expectedRevision: revision, speed: 1.2 }),
    ]);
    expect([windows.statusCode, iphone.statusCode].sort()).toEqual([200, 409]);
    const saved = windows.statusCode === 200 ? { voice: 'ash', speed: 1 } : { speed: 1.2 };
    const refused = windows.statusCode === 200 ? iphone : windows;
    expect(refused.json().current).toMatchObject(saved);
    expect(await read(app, v3('windows'))).toMatchObject({ voice: WINDOWS_DEFAULT_VOICE, ...saved });
    expect(await read(app, v3('iphone'))).toMatchObject({ voice: DEFAULT_VOICE, ...saved });
  });

  const v4 = (scope: string) => `/settings/voice?scope=${scope}&version=4`;
  const backendCatalogue = { read: async () => ({ source: 'arm' as const, deployments: [{
    name: 'fake-backend-deployment', model: 'gpt-6-sol', version: '1', sku: 'GlobalStandard', capacity: 1,
    capabilities: ['chat' as const], reasoningEfforts: ['low' as const, 'medium' as const, 'high' as const],
  }] }) };
  const liveDefaults = { voice: 'marin', startupGreetingEnabled: false, reasoningEffort: null, verbosity: null };
  const backendModel = (model: () => string, reasoningEfforts: ('none' | 'minimal' | 'low' | 'high')[]) => ({ read: async () => ({
    source: 'arm' as const,
    deployments: [{ ...(await backendCatalogue.read()).deployments[0]!, model: model(), reasoningEfforts }],
  }) });

  it('shares one v4 Live profile across devices and restarts, apart from Realtime and unseen by older versions', async () => {
    const { store } = createMemorySettingsStore();
    const first = buildSettingsApp(store, true, backendCatalogue);
    const windows0 = await read(first, v4('windows'));
    expect(isVoiceSettingsResponseV4(windows0)).toBe(true);
    expect(windows0.live).toEqual(liveDefaults);
    expect(windows0.options.live).toMatchObject({
      reasoningEfforts: ['low', 'medium', 'high'], verbosities: ['low', 'medium', 'high'], startupGreeting: false,
    });
    expect(windows0.options.live.voices.map((voice: { id: string }) => voice.id)).toEqual(['marin']);
    expect((await read(first, v4('iphone'))).live).toEqual(liveDefaults);

    const saved = await patch(first, v4('windows'), {
      expectedRevision: windows0.revision, voiceModel: 'live', live: { voice: 'marin', reasoningEffort: 'high', verbosity: 'low' },
    });
    expect(saved.statusCode).toBe(200);
    expect(isVoiceSettingsResponseV4(saved.json())).toBe(true);
    const chosen = { ...liveDefaults, reasoningEffort: 'high', verbosity: 'low' };
    expect(saved.json()).toMatchObject({ live: chosen, voice: windows0.voice, speed: windows0.speed, voiceModel: 'live' });
    const iphone = await patch(first, v4('iphone'), {
      expectedRevision: (await read(first, v4('iphone'))).revision, live: { verbosity: 'high' },
    });
    const changed = { ...chosen, verbosity: 'high' };
    expect(iphone.json().live).toEqual(changed);

    const second = buildSettingsApp(store, true, backendCatalogue);
    expect((await read(second, v4('windows'))).live).toEqual(changed);
    expect((await read(second, v4('iphone'))).live).toEqual(changed);

    // A v3 client sees no Live fields and its edits keep them, even while it switches back to Realtime.
    const older = await patch(second, v3('windows'), {
      expectedRevision: (await read(second, v3('windows'))).revision, voiceModel: 'realtime', voice: 'ash',
    });
    expect(older.statusCode).toBe(200);
    expect(older.json()).not.toHaveProperty('live');
    expect(older.json().options).not.toHaveProperty('live');
    expect(await read(second, v4('windows'))).toMatchObject({ voice: 'ash', voiceModel: 'realtime', live: changed });
    expect(await read(second, v4('iphone'))).toMatchObject({ voice: 'ash', voiceModel: 'realtime', live: changed });

    const partial = await patch(second, v4('windows'), { expectedRevision: (await read(second, v4('windows'))).revision, live: { verbosity: null } });
    expect(partial.json().live).toEqual({ ...chosen, verbosity: null });
    expect((await read(second, v4('iphone'))).live).toEqual({ ...chosen, verbosity: null });
  });

  it('saves nothing when a v4 Live setting cannot be applied, is unknown or is stale', async () => {
    const { store, writeSpy } = createMemorySettingsStore();
    const app = buildSettingsApp(store, true, backendCatalogue);
    const start = await read(app, v4('iphone'));

    for (const [live, setting] of [
      [{ startupGreetingEnabled: true }, 'live.startupGreetingEnabled'],
      [{ reasoningEffort: 'xhigh' }, 'live.reasoningEffort'],
    ] as const) {
      const refused = await patch(app, v4('iphone'), { expectedRevision: start.revision, live: { ...live, voice: 'marin' } });
      expect(refused.statusCode).toBe(422);
      expect(refused.json()).toMatchObject({ error: 'voice_setting_unavailable', setting, current: { live: liveDefaults } });
    }
    // `cedar` is a Realtime voice and `minimal` a GPT-5 effort: neither is verified for Live.
    for (const live of [{ speed: 1.1 }, { voice: 'cedar' }, { reasoningEffort: 'minimal' }, {}]) {
      expect((await patch(app, v4('iphone'), { expectedRevision: start.revision, live })).statusCode).toBe(400);
    }
    expect((await patch(app, v3('iphone'), { expectedRevision: start.revision, live: { voice: 'marin' } })).statusCode).toBe(400);
    const stale = await patch(app, v4('iphone'), { expectedRevision: 'f'.repeat(64), live: { voice: 'marin' } });
    expect(stale.statusCode).toBe(409);
    expect(isVoiceSettingsResponseV4(stale.json().current)).toBe(true);
    expect(writeSpy).not.toHaveBeenCalled();

    // Without the Live route nothing is on offer, so nothing can be saved.
    const without = buildSettingsApp(createMemorySettingsStore().store, false, backendCatalogue);
    const unavailable = await read(without, v4('iphone'));
    expect(unavailable.options.live).toMatchObject({ reasoningEfforts: [], verbosities: [] });
    for (const [live, setting] of [[{ reasoningEffort: 'low' }, 'live.reasoningEffort'], [{ verbosity: 'low' }, 'live.verbosity']] as const) {
      const refused = await patch(without, v4('iphone'), { expectedRevision: unavailable.revision, live });
      expect(refused.statusCode).toBe(422);
      expect(refused.json()).toMatchObject({ setting });
    }
  });

  it('offers a backend option only while the model behind the deployment documents it, and keeps reporting the saved value', async () => {
    let model = 'gpt-6-sol';
    const app = buildSettingsApp(createMemorySettingsStore().store, true, backendModel(() => model, ['none', 'minimal', 'low', 'high']));
    const start = await read(app, v4('windows'));
    expect(start.options.live.reasoningEfforts).toEqual(['none', 'low', 'high']);
    expect((await patch(app, v4('windows'), { expectedRevision: start.revision, live: { reasoningEffort: 'none', verbosity: 'low' } })).statusCode).toBe(200);
    const chosen = { ...liveDefaults, reasoningEffort: 'none', verbosity: 'low' };

    model = 'gpt-6.1-sol';
    const newer = await read(app, v4('windows'));
    expect(newer.live).toEqual(chosen);
    // The saved effort stays listed so it can be seen and changed, but it cannot be chosen anew.
    expect(newer.options.live.reasoningEfforts).toEqual(['low', 'high', 'none']);
    const refused = await patch(app, v4('windows'), { expectedRevision: newer.revision, live: { reasoningEffort: 'none' } });
    expect(refused.statusCode).toBe(422);

    model = 'undocumented-model';
    const other = await read(app, v4('windows'));
    expect(other.options.live).toMatchObject({ reasoningEfforts: ['none'], verbosities: ['low'] });
    expect(other.live).toEqual(chosen);

    const reset = await patch(app, v4('windows'), { expectedRevision: other.revision, live: { reasoningEffort: null } });
    expect(reset.statusCode).toBe(200);
    expect(reset.json().live).toEqual({ ...chosen, reasoningEffort: null });
    expect(reset.json().options.live.reasoningEfforts).toEqual([]);
  });

  it('refuses Live while it is unavailable, saves nothing, and never reports a stored Live choice as Realtime', async () => {
    const { store, map, writeSpy } = createMemorySettingsStore();
    const app = buildSettingsApp(store, false);

    const windows0 = await read(app, v3('windows'));
    expect(windows0).toMatchObject({
      voiceModel: 'realtime',
      options: { voiceModels: [{ id: 'realtime', available: true }, { id: 'live', available: false }] },
    });

    const refused = await patch(app, v3('windows'), { expectedRevision: windows0.revision, voice: 'ash', voiceModel: 'live' });
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({ error: 'voice_model_unavailable', model: 'live', current: { voiceModel: 'realtime', voice: 'cedar' } });
    expect(typeof refused.json().message).toBe('string');
    expect(isVoiceSettingsResponseV3(refused.json().current)).toBe(true);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(map.size).toBe(0);

    // A stale revision is reported first, and Realtime stays selectable.
    const stale = await patch(app, v3('windows'), { expectedRevision: 'f'.repeat(64), voiceModel: 'live' });
    expect(stale.statusCode).toBe(409);
    const realtime = await patch(app, v3('windows'), { expectedRevision: windows0.revision, voiceModel: 'realtime' });
    expect(realtime.statusCode).toBe(200);

    // Live chosen earlier while it was available stays Live, marked unavailable, so the client can say so instead of using Realtime.
    const { store: liveStore } = createMemorySettingsStore({
      [VOICE_SETTINGS_STORAGE_KEY]: JSON.stringify({ shared: {}, windows: {}, iphone: { voiceModel: 'live' }, updatedAt: '2026-01-01T00:00:00.000Z' }),
    });
    const later = buildSettingsApp(liveStore, false);
    const iphone = await read(later, v3('iphone'));
    expect(iphone).toMatchObject({ voiceModel: 'live', options: { voiceModels: [{ id: 'realtime', available: true }, { id: 'live', available: false }] } });
    expect(await read(later, v3('windows'))).toMatchObject({ voiceModel: 'realtime', voiceModelShared: false });
    const back = await patch(later, v3('iphone'), { expectedRevision: iphone.revision, voiceModel: 'realtime' });
    expect(back.json()).toMatchObject({ voiceModel: 'realtime', voiceModelShared: true });
  });

  it('keeps v1 and v2 byte-compatible, rejects v3 outside the device scopes, and ignores a stray stored model in shared', async () => {
    const legacy = { voice: 'ash' };
    const { store: plain } = createMemorySettingsStore({
      [VOICE_SETTINGS_STORAGE_KEY]: JSON.stringify({ shared: legacy, windows: {}, iphone: {}, updatedAt: null }),
    });
    const { store: stray } = createMemorySettingsStore({
      [VOICE_SETTINGS_STORAGE_KEY]: JSON.stringify({ shared: { ...legacy, voiceModel: 'live' }, windows: {}, iphone: {}, updatedAt: null }),
    });
    const plainApp = buildSettingsApp(plain, true);
    const strayApp = buildSettingsApp(stray, true);
    expect((await read(strayApp, '/settings/voice')).revision).toBe((await read(plainApp, '/settings/voice')).revision);
    expect(await read(strayApp, v3('windows'))).toMatchObject({ voiceModel: 'realtime', voice: 'ash' });
    expect(await read(strayApp, v3('iphone'))).toMatchObject({ voiceModel: 'realtime', voice: 'ash' });

    const v1 = await read(plainApp, '/settings/voice?scope=windows');
    const v2 = await read(plainApp, '/settings/voice?scope=windows&version=2');
    expect(isVoiceSettingsResponse(v1)).toBe(true);
    expect(isVoiceSettingsResponseV2(v2)).toBe(true);
    expect(v1).not.toHaveProperty('voiceModel');
    expect(v2).not.toHaveProperty('voiceModel');
    expect(v1.options).not.toHaveProperty('voiceModels');

    for (const url of ['/settings/voice?version=3', '/settings/voice?scope=shared&version=3', '/settings/voice?scope=windows&version=5', '/settings/voice?version=4', '/settings/voice?scope=shared&version=4']) {
      expect((await plainApp.inject({ method: 'GET', url, headers: ownerHeaders })).statusCode).toBe(400);
    }
    expect((await patch(plainApp, '/settings/voice?scope=shared&version=3', { expectedRevision: v1.revision, voiceModel: 'live' })).statusCode).toBe(400);
    // Older shapes and unknown values stay strict, and the iPhone never takes the Windows-only delivery style.
    expect((await patch(plainApp, '/settings/voice?scope=windows', { expectedRevision: v1.revision, voiceModel: 'live' })).statusCode).toBe(400);
    expect((await patch(plainApp, '/settings/voice?scope=windows&version=2', { expectedRevision: v1.revision, voiceModel: 'live' })).statusCode).toBe(400);
    expect((await patch(plainApp, v3('windows'), { expectedRevision: v1.revision, voiceModel: 'gpt-live' })).statusCode).toBe(400);
    expect((await patch(plainApp, v3('iphone'), { expectedRevision: v1.revision, englishStyle: 'natural' })).statusCode).toBe(400);
    expect((await patch(plainApp, v3('windows'), { expectedRevision: v1.revision, englishStyle: 'natural' })).statusCode).toBe(200);
  });
});

describe('Voice relay startup settings and interruption enforcement', () => {
  async function openVoiceHarness(options: {
    readonly token: string;
    readonly path?: string;
    readonly initialSettings?: Record<string, string>;
    readonly store?: SettingsStore;
    readonly runtimeStartupGreetingDefault?: boolean;
    readonly continuity?: Pick<OwnerGreetingContinuity, 'prepareVoiceStartupGreeting'>;
    readonly piReply?: () => Promise<{ text: string }>;
  }) {
    const upstreamWss = new WebSocketServer({ port: 0 });
    cleanups.push(() => new Promise<void>((resolve) => upstreamWss.close(() => resolve())));
    const upstreamPort = (upstreamWss.address() as AddressInfo).port;
    const upstreamEvents: Record<string, unknown>[] = [];
    let upstreamSocket: WebSocket | undefined;
    upstreamWss.on('connection', (socket) => {
      upstreamSocket = socket;
      liveSockets.push(socket);
      socket.send(JSON.stringify({ type: 'session.created', session: { id: 'sess_rt' } }));
      socket.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamEvents.push(msg);
        if (msg.type === 'session.update') {
          const session = msg.session as Record<string, unknown>;
          const audio = session.audio as { output?: { voice?: string } } | undefined;
          socket.send(JSON.stringify({
            type: 'session.updated',
            session: {
              type: 'realtime',
              output_modalities: ['audio'],
              audio: {
                input: { format: { type: 'audio/pcm', rate: VOICE_SAMPLE_RATE } },
                output: { format: { type: 'audio/pcm', rate: VOICE_SAMPLE_RATE }, voice: audio?.output?.voice ?? 'marin' },
              },
            },
          }));
        }
      });
    });

    const connect: VoiceConnectionFactory = () => new WebSocket(`ws://127.0.0.1:${upstreamPort}`);
    const { auth, ownerSessions } = createAuthFixtures();
    const store = options.store ?? createMemorySettingsStore(options.initialSettings).store;
    const piAgent = {
      sendTurn: vi.fn(async () => (options.piReply ? await options.piReply() : { text: 'Checked.' })),
    } as unknown as PiVoiceAgent;

    const app = buildApp(config, createLogger(config, new Writable({ write(_c, _e, cb) { cb(); } })), {
      auth,
      ownerSessions,
      settingsStore: store,
      conversationStore: createConversationStore(),
      piAgent,
      modules: [
        coreModule,
        createVoiceRelayModule({
          connect,
          getToken: async () => 'fake-token',
          clock,
          startupGreetingEnabled: options.runtimeStartupGreetingDefault ?? false,
          greetingContinuity: options.continuity,
        }),
      ],
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    cleanups.push(() => app.close());
    const port = (app.server.address() as AddressInfo).port;

    const clientEvents: Record<string, unknown>[] = [];
    const client = new WebSocket(`ws://127.0.0.1:${port}${options.path ?? '/voice'}`, [
      VOICE_SUBPROTOCOL,
      `jarvis.auth.${options.token}`,
    ]);
    liveSockets.push(client);
    let closeCode: number | undefined;
    client.on('close', (code) => { closeCode = code; });
    client.on('message', (raw) => {
      clientEvents.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
    });
    cleanups.push(async () => {
      if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) client.close();
    });

    return {
      app,
      client,
      clientEvents,
      upstreamEvents,
      getCloseCode: () => closeCode,
      sendUpstream: (event: Record<string, unknown>) => {
        if (!upstreamSocket) throw new Error('upstream not connected');
        upstreamSocket.send(JSON.stringify(event));
      },
      waitReady: () => until(
        () => clientEvents.some((e) => e.type === 'jarvis.session.ready') && upstreamEvents.some((e) => e.type === 'session.update'),
        'voice ready',
      ),
    };
  }

  it('applies distinct Windows cedar default vs iPhone marin default on WS /voice and rejects unsupported query params', async () => {
    const win = await openVoiceHarness({ token: windowsSessionToken });
    await win.waitReady();
    const winUpdate = win.upstreamEvents.find((e) => e.type === 'session.update') as {
      session: { audio: { output: Record<string, unknown>; input: Record<string, unknown> } };
    };
    expect(winUpdate.session.audio.output).toEqual({
      format: { type: 'audio/pcm', rate: VOICE_SAMPLE_RATE },
      voice: 'cedar',
    });
    expect(winUpdate.session.audio.input).toEqual({
      format: { type: 'audio/pcm', rate: VOICE_SAMPLE_RATE },
      noise_reduction: { type: 'near_field' },
      turn_detection: {
        type: 'semantic_vad',
        eagerness: 'auto',
        create_response: true,
        interrupt_response: true,
      },
    });
    expect(win.clientEvents.find((e) => e.type === 'jarvis.session.ready')).toMatchObject({
      voiceScope: 'windows',
      voiceSettings: {
        voice: 'cedar',
        speed: 1,
        turnDetectionEagerness: 'auto',
        startupGreetingEnabled: false,
        noiseReduction: 'near_field',
        interruptResponse: true,
      },
    });

    const ios = await openVoiceHarness({ token: iphoneSessionToken });
    await ios.waitReady();
    const iosUpdate = ios.upstreamEvents.find((e) => e.type === 'session.update') as {
      session: { audio: { output: { voice: string } } };
    };
    expect(iosUpdate.session.audio.output.voice).toBe('marin');
    expect(ios.clientEvents.find((e) => e.type === 'jarvis.session.ready')).toMatchObject({
      voiceScope: 'iphone',
    });

    const badQuery = await openVoiceHarness({ token: windowsSessionToken, path: '/voice?voice=ash' });
    await until(() => badQuery.getCloseCode() !== undefined, 'bad query close');
    expect(badQuery.getCloseCode()).toBe(1008);

    const badScope = await openVoiceHarness({ token: windowsSessionToken, path: '/voice?scope=unknown' });
    await until(() => badScope.getCloseCode() !== undefined, 'bad scope close');
    expect(badScope.getCloseCode()).toBe(1008);
  });

  it('ends a /voice call when saved settings cannot be read, instead of starting with defaults', async () => {
    const { store } = createMemorySettingsStore({}, { read: true });
    const call = await openVoiceHarness({ token: windowsSessionToken, store });
    await until(() => call.getCloseCode() !== undefined, 'settings failure close');
    expect(call.getCloseCode()).toBe(1011);
    expect(call.upstreamEvents).toEqual([]);
    expect(call.clientEvents.some((e) => e.type === 'jarvis.session.ready')).toBe(false);
  });

  it.each([['windows', 'iphone'], ['iphone', 'windows']] as const)(
    'starts the next /voice call with Realtime preferences saved on %s, also on %s, and leaves the running call alone',
    async (from, to) => {
      const token = (scope: string) => (scope === 'windows' ? windowsSessionToken : iphoneSessionToken);
      const { store } = createMemorySettingsStore();
      const running = await openVoiceHarness({ token: token(from), store });
      await running.waitReady();
      const url = `/settings/voice?scope=${from}&version=3`;
      const headers = { authorization: `Bearer ${token(from)}` };
      const { revision } = (await running.app.inject({ method: 'GET', url, headers })).json();
      const preferences = {
        voice: 'ash', speed: 1.2, turnDetectionEagerness: 'low', startupGreetingEnabled: true, interruptResponse: false,
      };
      const saved = await running.app.inject({
        method: 'PATCH', url, headers, payload: { expectedRevision: revision, ...preferences, noiseReduction: 'off' },
      });
      expect(saved.statusCode).toBe(200);
      await settle(liveSockets);
      expect(running.upstreamEvents.filter((e) => e.type === 'session.update')).toHaveLength(1);

      for (const [scope, noiseReduction] of [[to, 'near_field'], [from, 'off']] as const) {
        const next = await openVoiceHarness({ token: token(scope), store });
        await next.waitReady();
        expect(next.clientEvents.find((e) => e.type === 'jarvis.session.ready')).toMatchObject({
          voiceScope: scope, voiceSettings: { ...preferences, noiseReduction },
        });
        expect((next.upstreamEvents.find((e) => e.type === 'session.update') as { session: object }).session).toMatchObject({
          audio: {
            output: { voice: 'ash', speed: 1.2 },
            input: { turn_detection: { eagerness: 'low', interrupt_response: false } },
          },
        });
      }
    });

  it.each([['windows', '/voice?'], ['iphone', '/voice?scope=iphone&']] as const)(
    'keeps a reconnecting %s call on the settings it started with, while a new call reads the saved edit',
    async (scope, path) => {
      const token = scope === 'windows' ? windowsSessionToken : iphoneSessionToken;
      const { store } = createMemorySettingsStore();
      const running = await openVoiceHarness({ token, store });
      await running.waitReady();
      const ready = running.clientEvents.find((e) => e.type === 'jarvis.session.ready')!;
      expect(ready.callSettingsReconnect).toBe(true);
      const started = ready.voiceSettings as { voice: string };

      const url = `/settings/voice?scope=${scope}&version=3`;
      const headers = { authorization: `Bearer ${token}` };
      const { revision } = (await running.app.inject({ method: 'GET', url, headers })).json();
      const saved = await running.app.inject({
        method: 'PATCH', url, headers, payload: { expectedRevision: revision, voice: 'ash', speed: 1.2 },
      });
      expect(saved.statusCode).toBe(200);

      const echoed = `${path}callSettings=${encodeURIComponent(JSON.stringify(started))}`;
      for (const [address, expected] of [
        [echoed, started],
        [path.slice(0, -1), { ...started, voice: 'ash', speed: 1.2 }],
      ] as const) {
        const call = await openVoiceHarness({ token, store, path: address });
        await call.waitReady();
        expect(call.clientEvents.find((e) => e.type === 'jarvis.session.ready')).toMatchObject({
          voiceScope: scope, voiceSettings: expected,
        });
        expect((call.upstreamEvents.find((e) => e.type === 'session.update') as { session: object }).session).toMatchObject({
          audio: { output: { voice: expected.voice } },
        });
      }
    });

  const completeCallSettings = {
    voice: 'ash', speed: 1, turnDetectionEagerness: 'auto', startupGreetingEnabled: false,
    noiseReduction: 'near_field', interruptResponse: true, englishStyle: 'natural',
  };

  it('reconnects a call on its own settings while the saved ones cannot be read', async () => {
    const { store } = createMemorySettingsStore({}, { read: true });
    const call = await openVoiceHarness({
      token: windowsSessionToken, store,
      path: `/voice?callSettings=${encodeURIComponent(JSON.stringify(completeCallSettings))}`,
    });
    await call.waitReady();
    expect(call.clientEvents.find((e) => e.type === 'jarvis.session.ready')).toMatchObject({
      voiceSettings: completeCallSettings,
    });
  });

  it('refuses a reconnect whose call settings are incomplete or unknown instead of using the saved ones', async () => {
    for (const value of [
      '', '{', 'null',
      JSON.stringify({ ...completeCallSettings, voice: undefined }),
      JSON.stringify({ ...completeCallSettings, voice: 'nobody' }),
    ]) {
      const call = await openVoiceHarness({
        token: windowsSessionToken, path: `/voice?callSettings=${encodeURIComponent(value)}`,
      });
      await until(() => call.getCloseCode() !== undefined, 'bad call settings close');
      expect(call.getCloseCode()).toBe(1008);
      expect(call.upstreamEvents).toEqual([]);
    }
  });

  it('never imports the other device\'s earlier values through reads or call starts, and shares each field only once it is changed', async () => {
    const earlier = {
      windows: { voice: 'echo', speed: 1.2, turnDetectionEagerness: 'low', startupGreetingEnabled: false, interruptResponse: false },
      iphone: { voice: 'ash', speed: 0.8, turnDetectionEagerness: 'high', startupGreetingEnabled: true, interruptResponse: true },
    };
    const { store, writeSpy } = createMemorySettingsStore({
      [VOICE_SETTINGS_STORAGE_KEY]: JSON.stringify({ shared: {}, ...earlier, updatedAt: '2026-01-01T00:00:00.000Z' }),
    });
    const devices = { windows: windowsSessionToken, iphone: iphoneSessionToken } as const;
    let app: Awaited<ReturnType<typeof openVoiceHarness>>['app'] | undefined;
    for (const scope of ['windows', 'iphone'] as const) {
      const call = await openVoiceHarness({ token: devices[scope], store });
      await call.waitReady();
      expect(call.clientEvents.find((e) => e.type === 'jarvis.session.ready')).toMatchObject({ voiceScope: scope, voiceSettings: earlier[scope] });
      app = call.app;
    }
    expect(writeSpy).not.toHaveBeenCalled();

    const expected: Record<keyof typeof devices, Record<string, unknown>> = { windows: { ...earlier.windows }, iphone: { ...earlier.iphone } };
    const request = (scope: keyof typeof devices, payload?: Record<string, unknown>) => app!.inject({
      method: payload ? 'PATCH' : 'GET', url: `/settings/voice?scope=${scope}&version=3`,
      headers: { authorization: `Bearer ${devices[scope]}` }, ...(payload ? { payload } : {}),
    });
    for (const [from, field, value] of [
      ['windows', 'voice', 'sage'], ['iphone', 'speed', 1.4], ['windows', 'turnDetectionEagerness', 'medium'],
      ['iphone', 'startupGreetingEnabled', false], ['windows', 'interruptResponse', true],
    ] as const) {
      const saved = await request(from, { expectedRevision: (await request(from)).json().revision, [field]: value });
      expect(saved.statusCode).toBe(200);
      expected.windows[field] = value;
      expected.iphone[field] = value;
      // Every field not yet changed still differs, so nothing else moved with this one.
      expect((await request('windows')).json()).toMatchObject(expected.windows);
      expect((await request('iphone')).json()).toMatchObject(expected.iphone);
    }
  });

  it('applies persisted overrides on next session, honors startupGreetingEnabled override, and prevents barge-in cancellation when interruptResponse is false', async () => {
    const confirmRendered = vi.fn();
    const continuity: Pick<OwnerGreetingContinuity, 'prepareVoiceStartupGreeting'> = {
      prepareVoiceStartupGreeting: vi.fn(async () => ({
        text: 'Good morning Dan.',
        carPlayText: 'Good morning.',
        freshness: 'fresh' as const,
        deduped: false,
        spokenItemCount: 1,
        confirmRendered,
      })),
    };
    const stored = JSON.stringify({
      shared: {},
      windows: {
        voice: 'echo',
        speed: 1.2,
        turnDetectionEagerness: 'high',
        startupGreetingEnabled: true,
        noiseReduction: 'off',
        interruptResponse: false,
      },
      iphone: {},
      updatedAt: '2026-12-18T10:00:00.000Z',
    });

    const harness = await openVoiceHarness({
      token: windowsSessionToken,
      initialSettings: { [VOICE_SETTINGS_STORAGE_KEY]: stored },
      runtimeStartupGreetingDefault: false,
      continuity,
    });
    await harness.waitReady();

    const update = harness.upstreamEvents.find((e) => e.type === 'session.update') as {
      session: { audio: { output: Record<string, unknown>; input: Record<string, unknown> } };
    };
    expect(update.session.audio.output).toEqual({
      format: { type: 'audio/pcm', rate: VOICE_SAMPLE_RATE },
      voice: 'echo',
      speed: 1.2,
    });
    expect(update.session.audio.input).toEqual({
      format: { type: 'audio/pcm', rate: VOICE_SAMPLE_RATE },
      noise_reduction: null,
      turn_detection: {
        type: 'semantic_vad',
        eagerness: 'high',
        create_response: true,
        interrupt_response: false,
      },
    });

    // Persisted startupGreetingEnabled: true triggers startup greeting even when runtime env default is false
    await until(
      () => harness.upstreamEvents.some((e) => e.type === 'response.create'),
      'startup greeting response.create',
    );

    // Active response streams audio; speech_started MUST NOT cancel playback or send response.cancel
    harness.sendUpstream({ type: 'response.created', response: { id: 'resp_no_barge' } });
    harness.sendUpstream({
      type: 'response.output_audio.delta',
      response_id: 'resp_no_barge',
      delta: audiblePcm,
    });
    harness.sendUpstream({
      type: 'response.output_audio_transcript.delta',
      response_id: 'resp_no_barge',
      delta: 'Good morning Dan.',
    });
    await until(
      () => harness.clientEvents.some((e) => e.type === 'jarvis.voice.audio.delta'),
      'active audio delta',
    );

    harness.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_mid_speech' });
    await settle(liveSockets);

    expect(harness.upstreamEvents.some((e) => e.type === 'response.cancel')).toBe(false);
    expect(harness.clientEvents.some((e) => e.type === 'jarvis.voice.response.cancelled')).toBe(false);

    // Active response finishes cleanly without interruption and confirms greeting render
    harness.sendUpstream({
      type: 'response.done',
      response: { id: 'resp_no_barge', status: 'completed', output: [] },
    });
    await until(
      () => harness.clientEvents.some((e) => e.type === 'jarvis.voice.response.completed'),
      'active response completed',
    );
    expect(harness.clientEvents.some((e) => e.type === 'jarvis.voice.response.cancelled')).toBe(false);
    expect(confirmRendered).toHaveBeenCalledTimes(1);
  });

  it('keeps the Windows english delivery style across startup and later mutable session updates, and never adds it for iPhone or natural sessions', async () => {
    const styleMarker = 'masculine British English delivery';
    const instructionsOf = (event: Record<string, unknown>) =>
      (event.session as { instructions?: string }).instructions ?? '';

    const win = await openVoiceHarness({ token: windowsSessionToken });
    await win.waitReady();
    const startup = win.upstreamEvents.find((e) => e.type === 'session.update')!;
    expect(instructionsOf(startup)).toContain(styleMarker);
    expect(instructionsOf(startup)).toContain('only to English');
    expect(instructionsOf(startup)).toContain('never switch or force a language');

    win.client.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    win.client.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: silentPcm, surface: 'carplay' }));
    await until(() => win.upstreamEvents.filter((e) => e.type === 'session.update').length >= 2 || win.getCloseCode() !== undefined, 'later mutable update');
    expect(win.getCloseCode()).toBeUndefined();
    const later = win.upstreamEvents.filter((e) => e.type === 'session.update')[1]!;
    expect((later.session as Record<string, unknown>)).not.toHaveProperty('audio');
    expect(instructionsOf(later)).toContain(styleMarker);

    const natural = await openVoiceHarness({
      token: windowsSessionToken,
      initialSettings: {
        [VOICE_SETTINGS_STORAGE_KEY]: JSON.stringify({
          shared: {}, windows: { englishStyle: 'natural' }, iphone: {}, updatedAt: '2026-12-18T10:00:00.000Z',
        }),
      },
    });
    await natural.waitReady();
    expect(instructionsOf(natural.upstreamEvents.find((e) => e.type === 'session.update')!)).not.toContain(styleMarker);

    const ios = await openVoiceHarness({
      token: iphoneSessionToken,
      initialSettings: {
        [VOICE_SETTINGS_STORAGE_KEY]: JSON.stringify({
          shared: {}, windows: { englishStyle: 'british_masculine' }, iphone: {}, updatedAt: '2026-12-18T10:00:00.000Z',
        }),
      },
    });
    await ios.waitReady();
    expect(instructionsOf(ios.upstreamEvents.find((e) => e.type === 'session.update')!)).not.toContain(styleMarker);
  });

  it('still cancels active playback on speech_started when interruptResponse is true', async () => {
    const harness = await openVoiceHarness({ token: windowsSessionToken });
    await harness.waitReady();

    harness.sendUpstream({ type: 'response.created', response: { id: 'resp_barge' } });
    harness.sendUpstream({
      type: 'response.output_audio.delta',
      response_id: 'resp_barge',
      delta: audiblePcm,
    });
    await until(
      () => harness.clientEvents.some((e) => e.type === 'jarvis.voice.audio.delta'),
      'bargeable audio delta',
    );

    harness.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_barge' });
    await until(
      () => harness.upstreamEvents.some((e) => e.type === 'response.cancel') &&
        harness.clientEvents.some((e) => e.type === 'jarvis.voice.response.cancelled'),
      'barge-in cancel',
    );
    expect(silentPcm.length).toBeGreaterThan(0);
    expect(GPT_REALTIME_DEPLOYMENT).toBe('gpt-realtime-2.1');
  });
});

describe('installed Windows 810ebbac4 / 910118cc8 HTTP + bare /voice WS contract', () => {
  /** Exact field checks matching signed Windows 810ebbac4 isVoiceSettings validator. */
  function expectWindowsVoiceSettingsContract(value: unknown, expectedScope: 'shared' | 'windows' | 'iphone'): void {
    expect(isVoiceSettingsResponse(value)).toBe(true);
    const body = value as Record<string, unknown>;
    expect(body).not.toHaveProperty('effective');
    expect(body).not.toHaveProperty('runtime');
    expect(body.scope).toBe(expectedScope);
    expect(body.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(body.appliesTo).toBe('next_session');
    expect(typeof body.voice).toBe('string');
    expect(typeof body.turnDetectionEagerness).toBe('string');
    expect(typeof body.startupGreetingEnabled).toBe('boolean');
    expect(typeof body.noiseReduction).toBe('string');
    expect(typeof body.interruptResponse).toBe('boolean');
    expect(typeof body.speed).toBe('number');

    const options = body.options as Record<string, unknown>;
    expect(Array.isArray(options.voices)).toBe(true);
    expect((options.voices as unknown[]).every((entry) => typeof entry === 'string')).toBe(true);
    expect(options.turnDetectionEagerness).toEqual([...voiceTurnDetectionEagernessOptions]);
    expect(options.noiseReduction).toEqual([...voiceNoiseReductionOptions]);
    expect(options.speed).toEqual(voiceSpeedOptions);
    expect(options.interruptResponse).toBe(true);
  }

  let app: ReturnType<typeof buildApp> | null = null;
  let upstreamServer: WebSocketServer | null = null;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
    if (upstreamServer) {
      const server = upstreamServer;
      upstreamServer = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('satisfies Windows flat GET/PATCH/409/readback contract and resolves bare /voice WS scope from POST /auth/session deviceLabel', async () => {
    const kv = new Map<string, string>();
    const settingsStore: SettingsStore = {
      readInternal: async (key) => kv.get(key),
      writeInternal: async (key, value) => {
        kv.set(key, value);
      },
      compareAndWriteInternal: async (key, expected, value) => {
        if (kv.get(key) !== expected) return { ok: false, current: kv.get(key) };
        kv.set(key, value);
        return { ok: true };
      },
    };
    const ownerSessions = new OwnerSessionService({
      store: new InMemoryOwnerSessionStore(),
      ownerObjectId: ownerId,
      tenantId,
    });
    const entraAuth: TokenVerifier = async (token) => {
      if (token === 'owner.entra.token') return { objectId: ownerId, tenantId, displayName: 'Dan' };
      throw new AuthenticationDenied('invalid');
    };
    const upstreamUpdates: Array<Record<string, unknown>> = [];
    upstreamServer = new WebSocketServer({ port: 0 });
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    upstreamServer.on('connection', (socket) => {
      socket.send(JSON.stringify({ type: 'session.created', session: { id: 'sess_win_contract' } }));
      socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (message.type === 'session.update') {
          upstreamUpdates.push(message);
          const session = message.session as { audio: { output: { voice: string } } };
          socket.send(JSON.stringify({
            type: 'session.updated',
            session: {
              type: 'realtime',
              output_modalities: ['audio'],
              audio: {
                input: { format: { type: 'audio/pcm', rate: VOICE_SAMPLE_RATE } },
                output: {
                  format: { type: 'audio/pcm', rate: VOICE_SAMPLE_RATE },
                  voice: session.audio.output.voice,
                },
              },
            },
          }));
        }
      });
    });

    let seq = 0;
    const conversationStore: ConversationStore = {
      createSession: async () => ({
        id: `win-contract-session-${++seq}`,
        channel: 'voice',
        language: 'en',
        startedAt: new Date(),
        endedAt: null,
      }),
      endSession: async () => true,
      addMessage: async (input) => ({ id: `win-contract-msg-${++seq}`, ...input, at: new Date() }),
    };

    const sink = new Writable({ write(_chunk, _encoding, cb) { cb(); } });
    app = buildApp(config, createLogger(config, sink), {
      auth: entraAuth,
      ownerSessions,
      settingsStore,
      conversationStore,
      piAgent: { sendTurn: async () => ({ text: 'ok' }) },
      modules: [
        coreModule,
        createVoiceRelayModule({
          connect: () => new WebSocket(`ws://127.0.0.1:${upstreamPort}`),
          getToken: async () => 'fake-token',
          startupGreetingEnabled: false,
        }),
      ],
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;

    const winSessionRes = await app.inject({
      method: 'POST',
      url: '/auth/session',
      headers: { authorization: 'Bearer owner.entra.token' },
      payload: { deviceLabel: 'Jarvis Windows' },
    });
    expect(winSessionRes.statusCode).toBe(201);
    const winToken = (winSessionRes.json() as { token: string }).token;

    const iosSessionRes = await app.inject({
      method: 'POST',
      url: '/auth/session',
      headers: { authorization: 'Bearer owner.entra.token' },
      payload: { deviceLabel: 'iPhone' },
    });
    expect(iosSessionRes.statusCode).toBe(201);
    const iosToken = (iosSessionRes.json() as { token: string }).token;

    // Consistent flat shape across shared, windows, and iphone scopes.
    for (const scope of ['shared', 'windows', 'iphone'] as const) {
      const res = await app.inject({
        method: 'GET',
        url: `/settings/voice?scope=${scope}`,
        headers: { authorization: `Bearer ${winToken}` },
      });
      expect(res.statusCode).toBe(200);
      expectWindowsVoiceSettingsContract(res.json(), scope);
    }

    // Default Windows GET returns cedar without auto-writing.
    const initialGet = await app.inject({
      method: 'GET',
      url: '/settings/voice?scope=windows',
      headers: { authorization: `Bearer ${winToken}` },
    });
    expect(initialGet.statusCode).toBe(200);
    const initial = initialGet.json() as { revision: string; voice: string };
    expectWindowsVoiceSettingsContract(initial, 'windows');
    expect(initial.voice).toBe(WINDOWS_DEFAULT_VOICE);
    expect(kv.size).toBe(0);

    const openBareVoiceSocket = (token: string, extraHeaders?: Record<string, string>) => new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/voice`,
        [VOICE_SUBPROTOCOL, `jarvis.auth.${token}`],
        { headers: { 'User-Agent': 'node', ...extraHeaders } },
      );
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('Timed out waiting for jarvis.session.ready'));
      }, 5000);
      ws.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      ws.on('message', (raw) => {
        const event = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (event.type === 'jarvis.session.ready') {
          clearTimeout(timer);
          ws.close();
          resolve(event);
        }
      });
    });

    // Bare /voice with neutral UA and no query/custom headers resolves Windows default cedar via POST /auth/session deviceLabel.
    const readyDefault = await openBareVoiceSocket(winToken);
    expect(readyDefault.voiceScope).toBe('windows');
    expect((readyDefault.voiceSettings as { voice: string }).voice).toBe('cedar');

    // Query-only PATCH /settings/voice?scope=windows with NO body.scope.
    const patchBody = {
      expectedRevision: initial.revision,
      voice: 'echo',
      speed: 1.15,
      turnDetectionEagerness: 'low',
      noiseReduction: 'far_field',
      interruptResponse: false,
      startupGreetingEnabled: true,
    };
    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/settings/voice?scope=windows',
      headers: { authorization: `Bearer ${winToken}` },
      payload: patchBody,
    });
    expect(patchRes.statusCode).toBe(200);
    const receipt = patchRes.json() as Record<string, unknown>;
    expectWindowsVoiceSettingsContract(receipt, 'windows');
    expect(receipt.voice).toBe('echo');
    expect(receipt.speed).toBe(1.15);
    expect(receipt.turnDetectionEagerness).toBe('low');
    expect(receipt.noiseReduction).toBe('far_field');
    expect(receipt.interruptResponse).toBe(false);
    expect(receipt.startupGreetingEnabled).toBe(true);
    expect(receipt.revision).not.toBe(initial.revision);

    // 409 conflict carries the exact flat Windows current payload.
    const conflictRes = await app.inject({
      method: 'PATCH',
      url: '/settings/voice?scope=windows',
      headers: { authorization: `Bearer ${winToken}` },
      payload: { expectedRevision: initial.revision, voice: 'ash' },
    });
    expect(conflictRes.statusCode).toBe(409);
    const conflict = conflictRes.json() as { error: string; message: string; current: Record<string, unknown> };
    expect(conflict.error).toBe('voice_settings_changed');
    expectWindowsVoiceSettingsContract(conflict.current, 'windows');
    expect(conflict.current.revision).toBe(receipt.revision);
    expect(conflict.current.voice).toBe('echo');

    // Fresh readback matches saved receipt.
    const freshGet = await app.inject({
      method: 'GET',
      url: '/settings/voice?scope=windows',
      headers: {
        authorization: `Bearer ${winToken}`,
        'cache-control': 'no-cache',
      },
    });
    expect(freshGet.statusCode).toBe(200);
    expectWindowsVoiceSettingsContract(freshGet.json(), 'windows');
    expect(freshGet.json()).toEqual(receipt);

    // The next bare /voice session on either device receives the saved preferences; noise reduction stays on Windows.
    const readyUpdatedWin = await openBareVoiceSocket(winToken);
    expect(readyUpdatedWin.voiceScope).toBe('windows');
    expect(readyUpdatedWin.voiceSettings).toMatchObject({
      voice: 'echo',
      speed: 1.15,
      turnDetectionEagerness: 'low',
      noiseReduction: 'far_field',
      interruptResponse: false,
      startupGreetingEnabled: true,
    });
    const latestWinUpdate = upstreamUpdates.at(-1) as {
      session: {
        audio: {
          input: { noise_reduction: { type: string }; turn_detection: { eagerness: string; interrupt_response: boolean } };
          output: { voice: string; speed: number };
        };
      };
    };
    expect(latestWinUpdate.session.audio.output).toMatchObject({ voice: 'echo', speed: 1.15 });
    expect(latestWinUpdate.session.audio.input.noise_reduction).toEqual({ type: 'far_field' });
    expect(latestWinUpdate.session.audio.input.turn_detection).toMatchObject({
      eagerness: 'low',
      interrupt_response: false,
    });

    const readyIos = await openBareVoiceSocket(iosToken);
    expect(readyIos.voiceScope).toBe('iphone');
    expect(readyIos.voiceSettings).toMatchObject({
      voice: 'echo', speed: 1.15, turnDetectionEagerness: 'low', interruptResponse: false, noiseReduction: 'near_field',
    });

    // Installed Windows 910118cc8 sends x-jarvis-voice-scope: windows with User-Agent: node on bare /voice connect AND reconnect,
    // even when the owner session has a neutral deviceLabel with no Windows hint.
    const genericSessionRes = await app.inject({
      method: 'POST',
      url: '/auth/session',
      headers: { authorization: 'Bearer owner.entra.token' },
      payload: { deviceLabel: 'Owner' },
    });
    expect(genericSessionRes.statusCode).toBe(201);
    const genericToken = (genericSessionRes.json() as { token: string }).token;

    const firstHeaderConnect = await openBareVoiceSocket(genericToken, { 'x-jarvis-voice-scope': 'windows' });
    expect(firstHeaderConnect.voiceScope).toBe('windows');
    expect(firstHeaderConnect.voiceSettings).toMatchObject({ voice: 'echo', speed: 1.15 });

    // Update Windows scope again and verify a reconnect carrying x-jarvis-voice-scope: windows picks up the new override.
    const secondPatch = await app.inject({
      method: 'PATCH',
      url: '/settings/voice?scope=windows',
      headers: { authorization: `Bearer ${genericToken}` },
      payload: { expectedRevision: receipt.revision, voice: 'cedar', speed: 1.05 },
    });
    expect(secondPatch.statusCode).toBe(200);
    expectWindowsVoiceSettingsContract(secondPatch.json(), 'windows');

    const reconnectHeaderConnect = await openBareVoiceSocket(genericToken, { 'x-jarvis-voice-scope': 'windows' });
    expect(reconnectHeaderConnect.voiceScope).toBe('windows');
    expect(reconnectHeaderConnect.voiceSettings).toMatchObject({ voice: 'cedar', speed: 1.05 });
  });
});
