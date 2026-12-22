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

/**
 * Which model starts the next Voice session, chosen per device on `?scope=windows|iphone&version=3`.
 * `realtime` is GPT-Realtime 2.1 on `/voice` and stays the default; `live` is GPT-Live 1.2 on `/voice/live`, offered only
 * while the backend reports it available. The choice is stored per scope and never inherited from `shared`.
 */
export const voiceModelOptions = Object.freeze(['realtime', 'live']);
export const voiceDefaultModel = 'realtime';
const voiceModelSet = new Set(voiceModelOptions);

/**
 * GPT-Live 1.2 (`/voice/live`) per-device preferences on `?scope=windows|iphone&version=4`, separate from the Realtime fields above and
 * applied when the next Live call starts. Azure documents only the default voice `marin`; the other names are OpenAI's published Live
 * voices, and a voice the service refuses fails the call.
 */
export const voiceLiveVoiceOptions = Object.freeze([
  ...[
    ['marin', 'Marin'], ['cedar', 'Cedar'], ['alloy', 'Alloy'], ['ash', 'Ash'], ['ballad', 'Ballad'], ['coral', 'Coral'],
    ['echo', 'Echo'], ['sage', 'Sage'], ['shimmer', 'Shimmer'], ['verse', 'Verse'],
  ].map(([id, label]) => Object.freeze({ id, label, detail: null })),
  ...[
    ['yomna', 'Yomna', 'Arabic · Egyptian · feminine'], ['nader', 'Nader', 'Arabic · Egyptian · masculine'],
    ['pearl', 'Pearl', 'English · Australian · feminine'], ['quartz', 'Quartz', 'English · Australian · feminine'],
    ['ripple', 'Ripple', 'English · Australian · masculine'], ['halo', 'Halo', 'English · British · feminine'],
    ['vesper', 'Vesper', 'English · British · masculine'], ['aabha', 'Aabha', 'English · Indian · feminine'],
    ['willow', 'Willow', 'English · Irish · feminine'], ['stone', 'Stone', 'English · Irish · masculine'],
    ['gleam', 'Gleam', 'English · North American · feminine'], ['meridian', 'Meridian', 'English · North American · masculine'],
    ['bossa', 'Bossa', 'Portuguese · Brazilian · feminine'], ['tempo', 'Tempo', 'Portuguese · Brazilian · masculine'],
    ['beacon', 'Beacon', 'English · Filipino · masculine'], ['delta', 'Delta', 'English · Southern US · feminine'],
    ['cinder', 'Cinder', 'English · Southern US · masculine'], ['calandria', 'Calandria', 'Spanish · Argentine · feminine'],
    ['compas', 'Compás', 'Spanish · Argentine · masculine'], ['hornero', 'Hornero', 'Spanish · Argentine · masculine'],
    ['luciernaga', 'Luciérnaga', 'Spanish · Mexican · feminine'], ['destello', 'Destello', 'Spanish · Mexican · masculine'],
    ['senda', 'Senda', 'Spanish · Spain · feminine'], ['lino', 'Lino', 'Spanish · Spain · masculine'],
    ['nuri', 'Nuri', 'German · feminine'], ['juni', 'Juni', 'German · feminine'], ['flitz', 'Flitz', 'German · masculine'],
    ['brise', 'Brise', 'French · feminine'], ['sillage', 'Sillage', 'French · masculine'], ['nira', 'Nira', 'Hindi · feminine'],
    ['harema', 'Harema', 'Japanese · feminine'], ['shida', 'Shida', 'Japanese · masculine'],
    ['noeul', 'Noeul', 'Korean · feminine'], ['sandeul', 'Sandeul', 'Korean · masculine'],
    ['bailin', 'Bailin', 'Mandarin Chinese · feminine'], ['tanyang', 'Tanyang', 'Mandarin Chinese · masculine'],
    ['yaz', 'Yaz', 'Turkish · feminine'], ['orkun', 'Orkun', 'Turkish · masculine'],
  ].map(([id, label, detail]) => Object.freeze({ id, label, detail })),
]);
export const voiceLiveDefaultVoice = 'marin';
/** `delegation.responses.reasoning.effort`; which of them the backend model takes is reported per request. */
export const voiceLiveReasoningEffortOptions = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
/** `delegation.responses.text.verbosity`, for the backend model's text, not the speaking style. */
export const voiceLiveVerbosityOptions = Object.freeze(['low', 'medium', 'high']);
const voiceLiveVoiceSet = new Set(voiceLiveVoiceOptions.map((option) => option.id));
const voiceLiveReasoningEffortSet = new Set(voiceLiveReasoningEffortOptions);
const voiceLiveVerbositySet = new Set(voiceLiveVerbosityOptions);
const voiceLivePreferenceKeys = Object.freeze(['voice', 'startupGreetingEnabled', 'reasoningEffort', 'verbosity']);

const voicePatchSettingKeys = Object.freeze([
  'voice',
  'turnDetectionEagerness',
  'startupGreetingEnabled',
  'noiseReduction',
  'interruptResponse',
  'speed',
]);
const voicePatchSettingKeysV2 = Object.freeze([...voicePatchSettingKeys, 'englishStyle']);
const voicePatchSettingKeysV3 = Object.freeze([...voicePatchSettingKeysV2, 'voiceModel']);
const voicePatchSettingKeysV4 = Object.freeze([...voicePatchSettingKeysV3, 'live']);
const voicePatchAllowedKeys = new Set([...voicePatchSettingKeys, 'expectedRevision', 'scope']);
const voicePatchAllowedKeysV2 = new Set([...voicePatchSettingKeysV2, 'expectedRevision', 'scope']);
const voicePatchAllowedKeysV3 = new Set([...voicePatchSettingKeysV3, 'expectedRevision', 'scope']);
const voicePatchAllowedKeysV4 = new Set([...voicePatchSettingKeysV4, 'expectedRevision', 'scope']);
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
const voiceResponseAllowedKeysV3 = new Set([...voiceResponseAllowedKeys, 'voiceModel']);
const voiceResponseAllowedKeysV3Windows = new Set([...voiceResponseAllowedKeysV3, 'englishStyle']);
const voiceOptionsAllowedKeys = new Set([
  'voices',
  'turnDetectionEagerness',
  'noiseReduction',
  'speed',
  'interruptResponse',
]);
const voiceOptionsAllowedKeysV2 = new Set([...voiceOptionsAllowedKeys, 'englishStyle']);
const voiceOptionsAllowedKeysV3 = new Set([...voiceOptionsAllowedKeys, 'voiceModels']);
const voiceOptionsAllowedKeysV3Windows = new Set([...voiceOptionsAllowedKeysV3, 'englishStyle']);
const voiceLiveOptionsKeys = Object.freeze(['voices', 'reasoningEfforts', 'verbosities', 'startupGreeting']);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isVoiceEnglishStyle(value) {
  return typeof value === 'string' && voiceEnglishStyleSet.has(value);
}

export function isVoiceModel(value) {
  return typeof value === 'string' && voiceModelSet.has(value);
}

export function isVoiceLiveVoice(value) {
  return typeof value === 'string' && voiceLiveVoiceSet.has(value);
}

export function isVoiceLiveReasoningEffort(value) {
  return typeof value === 'string' && voiceLiveReasoningEffortSet.has(value);
}

export function isVoiceLiveVerbosity(value) {
  return typeof value === 'string' && voiceLiveVerbositySet.has(value);
}

function isVoiceLivePreferencesPatch(value) {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.some((key) => !voiceLivePreferenceKeys.includes(key))) return false;
  const valid = {
    voice: isVoiceLiveVoice,
    startupGreetingEnabled: (entry) => typeof entry === 'boolean',
    reasoningEffort: isVoiceLiveReasoningEffort,
    verbosity: isVoiceLiveVerbosity,
  };
  return keys.every((key) => value[key] === null || valid[key](value[key]));
}

function hasExactKeys(value, keys) {
  return isPlainObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isVoiceLivePreferences(value) {
  return hasExactKeys(value, voiceLivePreferenceKeys)
    && isVoiceLiveVoice(value.voice)
    && typeof value.startupGreetingEnabled === 'boolean'
    && (value.reasoningEffort === null || isVoiceLiveReasoningEffort(value.reasoningEffort))
    && (value.verbosity === null || isVoiceLiveVerbosity(value.verbosity));
}

function isVoiceLiveOptions(value) {
  if (!hasExactKeys(value, voiceLiveOptionsKeys)) return false;
  const { voices, reasoningEfforts, verbosities, startupGreeting } = value;
  return Array.isArray(voices) && voices.length > 0
    && voices.every((entry) => hasExactKeys(entry, ['id', 'label', 'detail']) && isVoiceLiveVoice(entry.id)
      && typeof entry.label === 'string' && entry.label.length > 0 && (entry.detail === null || typeof entry.detail === 'string'))
    && new Set(voices.map((entry) => entry.id)).size === voices.length
    && Array.isArray(reasoningEfforts) && reasoningEfforts.every(isVoiceLiveReasoningEffort)
    && Array.isArray(verbosities) && verbosities.every(isVoiceLiveVerbosity)
    && typeof startupGreeting === 'boolean';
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
  return isVoiceSettingsPatchShape(value, 1);
}

/** Opt-in v2 patch (`?scope=windows&version=2`): the v1 fields plus `englishStyle` (null resets to the default). */
export function isVoiceSettingsPatchV2(value) {
  return isVoiceSettingsPatchShape(value, 2);
}

/**
 * Opt-in v3 patch (`?scope=windows|iphone&version=3`): the v2 fields plus `voiceModel` (null resets to `realtime`).
 * The shape cannot see the query scope, so the backend refuses `englishStyle` outside `windows` and any `shared` scope.
 */
export function isVoiceSettingsPatchV3(value) {
  return isVoiceSettingsPatchShape(value, 3);
}

/** Opt-in v4 patch (`?scope=windows|iphone&version=4`): the v3 fields plus a partial `live` object (null resets a key). */
export function isVoiceSettingsPatchV4(value) {
  return isVoiceSettingsPatchShape(value, 4);
}

function isVoiceSettingsPatchShape(value, version) {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  const allowed = [voicePatchAllowedKeys, voicePatchAllowedKeysV2, voicePatchAllowedKeysV3, voicePatchAllowedKeysV4][version - 1];
  if (keys.some((key) => !allowed.has(key))) return false;
  if (!isVoiceSettingsRevision(value.expectedRevision)) return false;
  if (Object.hasOwn(value, 'scope') && !isVoiceSettingsScope(value.scope)) return false;
  const settingKeys = [voicePatchSettingKeys, voicePatchSettingKeysV2, voicePatchSettingKeysV3, voicePatchSettingKeysV4][version - 1];
  const hasSettingChange = settingKeys.some((key) => Object.hasOwn(value, key));
  if (!hasSettingChange) return false;
  if (Object.hasOwn(value, 'live') && !isVoiceLivePreferencesPatch(value.live)) return false;
  if (
    Object.hasOwn(value, 'englishStyle')
    && value.englishStyle !== null
    && !isVoiceEnglishStyle(value.englishStyle)
  ) return false;
  if (
    Object.hasOwn(value, 'voiceModel')
    && value.voiceModel !== null
    && !isVoiceModel(value.voiceModel)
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
  return isVoiceSettingsResponseShape(value, 1);
}

/** Opt-in v2 response (`?scope=windows&version=2`): v1 plus `englishStyle` and `options.englishStyle`. */
export function isVoiceSettingsResponseV2(value) {
  return isVoiceSettingsResponseShape(value, 2);
}

/**
 * Opt-in v3 response (`?scope=windows|iphone&version=3`): v1 plus `voiceModel` and `options.voiceModels`, and for the
 * `windows` scope also the v2 `englishStyle` and `options.englishStyle`. `shared` never answers v3.
 */
export function isVoiceSettingsResponseV3(value) {
  return isVoiceSettingsResponseShape(value, 3);
}

/** Opt-in v4 response (`?scope=windows|iphone&version=4`): the v3 body plus `live` and `options.live`. */
export function isVoiceSettingsResponseV4(value) {
  if (!isPlainObject(value) || !isVoiceLivePreferences(value.live) || !isPlainObject(value.options)) return false;
  const v3 = { ...value, options: { ...value.options } };
  delete v3.live;
  delete v3.options.live;
  return isVoiceLiveOptions(value.options.live) && isVoiceSettingsResponseShape(v3, 3);
}

function isVoiceModelOptionList(list) {
  if (!Array.isArray(list) || list.length === 0) return false;
  const seen = new Set();
  for (const entry of list) {
    if (!isPlainObject(entry) || Object.keys(entry).length !== 2) return false;
    if (!isVoiceModel(entry.id) || seen.has(entry.id) || typeof entry.available !== 'boolean') return false;
    seen.add(entry.id);
  }
  return seen.has(voiceDefaultModel);
}

function isVoiceSettingsResponseShape(value, version) {
  if (!isPlainObject(value)) return false;
  const isV3 = version === 3;
  if (isV3 && value.scope !== 'windows' && value.scope !== 'iphone') return false;
  const carriesEnglishStyle = version === 2 || (isV3 && value.scope === 'windows');
  const keys = Object.keys(value);
  const allowedKeys = isV3
    ? (carriesEnglishStyle ? voiceResponseAllowedKeysV3Windows : voiceResponseAllowedKeysV3)
    : version === 2 ? voiceResponseAllowedKeysV2 : voiceResponseAllowedKeys;
  if (keys.length !== allowedKeys.size || keys.some((key) => !allowedKeys.has(key))) {
    return false;
  }
  if (carriesEnglishStyle && !isVoiceEnglishStyle(value.englishStyle)) return false;
  if (isV3 && !isVoiceModel(value.voiceModel)) return false;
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
  const allowedOptionKeys = isV3
    ? (carriesEnglishStyle ? voiceOptionsAllowedKeysV3Windows : voiceOptionsAllowedKeysV3)
    : version === 2 ? voiceOptionsAllowedKeysV2 : voiceOptionsAllowedKeys;
  if (optionKeys.length !== allowedOptionKeys.size || optionKeys.some((key) => !allowedOptionKeys.has(key))) {
    return false;
  }
  const opts = value.options;
  if (carriesEnglishStyle && (!Array.isArray(opts.englishStyle) || opts.englishStyle.length === 0
    || !opts.englishStyle.every(isVoiceEnglishStyle))) return false;
  if (isV3 && !isVoiceModelOptionList(opts.voiceModels)) return false;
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
