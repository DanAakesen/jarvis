/**
 * Shared contract for owner Voice settings (`GET /settings/voice`, `PATCH /settings/voice`,
 * with compatibility alias `/api/settings/voice`).
 * Reflects verified Azure OpenAI GA Realtime (`gpt-realtime-2.1`) session controls.
 */

export const voiceSettingsScopes = Object.freeze(['shared', 'windows', 'iphone']);

/** Official Azure OpenAI GA Realtime (`gpt-realtime-2.1`) built-in voices. */
export const voiceSupportedVoices = Object.freeze([
  'cedar',
  'marin',
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'sage',
  'shimmer',
  'verse',
]);

export const voiceTurnDetectionEagernessOptions = Object.freeze(['auto', 'low', 'medium', 'high']);

export const voiceNoiseReductionOptions = Object.freeze(['near_field', 'far_field', 'off']);

/** Official Azure OpenAI GA Realtime `audio.output.speed` bounds (`0.25..1.5`, default `1`). */
export const voiceSpeedOptions = Object.freeze({
  min: 0.25,
  max: 1.5,
  step: 0.05,
});

export const voiceDefaultSpeed = 1;
export const voiceInterruptResponseSupported = true;
export const voiceSettingsRevisionPattern = /^[a-f0-9]{64}$/u;

const voiceSettingsScopeSet = new Set(voiceSettingsScopes);
const voiceSupportedVoiceSet = new Set(voiceSupportedVoices);
const voiceEagernessSet = new Set(voiceTurnDetectionEagernessOptions);
const voiceNoiseReductionSet = new Set(voiceNoiseReductionOptions);

/**
 * Windows-only English delivery style, available only on `?scope=windows&version=2`.
 * `natural` adds no instruction; `british_masculine` asks for natural masculine British English
 * when the conversation is in English. It never changes other languages and promises no exact accent.
 */
export const voiceEnglishStyleOptions = Object.freeze(['natural', 'british_masculine']);
export const voiceDefaultWindowsEnglishStyle = 'british_masculine';
const voiceEnglishStyleSet = new Set(voiceEnglishStyleOptions);

const voicePatchSettingKeys = Object.freeze([
  'voice',
  'turnDetectionEagerness',
  'startupGreetingEnabled',
  'noiseReduction',
  'interruptResponse',
  'speed',
]);
const voicePatchSettingKeysV2 = Object.freeze([...voicePatchSettingKeys, 'englishStyle']);
const voicePatchAllowedKeys = new Set([...voicePatchSettingKeys, 'expectedRevision', 'scope']);
const voicePatchAllowedKeysV2 = new Set([...voicePatchSettingKeysV2, 'expectedRevision', 'scope']);
const voiceResponseAllowedKeys = new Set([
  'revision',
  'scope',
  'voice',
  'turnDetectionEagerness',
  'startupGreetingEnabled',
  'noiseReduction',
  'interruptResponse',
  'speed',
  'options',
  'appliesTo',
]);
const voiceResponseAllowedKeysV2 = new Set([...voiceResponseAllowedKeys, 'englishStyle']);
const voiceOptionsAllowedKeys = new Set([
  'voices',
  'turnDetectionEagerness',
  'noiseReduction',
  'speed',
  'interruptResponse',
]);
const voiceOptionsAllowedKeysV2 = new Set([...voiceOptionsAllowedKeys, 'englishStyle']);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isVoiceEnglishStyle(value) {
  return typeof value === 'string' && voiceEnglishStyleSet.has(value);
}

export function isVoiceSettingsScope(value) {
  return typeof value === 'string' && voiceSettingsScopeSet.has(value);
}

export function isVoiceSupportedVoice(value) {
  return typeof value === 'string' && voiceSupportedVoiceSet.has(value);
}

export function isVoiceTurnDetectionEagerness(value) {
  return typeof value === 'string' && voiceEagernessSet.has(value);
}

export function isVoiceNoiseReduction(value) {
  return typeof value === 'string' && voiceNoiseReductionSet.has(value);
}

export function isVoiceSettingsRevision(value) {
  return typeof value === 'string' && voiceSettingsRevisionPattern.test(value);
}

/** Normalizes a finite speed value on the `0.05` grid within `[0.25, 1.5]`; returns `null` when invalid. */
export function normalizeVoiceSpeed(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < voiceSpeedOptions.min - 1e-6 || value > voiceSpeedOptions.max + 1e-6) return null;
  const steps = Math.round(value / voiceSpeedOptions.step);
  const normalized = Number((steps * voiceSpeedOptions.step).toFixed(2));
  if (Math.abs(normalized - value) > 1e-6) return null;
  if (normalized < voiceSpeedOptions.min || normalized > voiceSpeedOptions.max) return null;
  return normalized;
}

export function isVoiceSpeed(value) {
  return normalizeVoiceSpeed(value) !== null;
}

export function isVoiceSettingsPatch(value) {
  return isVoiceSettingsPatchShape(value, false);
}

/** Opt-in v2 patch (`?scope=windows&version=2`): the v1 fields plus `englishStyle` (null resets to the default). */
export function isVoiceSettingsPatchV2(value) {
  return isVoiceSettingsPatchShape(value, true);
}

function isVoiceSettingsPatchShape(value, allowEnglishStyle) {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  const allowed = allowEnglishStyle ? voicePatchAllowedKeysV2 : voicePatchAllowedKeys;
  if (keys.some((key) => !allowed.has(key))) return false;
  if (!isVoiceSettingsRevision(value.expectedRevision)) return false;
  if (Object.hasOwn(value, 'scope') && !isVoiceSettingsScope(value.scope)) return false;
  const settingKeys = allowEnglishStyle ? voicePatchSettingKeysV2 : voicePatchSettingKeys;
  const hasSettingChange = settingKeys.some((key) => Object.hasOwn(value, key));
  if (!hasSettingChange) return false;
  if (
    Object.hasOwn(value, 'englishStyle')
    && value.englishStyle !== null
    && !isVoiceEnglishStyle(value.englishStyle)
  ) return false;
  if (Object.hasOwn(value, 'voice') && value.voice !== null && !isVoiceSupportedVoice(value.voice)) return false;
  if (
    Object.hasOwn(value, 'turnDetectionEagerness')
    && value.turnDetectionEagerness !== null
    && !isVoiceTurnDetectionEagerness(value.turnDetectionEagerness)
  ) return false;
  if (
    Object.hasOwn(value, 'startupGreetingEnabled')
    && value.startupGreetingEnabled !== null
    && typeof value.startupGreetingEnabled !== 'boolean'
  ) return false;
  if (
    Object.hasOwn(value, 'noiseReduction')
    && value.noiseReduction !== null
    && !isVoiceNoiseReduction(value.noiseReduction)
  ) return false;
  if (
    Object.hasOwn(value, 'interruptResponse')
    && value.interruptResponse !== null
    && typeof value.interruptResponse !== 'boolean'
  ) return false;
  if (Object.hasOwn(value, 'speed') && value.speed !== null && !isVoiceSpeed(value.speed)) return false;
  return true;
}

export function isVoiceSettingsResponse(value) {
  return isVoiceSettingsResponseShape(value, false);
}

/** Opt-in v2 response (`?scope=windows&version=2`): v1 plus `englishStyle` and `options.englishStyle`. */
export function isVoiceSettingsResponseV2(value) {
  return isVoiceSettingsResponseShape(value, true);
}

function isVoiceSettingsResponseShape(value, v2) {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  const allowedKeys = v2 ? voiceResponseAllowedKeysV2 : voiceResponseAllowedKeys;
  if (keys.length !== allowedKeys.size || keys.some((key) => !allowedKeys.has(key))) {
    return false;
  }
  if (v2 && !isVoiceEnglishStyle(value.englishStyle)) return false;
  if (!isVoiceSettingsRevision(value.revision)) return false;
  if (!isVoiceSettingsScope(value.scope)) return false;
  if (!isVoiceSupportedVoice(value.voice)) return false;
  if (!isVoiceTurnDetectionEagerness(value.turnDetectionEagerness)) return false;
  if (typeof value.startupGreetingEnabled !== 'boolean') return false;
  if (!isVoiceNoiseReduction(value.noiseReduction)) return false;
  if (typeof value.interruptResponse !== 'boolean') return false;
  if (!isVoiceSpeed(value.speed)) return false;
  if (value.appliesTo !== 'next_session') return false;
  if (!isPlainObject(value.options)) return false;
  const optionKeys = Object.keys(value.options);
  const allowedOptionKeys = v2 ? voiceOptionsAllowedKeysV2 : voiceOptionsAllowedKeys;
  if (optionKeys.length !== allowedOptionKeys.size || optionKeys.some((key) => !allowedOptionKeys.has(key))) {
    return false;
  }
  const opts = value.options;
  if (v2 && (!Array.isArray(opts.englishStyle) || opts.englishStyle.length === 0
    || !opts.englishStyle.every(isVoiceEnglishStyle))) return false;
  if (!Array.isArray(opts.voices) || opts.voices.length === 0 || !opts.voices.every(isVoiceSupportedVoice)) {
    return false;
  }
  if (!Array.isArray(opts.turnDetectionEagerness) || !opts.turnDetectionEagerness.every(isVoiceTurnDetectionEagerness)) {
    return false;
  }
  if (!Array.isArray(opts.noiseReduction) || !opts.noiseReduction.every(isVoiceNoiseReduction)) {
    return false;
  }
  if (typeof opts.interruptResponse !== 'boolean') return false;
  if (opts.speed !== null) {
    if (!isPlainObject(opts.speed)) return false;
    const speedKeys = Object.keys(opts.speed);
    if (speedKeys.length !== 3 || !['min', 'max', 'step'].every((key) => typeof opts.speed[key] === 'number' && Number.isFinite(opts.speed[key]))) {
      return false;
    }
    if (opts.speed.min <= 0 || opts.speed.max < opts.speed.min || opts.speed.step <= 0) return false;
  }
  return true;
}
