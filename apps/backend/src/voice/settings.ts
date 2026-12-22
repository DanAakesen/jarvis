import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  isVoiceEnglishStyle,
  isVoiceLiveReasoningEffort,
  isVoiceLiveVerbosity,
  isVoiceLiveVoice,
  isVoiceModel,
  isVoiceNoiseReduction,
  isVoiceSettingsPatch,
  isVoiceSettingsPatchV2,
  isVoiceSettingsPatchV3,
  isVoiceSettingsPatchV4,
  isVoiceSettingsScope,
  isVoiceSupportedVoice,
  isVoiceTurnDetectionEagerness,
  normalizeVoiceSpeed,
  voiceDefaultModel,
  voiceDefaultSpeed,
  voiceDefaultWindowsEnglishStyle,
  voiceEnglishStyleOptions,
  voiceInterruptResponseSupported,
  voiceLiveDefaultVoice,
  voiceLiveVoiceOptions,
  voiceModelOptions,
  voiceNoiseReductionOptions,
  voiceSpeedOptions,
  voiceSupportedVoices,
  voiceTurnDetectionEagernessOptions,
  type VoiceEnglishStyle,
  type VoiceLivePreferences,
  type VoiceLiveReasoningEffort,
  type VoiceLiveVerbosity,
  type VoiceModel,
  type VoiceNoiseReduction,
  type VoiceSettingUnavailableResponse,
  type VoiceSettingsPatchV4,
  type VoiceSettingsResponse,
  type VoiceSettingsResponseV2,
  type VoiceSettingsResponseV3,
  type VoiceSettingsResponseV4,
  type VoiceSettingsScope,
  type VoiceSupportedVoice,
  type VoiceTurnDetectionEagerness,
  type VoiceUnsharedSetting,
} from '@jarvis/contracts';
import type { SettingsStore } from '../core/settings.js';
import {
  VOICE_OUTPUT_VOICE,
  type RealtimeVoiceSettings,
} from './realtime-protocol.js';

export const VOICE_SETTINGS_STORAGE_KEY = 'voice.settings.v1';
export const DEFAULT_VOICE: VoiceSupportedVoice = VOICE_OUTPUT_VOICE as VoiceSupportedVoice;
export const DEFAULT_VOICE_SPEED = voiceDefaultSpeed;
export const DEFAULT_VOICE_EAGERNESS: VoiceTurnDetectionEagerness = 'auto';
export const DEFAULT_VOICE_NOISE_REDUCTION: VoiceNoiseReduction = 'near_field';
export const DEFAULT_VOICE_INTERRUPT_RESPONSE = true;

/** Preferences Windows and iPhone share. Microphone noise reduction and the Windows delivery style stay per device. */
const SHARED_KEYS = [
  'voice', 'speed', 'turnDetectionEagerness', 'startupGreetingEnabled', 'interruptResponse',
] as const satisfies readonly VoiceUnsharedSetting[];
const SHARED_LIVE_KEYS = [
  'voice', 'startupGreetingEnabled', 'reasoningEffort', 'verbosity',
] as const satisfies readonly (keyof VoiceLivePreferences)[];

export interface VoiceScopeOverrides {
  voice?: VoiceSupportedVoice;
  speed?: number;
  turnDetectionEagerness?: VoiceTurnDetectionEagerness;
  startupGreetingEnabled?: boolean;
  noiseReduction?: VoiceNoiseReduction;
  interruptResponse?: boolean;
  /** Stored only in the `windows` scope; never inherited from shared. */
  englishStyle?: VoiceEnglishStyle;
  /** An earlier per-device choice (`windows`, `iphone`), read only until `StoredVoiceSettings.voiceModel` replaces it. */
  voiceModel?: VoiceModel;
  /** GPT-Live preferences, independent of the Realtime fields above. */
  live?: VoiceLiveOverrides;
}

export interface VoiceLiveOverrides {
  voice?: string;
  startupGreetingEnabled?: boolean;
  reasoningEffort?: VoiceLiveReasoningEffort;
  verbosity?: VoiceLiveVerbosity;
}

export interface StoredVoiceSettings {
  /** Read by both devices. A `windows` or `iphone` value still wins until that setting is next changed. */
  shared: VoiceScopeOverrides;
  windows: VoiceScopeOverrides;
  iphone: VoiceScopeOverrides;
  /** The one Voice model Windows and iPhone both use, set by the first explicit choice from either. */
  voiceModel?: VoiceModel;
  updatedAt: string | null;
}

export interface EffectiveVoiceSettings {
  readonly voice: VoiceSupportedVoice;
  readonly speed: number;
  readonly turnDetectionEagerness: VoiceTurnDetectionEagerness;
  readonly startupGreetingEnabled: boolean;
  readonly noiseReduction: VoiceNoiseReduction;
  readonly interruptResponse: boolean;
  readonly englishStyle: VoiceEnglishStyle;
}

export interface ResolvedVoiceSettings {
  readonly scope: VoiceSettingsScope;
  readonly revision: string;
  readonly effective: EffectiveVoiceSettings;
  /** The device's model choice read by v3 and v4; `/voice` sessions never consult it. Always `realtime` for shared. */
  readonly voiceModel: VoiceModel;
  /** False only while Windows and iPhone still hold different earlier choices. */
  readonly voiceModelShared: boolean;
  /** The scope's effective GPT-Live preferences. */
  readonly live: VoiceLivePreferences;
  /** Shared Realtime preferences Windows and iPhone still see differently. */
  readonly unsharedSettings: readonly VoiceUnsharedSetting[];
  readonly deviceLive: Readonly<Record<'windows' | 'iphone', VoiceLivePreferences>>;
  /** Strict six-field Voice v1 response. */
  readonly response: VoiceSettingsResponse;
}

function emptyStored(): StoredVoiceSettings {
  return { shared: {}, windows: {}, iphone: {}, updatedAt: null };
}

/** Keeps only recognised Live values, in a fixed key order; `undefined` when nothing is overridden. */
function sanitizeLive(value: unknown): VoiceLiveOverrides | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const out: VoiceLiveOverrides = {
    ...(isVoiceLiveVoice(obj.voice) ? { voice: obj.voice } : {}),
    ...(typeof obj.startupGreetingEnabled === 'boolean'
      ? { startupGreetingEnabled: obj.startupGreetingEnabled }
      : {}),
    ...(isVoiceLiveReasoningEffort(obj.reasoningEffort) ? { reasoningEffort: obj.reasoningEffort } : {}),
    ...(isVoiceLiveVerbosity(obj.verbosity) ? { verbosity: obj.verbosity } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeOverrides(value: unknown, scope: VoiceSettingsScope): VoiceScopeOverrides {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const obj = value as Record<string, unknown>;
  const out: VoiceScopeOverrides = {};
  if (isVoiceSupportedVoice(obj.voice)) out.voice = obj.voice;
  const speed = normalizeVoiceSpeed(obj.speed);
  if (speed !== null) out.speed = speed;
  if (isVoiceTurnDetectionEagerness(obj.turnDetectionEagerness)) {
    out.turnDetectionEagerness = obj.turnDetectionEagerness;
  }
  if (typeof obj.startupGreetingEnabled === 'boolean') {
    out.startupGreetingEnabled = obj.startupGreetingEnabled;
  }
  if (isVoiceNoiseReduction(obj.noiseReduction)) out.noiseReduction = obj.noiseReduction;
  if (typeof obj.interruptResponse === 'boolean') out.interruptResponse = obj.interruptResponse;
  if (scope === 'windows' && isVoiceEnglishStyle(obj.englishStyle)) out.englishStyle = obj.englishStyle;
  if (scope !== 'shared' && isVoiceModel(obj.voiceModel)) out.voiceModel = obj.voiceModel;
  const live = sanitizeLive(obj.live);
  if (live) out.live = live;
  return out;
}

export function parseStoredVoiceSettings(raw: string | undefined): StoredVoiceSettings {
  if (!raw?.trim()) return emptyStored();
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return emptyStored();
    const updatedAt = typeof parsed.updatedAt === 'string' && Number.isFinite(Date.parse(parsed.updatedAt))
      ? parsed.updatedAt
      : null;
    return {
      shared: sanitizeOverrides(parsed.shared, 'shared'),
      windows: sanitizeOverrides(parsed.windows, 'windows'),
      iphone: sanitizeOverrides(parsed.iphone, 'iphone'),
      ...(isVoiceModel(parsed.voiceModel) ? { voiceModel: parsed.voiceModel } : {}),
      updatedAt,
    };
  } catch {
    return emptyStored();
  }
}

function canonicalOverrides(overrides: VoiceScopeOverrides): Record<string, unknown> {
  return {
    ...(overrides.voice !== undefined ? { voice: overrides.voice } : {}),
    ...(overrides.speed !== undefined ? { speed: overrides.speed } : {}),
    ...(overrides.turnDetectionEagerness !== undefined
      ? { turnDetectionEagerness: overrides.turnDetectionEagerness }
      : {}),
    ...(overrides.startupGreetingEnabled !== undefined
      ? { startupGreetingEnabled: overrides.startupGreetingEnabled }
      : {}),
    ...(overrides.noiseReduction !== undefined ? { noiseReduction: overrides.noiseReduction } : {}),
    ...(overrides.interruptResponse !== undefined ? { interruptResponse: overrides.interruptResponse } : {}),
    ...(overrides.englishStyle !== undefined ? { englishStyle: overrides.englishStyle } : {}),
    ...(overrides.voiceModel !== undefined ? { voiceModel: overrides.voiceModel } : {}),
    ...(overrides.live !== undefined ? { live: overrides.live } : {}),
  };
}

export function voiceSettingsRevision(
  stored: StoredVoiceSettings,
  runtimeStartupGreetingDefault: boolean,
): string {
  return createHash('sha256')
    .update(JSON.stringify({
      shared: canonicalOverrides(stored.shared),
      windows: canonicalOverrides(stored.windows),
      iphone: canonicalOverrides(stored.iphone),
      ...(stored.voiceModel !== undefined ? { voiceModel: stored.voiceModel } : {}),
      runtimeStartupGreetingDefault,
    }))
    .digest('hex');
}

function resolveField<K extends keyof VoiceScopeOverrides, V>(
  scope: VoiceSettingsScope,
  stored: StoredVoiceSettings,
  key: K,
  defaultValue: V,
): V {
  const scopeValue = scope === 'shared' ? undefined : stored[scope][key];
  if (scopeValue !== undefined) return scopeValue as V;
  const sharedValue = stored.shared[key];
  return sharedValue !== undefined ? (sharedValue as V) : defaultValue;
}

export function liveOverridesFor(stored: StoredVoiceSettings, scope: VoiceSettingsScope): VoiceLiveOverrides {
  return { ...stored.shared.live, ...(scope === 'shared' ? {} : stored[scope].live) };
}

function resolveShared(
  stored: StoredVoiceSettings,
  scope: VoiceSettingsScope,
  runtimeStartupGreetingDefault: boolean,
) {
  return {
    voice: resolveField(scope, stored, 'voice', DEFAULT_VOICE),
    speed: resolveField(scope, stored, 'speed', DEFAULT_VOICE_SPEED),
    turnDetectionEagerness: resolveField(scope, stored, 'turnDetectionEagerness', DEFAULT_VOICE_EAGERNESS),
    startupGreetingEnabled: resolveField(scope, stored, 'startupGreetingEnabled', runtimeStartupGreetingDefault),
    interruptResponse: resolveField(scope, stored, 'interruptResponse', DEFAULT_VOICE_INTERRUPT_RESPONSE),
  };
}

/** The Live profile never inherits from the Realtime fields. */
function resolveLive(stored: StoredVoiceSettings, scope: VoiceSettingsScope): VoiceLivePreferences {
  const overrides = liveOverridesFor(stored, scope);
  return {
    voice: overrides.voice ?? voiceLiveDefaultVoice,
    startupGreetingEnabled: overrides.startupGreetingEnabled ?? false,
    reasoningEffort: overrides.reasoningEffort ?? null,
    verbosity: overrides.verbosity ?? null,
  };
}

export function resolveVoiceSettings(
  stored: StoredVoiceSettings,
  scope: VoiceSettingsScope,
  runtimeStartupGreetingDefault: boolean,
): ResolvedVoiceSettings {
  // A device's own earlier choice wins over the shared one; unset devices share one default. Reads never write.
  const { voice, speed, turnDetectionEagerness, startupGreetingEnabled, interruptResponse } =
    resolveShared(stored, scope, runtimeStartupGreetingDefault);
  const windowsShared = resolveShared(stored, 'windows', runtimeStartupGreetingDefault);
  const iphoneShared = resolveShared(stored, 'iphone', runtimeStartupGreetingDefault);
  const unsharedSettings = SHARED_KEYS.filter((key) => windowsShared[key] !== iphoneShared[key]);
  const noiseReduction = resolveField(scope, stored, 'noiseReduction', DEFAULT_VOICE_NOISE_REDUCTION);
  const revision = voiceSettingsRevision(stored, runtimeStartupGreetingDefault);
  // The delivery style is a Windows-only preference; shared and iPhone sessions never carry it.
  const englishStyle: VoiceEnglishStyle = scope === 'windows'
    ? stored.windows.englishStyle ?? voiceDefaultWindowsEnglishStyle
    : 'natural';
  // One choice for Windows and iPhone; until the first one, each keeps what it chose on its own.
  const deviceModel = (device: 'windows' | 'iphone'): VoiceModel =>
    stored.voiceModel ?? stored[device].voiceModel ?? voiceDefaultModel;
  const voiceModel: VoiceModel = scope === 'shared' ? voiceDefaultModel : deviceModel(scope);
  const voiceModelShared = deviceModel('windows') === deviceModel('iphone');
  const live = resolveLive(stored, scope);
  const deviceLive = { windows: resolveLive(stored, 'windows'), iphone: resolveLive(stored, 'iphone') };
  const effective: EffectiveVoiceSettings = {
    voice,
    speed,
    turnDetectionEagerness,
    startupGreetingEnabled,
    noiseReduction,
    interruptResponse,
    englishStyle,
  };
  const response: VoiceSettingsResponse = {
    revision,
    scope,
    voice,
    turnDetectionEagerness,
    startupGreetingEnabled,
    noiseReduction,
    interruptResponse,
    speed,
    options: {
      voices: [...voiceSupportedVoices],
      turnDetectionEagerness: [...voiceTurnDetectionEagernessOptions],
      noiseReduction: [...voiceNoiseReductionOptions],
      speed: {
        min: voiceSpeedOptions.min,
        max: voiceSpeedOptions.max,
        step: voiceSpeedOptions.step,
      },
      interruptResponse: voiceInterruptResponseSupported,
    },
    appliesTo: 'next_session',
  };
  return { scope, revision, effective, voiceModel, voiceModelShared, live, unsharedSettings, deviceLive, response };
}

export function toVoiceSettingsResponseV2(resolved: ResolvedVoiceSettings): VoiceSettingsResponseV2 {
  return {
    ...resolved.response,
    englishStyle: resolved.effective.englishStyle,
    options: { ...resolved.response.options, englishStyle: [...voiceEnglishStyleOptions] },
  };
}

/**
 * The v3 body for a device scope. `liveAvailable` is the mounted Live entry's state at request time; a stored `live`
 * choice is still reported as `live` while unavailable, so the client can say so instead of silently using Realtime.
 */
export function toVoiceSettingsResponseV3(
  resolved: ResolvedVoiceSettings,
  liveAvailable: boolean,
): VoiceSettingsResponseV3 {
  if (resolved.scope === 'shared') throw new Error('Voice settings v3 has no shared scope');
  const withEnglishStyle = resolved.scope === 'windows';
  return {
    ...resolved.response,
    scope: resolved.scope,
    voiceModel: resolved.voiceModel,
    voiceModelShared: resolved.voiceModelShared,
    ...(resolved.unsharedSettings.length > 0 ? { unsharedSettings: [...resolved.unsharedSettings] } : {}),
    ...(withEnglishStyle ? { englishStyle: resolved.effective.englishStyle } : {}),
    options: {
      ...resolved.response.options,
      ...(withEnglishStyle ? { englishStyle: [...voiceEnglishStyleOptions] } : {}),
      voiceModels: voiceModelOptions.map(id => ({ id, available: id === 'live' ? liveAvailable : true })),
    },
  };
}

/** What the configured backend model can currently apply to a Live call. */
export interface VoiceLiveServerOptions {
  readonly reasoningEfforts: readonly VoiceLiveReasoningEffort[];
  readonly verbosities: readonly VoiceLiveVerbosity[];
}

const NO_LIVE_SERVER_OPTIONS: VoiceLiveServerOptions = { reasoningEfforts: [], verbosities: [] };

/** What the next call will use: a saved value the server cannot apply stays stored but reads as the default. */
function applicableLive(live: VoiceLivePreferences, server: VoiceLiveServerOptions): VoiceLivePreferences {
  const { reasoningEffort, verbosity } = live;
  return {
    ...live,
    reasoningEffort: reasoningEffort && server.reasoningEfforts.includes(reasoningEffort) ? reasoningEffort : null,
    verbosity: verbosity && server.verbosities.includes(verbosity) ? verbosity : null,
  };
}

export function toVoiceSettingsResponseV4(
  resolved: ResolvedVoiceSettings,
  liveAvailable: boolean,
  server: VoiceLiveServerOptions = NO_LIVE_SERVER_OPTIONS,
): VoiceSettingsResponseV4 {
  const v3 = toVoiceSettingsResponseV3(resolved, liveAvailable);
  const windows = applicableLive(resolved.deviceLive.windows, server);
  const iphone = applicableLive(resolved.deviceLive.iphone, server);
  const unsharedSettings: VoiceUnsharedSetting[] = [
    ...resolved.unsharedSettings,
    ...SHARED_LIVE_KEYS.filter((key) => windows[key] !== iphone[key]).map((key) => `live.${key}` as const),
  ];
  return {
    ...v3,
    ...(unsharedSettings.length > 0 ? { unsharedSettings } : {}),
    live: applicableLive(resolved.live, server),
    options: {
      ...v3.options,
      live: {
        voices: voiceLiveVoiceOptions.map(option => ({ ...option })),
        reasoningEfforts: [...server.reasoningEfforts],
        verbosities: [...server.verbosities],
        // Live has no verified way to speak first (see live-entry-trial.ts), so the greeting cannot be turned on.
        startupGreeting: false,
      },
    },
  };
}

export async function readEffectiveVoiceSettings(
  settingsStore: Partial<Pick<SettingsStore, 'readInternal'>> | null | undefined,
  scope: VoiceSettingsScope,
  runtimeStartupGreetingDefault: boolean,
): Promise<ResolvedVoiceSettings> {
  if (!settingsStore?.readInternal) {
    return resolveVoiceSettings(emptyStored(), scope, runtimeStartupGreetingDefault);
  }
  const raw = await settingsStore.readInternal(VOICE_SETTINGS_STORAGE_KEY).catch(() => undefined);
  return resolveVoiceSettings(
    parseStoredVoiceSettings(raw),
    scope,
    runtimeStartupGreetingDefault,
  );
}

export function toRealtimeVoiceSettings(effective: EffectiveVoiceSettings): RealtimeVoiceSettings {
  return {
    voice: effective.voice,
    speed: effective.speed,
    turnDetectionEagerness: effective.turnDetectionEagerness,
    noiseReduction: effective.noiseReduction,
    interruptResponse: effective.interruptResponse,
    englishStyle: effective.englishStyle,
  };
}

/**
 * Resolves the voice settings scope for WebSocket (`/voice`) sessions.
 * Priority: explicit query `scope` > `x-jarvis-voice-scope` header > `x-jarvis-windows-client` header
 * > authenticated owner session `deviceLabel` (e.g. `"Jarvis Windows"`, `"iPhone"`) > `User-Agent` > `'shared'`.
 *
 * HTTP `/settings/voice` (and `/api/settings/voice`) does NOT auto-sniff device headers or session labels:
 * omitting `scope` on HTTP always resolves `'shared'`.
 */
export function resolveVoiceScopeFromRequest(options: {
  readonly explicitScope?: VoiceSettingsScope | undefined;
  readonly headerScope?: string | undefined;
  readonly windowsClient?: boolean | undefined;
  readonly deviceLabel?: string | null | undefined;
  readonly userAgent?: string | undefined;
}): VoiceSettingsScope {
  if (options.explicitScope) return options.explicitScope;
  const header = options.headerScope?.trim().toLowerCase();
  if (header && isVoiceSettingsScope(header)) return header;
  if (options.windowsClient) return 'windows';
  const label = options.deviceLabel?.trim() ?? '';
  if (/\b(windows|win32|desktop)\b/iu.test(label)) return 'windows';
  if (/\b(iphone|ipad|ios|watch|phone)\b/iu.test(label)) return 'iphone';
  const ua = options.userAgent ?? '';
  if (/\b(electron|jarvis-windows|windows nt)\b/iu.test(ua)) return 'windows';
  if (/\b(iphone|ios|cfnetwork|darwin|jarvis-ios)\b/iu.test(ua)) return 'iphone';
  return 'shared';
}

function resolveHttpVoiceScope(explicitScope?: VoiceSettingsScope): VoiceSettingsScope {
  return explicitScope ?? 'shared';
}

/** An explicit model choice applies to both devices and replaces their earlier ones; `null` returns both to the default. */
function selectVoiceModel(stored: StoredVoiceSettings, model: VoiceModel | null): StoredVoiceSettings {
  const next: StoredVoiceSettings = { ...stored, windows: { ...stored.windows }, iphone: { ...stored.iphone } };
  delete next.windows.voiceModel;
  delete next.iphone.voiceModel;
  if (model) next.voiceModel = model;
  else delete next.voiceModel;
  return next;
}

function applyScopePatch(current: VoiceScopeOverrides, patch: VoiceSettingsPatchV4): VoiceScopeOverrides {
  const next: VoiceScopeOverrides = { ...current };
  if (patch.live !== undefined) {
    // A `null` value is dropped by sanitizing, which resets that key to its default.
    const live = sanitizeLive({ ...current.live, ...patch.live });
    if (live) next.live = live;
    else delete next.live;
  }
  if (Object.hasOwn(patch, 'englishStyle')) {
    if (patch.englishStyle === null) delete next.englishStyle;
    else if (patch.englishStyle !== undefined) next.englishStyle = patch.englishStyle;
  }
  if (Object.hasOwn(patch, 'voice')) {
    if (patch.voice === null) delete next.voice;
    else if (patch.voice !== undefined) next.voice = patch.voice;
  }
  if (Object.hasOwn(patch, 'speed')) {
    if (patch.speed === null) {
      delete next.speed;
    } else if (patch.speed !== undefined) {
      const normalized = normalizeVoiceSpeed(patch.speed);
      if (normalized !== null) next.speed = normalized;
    }
  }
  if (Object.hasOwn(patch, 'turnDetectionEagerness')) {
    if (patch.turnDetectionEagerness === null) delete next.turnDetectionEagerness;
    else if (patch.turnDetectionEagerness !== undefined) next.turnDetectionEagerness = patch.turnDetectionEagerness;
  }
  if (Object.hasOwn(patch, 'startupGreetingEnabled')) {
    if (patch.startupGreetingEnabled === null) delete next.startupGreetingEnabled;
    else if (patch.startupGreetingEnabled !== undefined) next.startupGreetingEnabled = patch.startupGreetingEnabled;
  }
  if (Object.hasOwn(patch, 'noiseReduction')) {
    if (patch.noiseReduction === null) delete next.noiseReduction;
    else if (patch.noiseReduction !== undefined) next.noiseReduction = patch.noiseReduction;
  }
  if (Object.hasOwn(patch, 'interruptResponse')) {
    if (patch.interruptResponse === null) delete next.interruptResponse;
    else if (patch.interruptResponse !== undefined) next.interruptResponse = patch.interruptResponse;
  }
  return next;
}

function withoutPatched(current: VoiceScopeOverrides, patch: VoiceSettingsPatchV4): VoiceScopeOverrides {
  const next: VoiceScopeOverrides = { ...current };
  for (const key of SHARED_KEYS) if (Object.hasOwn(patch, key)) delete next[key];
  if (patch.live !== undefined && next.live !== undefined) {
    const patched = Object.keys(patch.live);
    const live = sanitizeLive(Object.fromEntries(Object.entries(next.live).filter(([key]) => !patched.includes(key))));
    if (live) next.live = live;
    else delete next.live;
  }
  return next;
}

/**
 * A device's change to a shared preference moves it to the shared profile and drops both devices' own values, so there
 * is one value to read; `null` removes it everywhere. Settings the patch does not name stay exactly where they were.
 */
function applyDevicePatch(
  stored: StoredVoiceSettings,
  device: 'windows' | 'iphone',
  patch: VoiceSettingsPatchV4,
): StoredVoiceSettings {
  const { noiseReduction, englishStyle, ...sharedPatch } = patch;
  const next: StoredVoiceSettings = {
    ...stored,
    shared: applyScopePatch(stored.shared, sharedPatch),
    windows: withoutPatched(stored.windows, patch),
    iphone: withoutPatched(stored.iphone, patch),
  };
  next[device] = applyScopePatch(next[device], {
    expectedRevision: patch.expectedRevision,
    ...(noiseReduction !== undefined ? { noiseReduction } : {}),
    ...(englishStyle !== undefined ? { englishStyle } : {}),
  });
  return next;
}

function isOwner(request: FastifyRequest, app: FastifyInstance): boolean {
  const caller = request.principal?.objectId;
  return typeof caller === 'string' && caller.toLowerCase() === app.ownerObjectId.toLowerCase();
}

function sendOwnerRejection(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!request.principal?.objectId) {
    void reply.code(401).send({ error: 'Unauthorized' });
    return true;
  }
  if (!isOwner(request, request.server)) {
    void reply.code(403).send({ error: 'Forbidden' });
    return true;
  }
  return false;
}

export interface RegisterVoiceSettingsOptions {
  readonly runtimeStartupGreetingDefault?: boolean;
  readonly now?: () => Date;
}

type VoiceSettingsVersion = 1 | 2 | 3 | 4;

/**
 * Absent or `1` is the strict v1 contract; `2` is the opt-in Windows-only contract with `englishStyle`; `3` is the opt-in
 * device-scoped contract (`windows` or `iphone`) that adds the shared `voiceModel` and `options.voiceModels`; `4` adds
 * the device's GPT-Live preferences as `live` and `options.live`.
 */
function parseVoiceSettingsVersion(query: Record<string, unknown>): VoiceSettingsVersion | null {
  const raw = query.version;
  if (raw === undefined || raw === '1') return 1;
  if (raw === '2') return 2;
  if (raw === '3') return 3;
  return raw === '4' ? 4 : null;
}

const VOICE_VERSION_ERROR = 'version must be 1, 2, 3 or 4; version 2 requires scope=windows and versions 3 and 4 require scope=windows or iphone';

function versionScopeMismatch(version: VoiceSettingsVersion, scope: VoiceSettingsScope): boolean {
  if (version === 2) return scope !== 'windows';
  return version >= 3 && scope === 'shared';
}

function unavailableLiveSetting(
  patch: VoiceSettingsPatchV4,
  server: VoiceLiveServerOptions = NO_LIVE_SERVER_OPTIONS,
): VoiceSettingUnavailableResponse['setting'] | null {
  const effort = patch.live?.reasoningEffort;
  if (effort && !server.reasoningEfforts.includes(effort)) return 'live.reasoningEffort';
  const verbosity = patch.live?.verbosity;
  if (verbosity && !server.verbosities.includes(verbosity)) return 'live.verbosity';
  if (patch.live?.startupGreetingEnabled === true) return 'live.startupGreetingEnabled';
  return null;
}

export function registerVoiceSettingsRoutes(
  app: FastifyInstance,
  options: RegisterVoiceSettingsOptions = {},
): void {
  const runtimeStartupGreetingDefault = options.runtimeStartupGreetingDefault ?? false;
  const now = options.now ?? (() => new Date());
  // Read per request: the Live trial module mounts after the settings routes and flips this shared holder.
  const liveAvailable = () => app.liveVoiceAvailability?.enabled === true;
  const liveServerOptions = async (version: VoiceSettingsVersion) =>
    version === 4 && liveAvailable() ? app.liveVoiceAvailability?.options?.() : undefined;
  const present = (
    version: VoiceSettingsVersion,
    resolved: ResolvedVoiceSettings,
    server: VoiceLiveServerOptions | undefined,
  ): VoiceSettingsResponse => {
    if (version === 4) return toVoiceSettingsResponseV4(resolved, liveAvailable(), server);
    if (version === 3) return toVoiceSettingsResponseV3(resolved, liveAvailable());
    return version === 2 ? toVoiceSettingsResponseV2(resolved) : resolved.response;
  };

  const handleGet = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (sendOwnerRejection(request, reply)) return;
    const query = (request.query ?? {}) as Record<string, unknown>;
    const rawScope = query.scope;
    if (rawScope !== undefined && !isVoiceSettingsScope(rawScope)) {
      return reply.code(400).send({ error: 'scope must be shared, windows, or iphone' });
    }
    const version = parseVoiceSettingsVersion(query);
    const scope = resolveHttpVoiceScope(rawScope);
    if (version === null || versionScopeMismatch(version, scope)) {
      return reply.code(400).send({ error: VOICE_VERSION_ERROR });
    }
    const store = app.settingsStore;
    if (!store?.readInternal) {
      return reply.code(503).send({ error: 'Voice settings store is unavailable' });
    }
    try {
      const raw = await store.readInternal(VOICE_SETTINGS_STORAGE_KEY);
      const resolved = resolveVoiceSettings(
        parseStoredVoiceSettings(raw),
        scope,
        runtimeStartupGreetingDefault,
      );
      return present(version, resolved, await liveServerOptions(version));
    } catch {
      request.log.warn('voice_settings.read_failed');
      return reply.code(503).send({ error: 'Voice settings store is unavailable' });
    }
  };

  const handlePatch = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (sendOwnerRejection(request, reply)) return;
    const store = app.settingsStore;
    if (!store?.readInternal || !store?.compareAndWriteInternal) {
      return reply.code(503).send({ error: 'Voice settings store is unavailable' });
    }
    const query = (request.query ?? {}) as Record<string, unknown>;
    const rawQueryScope = query.scope;
    if (rawQueryScope !== undefined && !isVoiceSettingsScope(rawQueryScope)) {
      return reply.code(400).send({ error: 'scope must be shared, windows, or iphone' });
    }
    const version = parseVoiceSettingsVersion(query);
    if (version === null) return reply.code(400).send({ error: VOICE_VERSION_ERROR });
    const body = request.body as VoiceSettingsPatchV4;
    const validPatch = version === 4
      ? isVoiceSettingsPatchV4(body)
      : version === 3
        ? isVoiceSettingsPatchV3(body)
        : version === 2 ? isVoiceSettingsPatchV2(body) : isVoiceSettingsPatch(body);
    if (!validPatch) {
      return reply.code(400).send({
        error: version === 4
          ? 'Invalid voice settings patch. Provide expectedRevision and at least one supported editable field (voice, turnDetectionEagerness, startupGreetingEnabled, noiseReduction, interruptResponse, speed, englishStyle, voiceModel, live).'
          : version === 3
            ? 'Invalid voice settings patch. Provide expectedRevision and at least one supported editable field (voice, turnDetectionEagerness, startupGreetingEnabled, noiseReduction, interruptResponse, speed, englishStyle, voiceModel).'
            : version === 2
              ? 'Invalid voice settings patch. Provide expectedRevision and at least one supported editable field (voice, turnDetectionEagerness, startupGreetingEnabled, noiseReduction, interruptResponse, speed, englishStyle).'
              : 'Invalid voice settings patch. Provide expectedRevision and at least one supported editable field (voice, turnDetectionEagerness, startupGreetingEnabled, noiseReduction, interruptResponse, speed).',
      });
    }
    if (rawQueryScope !== undefined && body.scope !== undefined && rawQueryScope !== body.scope) {
      return reply.code(400).send({ error: 'Query scope and body scope must match' });
    }
    const scope = resolveHttpVoiceScope(body.scope ?? rawQueryScope);
    if (versionScopeMismatch(version, scope)) {
      return reply.code(400).send({ error: VOICE_VERSION_ERROR });
    }
    // The v3 shape cannot see the scope, so the Windows-only delivery style is refused for iPhone here.
    if (version >= 3 && scope !== 'windows' && Object.hasOwn(body, 'englishStyle')) {
      return reply.code(400).send({ error: 'englishStyle is only available in the windows scope' });
    }
    const expectedRevision = body.expectedRevision;

    let outcome:
      | { readonly status: 200; readonly response: VoiceSettingsResponse }
      | { readonly status: 409; readonly current: VoiceSettingsResponse }
      | { readonly status: 422; readonly current: VoiceSettingsResponse; readonly setting?: VoiceSettingUnavailableResponse['setting'] }
      | { readonly status: 503 };

    try {
      const server = await liveServerOptions(version);
      const currentRaw = await store.readInternal(VOICE_SETTINGS_STORAGE_KEY);
      const currentStored = parseStoredVoiceSettings(currentRaw);
      const currentResolved = resolveVoiceSettings(currentStored, scope, runtimeStartupGreetingDefault);
      const unavailableSetting = version === 4 ? unavailableLiveSetting(body, server) : null;
      if (currentResolved.revision !== expectedRevision) {
        outcome = { status: 409, current: present(version, currentResolved, server) };
      } else if (version >= 3 && body.voiceModel === 'live' && !liveAvailable()) {
        // Nothing is saved and nothing falls back to Realtime: the client must say Live is unavailable.
        outcome = { status: 422, current: present(version, currentResolved, server) };
      } else if (unavailableSetting) {
        outcome = { status: 422, current: present(version, currentResolved, server), setting: unavailableSetting };
      } else {
        const scoped: StoredVoiceSettings = {
          ...(scope === 'shared'
            ? { ...currentStored, shared: applyScopePatch(currentStored.shared, body) }
            : applyDevicePatch(currentStored, scope, body)),
          updatedAt: now().toISOString(),
        };
        const nextStored = body.voiceModel === undefined ? scoped : selectVoiceModel(scoped, body.voiceModel);
        // Store-level compare-and-set keeps two backend instances from both accepting one revision.
        const written = await store.compareAndWriteInternal(VOICE_SETTINGS_STORAGE_KEY, currentRaw, JSON.stringify(nextStored));
        outcome = written.ok
          ? { status: 200, response: present(version, resolveVoiceSettings(nextStored, scope, runtimeStartupGreetingDefault), server) }
          : {
            status: 409,
            current: present(version, resolveVoiceSettings(parseStoredVoiceSettings(written.current), scope, runtimeStartupGreetingDefault), server),
          };
      }
    } catch {
      request.log.warn('voice_settings.write_failed');
      outcome = { status: 503 };
    }

    if (outcome.status === 503) {
      return reply.code(503).send({ error: 'Voice settings store is unavailable' });
    }
    if (outcome.status === 422 && outcome.setting) {
      return reply.code(422).send({
        error: 'voice_setting_unavailable',
        setting: outcome.setting,
        message: 'This Live 1.2 setting is not available on this backend. Your voice settings were not changed.',
        current: outcome.current,
      });
    }
    if (outcome.status === 422) {
      return reply.code(422).send({
        error: 'voice_model_unavailable',
        model: 'live',
        message: 'Live 1.2 is not available on this backend. Your voice settings were not changed.',
        current: outcome.current,
      });
    }
    if (outcome.status === 409) {
      return reply.code(409).send({
        error: 'voice_settings_changed',
        message: 'Voice settings changed since you loaded them. Refresh and try again.',
        current: outcome.current,
      });
    }
    return outcome.response;
  };

  // Canonical backend route mounts at `/settings/voice` matching `/settings/*`;
  // `/api/settings/voice` is kept as a compatibility alias sharing the exact handler and compare-and-set write.
  for (const path of ['/settings/voice', '/api/settings/voice'] as const) {
    app.get(path, handleGet);
    app.patch(path, handlePatch);
  }
}
