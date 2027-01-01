export {
  healthViewIds, healthModuleId, healthContractVersion,
  workoutMuscleGroups, isWorkoutMuscleGroup, workoutSessionTypes,
  workoutHistoryDays, isWorkoutHistoryDays, workoutHistoryDefaultLimit, workoutHistoryMaxLimit,
} from './health.js';
export { healthQuerySources, healthQuerySourcesV1, healthQuerySourcesV2, healthQuerySourcesV3, healthQuerySourcesV5, healthQuerySourcesV6, healthQuerySourcesV6WithoutTrainingTargets, healthCapabilitiesVersion, healthCapabilitiesAccept, healthQuerySchema, isHealthQuery } from './health.js';
export { vaultMirrorStatusSchema, vaultMirrorStatusViewSchema } from './vault-mirror.js';
export { failureCopy, clientFailureCopy, recoveryCopy } from './failure-copy.js';
import { backdropImageRevisionPattern, backdropModes, isBackdropRevision } from './backdrop.js';
export {
  backdropModes, backdropImageRevisionPattern, backdropImageLimits, backdropContrast, backdropPalettes, backdropVeilGrid,
  isBackdropRevision, isBackdropSelection, contrastRatio, backdropPageAmount, readableBackdropColor, backdropScrimOpacity,
  backdropToneGrid, backdropVeil,
} from './backdrop.js';
import {
  createChatBlockInputSchema, createChatBlockValidator,
} from './chat-blocks.js';
export {
  chatBlockVersion, chatBlockTypes, chatBlockForecastSymbols, chatBlockChartKinds, chatBlockViewRenderers,
  chatBlockLimits,
} from './chat-blocks.js';
export {
  nativeResultVersion, nativeResultKinds, nativeResultEligibleBlockTypes,
  nativeResultCostSources, nativeResultCostUsagePeriods, nativeResultCostAzurePeriods,
  nativeResultLimits, nativeResultSchema, nativeResultsSchema, nativeResultScheduleDataSchema,
  isNativeResultCalendarEvent, isNativeResultScheduleEvent, isNativeResultScheduleData, isNativeResult, isNativeResults, filterNativeResultsForBlocks,
} from './native-results.js';
import { nativeResultScheduleDataSchema as scheduleDataSchema, isNativeResultScheduleData as isScheduleData } from './native-results.js';
export {
  voiceSettingsScopes, voiceSupportedVoices, voiceTurnDetectionEagernessOptions,
  voiceNoiseReductionOptions, voiceSpeedOptions, voiceDefaultSpeed,
  voiceInterruptResponseSupported, voiceSettingsRevisionPattern,
  isVoiceSettingsScope, isVoiceSupportedVoice, isVoiceTurnDetectionEagerness,
  isVoiceNoiseReduction, isVoiceSettingsRevision, normalizeVoiceSpeed, isVoiceSpeed,
  isVoiceSettingsPatch, isVoiceSettingsResponse,
  voiceEnglishStyleOptions, voiceDefaultWindowsEnglishStyle, isVoiceEnglishStyle,
  isVoiceSettingsPatchV2, isVoiceSettingsResponseV2,
  voiceModelOptions, voiceDefaultModel, isVoiceModel,
  isVoiceSettingsPatchV3, isVoiceSettingsResponseV3,
  voiceLiveVoiceOptions, voiceLiveDefaultVoice, voiceLiveReasoningEffortOptions, voiceLiveVerbosityOptions,
  isVoiceLiveVoice, isVoiceLiveReasoningEffort, isVoiceLiveVerbosity, isVoiceSettingsPatchV4, isVoiceSettingsResponseV4,
} from './voice-settings.js';

import { appleMapsQuerySchema, appleMapsViewSchema, isAppleMapsQuery, isAppleMapsView } from './apple-maps.js';
export { appleMapsQuerySchema, appleMapsViewSchema, isAppleMapsQuery, isAppleMapsView };
export {
  piBudgetBounds,
  isPiBudgetUpdate,
  proactiveScheduleDefaults,
  isLocalTimeHhMm,
  isProactiveBriefingTimes,
  isProactiveDigestTimes,
  xDailyPostCapBounds,
  proactiveDailyLimitBounds,
  urgentSpacingBypassReasons,
  jarvisQuietReasons,
  isJarvisQuietReason,
  reminderCancelScopes,
  isReminderCancelRequest,
  factoryProjectDefaultsOptions,
} from './owner-controls.js';
import {
  isUiNavigationCancelFrame,
  isUiNavigationCommand,
} from './ui-navigation.js';
export {
  uiNavigationProtocolVersion,
  uiNavigationHeaders,
  uiNavigationPlatforms,
  uiNavigationRoutes,
  uiNavigationCommands,
  uiNavigationEditableFields,
  uiNavigationDraftStatuses,
  uiNavigationDraftSaveOutcomes,
  uiNavigationReceiptOutcomes,
  uiNavigationCancelReasons,
  uiNavigationLimits,
  isUiNavigationBindingToken,
  isUiNavigationEditableField,
  isUiNavigationCapability,
  isUiNavigationContextSnapshot,
  isUiNavigationCommand,
  isUiNavigationCancelFrame,
  isUiNavigationReceipt,
  isUiNavigationReviewedDraftRef,
  uiNavigationFixtures,
} from './ui-navigation.js';
export const appearanceBuiltInThemeIds = Object.freeze(['orange', 'red', 'teal', 'blue']);
export const appearanceBuiltInThemeAccents = Object.freeze({
  orange: Object.freeze({ accent: '#FFB45C', 'accent-secondary': '#5F9FF9' }),
  red: Object.freeze({ accent: '#F66E5D', 'accent-secondary': '#5F9FF9' }),
  teal: Object.freeze({ accent: '#14CBA5', 'accent-secondary': '#F0B24F' }),
  blue: Object.freeze({ accent: '#629DFD', 'accent-secondary': '#FFB45C' }),
});
// Built-in theme presets pair the orb/app icon with primary and secondary accent colours.
export const appearanceOrbPresets = Object.freeze([
  Object.freeze({ id: 'orange', label: 'Orange', primary: appearanceBuiltInThemeAccents.orange.accent, secondary: appearanceBuiltInThemeAccents.orange['accent-secondary'] }),
  Object.freeze({ id: 'red', label: 'Red', primary: appearanceBuiltInThemeAccents.red.accent, secondary: appearanceBuiltInThemeAccents.red['accent-secondary'] }),
  Object.freeze({ id: 'teal', label: 'Teal', primary: appearanceBuiltInThemeAccents.teal.accent, secondary: appearanceBuiltInThemeAccents.teal['accent-secondary'] }),
  Object.freeze({ id: 'blue', label: 'Blue', primary: appearanceBuiltInThemeAccents.blue.accent, secondary: appearanceBuiltInThemeAccents.blue['accent-secondary'] }),
]);
export const appearanceThemesMaxCount = 24;
export const appearanceThemesMaxBytes = 32 * 1024;
const appearanceThemeIdPattern = '^[A-Za-z0-9_-]{1,40}$';
const appearanceThemeIdRegex = /^[A-Za-z0-9_-]{1,40}$/u;
const appearanceThemeControlCharRegex = /\p{Cc}/u;
const appearanceThemeEncoder = new TextEncoder();
const appearanceLabels = (en, da) => ({ en, da });
const choice = (group, en, da, defaultValue, values) => ({
  group, label: appearanceLabels(en, da), default: defaultValue, schema: { type: 'string', enum: values },
});
const color = (group, en, da, defaultValue = null) => ({
  group, label: appearanceLabels(en, da), default: defaultValue,
  schema: { type: ['string', 'null'], pattern: '^#[0-9a-fA-F]{6}$', maxLength: 7 },
});
const scalar = (group, en, da, defaultValue, minimum, maximum, integer = false) => ({
  group, label: appearanceLabels(en, da), default: defaultValue,
  schema: { type: integer ? 'integer' : 'number', minimum, maximum },
});
const toggle = (group, en, da, defaultValue) => ({
  group, label: appearanceLabels(en, da), default: defaultValue, schema: { type: 'boolean' },
});

const surfaceLabels = {
  'surface-page': ['Page', 'Side'],
  'surface-card': ['Cards', 'Kort'],
  'surface-control': ['Controls', 'Betjening'],
  'surface-selected': ['Selection', 'Valg'],
  'surface-field': ['Fields', 'Felter'],
  'surface-next': ['Up next', 'Næste'],
  'surface-activity': ['Activity', 'Aktivitet'],
  'surface-schedule': ['Schedule', 'Tidsplan'],
  'surface-training': ['Training', 'Træning'],
  'surface-steps': ['Steps', 'Skridt'],
  'surface-sleep': ['Sleep', 'Søvn'],
  'surface-nutrition': ['Nutrition', 'Ernæring'],
  'surface-calendar': ['Calendar', 'Kalender'],
  'surface-agenda': ['Agenda', 'Dagsorden'],
};
export const appearanceSurfaceKeys = Object.freeze(Object.keys(surfaceLabels));
// Factory status colours follow the owner on every device, independently of the theme and app accent.
export const factoryColorDefaults = Object.freeze({
  'factory-decision': '#EF5356',
  'factory-test': '#59A6F8',
  'factory-working': '#E4B21A',
  'factory-queued': '#9099A6',
  'factory-done': '#21AD73',
});
export const factoryColorKeys = Object.freeze(Object.keys(factoryColorDefaults));
export const appearanceThemeValueKeys = Object.freeze([
  'accent', 'accent-secondary', 'card-glow', 'card-glow-color',
  'gradient', 'frost', 'glass', 'glow', 'radius', 'background', 'app-icon',
]);
const appearanceThemeValueKeySet = new Set(appearanceThemeValueKeys);

const baseAppearanceFields = {
  theme: choice('basic', 'Theme', 'Tema', 'system', ['light', 'dark', 'system']),
  'app-icon': choice('basic', 'Orb and icon', 'Kugle og ikon', 'orange', [...appearanceBuiltInThemeIds, 'violet']),
  accent: color('basic', 'Primary colour', 'Primær farve', appearanceBuiltInThemeAccents.orange.accent),
  'accent-secondary': color('basic', 'Secondary colour', 'Sekundær farve', appearanceBuiltInThemeAccents.orange['accent-secondary']),
  gradient: scalar('basic', 'Gradient', 'Farveovergang', 85, 0, 100, true),
  frost: scalar('basic', 'Frost', 'Frost', 60, 0, 100, true),
  glass: scalar('basic', 'Glass', 'Glas', 48, 0, 100, true),
  'card-glow': choice('basic', 'Card glow', 'Kortglød', 'primary', ['primary', 'secondary', 'custom']),
  'card-glow-color': color('basic', 'Card glow colour', 'Kortglødens farve', '#FFB45C'),
  'opening-screen': toggle('basic', 'Opening screen', 'Startskærm', true),
  'background-motion': toggle('basic', 'Background motion', 'Bevægelse i baggrunden', true),
  'surface-tint': color('advanced', 'Surface tint', 'Fladefarve'),
  ...Object.fromEntries(Object.entries(surfaceLabels).map(([key, labels]) => [key, color('advanced', ...labels)])),
  background: choice('advanced', 'Background', 'Baggrund', 'living-aurora', ['living-aurora', 'daylight-studio']),
  // The personal backdrop is not part of a theme: it stays when a theme is picked.
  backdrop: choice('basic', 'Backdrop', 'Baggrund', 'dots', backdropModes),
  'backdrop-color': color('basic', 'Backdrop colour', 'Baggrundsfarve'),
  'backdrop-image': {
    group: 'basic',
    label: appearanceLabels('Backdrop image', 'Baggrundsbillede'),
    default: null,
    schema: { type: ['string', 'null'], pattern: backdropImageRevisionPattern, minLength: 32, maxLength: 32 },
  },
  glow: scalar('advanced', 'Glow', 'Glød', 1, 0, 1),
  density: { ...choice('advanced', 'Density', 'Tæthed', 'cosy', ['compact', 'cosy', 'standard', 'spacious', 'comfortable']), nativeEditor: true },
  motion: { ...choice('advanced', 'Motion', 'Bevægelse', 'full', ['full', 'calm', 'reduced']), nativeEditor: true },
  radius: { ...scalar('advanced', 'Corner radius', 'Hjørneradius', 24, 0, 48), nativeEditor: true },
  ...Object.fromEntries(Object.entries({
    'factory-decision': ['Factory: needs a decision', 'Factory: kræver beslutning'],
    'factory-test': ['Factory: awaiting test', 'Factory: afventer test'],
    'factory-working': ['Factory: working', 'Factory: i gang'],
    'factory-queued': ['Factory: queued', 'Factory: i kø'],
    'factory-done': ['Factory: done', 'Factory: færdig'],
  }).map(([key, labels]) => [key, color('factory', ...labels, factoryColorDefaults[key])])),
};
const appearanceThemeValueSchemas = Object.freeze(Object.fromEntries(
  appearanceThemeValueKeys.map(key => [key, baseAppearanceFields[key].schema]),
));
const appearanceClearableColorKeySet = new Set(
  appearanceThemeValueKeys.filter(key => Array.isArray(baseAppearanceFields[key].schema.type)),
);
const appearanceThemeSchema = Object.freeze({
  type: 'object',
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 40, pattern: appearanceThemeIdPattern },
    name: { type: 'string', minLength: 1, maxLength: 40 },
    values: { type: 'object', additionalProperties: false, properties: appearanceThemeValueSchemas },
  },
  required: ['id', 'name', 'values'],
  additionalProperties: false,
});

export const appearanceFieldRegistry = Object.freeze({
  ...baseAppearanceFields,
  themes: {
    group: 'basic',
    label: appearanceLabels('Saved themes', 'Gemte temaer'),
    default: Object.freeze([]),
    schema: { type: 'array', maxItems: appearanceThemesMaxCount, items: appearanceThemeSchema },
  },
  'theme-id': {
    group: 'basic',
    label: appearanceLabels('Selected theme', 'Valgt tema'),
    default: null,
    schema: { type: ['string', 'null'], minLength: 1, maxLength: 40, pattern: appearanceThemeIdPattern },
  },
});

export const appearanceDefaults = Object.freeze(Object.fromEntries(
  Object.entries(appearanceFieldRegistry).filter(([, field]) => field.default !== null)
    .map(([key, field]) => [key, field.default]),
));
export const appearanceFieldSchemas = Object.freeze(Object.fromEntries(
  Object.entries(appearanceFieldRegistry).map(([key, field]) => [key, field.schema]),
));
export const appearanceClearableKeys = Object.freeze(Object.keys(appearanceFieldRegistry).filter(key =>
  Array.isArray(appearanceFieldSchemas[key].type),
));

export function isAppearanceThemeId(value) {
  return typeof value === 'string' && appearanceThemeIdRegex.test(value);
}

export function isAppearanceTheme(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 3 || !Object.hasOwn(value, 'id') || !Object.hasOwn(value, 'name') || !Object.hasOwn(value, 'values')) return false;
  if (!isAppearanceThemeId(value.id)) return false;
  if (typeof value.name !== 'string' || appearanceThemeControlCharRegex.test(value.name)) return false;
  if ([...value.name].length > 40) return false;
  const trimmedNameLength = [...value.name.trim()].length;
  if (trimmedNameLength < 1 || trimmedNameLength > 40) return false;
  if (typeof value.values !== 'object' || value.values === null || Array.isArray(value.values)) return false;
  for (const [key, entry] of Object.entries(value.values)) {
    if (!appearanceThemeValueKeySet.has(key)) return false;
    if (entry === null && appearanceClearableColorKeySet.has(key)) continue;
    if (!isAppearanceFieldValue(key, entry)) return false;
  }
  return true;
}

export function isAppearanceThemes(value) {
  if (!Array.isArray(value) || value.length > appearanceThemesMaxCount) return false;
  const seen = new Set();
  for (const entry of value) {
    if (!isAppearanceTheme(entry)) return false;
    const normalizedId = entry.id.toLowerCase();
    if (seen.has(normalizedId)) return false;
    seen.add(normalizedId);
  }
  return appearanceThemeEncoder.encode(JSON.stringify(value)).length <= appearanceThemesMaxBytes;
}

export function isValidAppearanceThemeId(themeId, themes = []) {
  if (themeId === null) return true;
  if (!isAppearanceThemeId(themeId)) return false;
  const normalizedId = themeId.toLowerCase();
  return appearanceBuiltInThemeIds.includes(normalizedId) ||
    (Array.isArray(themes) && themes.some(entry => typeof entry === 'object' && entry !== null && typeof entry.id === 'string' && entry.id.toLowerCase() === normalizedId));
}

export function isAppearanceFieldValue(key, value) {
  if (!Object.hasOwn(appearanceFieldSchemas, key)) return false;
  if (key === 'themes') return isAppearanceThemes(value);
  if (key === 'theme-id') return value === null || isAppearanceThemeId(value);
  if (key === 'backdrop-image') return isBackdropRevision(value);
  const schema = appearanceFieldSchemas[key];
  if (Array.isArray(schema.type)) return typeof value === 'string' && /^#[0-9a-f]{6}$/iu.test(value);
  if (schema.type === 'boolean') return typeof value === 'boolean';
  if (schema.type === 'string') return typeof value === 'string' && schema.enum.includes(value);
  return typeof value === 'number' && Number.isFinite(value) &&
    (schema.type !== 'integer' || Number.isInteger(value)) && value >= schema.minimum && value <= schema.maximum;
}

export const generatedViewVersion = 1;
export const systemSmokeCheckIds = Object.freeze([
  'google', 'github_app', 'vault', 'foundry.embeddings', 'pc_bridge', 'agent_contract',
  'chat_canary', 'chat_identity', 'chat_capabilities', 'chat_github_read', 'chat_jobs',
  'chat_navigation', 'chat_no_timestamp', 'chat_plain_approval',
]);
export const modelRoles = Object.freeze([
  'chat', 'vision', 'image', 'voice', 'embedding', 'codex', 'copilot',
]);
export const reasoningEfforts = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
export const modelCapabilities = Object.freeze([
  'chat', 'responses', 'realtime', 'embeddings', 'image',
]);
export const clipboardTextMaxBytes = 20 * 1024;

export function isClipboardText(value) {
  return typeof value === 'string' && !value.includes('\0') &&
    new TextEncoder().encode(value).byteLength <= clipboardTextMaxBytes;
}

export function isClipboardReadResult(value) {
  return isObject(value) && Object.keys(value).length === 1 && isClipboardText(value.text);
}

export function isClipboardWriteResult(value) {
  return isObject(value) && Object.keys(value).length === 1 && value.written === true;
}

// Only for installed settings screens until the client update.
export const researchDepths = Object.freeze(['quick', 'standard', 'deep']);
export const researchSettingsBounds = Object.freeze({
  maxSources: Object.freeze({ minimum: 1, maximum: 50 }),
  timeoutSeconds: Object.freeze({ minimum: 1, maximum: 320 }),
});
export const timeoutSettingsBounds = Object.freeze({
  toolTimeoutSeconds: Object.freeze({ minimum: 1, maximum: 120 }),
  longToolTimeoutSeconds: Object.freeze({ minimum: 30, maximum: 320 }),
  backendHttpTimeoutSeconds: Object.freeze({ minimum: 1, maximum: 60 }),
});
export const timeoutSettingsSchema = Object.freeze({
  type: 'object',
  minProperties: 1,
  additionalProperties: false,
  properties: Object.freeze({
    toolTimeoutSeconds: Object.freeze({
      type: 'integer', ...timeoutSettingsBounds.toolTimeoutSeconds,
    }),
    longToolTimeoutSeconds: Object.freeze({
      type: 'integer', ...timeoutSettingsBounds.longToolTimeoutSeconds,
    }),
    backendHttpTimeoutSeconds: Object.freeze({
      type: 'integer', ...timeoutSettingsBounds.backendHttpTimeoutSeconds,
    }),
  }),
});
export const routineNameMaxLength = 80;
export const routineNameSchema = Object.freeze({
  type: 'string',
  minLength: 1,
  maxLength: routineNameMaxLength,
  pattern: '\\S',
});
export const routineUpdateSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({ name: routineNameSchema }),
  required: Object.freeze(['name']),
  additionalProperties: false,
});
export const memorySettingsBounds = Object.freeze({
  similarityThreshold: Object.freeze({ minimum: 0, maximum: 1 }),
  searchTopK: Object.freeze({ minimum: 1, maximum: 8 }),
  graphTextSimilarityThreshold: Object.freeze({ minimum: 0, maximum: 1 }),
});
export const memorySettingsSchema = Object.freeze({
  type: 'object',
  minProperties: 1,
  additionalProperties: false,
  properties: Object.freeze({
    similarityThreshold: Object.freeze({ type: 'number', ...memorySettingsBounds.similarityThreshold }),
    searchTopK: Object.freeze({ type: 'integer', ...memorySettingsBounds.searchTopK }),
    graphTextSimilarityThreshold: Object.freeze({
      type: 'number', ...memorySettingsBounds.graphTextSimilarityThreshold,
    }),
    automaticCapture: Object.freeze({ type: 'boolean' }),
    captureHealthAndFinance: Object.freeze({ type: 'boolean' }),
  }),
});
export const calendarSettingsSchema = Object.freeze({
  type: 'object',
  minProperties: 1,
  additionalProperties: false,
  properties: Object.freeze({
    workMirrorEmail: Object.freeze({ type: 'string', maxLength: 254 }),
    workMirrorPrivate: Object.freeze({ type: 'boolean' }),
    eventAlerts: Object.freeze({ type: 'boolean' }),
  }),
});
export const homeLocationSettingsSchema = Object.freeze({
  type: 'object',
  minProperties: 1,
  additionalProperties: false,
  properties: Object.freeze({
    city: Object.freeze({ type: 'string', maxLength: 100 }),
    latitude: Object.freeze({
      anyOf: Object.freeze([
        Object.freeze({ type: 'number', minimum: -90, maximum: 90 }),
        Object.freeze({ type: 'null' }),
      ]),
    }),
    longitude: Object.freeze({
      anyOf: Object.freeze([
        Object.freeze({ type: 'number', minimum: -180, maximum: 180 }),
        Object.freeze({ type: 'null' }),
      ]),
    }),
    observedAt: Object.freeze({
      anyOf: Object.freeze([
        Object.freeze({ type: 'string', format: 'date-time' }),
        Object.freeze({ type: 'null' }),
      ]),
    }),
    permission: Object.freeze({
      type: 'string',
      enum: ['unknown', 'not_determined', 'granted', 'denied', 'restricted'],
    }),
  }),
});
const codexModelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const codexReasoningEffortPattern = /^[a-z][a-z0-9_-]{0,31}$/u;

export function isCodexModelId(value) {
  return typeof value === 'string' && codexModelIdPattern.test(value);
}

export function isCodexReasoningEffort(value) {
  return typeof value === 'string' && value !== 'default' && codexReasoningEffortPattern.test(value);
}

export function isCodexModelCatalogue(value) {
  if (!isObject(value) || value.source !== 'runner' ||
      !boundedText(value.codexCliVersion, 64) ||
      !Array.isArray(value.models) || value.models.length === 0 || value.models.length > 200 ||
      Object.keys(value).some((key) =>
        !['source', 'codexCliVersion', 'codexAcpVersion', 'generatedAt', 'publishedAt', 'runnerDigest', 'models'].includes(key)) ||
      (value.codexAcpVersion !== undefined && !boundedText(value.codexAcpVersion, 64)) ||
      (value.generatedAt !== undefined && !boundedText(value.generatedAt, 64)) ||
      (value.publishedAt !== undefined && !boundedText(value.publishedAt, 64)) ||
      (value.runnerDigest !== undefined && !boundedText(value.runnerDigest, 128))) return false;
  const ids = new Set();
  return value.models.every((model) => {
    if (!isObject(model) ||
        Object.keys(model).some((key) =>
          !['id', 'name', 'defaultReasoningEffort', 'reasoningEfforts'].includes(key)) ||
        !isCodexModelId(model.id) || ids.has(model.id) ||
        (model.name !== undefined && !boundedText(model.name, 128)) ||
        !Array.isArray(model.reasoningEfforts) ||
        model.reasoningEfforts.length === 0 || model.reasoningEfforts.length > 32 ||
        !model.reasoningEfforts.every((effort) => isCodexReasoningEffort(effort)) ||
        new Set(model.reasoningEfforts).size !== model.reasoningEfforts.length ||
        (model.defaultReasoningEffort !== undefined &&
          (!isCodexReasoningEffort(model.defaultReasoningEffort) ||
            !model.reasoningEfforts.includes(model.defaultReasoningEffort)))) return false;
    ids.add(model.id);
    return true;
  });
}

export function isModelCatalogue(value) {
  if (!isObject(value) || !['arm', 'fallback'].includes(value.source) ||
      !Array.isArray(value.deployments) || value.deployments.length > 1_000 ||
      Object.keys(value).some((key) => !['source', 'deployments', 'reason'].includes(key)) ||
      (value.reason !== undefined && !boundedText(value.reason, 500))) return false;
  const names = new Set();
  return value.deployments.every((deployment) => {
    if (!isObject(deployment) ||
        Object.keys(deployment).some((key) =>
          !['name', 'model', 'version', 'sku', 'capacity', 'capabilities', 'reasoningEfforts'].includes(key)) ||
        !boundedText(deployment.name, 128) || names.has(deployment.name) ||
        !boundedText(deployment.model, 128) || !boundedText(deployment.version, 128) ||
        !boundedText(deployment.sku, 64) ||
        !Number.isSafeInteger(deployment.capacity) || deployment.capacity < 0 ||
        !Array.isArray(deployment.capabilities) ||
        !deployment.capabilities.every((capability) => modelCapabilities.includes(capability)) ||
        new Set(deployment.capabilities).size !== deployment.capabilities.length ||
        !Array.isArray(deployment.reasoningEfforts) ||
        deployment.reasoningEfforts.length === 0 ||
        !deployment.reasoningEfforts.every((effort) => reasoningEfforts.includes(effort)) ||
        new Set(deployment.reasoningEfforts).size !== deployment.reasoningEfforts.length) return false;
    names.add(deployment.name);
    return true;
  });
}

const piIdentifierPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export const piSettingsUpdateSchema = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: Object.freeze(['model', 'reasoningEffort', 'expectedVersion']),
  properties: Object.freeze({
    model: Object.freeze({ type: 'string', minLength: 1, maxLength: 128, pattern: piIdentifierPattern.source }),
    reasoningEffort: Object.freeze({ type: 'string', enum: reasoningEfforts }),
    expectedVersion: Object.freeze({ type: 'string', minLength: 1, maxLength: 128, pattern: piIdentifierPattern.source }),
  }),
});

export function isPiSettingsUpdate(value) {
  return isObject(value) &&
    Object.keys(value).length === 3 &&
    typeof value.model === 'string' && piIdentifierPattern.test(value.model) &&
    typeof value.reasoningEffort === 'string' && reasoningEfforts.includes(value.reasoningEffort) &&
    typeof value.expectedVersion === 'string' && piIdentifierPattern.test(value.expectedVersion);
}

const piModelList = (models, reasoningEffortsByModel) => {
  if (!Array.isArray(models) || models.length > 1_000 ||
      !models.every((model) => typeof model === 'string' && piIdentifierPattern.test(model)) ||
      new Set(models).size !== models.length ||
      !isObject(reasoningEffortsByModel)) return false;
  const effortKeys = Object.keys(reasoningEffortsByModel);
  if (effortKeys.length !== models.length ||
      effortKeys.some((key) => !models.includes(key))) return false;
  return effortKeys.every((key) => {
    const efforts = reasoningEffortsByModel[key];
    return Array.isArray(efforts) && efforts.length > 0 &&
      efforts.every((effort) => typeof effort === 'string' && reasoningEfforts.includes(effort)) &&
      new Set(efforts).size === efforts.length;
  });
};

export function isPiSettings(value) {
  return isObject(value) &&
    Object.keys(value).length === 5 &&
    typeof value.model === 'string' && piIdentifierPattern.test(value.model) &&
    typeof value.reasoningEffort === 'string' && reasoningEfforts.includes(value.reasoningEffort) &&
    typeof value.version === 'string' && piIdentifierPattern.test(value.version) &&
    piModelList(value.models, value.reasoningEffortsByModel);
}

/** PI's own model while it judges on the direct route; `{ available: false }` while the current route serves. */
export function isPiBackgroundSettings(value) {
  if (!isObject(value) || typeof value.available !== 'boolean') return false;
  if (!value.available) return Object.keys(value).length === 1;
  const { model, reasoningEffort, version, health } = value;
  return Object.keys(value).length === 7 &&
    (model === null
      ? reasoningEffort === null
      : typeof model === 'string' && piIdentifierPattern.test(model) && reasoningEfforts.includes(reasoningEffort)) &&
    typeof version === 'string' && piIdentifierPattern.test(version) &&
    piModelList(value.models, value.reasoningEffortsByModel) &&
    isObject(health) && ['ok', 'degraded', 'unknown', 'inactive'].includes(health.status);
}

export const generatedViewRenderers = Object.freeze([
  'table', 'list', 'detail', 'text', 'timeline', 'chart', 'task-card', 'status', 'image', 'html-app',
  'knowledge-graph', 'code', 'map', 'calendar-schedule',
]);
/** Renderers only the server produces, from verified tool results. The model can never author them. */
const serverOnlyGeneratedViewRenderers = Object.freeze(['map', 'calendar-schedule']);
export const generatedViewActionTypes = Object.freeze(['open-route', 'open-link', 'call-tool', 'window']);

const maxBytes = 256 * 1024;
export const htmlArtifactByteLimit = 512 * 1024;
const rowLimit = 500;
const maxSqlBigInt = 9_223_372_036_854_775_807n;
const dateTime = { type: 'string', format: 'date-time' };
const string = (maxLength, minLength = 0) => ({ type: 'string', maxLength, ...(minLength ? { minLength } : {}) });
const object = (properties, required = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const array = (items, maxItems, minItems = 0) => ({
  type: 'array', items, maxItems, ...(minItems ? { minItems } : {}),
});
const codeLineSchema = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
export const generatedCodeDataSchema = Object.freeze(object({
  repo: { ...string(200, 1), pattern: '\\S' },
  path: { ...string(2_048, 1), pattern: '\\S' },
  ref: { ...string(200, 1), pattern: '\\S' },
  language: { ...string(64, 1), pattern: '\\S' },
  content: { ...string(200_000), pattern: '^(?:[^\\r\\n]*(?:\\r\\n|\\r(?!\\n)|\\n)){0,399}[^\\r\\n]*$(?![\\s\\S])' },
  startLine: codeLineSchema,
  highlight: array(object({ from: codeLineSchema, to: codeLineSchema }), 400),
  query: { ...string(500, 1), pattern: '\\S' },
}, ['repo', 'path', 'content']));
const routeActionSchema = object({
  type: { const: 'open-route' },
  route: {
    ...string(200, 1),
    pattern: '^/(?:$|factory/tasks/[1-9][0-9]{0,18}|factory/(?:projects|releases)/[1-9][0-9]{0,15}|usage|settings)(?:\\?[^#]*)?$',
  },
});
const externalLinkActionSchema = object({
  type: { const: 'open-link' },
  url: {
    type: 'string',
    format: 'uri',
    maxLength: 2_000,
    pattern: '^https://(?:github\\.com|(?:[a-z0-9-]+\\.)*azure\\.com|learn\\.microsoft\\.com)(?:[/?#].*)?$',
  },
  label: string(200, 1),
});
const windowActionSchema = {
  oneOf: [
    ...['focus', 'minimise', 'restore', 'close'].map((operation) => object({
      type: { const: 'window' },
      operation: { const: operation },
      windowId: string(64, 1),
    })),
    object({
      type: { const: 'window' },
      operation: { const: 'move' },
      windowId: string(64, 1),
      x: { type: 'number', minimum: 0, maximum: 10_000 },
      y: { type: 'number', minimum: 0, maximum: 10_000 },
    }),
    object({
      type: { const: 'window' },
      operation: { const: 'resize' },
      windowId: string(64, 1),
      width: { type: 'number', exclusiveMinimum: 0, maximum: 10_000 },
      height: { type: 'number', exclusiveMinimum: 0, maximum: 10_000 },
      x: { type: 'number', minimum: 0, maximum: 10_000 },
      y: { type: 'number', minimum: 0, maximum: 10_000 },
    }, ['type', 'operation', 'windowId', 'width', 'height']),
  ],
};
const actionSchema = {
  oneOf: [
    routeActionSchema,
    externalLinkActionSchema,
    object({ type: { const: 'call-tool' }, tool: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' } }),
    windowActionSchema,
  ],
};
const listItem = object({
  title: string(200, 1),
  description: string(2_000),
  details: array(object({ label: string(100, 1), value: string(2_000) }), 10),
  action: { oneOf: [routeActionSchema, externalLinkActionSchema] },
}, ['title']);
const sourceSchema = object({
  id: { type: 'string', enum: ['now', 'factory.tasks', 'factory.projects', 'usage', 'image_generation', 'html_generation', 'research', 'knowledge_graph'] },
  status: { type: 'string', enum: ['complete', 'partial', 'unavailable'] },
  updatedAt: dateTime,
  reason: string(500),
  page: object({
    limit: { type: 'integer', minimum: 1, maximum: 1_000 },
    offset: { type: 'integer', minimum: 0, maximum: 10_000 },
    total: { type: 'integer', minimum: 0, maximum: 1_000_000 },
    nextOffset: { anyOf: [{ type: 'integer', minimum: 0, maximum: 10_000 }, { type: 'null' }] },
  }, ['limit', 'offset', 'nextOffset']),
}, ['id', 'status']);
const htmlArtifactSourceSchema = object({
  title: string(200, 1),
  url: { type: 'string', format: 'uri', maxLength: 2_048, pattern: '^https://' },
});
export const htmlArtifactSchema = Object.freeze(object({
  id: { type: 'string', format: 'uuid' },
  kind: { const: 'html' },
  title: string(200, 1),
  html: string(htmlArtifactByteLimit, 1),
  sources: array(htmlArtifactSourceSchema, 50),
  createdAt: dateTime,
  pinned: { type: 'boolean' },
}));
export const workspaceItemKinds = Object.freeze(['research', 'html_app', 'image', 'knowledge_graph']);
const workspaceItemIdPattern = '^(?:research|html_app|image|knowledge_graph):[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$';
const workspaceItemIdRegex = new RegExp(workspaceItemIdPattern, 'u');
export const workspaceItemSchema = Object.freeze(object({
  id: { type: 'string', pattern: workspaceItemIdPattern },
  title: string(200, 1),
  kind: { enum: workspaceItemKinds },
  createdAt: dateTime,
  promptSummary: string(500, 1),
  pinned: { type: 'boolean' },
}));
export const workspaceItemsSearchSchema = Object.freeze(object({
  q: string(120, 1),
  kind: { enum: workspaceItemKinds },
  before: dateTime,
}, []));
export const workspaceItemsSearchResponseSchema = Object.freeze(object({
  items: array(workspaceItemSchema, 100),
}));
export const workspaceItemPatchSchema = Object.freeze({
  type: 'object',
  properties: {
    title: { ...string(200, 1), pattern: '\\S' },
    pinned: { type: 'boolean' },
  },
  required: [],
  minProperties: 1,
  additionalProperties: false,
});
export const workspaceItemDeleteSchema = Object.freeze(object({
  confirm: { const: true },
}));
export const workspaceItemsSearchToolSchema = Object.freeze(object({
  q: { ...string(120, 1), pattern: '\\S' },
  kind: { enum: workspaceItemKinds },
}, []));
export const workspaceItemOpenToolSchema = Object.freeze({
  type: 'object',
  properties: {
    id: { type: 'string', pattern: workspaceItemIdPattern },
    query: { ...string(120, 1), pattern: '\\S' },
  },
  required: [],
  minProperties: 1,
  maxProperties: 1,
  additionalProperties: false,
});
export const workspacesManageToolSchema = Object.freeze(object({
  ...workspaceItemOpenToolSchema.properties,
  action: { type: 'string', enum: ['rename', 'pin', 'unpin', 'delete'] },
  title: workspaceItemPatchSchema.properties.title,
}, ['action']));
export const folioKinds = workspaceItemKinds;
export const folioItemSchema = workspaceItemSchema;
export const folioSearchSchema = workspaceItemsSearchSchema;
export const folioSearchResponseSchema = workspaceItemsSearchResponseSchema;
export const folioPatchSchema = workspaceItemPatchSchema;
export const folioDeleteSchema = workspaceItemDeleteSchema;
export const folioSearchToolSchema = workspaceItemsSearchToolSchema;
export const folioOpenToolSchema = workspaceItemOpenToolSchema;
export const folioManageToolSchema = workspacesManageToolSchema;
const htmlArtifactFrameSchemaValue = object({
  widthPx: { type: 'integer', minimum: 1, maximum: 8192 },
  heightPx: { type: 'integer', minimum: 1, maximum: 8192 },
  device: { enum: ['desktop', 'phone'] },
  theme: { enum: ['dark', 'light'] },
  reducedMotion: { type: 'boolean' },
  density: { enum: ['compact', 'comfortable', 'spacious'] },
  designTokens: {
    type: 'object',
    propertyNames: { pattern: '^--[a-z][a-z0-9-]{0,63}$' },
    additionalProperties: string(200, 1),
    maxProperties: 64,
  },
  fonts: object({ body: string(120, 1), heading: string(120, 1), mono: string(120, 1) }),
  layout: { enum: ['tiled', 'layered'] },
  pinned: { type: 'boolean' },
});
export const htmlArtifactFrameSchema = Object.freeze(htmlArtifactFrameSchemaValue);
const cell = { anyOf: [string(2_000), { type: 'number' }, { type: 'boolean' }, { type: 'null' }] };
const chartData = y => object({
  kind: { type: 'string', enum: ['line', 'bar', 'area'] },
  series: array(object({
    name: string(100, 1),
    points: array(object({
      x: { anyOf: [{ type: 'number' }, string(200)] },
      y,
    }), 1_000),
  }), 5, 1),
});
const dataSchemas = {
  map: appleMapsViewSchema,
  'calendar-schedule': scheduleDataSchema,
  table: object({
    columns: array(string(80, 1), 20, 1),
    rows: array(array(cell, 20), rowLimit),
  }),
  list: object({ items: array(listItem, rowLimit) }),
  detail: object({
    fields: array(object({ label: string(100, 1), value: string(2_000) }), 100),
  }),
  text: object({ format: { type: 'string', enum: ['plain', 'markdown'] }, content: string(10_000) }),
  code: generatedCodeDataSchema,
  timeline: object({
    events: array({
      ...object({
        at: { anyOf: [
          { ...dateTime, pattern: '(?:[zZ]|[+-]\\d{2}:\\d{2})$' },
          { type: 'string', format: 'date' },
        ] },
        label: string(40, 1), title: string(200, 1), description: string(2_000),
      }, ['title']),
      anyOf: [{ required: ['at'] }, { required: ['label'] }],
    }, rowLimit),
  }),
  chart: chartData({ type: 'number' }),
  'task-card': object({
    id: string(64, 1), title: string(200, 1), state: string(50, 1), summary: string(2_000),
  }, ['id', 'title', 'state']),
  status: object({
    label: string(100, 1), value: string(500),
    state: { type: 'string', enum: ['ok', 'warning', 'error', 'unknown'] },
  }, ['label', 'state']),
  image: object({
    images: array(object({
      url: {
        type: 'string',
        format: 'uri',
        maxLength: 2_000,
        pattern: '^https://(?:github\\.com|(?:raw|avatars)\\.githubusercontent\\.com|[a-z0-9]{3,24}\\.blob\\.core\\.windows\\.net)(?:[/?#].*)?$',
      },
      alt: string(500, 1),
    }), 10),
  }),
  'html-app': object({
    artifactId: {
      type: 'string',
      pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
    },
  }),
  'knowledge-graph': object({
    query: { ...string(500, 1), pattern: '\\S' },
    highlight: array({
      type: 'string',
      pattern: '^[0-9a-f]{64}$',
    }, 50),
  }),
};

export const generatedViewSchema = Object.freeze({
  oneOf: generatedViewRenderers.map((renderer) => object({
    version: { const: generatedViewVersion },
    title: string(200, 1),
    renderer: { const: renderer },
    source: sourceSchema,
    data: dataSchemas[renderer],
    actions: array(actionSchema, 10),
  }, ['version', 'title', 'renderer', 'source', 'data'])),
});

// Map views carry a lookup already performed on the phone. Only apple_maps produces them.
const modelViewSchema = { oneOf: generatedViewSchema.oneOf.filter(view => !serverOnlyGeneratedViewRenderers.includes(view.properties.renderer.const)) };
// These two inputs are resolved on the server. No client, pin, saved block or SSE frame accepts either shape.
const workspaceChartInput = Symbol('workspaceChartInput');
const forecastId = '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
const workspaceModelViewSchema = { oneOf: modelViewSchema.oneOf.map(view => view.properties.renderer.const !== 'chart' ? view : {
  ...view, properties: { ...view.properties, data: { anyOf: [
    object({ forecastId: { type: 'string', pattern: forecastId, description: 'The current Voice turn’s weather result, including all requested dates, hours and gaps.' } }),
    chartData({ type: ['number', 'null'], description: 'A reading, or null where the reading is missing.' }),
  ] } },
}) };

const workspaceCommandId = {
  ...string(128, 1),
  pattern: '^[A-Za-z0-9_-]{1,128}$',
};
export const workspaceViewIdSchema = {
  ...string(64, 1),
  pattern: '^[A-Za-z][A-Za-z0-9_-]{0,63}$',
};
export const workspaceNavigationPages = Object.freeze([
  'home', 'factory', 'settings', 'usage', 'notes', 'knowledge', 'workspaces', 'folio', 'status', 'daily', 'health',
]);
export const workspaceSettingsSections = Object.freeze([
  'appearance', 'jarvis', 'personality', 'voice', 'presence', 'memory',
  'coding', 'projects', 'routines', 'credentials', 'backend',
]);
const workspaceWindowRegions = ['left', 'right', 'top', 'bottom', 'centre', 'full'];
const workspaceWindowPlacements = ['auto', 'region', 'manual'];
const workspaceArrangeLayouts = ['auto', 'side-by-side', 'grid', 'cascade'];
const workspaceLocationProperties = {
  page: { type: 'string', enum: [...workspaceNavigationPages] },
  section: { type: 'string', enum: [...workspaceSettingsSections] },
  taskId: { type: 'string', pattern: '^[1-9][0-9]{0,18}$', maxLength: 19 },
  issueNumber: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
};
export const workspaceViewSchema = Object.freeze(object({
  ...workspaceLocationProperties,
  workspacesOpen: { type: 'boolean' },
  folioOpen: { type: 'boolean' },
  focusedViewId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$', maxLength: 128 },
  previous: object(workspaceLocationProperties, ['page']),
}, ['page']));

function isWorkspaceLocation(value, extraKeys = []) {
  return isObject(value) &&
    Object.keys(value).every((key) => ['page', 'section', 'taskId', 'issueNumber', ...extraKeys].includes(key)) &&
    workspaceNavigationPages.includes(value.page) &&
    (value.section === undefined || value.page === 'settings' && workspaceSettingsSections.includes(value.section)) &&
    (value.taskId === undefined || value.page === 'factory' && typeof value.taskId === 'string' && /^[1-9][0-9]{0,18}$/.test(value.taskId)) &&
    (value.issueNumber === undefined || value.page === 'factory' && Number.isSafeInteger(value.issueNumber) && value.issueNumber > 0);
}

export function isWorkspaceView(value) {
  return isWorkspaceLocation(value, ['workspacesOpen', 'folioOpen', 'focusedViewId', 'previous']) &&
    (value.workspacesOpen === undefined || typeof value.workspacesOpen === 'boolean') &&
    (value.folioOpen === undefined || typeof value.folioOpen === 'boolean') &&
    (value.focusedViewId === undefined || typeof value.focusedViewId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value.focusedViewId)) &&
    (value.previous === undefined || isWorkspaceLocation(value.previous));
}

export const workspaceDeviceKinds = Object.freeze(['desktop', 'phone', 'tablet']);
export const workspaceCommandTargets = Object.freeze(['active', 'desktop', 'phone', 'all']);

const draftRevision = value => typeof value === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/iu.test(value);

function isWorkspaceDevice(value) {
  return isObject(value) && Object.keys(value).every((key) => ['kind', 'label', 'appleMaps', 'appleMapsNearby', 'appleMapsNearest', 'preciseLocation', 'messageDraft', 'messageDraftRevision'].includes(key)) &&
    (value.messageDraftRevision === undefined || (value.messageDraft === true && draftRevision(value.messageDraftRevision))) &&
    (value.messageDraft === undefined || (value.kind === 'phone' && value.messageDraft === true)) &&
    (value.preciseLocation === undefined || (value.kind === 'phone' && value.preciseLocation === true)) &&
    (value.appleMapsNearest === undefined || (value.appleMaps === true && value.appleMapsNearest === true)) &&
    (value.appleMapsNearby === undefined || (value.appleMaps === true && value.appleMapsNearby === true)) &&
    (value.appleMaps === undefined || (value.kind === 'phone' && value.appleMaps === true)) &&
    workspaceDeviceKinds.includes(value.kind) &&
    (value.label === undefined || boundedString(value.label, 60, 1));
}

export const workspaceControlV1Actions = Object.freeze(['open', 'select', 'resume']);
export const workspaceControlExtendedActions = Object.freeze([
  'activate', 'enable', 'disable', 'append', 'replace', 'save', 'grow', 'shrink', 'move-before', 'move-after',
]);
export const workspaceControlActions = Object.freeze([...workspaceControlV1Actions, ...workspaceControlExtendedActions]);
export const workspaceShowDataTopics = Object.freeze(['steps', 'sleep', 'training', 'tasks', 'calendar', 'usage', 'note']);
export const workspaceShowDataPeriods = Object.freeze(['today', 'tomorrow', 'last_month', 'week', 'month']);
export const workspaceShowDataStepsPeriods = Object.freeze(['today', 'week', 'month']);
export const workspaceShowDataTrendPeriods = Object.freeze(['week', 'month', 'last_month']);
export const workspaceShowDataTaskPeriods = Object.freeze(['today', 'tomorrow']);
export const workspaceShowDataCalendarPeriods = workspaceShowDataPeriods;
export const workspaceShowDataCalendarFreePeriods = Object.freeze(['today', 'tomorrow']);
export const workspaceShowDataTopicPeriods = Object.freeze({
  steps: workspaceShowDataStepsPeriods,
  sleep: workspaceShowDataTrendPeriods,
  training: workspaceShowDataTrendPeriods,
  tasks: workspaceShowDataTaskPeriods,
  calendar: workspaceShowDataCalendarPeriods,
  usage: workspaceShowDataTrendPeriods,
});
export const workspaceShowDataScopes = Object.freeze(['work', 'personal', 'all']);
export const workspaceShowDataFilters = Object.freeze(['overdue', 'free']);
const workspaceControlTokenPattern = /^[A-Za-z0-9_-]{1,64}$/;
const workspaceControlSurfacePattern = /^[a-z][a-z0-9-]{0,39}$/;
const workspaceControlMaxV2Actions = 8;
const workspaceCalendarAvailabilityMinMinutes = 15;
const workspaceCalendarAvailabilityMaxMinutes = 480;
const workspaceCalendarAvailabilityMaxSlots = 100;
const workspaceCalendarAvailabilityMaxDayMs = 26 * 60 * 60 * 1000;
const ianaTimeZonePattern = /^[A-Za-z][A-Za-z0-9_+-]{0,63}(?:\/[A-Za-z0-9_+-]{1,64})*$/;

function isUniqueEnumArray(value, allowed) {
  return Array.isArray(value) && value.length >= 1 && value.length <= allowed.length &&
    new Set(value).size === value.length &&
    value.every((item) => typeof item === 'string' && allowed.includes(item));
}

function isWorkspaceMuscle(value) {
  return boundedString(value, 64, 1) && !hasControlCharacters(value) && Boolean(value.trim());
}

export function isWorkspaceNotePath(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 180 || value !== value.trim() ||
    value !== value.normalize('NFC') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) ||
    /[\\?#%]|\p{Cc}|\p{Cs}/u.test(value) || !/\.md$/iu.test(value)) {
    return false;
  }
  const segments = value.split('/');
  return segments.every((segment, index) => {
    if (segment.length === 0 || segment.trim().length === 0 || segment.startsWith('.')) return false;
    if (index === segments.length - 1 && segment.slice(0, -3).trim().length === 0) return false;
    return true;
  });
}

export function isWorkspaceControlText(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 4000 || !value.trim()) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) return false;
  }
  return true;
}

function isWorkspaceControlShowData(value) {
  if (!Array.isArray(value) || value.length > workspaceShowDataTopics.length) return false;
  const topics = new Set();
  return value.every((entry) => {
    if (!isObject(entry) || typeof entry.topic !== 'string' ||
      !workspaceShowDataTopics.includes(entry.topic) || topics.has(entry.topic)) return false;
    topics.add(entry.topic);
    const keys = Object.keys(entry);
    switch (entry.topic) {
      case 'note':
        return keys.every((key) => key === 'topic');
      case 'training':
        return keys.every((key) => ['topic', 'periods', 'muscle'].includes(key)) &&
          (entry.periods === undefined || isUniqueEnumArray(entry.periods, workspaceShowDataTopicPeriods.training)) &&
          (entry.muscle === undefined || entry.muscle === true);
      case 'tasks':
        return keys.every((key) => ['topic', 'periods', 'scopes', 'filters'].includes(key)) &&
          (entry.periods === undefined || isUniqueEnumArray(entry.periods, workspaceShowDataTopicPeriods.tasks)) &&
          (entry.scopes === undefined || isUniqueEnumArray(entry.scopes, workspaceShowDataScopes)) &&
          (entry.filters === undefined || isUniqueEnumArray(entry.filters, ['overdue']));
      case 'calendar':
        return keys.every((key) => ['topic', 'periods', 'filters'].includes(key)) &&
          (entry.periods === undefined || isUniqueEnumArray(entry.periods, workspaceShowDataTopicPeriods.calendar)) &&
          (entry.filters === undefined || isUniqueEnumArray(entry.filters, ['free']));
      case 'steps':
      case 'sleep':
      case 'usage':
        return keys.every((key) => ['topic', 'periods'].includes(key)) &&
          (entry.periods === undefined || isUniqueEnumArray(entry.periods, workspaceShowDataTopicPeriods[entry.topic]));
      default:
        return false;
    }
  });
}

function isWorkspaceControlEntries(value, max, isV2) {
  if (!Array.isArray(value) || value.length > max) return false;
  const refs = new Set();
  const allowedKeys = isV2 ? ['ref', 'label', 'actions', 'checked'] : ['ref', 'label', 'actions'];
  const allowedActions = isV2 ? workspaceControlActions : workspaceControlV1Actions;
  const maxActions = isV2 ? workspaceControlMaxV2Actions : workspaceControlV1Actions.length;
  return value.every((entry) => {
    if (!isObject(entry) || !Object.keys(entry).every((key) => allowedKeys.includes(key)) ||
      typeof entry.ref !== 'string' || !workspaceControlTokenPattern.test(entry.ref) || refs.has(entry.ref) ||
      !boundedString(entry.label, 120, 1) || hasControlCharacters(entry.label) || !entry.label.trim() ||
      !Array.isArray(entry.actions) || entry.actions.length < 1 || entry.actions.length > maxActions ||
      new Set(entry.actions).size !== entry.actions.length ||
      !entry.actions.every((action) => allowedActions.includes(action))) return false;
    if (isV2) {
      const hasEnable = entry.actions.includes('enable');
      const hasDisable = entry.actions.includes('disable');
      const hasChecked = Object.hasOwn(entry, 'checked');
      if (hasEnable !== hasDisable) return false;
      if (hasEnable ? typeof entry.checked !== 'boolean' : hasChecked) return false;
    }
    refs.add(entry.ref);
    return true;
  });
}

/**
 * What the focused Windows surface offers for context-aware control: visible targets in display order and recent
 * items, most recent first. Refs are opaque, per client and valid for this revision only.
 */
export function isWorkspaceControlContext(value) {
  if (!isObject(value)) return false;
  const hasVersion = Object.hasOwn(value, 'version');
  if (hasVersion && value.version !== 2) return false;
  const isV2 = hasVersion;
  const allowedKeys = isV2
    ? ['version', 'revision', 'surface', 'targets', 'recent', 'showData']
    : ['revision', 'surface', 'targets', 'recent'];
  return Object.keys(value).every((key) => allowedKeys.includes(key)) &&
    typeof value.revision === 'string' && workspaceControlTokenPattern.test(value.revision) &&
    typeof value.surface === 'string' && workspaceControlSurfacePattern.test(value.surface) &&
    isWorkspaceControlEntries(value.targets, 40, isV2) &&
    isWorkspaceControlEntries(value.recent, 10, isV2) &&
    (!isV2 || value.showData === undefined || isWorkspaceControlShowData(value.showData));
}

const workspaceControlShowDataSchema = object({
  topic: { type: 'string', enum: [...workspaceShowDataTopics] },
  periods: { type: 'array', minItems: 1, maxItems: workspaceShowDataPeriods.length, uniqueItems: true, items: { type: 'string', enum: [...workspaceShowDataPeriods] } },
  scopes: { type: 'array', minItems: 1, maxItems: workspaceShowDataScopes.length, uniqueItems: true, items: { type: 'string', enum: [...workspaceShowDataScopes] } },
  filters: { type: 'array', minItems: 1, maxItems: workspaceShowDataFilters.length, uniqueItems: true, items: { type: 'string', enum: [...workspaceShowDataFilters] } },
  muscle: { type: 'boolean', const: true },
}, ['topic']);
const workspaceControlEntrySchema = object({
  ref: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$', maxLength: 64 },
  label: string(120, 1),
  actions: { type: 'array', minItems: 1, maxItems: workspaceControlMaxV2Actions, uniqueItems: true, items: { type: 'string', enum: [...workspaceControlActions] } },
  checked: { type: 'boolean' },
}, ['ref', 'label', 'actions']);
export const workspaceControlContextSchema = Object.freeze(object({
  version: { type: 'integer', const: 2 },
  revision: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$', maxLength: 64 },
  surface: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,39}$', maxLength: 40 },
  targets: array(workspaceControlEntrySchema, 40),
  recent: array(workspaceControlEntrySchema, 10),
  showData: array(workspaceControlShowDataSchema, workspaceShowDataTopics.length),
}, ['revision', 'surface', 'targets', 'recent']));

export function isWorkspaceSnapshot(value) {
  return isObject(value) &&
    Object.keys(value).every((key) => ['windows', 'contextPanelOpen', 'frame', 'view', 'device', 'controlContext'].includes(key)) &&
    (value.device === undefined || isWorkspaceDevice(value.device)) &&
    (value.controlContext === undefined || isWorkspaceControlContext(value.controlContext)) &&
    Array.isArray(value.windows) && value.windows.length <= 32 &&
    value.windows.every((window) => isObject(window) &&
      Object.keys(window).every((key) =>
        ['viewId', 'title', 'state', 'placement', 'region', 'pinned', 'front', 'content', 'selection'].includes(key)) &&
      typeof window.viewId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(window.viewId) &&
      boundedString(window.title, 200, 1) &&
      (window.state === undefined || ['open', 'minimised'].includes(window.state)) &&
      (window.placement === undefined || workspaceWindowPlacements.includes(window.placement)) &&
      (!Object.hasOwn(window, 'region') ||
        window.placement === 'region' && workspaceWindowRegions.includes(window.region)) &&
      (window.pinned === undefined || typeof window.pinned === 'boolean') &&
      (window.front === undefined || typeof window.front === 'boolean') &&
      (window.content === undefined || typeof window.content === 'string' &&
        new TextEncoder().encode(window.content).byteLength <= 8 * 1024) &&
      (window.selection === undefined || typeof window.selection === 'string' &&
        new TextEncoder().encode(window.selection).byteLength <= 2 * 1024)) &&
    typeof value.contextPanelOpen === 'boolean' &&
    (value.frame === undefined || isHtmlArtifactFrame(value.frame)) &&
    (value.view === undefined || isWorkspaceView(value.view));
}

export const workspaceCommandSchema = Object.freeze({
  type: 'object',
  properties: {
    commandId: workspaceCommandId,
    target: { enum: workspaceCommandTargets },
    operation: { type: 'string', enum: ['create', 'update', 'show', 'close', 'minimise', 'restore', 'focus', 'move', 'resize', 'layout', 'context-panel', 'navigate', 'conversation', 'session', 'voice-window', 'place', 'arrange', 'minimise-all', 'restore-all', 'close-all', 'pin', 'unpin', 'control'] },
    page: { type: 'string', enum: [...workspaceNavigationPages] },
    section: { type: 'string', enum: [...workspaceSettingsSections] },
    taskId: { type: 'string', pattern: '^[1-9][0-9]{0,18}$', maxLength: 19 },
    issueNumber: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    viewId: workspaceViewIdSchema,
    region: { enum: workspaceWindowRegions },
    layout: { enum: workspaceArrangeLayouts },
    viewIds: { type: 'array', minItems: 1, maxItems: 8, items: workspaceViewIdSchema, uniqueItems: true },
    view: workspaceModelViewSchema,
    x: { type: 'number', minimum: 0, maximum: 1 },
    y: { type: 'number', minimum: 0, maximum: 1 },
    width: { type: 'number', minimum: 0.32, maximum: 0.92 },
    height: { type: 'number', minimum: 0.34, maximum: 0.92 },
    arrangement: { enum: ['tiled', 'layered'] },
    action: { enum: ['open', 'close', 'toggle', 'show', 'hide', 'voice', 'camera', 'previous', 'next', 'select', 'resume'] },
    value: { type: 'string', enum: ['end', 'front', 'rear', 'off'] },
    revision: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$', maxLength: 64 },
    ref: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$', maxLength: 64 },
  },
  required: ['commandId', 'operation'],
  additionalProperties: false,
});

const routePattern = /^\/(?:$|factory\/tasks\/[1-9]\d{0,18}|factory\/(?:projects|releases)\/[1-9]\d{0,15}|usage|settings)(?:\?[^#]*)?$/;
const taskRoutePattern = /^\/factory\/tasks\/([1-9]\d{0,18})(?:\?[^#]*)?$/;
const linkHosts = new Set(['github.com', 'learn.microsoft.com']);
const imageHosts = new Set(['github.com', 'raw.githubusercontent.com', 'avatars.githubusercontent.com']);

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value, max, min = 0) {
  return typeof value === 'string' && value.length >= min && value.length <= max;
}

function hasControlCharacters(value) {
  return Array.from(value).some((character) => {
    const code = character.codePointAt(0);
    return code < 32 || code === 127;
  });
}

function isManagedProviderCause(value) {
  if (!isObject(value) || Object.keys(value).length === 0) return false;
  return Object.entries(value).every(([key, field]) => {
    if (key === 'httpStatus') return Number.isInteger(field) && field >= 100 && field <= 599;
    if (key === 'code' || key === 'param') {
      return typeof field === 'string' && /^[a-z0-9_.]{1,48}(?![\s\S])/u.test(field);
    }
    return key === 'exceptionType' && typeof field === 'string' &&
      /^[A-Za-z_][A-Za-z0-9_]{0,47}(?![\s\S])/u.test(field);
  });
}

export function isSystemSmokeStatus(value) {
  if (!isObject(value) || Object.keys(value).some((key) => !['checkedAt', 'entries'].includes(key)) ||
      !Array.isArray(value.entries) || value.entries.length !== systemSmokeCheckIds.length) return false;
  const validTime = (time) => {
    if (!boundedString(time, 30, 20) || !Number.isFinite(Date.parse(time))) return false;
    try { return new Date(time).toISOString() === time; } catch { return false; }
  };
  if (!validTime(value.checkedAt)) return false;
  return value.entries.every((entry, index) =>
    isObject(entry) &&
    Object.keys(entry).every((key) => ['id', 'status', 'checkedAt', 'reason', 'providerCause'].includes(key)) &&
    Object.keys(entry).length === 3 + (entry.reason === undefined ? 0 : 1) +
      (entry.providerCause === undefined ? 0 : 1) &&
    entry.id === systemSmokeCheckIds[index] &&
    ['ok', 'degraded', 'down', 'unknown'].includes(entry.status) &&
    (entry.reason === undefined ||
      (['degraded', 'down'].includes(entry.status) &&
        boundedString(entry.reason, 120, 1) && !hasControlCharacters(entry.reason))) &&
    (entry.providerCause === undefined ||
      (entry.id.startsWith('chat_') && entry.id !== 'chat_canary' &&
        ['managed_policy_turn_failed', 'managed_policy_setup_failed', 'managed_response_failed'].includes(entry.reason) &&
        isManagedProviderCause(entry.providerCause))) &&
    validTime(entry.checkedAt));
}

function safeHttpsUrl(value, hosts, trustedBlobHost) {
  if (!boundedString(value, 2_000, 1)) return false;
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    const blobHostIsTrusted = typeof trustedBlobHost === 'string' &&
      /^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/.test(trustedBlobHost);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      (hosts.has(hostname) || (hosts === linkHosts &&
        (hostname === 'azure.com' || hostname.endsWith('.azure.com'))) ||
        (blobHostIsTrusted && hostname === trustedBlobHost));
  } catch {
    return false;
  }
}

function validAction(value, registeredTools) {
  if (!isObject(value) || !generatedViewActionTypes.includes(value.type)) return false;
  switch (value.type) {
    case 'open-route': {
      if (!boundedString(value.route, 200, 1)) return false;
      const taskRoute = taskRoutePattern.exec(value.route);
      return Object.keys(value).every((key) => ['type', 'route'].includes(key)) &&
        routePattern.test(value.route) && !value.route.includes('\\') &&
        (!taskRoute || BigInt(taskRoute[1]) <= maxSqlBigInt);
    }
    case 'open-link':
      return Object.keys(value).every((key) => ['type', 'url', 'label'].includes(key)) &&
        safeHttpsUrl(value.url, linkHosts) && boundedString(value.label, 200, 1);
    case 'call-tool':
      return Object.keys(value).every((key) => ['type', 'tool'].includes(key)) &&
        typeof value.tool === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value.tool) &&
        (registeredTools === undefined || registeredTools.includes(value.tool));
    case 'window':
      return Object.keys(value).every((key) => ['type', 'operation', 'windowId', 'x', 'y', 'width', 'height'].includes(key)) &&
        boundedString(value.windowId, 64, 1) && (
          ['focus', 'minimise', 'restore', 'close'].includes(value.operation) &&
            !['x', 'y', 'width', 'height'].some((key) => key in value) ||
          value.operation === 'move' &&
            typeof value.x === 'number' && Number.isFinite(value.x) && value.x >= 0 && value.x <= 10_000 &&
            typeof value.y === 'number' && Number.isFinite(value.y) && value.y >= 0 && value.y <= 10_000 &&
            !['width', 'height'].some((key) => key in value) ||
          value.operation === 'resize' &&
            typeof value.width === 'number' && Number.isFinite(value.width) && value.width > 0 && value.width <= 10_000 &&
            typeof value.height === 'number' && Number.isFinite(value.height) && value.height > 0 && value.height <= 10_000 &&
            ['x', 'y'].every((key) => value[key] === undefined ||
              (typeof value[key] === 'number' && Number.isFinite(value[key]) && value[key] >= 0 && value[key] <= 10_000))
        );
    default:
      return false;
  }
}

function validTimelineDate(value) {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4}-\d{2}-\d{2})(?:[tT ](\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)([zZ]|([+-])(\d{2}):(\d{2})))?$/.exec(value);
  if (!match) return false;
  const date = new Date(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== match[1]) return false;
  if (match[2] === undefined) return true;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = Number(match[4]);
  const offsetHour = Number(match[7] ?? 0);
  const offsetMinute = Number(match[8] ?? 0);
  if (hour > 23 || minute > 59 || offsetHour > 23 || offsetMinute > 59) return false;
  if (second < 60) return true;
  const sign = match[6] === '-' ? -1 : 1;
  const utcMinute = minute - offsetMinute * sign;
  const utcHour = hour - offsetHour * sign - (utcMinute < 0 ? 1 : 0);
  return second < 61 && (utcHour === 23 || utcHour === -1) && (utcMinute === 59 || utcMinute === -1);
}

function validSource(source) {
  if (!isObject(source) || ![
    'now', 'factory.tasks', 'factory.projects', 'usage', 'image_generation', 'html_generation', 'research', 'knowledge_graph',
  ].includes(source.id) ||
    !['running', 'complete', 'partial', 'unavailable'].includes(source.status) ||
    Object.keys(source).some((key) => !['id', 'status', 'updatedAt', 'reason', 'page'].includes(key))) return false;
  if (source.updatedAt !== undefined && (typeof source.updatedAt !== 'string' || Number.isNaN(Date.parse(source.updatedAt)))) return false;
  if (source.reason !== undefined && !boundedString(source.reason, 500)) return false;
  if (source.page !== undefined) {
    const { limit, offset, total, nextOffset } = source.page ?? {};
    if (!isObject(source.page) || Object.keys(source.page).some((key) => !['limit', 'offset', 'total', 'nextOffset'].includes(key)) ||
      !Number.isInteger(limit) || limit < 1 || limit > 1_000 ||
      !Number.isInteger(offset) || offset < 0 || offset > 10_000 ||
      (total !== undefined && (!Number.isInteger(total) || total < 0 || total > 1_000_000)) ||
      !(nextOffset === null || (Number.isInteger(nextOffset) && nextOffset >= 0 && nextOffset <= 10_000)) ||
      (nextOffset !== null && nextOffset !== offset + limit) ||
      (total !== undefined && (offset > total || (nextOffset !== null && nextOffset >= total) ||
        (nextOffset === null && offset + limit < total)))) return false;
  }
  return true;
}

function validData(renderer, data, trustedBlobHost, chartInput = false) {
  if (!isObject(data)) return false;
  switch (renderer) {
    case 'table':
      return Object.keys(data).every((key) => ['columns', 'rows'].includes(key)) &&
        Array.isArray(data.columns) && data.columns.length > 0 && data.columns.length <= 20 &&
        data.columns.every((column) => boundedString(column, 80, 1)) &&
        Array.isArray(data.rows) && data.rows.length <= rowLimit &&
        data.rows.every((row) => Array.isArray(row) && row.length === data.columns.length &&
          row.every((cell) => cell === null || typeof cell === 'boolean' ||
            (typeof cell === 'number' && Number.isFinite(cell)) ||
            (typeof cell === 'string' && cell.length <= 2_000)));
    case 'list':
      return Object.keys(data).every((key) => key === 'items') && Array.isArray(data.items) &&
        data.items.length <= rowLimit && data.items.every((item) => isObject(item) &&
          Object.keys(item).every((key) => ['title', 'description', 'details', 'action'].includes(key)) &&
          boundedString(item.title, 200, 1) &&
          (item.description === undefined || boundedString(item.description, 2_000)) &&
          (item.details === undefined || (Array.isArray(item.details) && item.details.length <= 10 &&
            item.details.every((detail) => isObject(detail) &&
              Object.keys(detail).every((key) => ['label', 'value'].includes(key)) &&
              boundedString(detail.label, 100, 1) && boundedString(detail.value, 2_000)))) &&
          (item.action === undefined || (isObject(item.action) &&
            ['open-route', 'open-link'].includes(item.action.type) && validAction(item.action))));
    case 'map':
      return isAppleMapsView(data);
    case 'calendar-schedule':
      return Object.keys(data).every((key) => ['viewId', 'timeZone', 'range', 'complete', 'events'].includes(key)) &&
        typeof data.viewId === 'string' && isScheduleData(data);
    case 'detail':
      return Object.keys(data).every((key) => key === 'fields') && Array.isArray(data.fields) &&
        data.fields.length <= 100 && data.fields.every((field) => isObject(field) &&
          Object.keys(field).every((key) => ['label', 'value'].includes(key)) &&
          boundedString(field.label, 100, 1) && boundedString(field.value, 2_000));
    case 'text':
      return Object.keys(data).every((key) => ['format', 'content'].includes(key)) &&
        ['plain', 'markdown'].includes(data.format) && boundedString(data.content, 10_000);
    case 'timeline':
      return Object.keys(data).every((key) => key === 'events') && Array.isArray(data.events) &&
        data.events.length <= rowLimit && data.events.every((event) => isObject(event) &&
          Object.keys(event).every((key) => ['at', 'label', 'title', 'description'].includes(key)) &&
          (event.at !== undefined || event.label !== undefined) &&
          (event.at === undefined || validTimelineDate(event.at)) &&
          (event.label === undefined || typeof event.label === 'string' &&
            event.label.length > 0 && Array.from(event.label).length <= 40) &&
          boundedString(event.title, 200, 1) &&
          (event.description === undefined || boundedString(event.description, 2_000)));
    case 'chart': {
      if (chartInput && 'forecastId' in data) {
        return Object.keys(data).length === 1 && typeof data.forecastId === 'string' && new RegExp(forecastId).test(data.forecastId);
      }
      if (Object.keys(data).some((key) => !['kind', 'series'].includes(key)) ||
        !['line', 'bar', 'area'].includes(data.kind) || !Array.isArray(data.series) ||
        data.series.length < 1 || data.series.length > 5) return false;
      let points = 0;
      for (const series of data.series) {
        if (!isObject(series) || Object.keys(series).some((key) => !['name', 'points'].includes(key)) ||
          !boundedString(series.name, 100, 1) || !Array.isArray(series.points)) return false;
        points += series.points.length;
        if (points > 1_000 || series.points.some((point) => !isObject(point) ||
          Object.keys(point).some((key) => !['x', 'y'].includes(key)) ||
          !((typeof point.x === 'number' && Number.isFinite(point.x)) || boundedString(point.x, 200)) ||
          !(Number.isFinite(point.y) || (chartInput && point.y === null)))) return false;
      }
      return true;
    }
    case 'task-card':
      return Object.keys(data).every((key) => ['id', 'title', 'state', 'summary'].includes(key)) &&
        boundedString(data.id, 64, 1) && boundedString(data.title, 200, 1) &&
        boundedString(data.state, 50, 1) &&
        (data.summary === undefined || boundedString(data.summary, 2_000));
    case 'status':
      return Object.keys(data).every((key) => ['label', 'value', 'state'].includes(key)) &&
        boundedString(data.label, 100, 1) && ['ok', 'warning', 'error', 'unknown'].includes(data.state) &&
        (data.value === undefined || boundedString(data.value, 500));
    case 'image':
      return Object.keys(data).every((key) => key === 'images') && Array.isArray(data.images) &&
        data.images.length <= 10 && data.images.every((image) => isObject(image) &&
          Object.keys(image).every((key) => ['url', 'alt'].includes(key)) &&
          safeHttpsUrl(image.url, imageHosts, trustedBlobHost) && boundedString(image.alt, 500, 1));
    case 'html-app':
      return Object.keys(data).length === 1 &&
        typeof data.artifactId === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(data.artifactId);
    case 'knowledge-graph':
      return Object.keys(data).every((key) => ['query', 'highlight'].includes(key)) &&
        boundedString(data.query, 500, 1) && /\S/u.test(data.query) &&
        Array.isArray(data.highlight) && data.highlight.length <= 50 &&
        data.highlight.every((id) => typeof id === 'string' && /^[0-9a-f]{64}$/u.test(id)) &&
        new Set(data.highlight).size === data.highlight.length;
    case 'code':
      return isGeneratedCodeData(data);
    default:
      return false;
  }
}

export function isGeneratedCodeData(value) {
  if (!isObject(value) || Object.keys(value).some((key) =>
    !['repo', 'path', 'ref', 'language', 'content', 'startLine', 'highlight', 'query'].includes(key)) ||
    !boundedString(value.repo, 200, 1) || !/\S/u.test(value.repo) ||
    !boundedString(value.path, 2_048, 1) || !/\S/u.test(value.path) ||
    !boundedString(value.content, 200_000)) return false;
  for (const [key, limit] of [['ref', 200], ['language', 64], ['query', 500]]) {
    if (value[key] !== undefined && (!boundedString(value[key], limit, 1) || !/\S/u.test(value[key]))) return false;
  }
  const lineCount = value.content.split(/\r\n|\r|\n/u).length;
  const startLine = value.startLine ?? 1;
  const endLine = startLine + lineCount - 1;
  if (lineCount > 400 || !Number.isSafeInteger(startLine) || startLine < 1 ||
    !Number.isSafeInteger(endLine) || value.startLine === null) return false;
  return value.highlight === undefined || (Array.isArray(value.highlight) && value.highlight.length <= 400 &&
    value.highlight.every((range) => isObject(range) &&
      Object.keys(range).every((key) => ['from', 'to'].includes(key)) &&
      Number.isSafeInteger(range.from) && Number.isSafeInteger(range.to) &&
      range.from >= startLine && range.to >= range.from && range.to <= endLine));
}

export function isGeneratedView(value, options = {}) {
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return false;
  }
  if (serialized === undefined || new TextEncoder().encode(serialized).byteLength > maxBytes ||
    !isObject(value) || Object.keys(value).some((key) =>
      !['version', 'title', 'renderer', 'source', 'data', 'actions'].includes(key))) return false;
  if (value.version !== generatedViewVersion || !generatedViewRenderers.includes(value.renderer) ||
    !boundedString(value.title, 200, 1) || !validSource(value.source) ||
    !validData(value.renderer, value.data, options.trustedBlobHost, options[workspaceChartInput]) ||
    (value.actions !== undefined && (!Array.isArray(value.actions) || value.actions.length > 10 ||
      !value.actions.every((action) => validAction(action, options.registeredTools))))) return false;
  return true;
}

export const chatBlockInputSchema = createChatBlockInputSchema(modelViewSchema);
export const isChatBlock = createChatBlockValidator(isGeneratedView);

function validHtml(value) {
  if (!boundedString(value, htmlArtifactByteLimit, 1) ||
      new TextEncoder().encode(value).byteLength > htmlArtifactByteLimit ||
      /<base\b/i.test(value) || /<script\b[^>]*\bsrc\s*=/i.test(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function validIsoDateTime(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function isValidIanaTimeZone(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 64 || !ianaTimeZonePattern.test(value)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function localCalendarDay(ms, formatter) {
  const parts = formatter.formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
  }
  return { year, month, day };
}

function sameCalendarDay(left, right) {
  return left.year === right.year && left.month === right.month && left.day === right.day;
}

function nextCalendarDay({ year, month, day }) {
  const next = new Date(0);
  next.setUTCFullYear(year, month - 1, day + 1);
  return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
}

function isOneLocalDayRange(timeZone, startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) ||
    endMs <= startMs || endMs - startMs > workspaceCalendarAvailabilityMaxDayMs) return false;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'gregory',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const startDay = localCalendarDay(startMs, formatter);
  const beforeStart = localCalendarDay(startMs - 1, formatter);
  const endDay = localCalendarDay(endMs, formatter);
  const beforeEnd = localCalendarDay(endMs - 1, formatter);
  return !sameCalendarDay(beforeStart, startDay) &&
    sameCalendarDay(beforeEnd, startDay) &&
    sameCalendarDay(endDay, nextCalendarDay(startDay));
}

export function isWorkspaceCalendarAvailability(value) {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 5 ||
    !keys.every((key) => ['timeZone', 'start', 'end', 'minimumMinutes', 'slots'].includes(key))) return false;
  if (!isValidIanaTimeZone(value.timeZone) ||
    !validIsoDateTime(value.start) || !validIsoDateTime(value.end)) return false;
  if (typeof value.minimumMinutes !== 'number' || !Number.isInteger(value.minimumMinutes) ||
    value.minimumMinutes < workspaceCalendarAvailabilityMinMinutes ||
    value.minimumMinutes > workspaceCalendarAvailabilityMaxMinutes) return false;
  const startMs = Date.parse(value.start);
  const endMs = Date.parse(value.end);
  if (!isOneLocalDayRange(value.timeZone, startMs, endMs)) return false;
  if (!Array.isArray(value.slots) || value.slots.length > workspaceCalendarAvailabilityMaxSlots) return false;
  const minDurationMs = value.minimumMinutes * 60_000;
  let previousEndMs = -Infinity;
  for (const slot of value.slots) {
    if (!isObject(slot)) return false;
    const slotKeys = Object.keys(slot);
    if (slotKeys.length !== 2 || !Object.hasOwn(slot, 'start') || !Object.hasOwn(slot, 'end')) return false;
    if (!validIsoDateTime(slot.start) || !validIsoDateTime(slot.end)) return false;
    const slotStartMs = Date.parse(slot.start);
    const slotEndMs = Date.parse(slot.end);
    if (slotStartMs < startMs || slotEndMs > endMs) return false;
    if (slotEndMs - slotStartMs < minDurationMs) return false;
    if (slotStartMs < previousEndMs) return false;
    previousEndMs = slotEndMs;
  }
  return true;
}

export function isWorkspaceItem(value) {
  return isObject(value) && Object.keys(value).length === 6 &&
    /^[a-z_]+:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value.id) &&
    workspaceItemKinds.includes(value.kind) && value.id.startsWith(`${value.kind}:`) &&
    boundedString(value.title, 200, 1) && value.title === value.title.trim() &&
    validIsoDateTime(value.createdAt) && boundedString(value.promptSummary, 500, 1) &&
    value.promptSummary === value.promptSummary.trim() && typeof value.pinned === 'boolean';
}
export const isFolioItem = isWorkspaceItem;

export function isHtmlArtifact(value) {
  if (!isObject(value) || Object.keys(value).some((key) =>
    !['id', 'kind', 'title', 'html', 'sources', 'createdAt', 'pinned', 'version'].includes(key)) ||
    value.version !== undefined && (!Number.isSafeInteger(value.version) || value.version < 1 || value.version > 2_147_483_647) ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value.id) ||
    value.kind !== 'html' || !boundedString(value.title, 200, 1) ||
    value.title !== value.title.trim() || !validHtml(value.html) ||
    !Array.isArray(value.sources) || value.sources.length > 50 ||
    !validIsoDateTime(value.createdAt) ||
    typeof value.pinned !== 'boolean') return false;
  const urls = new Set();
  return value.sources.every((source) => {
    if (!isObject(source) || Object.keys(source).some((key) => !['title', 'url'].includes(key)) ||
        !boundedString(source.title, 200, 1) || source.title !== source.title.trim() ||
        !boundedString(source.url, 2_048, 1) || source.url !== source.url.trim()) return false;
    try {
      const url = new URL(source.url);
      if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.port ||
          urls.has(url.href)) return false;
      urls.add(url.href);
      return true;
    } catch {
      return false;
    }
  });
}

export function isHtmlArtifactFrame(value) {
  if (!isObject(value) ||
      Object.keys(value).some((key) => ![
        'widthPx', 'heightPx', 'device', 'theme', 'reducedMotion', 'density',
        'designTokens', 'fonts', 'layout', 'pinned',
      ].includes(key)) ||
      !Number.isInteger(value.widthPx) || value.widthPx < 1 || value.widthPx > 8192 ||
      !Number.isInteger(value.heightPx) || value.heightPx < 1 || value.heightPx > 8192 ||
      !['desktop', 'phone'].includes(value.device) || !['dark', 'light'].includes(value.theme) ||
      typeof value.reducedMotion !== 'boolean' ||
      !['compact', 'comfortable', 'spacious'].includes(value.density) ||
      !isObject(value.designTokens) || Object.keys(value.designTokens).length > 64 ||
      Object.entries(value.designTokens).some(([key, token]) =>
        !/^--[a-z][a-z0-9-]{0,63}$/.test(key) || !boundedString(token, 200, 1)) ||
      !isObject(value.fonts) || Object.keys(value.fonts).length !== 3 ||
      !['body', 'heading', 'mono'].every((key) => boundedString(value.fonts[key], 120, 1)) ||
      Object.keys(value.fonts).some((key) => !['body', 'heading', 'mono'].includes(key)) ||
      !['tiled', 'layered'].includes(value.layout) || typeof value.pinned !== 'boolean') return false;
  return true;
}

export function isValidHtmlArtifactHtml(value) {
  return validHtml(value);
}

export const workspacePinSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    viewId: workspaceViewIdSchema,
    view: generatedViewSchema,
    pinnedAt: dateTime,
  }),
  required: Object.freeze(['viewId', 'view', 'pinnedAt']),
  additionalProperties: false,
});

export const workspacePinPutSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({ view: generatedViewSchema }),
  required: Object.freeze(['view']),
  additionalProperties: false,
});

export const workspacePinResponseSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({ pin: workspacePinSchema }),
  required: Object.freeze(['pin']),
  additionalProperties: false,
});

export const workspacePinsResponseSchema = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    pins: Object.freeze({ type: 'array', maxItems: 20, items: workspacePinSchema }),
  }),
  required: Object.freeze(['pins']),
  additionalProperties: false,
});

export function isWorkspacePin(value, options = {}) {
  return isObject(value) && Object.keys(value).length === 3 &&
    typeof value.viewId === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value.viewId) &&
    isGeneratedView(value.view, options) && validIsoDateTime(value.pinnedAt);
}

export function isWorkspacePinsResponse(value, options = {}) {
  return isObject(value) && Object.keys(value).length === 1 &&
    Array.isArray(value.pins) && value.pins.length <= 20 && value.pins.every((pin) => isWorkspacePin(pin, options));
}

export function isWorkspaceCommand(value, options = {}) {
  if (!isObject(value) ||
    typeof value.commandId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.commandId)) return false;
  const hasOnly = (...keys) => Object.keys(value).every((key) => ['commandId', 'operation', 'target', ...keys].includes(key));
  if (value.target !== undefined && !workspaceCommandTargets.includes(value.target)) return false;
  switch (value.operation) {
    case 'current-location':
      return hasOnly() && value.target === 'phone';
    case 'message-draft': {
      if (!hasOnly('messageId', 'sessionId', 'grantId', 'recipient', 'body', 'action', 'revision') || value.target !== 'phone' ||
          ![value.messageId, value.sessionId].every(id => typeof id === 'string' && /^[1-9]\d{0,18}$/u.test(id)) ||
          (value.grantId !== undefined && (typeof value.grantId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/u.test(value.grantId)))) return false;
      const { action, revision, recipient, body } = value;
      if (recipient !== undefined && (typeof recipient !== 'string' || !recipient.trim() || recipient.length > 256 || /\p{Cc}/u.test(recipient))) return false;
      if (body !== undefined && (typeof body !== 'string' || !body.trim() || body.length > 20000)) return false;
      if (action === undefined) return revision === undefined && !!recipient && !!body;
      if (!draftRevision(revision)) return false;
      if (action === 'revise') return !!recipient || !!body;
      return (action === 'approve' || action === 'cancel') && recipient === undefined && body === undefined;
    }
    case 'apple-maps': {
      const keys = Object.keys(appleMapsQuerySchema.properties);
      const query = Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
      return hasOnly('speakResult', ...keys) && value.target === 'phone' &&
        (value.speakResult === undefined || typeof value.speakResult === 'boolean') && isAppleMapsQuery(query);
    }
    case 'navigate':
      return hasOnly('page', 'section', 'taskId', 'issueNumber') && workspaceNavigationPages.includes(value.page) &&
        (value.section === undefined ||
          value.page === 'settings' && workspaceSettingsSections.includes(value.section)) &&
        (value.taskId === undefined || value.page === 'factory' && isTaskEventId(value.taskId)) &&
        (value.issueNumber === undefined ||
          value.page === 'factory' && Number.isSafeInteger(value.issueNumber) && value.issueNumber > 0);
    case 'voice-window':
      return hasOnly('action') && (value.target === undefined || value.target === 'phone') &&
        ['previous', 'next', 'close'].includes(value.action);
    case 'control': {
      if (typeof value.revision !== 'string' || !workspaceControlTokenPattern.test(value.revision) ||
        typeof value.ref !== 'string' || !workspaceControlTokenPattern.test(value.ref) ||
        typeof value.action !== 'string' || !workspaceControlActions.includes(value.action)) return false;
      const isExtended = workspaceControlExtendedActions.includes(value.action);
      if (isExtended && value.target !== undefined && value.target !== 'desktop') return false;
      if (value.action === 'append') {
        return hasOnly('revision', 'ref', 'action', 'text') && isWorkspaceControlText(value.text);
      }
      if (value.action === 'replace') {
        return hasOnly('revision', 'ref', 'action', 'match', 'text') &&
          isWorkspaceControlText(value.match) && isWorkspaceControlText(value.text);
      }
      if (value.action === 'move-before' || value.action === 'move-after') {
        return hasOnly('revision', 'ref', 'action', 'relativeRef') &&
          typeof value.relativeRef === 'string' && workspaceControlTokenPattern.test(value.relativeRef) &&
          value.relativeRef !== value.ref;
      }
      return hasOnly('revision', 'ref', 'action');
    }
    case 'show-data': {
      if (value.target !== undefined && value.target !== 'desktop') return false;
      switch (value.topic) {
        case 'note':
          return hasOnly('topic', 'notePath') && isWorkspaceNotePath(value.notePath);
        case 'training':
          return hasOnly('topic', 'period', 'muscle') &&
            (value.period === undefined || workspaceShowDataTopicPeriods.training.includes(value.period)) &&
            (value.muscle === undefined || isWorkspaceMuscle(value.muscle));
        case 'tasks':
          return hasOnly('topic', 'period', 'scope', 'filter') &&
            (value.period === undefined || workspaceShowDataTopicPeriods.tasks.includes(value.period)) &&
            (value.scope === undefined || workspaceShowDataScopes.includes(value.scope)) &&
            (value.filter === undefined || value.filter === 'overdue') &&
            !(value.period !== undefined && value.filter === 'overdue');
        case 'calendar':
          if (value.filter === 'free') {
            return hasOnly('topic', 'period', 'filter', 'availability') &&
              workspaceShowDataCalendarFreePeriods.includes(value.period) &&
              isWorkspaceCalendarAvailability(value.availability);
          }
          return hasOnly('topic', 'period', 'filter') &&
            (value.period === undefined || workspaceShowDataTopicPeriods.calendar.includes(value.period)) &&
            value.filter === undefined;
        case 'steps':
        case 'sleep':
        case 'usage':
          return hasOnly('topic', 'period') &&
            (value.period === undefined || workspaceShowDataTopicPeriods[value.topic].includes(value.period));
        default:
          return false;
      }
    }
    case 'conversation':
      return hasOnly('action') && ['show', 'hide'].includes(value.action);
    case 'session':
      return hasOnly('action', 'value') && (
        value.action === 'voice' && value.value === 'end' ||
        value.action === 'camera' && ['front', 'rear', 'off'].includes(value.value));
    case 'create':
    case 'update':
      return hasOnly('viewId', 'view') &&
        typeof value.viewId === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value.viewId) &&
        isGeneratedView(value.view, options) &&
        (value.view.renderer !== 'calendar-schedule' || value.view.data.viewId === value.viewId);
    case 'show':
    case 'close':
    case 'minimise':
    case 'restore':
    case 'focus':
      return hasOnly('viewId') &&
        typeof value.viewId === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value.viewId);
    case 'place':
      return hasOnly('viewId', 'region') &&
        typeof value.viewId === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value.viewId) &&
        workspaceWindowRegions.includes(value.region);
    case 'arrange':
      return hasOnly('layout', 'viewIds') && workspaceArrangeLayouts.includes(value.layout) &&
        (value.viewIds === undefined || Array.isArray(value.viewIds) && value.viewIds.length >= 1 &&
          value.viewIds.length <= 8 &&
          value.viewIds.every((viewId) => typeof viewId === 'string' &&
            /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(viewId)) &&
          new Set(value.viewIds).size === value.viewIds.length);
    case 'minimise-all':
    case 'restore-all':
    case 'close-all':
      return hasOnly();
    case 'pin':
    case 'unpin':
      return hasOnly('viewId') &&
        typeof value.viewId === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value.viewId);
    case 'move':
      return hasOnly('viewId', 'x', 'y') &&
        typeof value.viewId === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value.viewId) &&
        Number.isFinite(value.x) && value.x >= 0 && value.x <= 1 &&
        Number.isFinite(value.y) && value.y >= 0 && value.y <= 1;
    case 'resize':
      return hasOnly('viewId', 'width', 'height', 'x', 'y') &&
        typeof value.viewId === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value.viewId) &&
        Number.isFinite(value.width) && value.width >= 0.32 && value.width <= 0.92 &&
        Number.isFinite(value.height) && value.height >= 0.34 && value.height <= 0.92 &&
        (value.x === undefined || (Number.isFinite(value.x) && value.x >= 0 && value.x + value.width <= 1)) &&
        (value.y === undefined || (Number.isFinite(value.y) && value.y >= 0 && value.y + value.height <= 1));
    case 'layout':
      return hasOnly('arrangement') && ['tiled', 'layered'].includes(value.arrangement);
    case 'context-panel':
      return value.action === 'open'
        ? hasOnly('action', 'view') && (value.view === undefined || isGeneratedView(value.view, options))
        : ['close', 'toggle'].includes(value.action) && hasOnly('action');
    default:
      return false;
  }
}

const modelWorkspaceOperations = Object.freeze(new Set(workspaceCommandSchema.properties.operation.enum));

/**
 * Validates only commands permitted on the model-facing `workspace_command` tool surface
 * (`workspaceCommandSchema`): excludes server-only `show-data`, v2 extended `control` actions,
 * `current-location`, `message-draft`, and `apple-maps`.
 */
export function isWorkspaceModelCommand(value, options = {}) {
  if (!isObject(value) || typeof value.operation !== 'string' || !modelWorkspaceOperations.has(value.operation)) {
    return false;
  }
  if (value.operation === 'control' &&
    (typeof value.action !== 'string' || !workspaceControlV1Actions.includes(value.action))) {
    return false;
  }
  return isWorkspaceCommand(value, { ...options, [workspaceChartInput]: true }) && value.view?.renderer !== 'calendar-schedule';
}

const workspaceProblemLimit = 3;
const workspaceViewIdPattern = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const workspaceViewIdHint = 'must start with a letter, then letters, digits, _ or - (up to 64 characters)';
const operationShape = (keys, required = keys) => Object.freeze({ keys, required });
const modelWorkspaceOperationShapes = Object.freeze({
  create: operationShape(['viewId', 'view']),
  update: operationShape(['viewId', 'view']),
  show: operationShape(['viewId']),
  close: operationShape(['viewId']),
  minimise: operationShape(['viewId']),
  restore: operationShape(['viewId']),
  focus: operationShape(['viewId']),
  move: operationShape(['viewId', 'x', 'y']),
  resize: operationShape(['viewId', 'width', 'height', 'x', 'y'], ['viewId', 'width', 'height']),
  layout: operationShape(['arrangement']),
  'context-panel': operationShape(['action', 'view'], ['action']),
  navigate: operationShape(['page', 'section', 'taskId', 'issueNumber'], ['page']),
  'voice-window': operationShape(['action']),
  conversation: operationShape(['action']),
  session: operationShape(['action', 'value']),
  place: operationShape(['viewId', 'region']),
  arrange: operationShape(['layout', 'viewIds'], ['layout']),
  'minimise-all': operationShape([]),
  'restore-all': operationShape([]),
  'close-all': operationShape([]),
  pin: operationShape(['viewId']),
  unpin: operationShape(['viewId']),
  control: operationShape(['revision', 'ref', 'action']),
});
const wireWorkspaceOperationShapes = Object.freeze({
  ...modelWorkspaceOperationShapes,
  control: operationShape(['revision', 'ref', 'action', 'text', 'match', 'relativeRef'], ['revision', 'ref', 'action']),
  'show-data': operationShape(['topic', 'period', 'muscle', 'scope', 'filter', 'notePath', 'availability'], ['topic']),
});
const modelWorkspaceKnownExtraKeys = Object.freeze(new Set(Object.keys(workspaceCommandSchema.properties)));
const wireWorkspaceKnownExtraKeys = Object.freeze(new Set([
  ...modelWorkspaceKnownExtraKeys,
  'text', 'match', 'relativeRef', 'topic', 'period', 'muscle', 'scope', 'filter', 'notePath', 'availability',
]));
const modelWorkspaceActionValues = Object.freeze({
  'voice-window': ['previous', 'next', 'close'], conversation: ['show', 'hide'], session: ['voice', 'camera'], 'context-panel': ['open', 'close', 'toggle'],
  control: workspaceControlV1Actions,
});
const wireWorkspaceActionValues = Object.freeze({
  ...modelWorkspaceActionValues,
  control: workspaceControlActions,
});
const workspaceSessionValues = Object.freeze({ voice: ['end'], camera: ['front', 'rear', 'off'] });
const generatedViewKeys = Object.freeze(['version', 'title', 'renderer', 'source', 'data', 'actions']);
const generatedSourceKeys = Object.freeze(['id', 'status', 'updatedAt', 'reason', 'page']);
const generatedViewExample =
  '{"version":1,"title":"...","renderer":"list","source":{"id":"now","status":"complete"},"data":{"items":[{"title":"..."}]}}';
const generatedDataShapes = Object.freeze({
  map: { example: 'Use apple_maps for a result from the iPhone.', keys: Object.keys(appleMapsViewSchema.properties), required: appleMapsViewSchema.required },
  'calendar-schedule': { example: 'The server produces calendar-schedule views from verified calendar reads.', keys: [], required: [] },
  table: { example: '{"columns":["A","B"],"rows":[["x","y"]]}', keys: ['columns', 'rows'], required: ['columns', 'rows'] },
  list: { example: '{"items":[{"title":"..."}]}', keys: ['items'], required: ['items'] },
  detail: { example: '{"fields":[{"label":"...","value":"..."}]}', keys: ['fields'], required: ['fields'] },
  text: { example: '{"format":"plain","content":"..."}', keys: ['format', 'content'], required: ['format', 'content'] },
  timeline: { example: '{"events":[{"at":"2026-01-31","title":"..."}]}', keys: ['events'], required: ['events'] },
  chart: {
    example: '{"kind":"line","series":[{"name":"...","points":[{"x":1,"y":2}]}]}',
    keys: ['kind', 'series'], required: ['kind', 'series'],
  },
  'task-card': {
    example: '{"id":"...","title":"...","state":"..."}',
    keys: ['id', 'title', 'state', 'summary'], required: ['id', 'title', 'state'],
  },
  status: { example: '{"label":"...","state":"ok"}', keys: ['label', 'value', 'state'], required: ['label', 'state'] },
  image: { example: '{"images":[{"url":"https://...","alt":"..."}]}', keys: ['images'], required: ['images'] },
  'html-app': { example: '{"artifactId":"<id of an existing HTML app>"}', keys: ['artifactId'], required: ['artifactId'] },
  'knowledge-graph': {
    example: '{"query":"...","highlight":[]}', keys: ['query', 'highlight'], required: ['query', 'highlight'],
  },
  code: {
    example: '{"repo":"owner/name","path":"src/file.ts","content":"..."}',
    keys: ['repo', 'path', 'ref', 'language', 'content', 'startLine', 'highlight', 'query'],
    required: ['repo', 'path', 'content'],
  },
});

function listText(values, joiner = 'or') {
  return values.length < 2 ? values.join('') : `${values.slice(0, -1).join(', ')} ${joiner} ${values[values.length - 1]}`;
}

const requiredText = (value) => value === undefined ? 'is required, and ' : '';
const countText = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

function stringProblem(value, min, max) {
  return boundedString(value, max, min) ? undefined
    : `${requiredText(value)}must be a string of ${min > 0 ? `${min}-${max}` : `at most ${max}`} characters`;
}

function addWorkspaceProblem(problems, path, problem) {
  if (problem !== undefined && problems.length < workspaceProblemLimit) problems.push({ path, problem });
}

function eachWorkspaceItem(items, problems, visit) {
  for (let index = 0; index < items.length && problems.length < workspaceProblemLimit; index += 1) visit(items[index], index);
}

function workspaceFieldProblem(command, key, wire = false) {
  const value = command[key];
  const range = (min, max) => Number.isFinite(value) && value >= min && value <= max
    ? undefined : `must be a number from ${min} to ${max}`;
  switch (key) {
    case 'viewId':
      return typeof value === 'string' && workspaceViewIdPattern.test(value) ? undefined : workspaceViewIdHint;
    case 'viewIds':
      return Array.isArray(value) && value.length >= 1 && value.length <= 8 && new Set(value).size === value.length &&
        value.every((id) => typeof id === 'string' && workspaceViewIdPattern.test(id))
        ? undefined : 'must be an array of 1-8 different view ids';
    case 'region':
      return workspaceWindowRegions.includes(value) ? undefined : `must be one of ${listText(workspaceWindowRegions)}`;
    case 'layout':
      return workspaceArrangeLayouts.includes(value) ? undefined : `must be one of ${listText(workspaceArrangeLayouts)}`;
    case 'arrangement':
      return ['tiled', 'layered'].includes(value) ? undefined : 'must be tiled or layered';
    case 'page':
      return workspaceNavigationPages.includes(value) ? undefined : `must be one of ${listText(workspaceNavigationPages)}`;
    case 'section':
      if (command.page !== 'settings') return 'is only allowed with page settings';
      return workspaceSettingsSections.includes(value) ? undefined : `must be one of ${listText(workspaceSettingsSections)}`;
    case 'taskId':
      if (command.page !== 'factory') return 'is only allowed with page factory';
      return isTaskEventId(value) ? undefined : 'must be a task id: up to 19 digits, not starting with 0';
    case 'issueNumber':
      if (command.page !== 'factory') return 'is only allowed with page factory';
      return Number.isSafeInteger(value) && value > 0 ? undefined : 'must be a positive whole number';
    case 'width':
      return range(0.32, 0.92);
    case 'height':
      return range(0.34, 0.92);
    case 'x':
    case 'y': {
      if (command.operation === 'move') return range(0, 1);
      if (!Number.isFinite(value) || value < 0) return 'must be a number of at least 0';
      const size = command[key === 'x' ? 'width' : 'height'];
      return Number.isFinite(size) && value + size > 1
        ? `must leave room for ${key === 'x' ? 'width' : 'height'} (${key} plus ${key === 'x' ? 'width' : 'height'} must not exceed 1)`
        : undefined;
    }
    case 'revision':
    case 'ref':
      return typeof value === 'string' && workspaceControlTokenPattern.test(value)
        ? undefined : 'must be the exact value from the current controlContext (1-64 letters, digits, _ or -)';
    case 'relativeRef':
      if (typeof value !== 'string' || !workspaceControlTokenPattern.test(value)) {
        return 'must be the exact sibling ref from the current controlContext (1-64 letters, digits, _ or -)';
      }
      return value === command.ref ? 'must differ from ref' : undefined;
    case 'text':
    case 'match':
      return isWorkspaceControlText(value)
        ? undefined : 'must be 1-4000 nonblank characters (LF, CR and tab allowed, no other control characters)';
    case 'topic':
      return workspaceShowDataTopics.includes(value) ? undefined : `must be one of ${listText(workspaceShowDataTopics)}`;
    case 'period': {
      if (command.topic === 'calendar' && command.filter === 'free') {
        return workspaceShowDataCalendarFreePeriods.includes(value)
          ? undefined : `must be ${listText(workspaceShowDataCalendarFreePeriods)} for topic calendar with filter free`;
      }
      const topicPeriods = typeof command.topic === 'string' && Object.hasOwn(workspaceShowDataTopicPeriods, command.topic)
        ? workspaceShowDataTopicPeriods[command.topic] : workspaceShowDataPeriods;
      return topicPeriods.includes(value)
        ? undefined
        : `must be one of ${listText(topicPeriods)}${typeof command.topic === 'string' && Object.hasOwn(workspaceShowDataTopicPeriods, command.topic) ? ` for topic ${command.topic}` : ''}`;
    }
    case 'muscle':
      return isWorkspaceMuscle(value) ? undefined : 'must be 1-64 nonblank characters with no control characters';
    case 'scope':
      return workspaceShowDataScopes.includes(value) ? undefined : `must be one of ${listText(workspaceShowDataScopes)}`;
    case 'filter':
      if (command.topic === 'tasks') {
        if (value !== 'overdue') return 'must be overdue for topic tasks';
        if (command.period !== undefined) return 'cannot be combined with period for topic tasks';
        return undefined;
      }
      if (command.topic === 'calendar') return value === 'free' ? undefined : 'must be free for topic calendar';
      return workspaceShowDataFilters.includes(value) ? undefined : `must be one of ${listText(workspaceShowDataFilters)}`;
    case 'notePath':
      return isWorkspaceNotePath(value)
        ? undefined
        : 'must be an NFC vault-relative .md path of at most 180 characters with / separators, non-blank segments and filename stem, no drive or leading /, no hidden or dot segments, no control characters and no ?, # or %';
    case 'availability':
      return isWorkspaceCalendarAvailability(value)
        ? undefined
        : 'must be an object with timeZone, start, end, minimumMinutes and slots';
    case 'action': {
      const actions = (wire ? wireWorkspaceActionValues : modelWorkspaceActionValues)[command.operation];
      return actions.includes(value) ? undefined : `must be ${listText(actions)}`;
    }
    case 'value': {
      const values = typeof command.action === 'string' && Object.hasOwn(workspaceSessionValues, command.action)
        ? workspaceSessionValues[command.action] : undefined;
      return values === undefined || values.includes(value)
        ? undefined : `must be ${listText(values)} for action ${command.action}`;
    }
    default:
      return undefined;
  }
}

function generatedActionProblems(action, path, problems, options, listItem = false) {
  const types = listItem ? ['open-route', 'open-link'] : generatedViewActionTypes;
  if (!isObject(action)) {
    addWorkspaceProblem(problems, path, `must be an object whose type is one of ${listText(types)}`);
    return;
  }
  if (!types.includes(action.type)) {
    addWorkspaceProblem(problems, `${path}.type`, `${requiredText(action.type)}must be one of ${listText(types)}`);
    return;
  }
  const keys = {
    'open-route': ['type', 'route'], 'open-link': ['type', 'url', 'label'], 'call-tool': ['type', 'tool'],
    window: ['type', 'operation', 'windowId', 'x', 'y', 'width', 'height'],
  }[action.type];
  if (Object.keys(action).some((key) => !keys.includes(key))) {
    addWorkspaceProblem(problems, path, `has an unexpected property, and ${action.type} takes ${listText(keys, 'and')} only`);
  }
  if (action.type === 'open-route' && !validAction({ type: 'open-route', route: action.route })) {
    addWorkspaceProblem(problems, `${path}.route`,
      'must be /, /usage, /settings, /factory/tasks/<id>, /factory/projects/<id> or /factory/releases/<id>');
  } else if (action.type === 'open-link') {
    if (!safeHttpsUrl(action.url, linkHosts)) {
      addWorkspaceProblem(problems, `${path}.url`,
        `${requiredText(action.url)}must be an https link on github.com, learn.microsoft.com, azure.com or *.azure.com, with no port or login details`);
    }
    addWorkspaceProblem(problems, `${path}.label`, stringProblem(action.label, 1, 200));
  } else if (action.type === 'call-tool') {
    if (typeof action.tool !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(action.tool)) {
      addWorkspaceProblem(problems, `${path}.tool`,
        `${requiredText(action.tool)}must be a tool name of 1-64 letters, digits, _ or -`);
    } else if (options.registeredTools !== undefined && !options.registeredTools.includes(action.tool)) {
      addWorkspaceProblem(problems, `${path}.tool`,
        'is not a registered tool (use an exact tool name from your tool list, or leave the action out)');
    }
  } else if (action.type === 'window' && !validAction(action)) {
    addWorkspaceProblem(problems, path,
      'is not a valid window action (it needs windowId and an operation of focus, minimise, restore, close, move or resize)');
  }
}

function generatedSourceProblems(source, problems) {
  if (!isObject(source)) {
    addWorkspaceProblem(problems, 'view.source',
      `${requiredText(source)}must be an object like {"id":"now","status":"complete"}`);
    return;
  }
  const ids = sourceSchema.properties.id.enum;
  if (Object.keys(source).some((key) => !generatedSourceKeys.includes(key))) {
    addWorkspaceProblem(problems, 'view.source', `has an unexpected property, and takes ${listText(generatedSourceKeys, 'and')} only`);
  }
  if (!ids.includes(source.id)) {
    addWorkspaceProblem(problems, 'view.source.id',
      `${requiredText(source.id)}must be one of ${listText(ids)} (use now when none of the others fit)`);
  }
  if (!['complete', 'partial', 'unavailable'].includes(source.status)) {
    addWorkspaceProblem(problems, 'view.source.status', `${requiredText(source.status)}must be complete, partial or unavailable`);
  }
  if (source.updatedAt !== undefined && (typeof source.updatedAt !== 'string' || Number.isNaN(Date.parse(source.updatedAt)) ||
    !/^\d{4}-\d{2}-\d{2}[tT ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[zZ]|[+-]\d{2}(?::?\d{2})?)$/.test(source.updatedAt))) {
    addWorkspaceProblem(problems, 'view.source.updatedAt',
      'must be an ISO date-time with a timezone such as 2026-01-31T09:00:00Z, or left out');
  }
  if (source.reason !== undefined && !boundedString(source.reason, 500)) {
    addWorkspaceProblem(problems, 'view.source.reason', 'must be a string of at most 500 characters');
  }
  if (source.page !== undefined && !validSource({ id: 'now', status: 'complete', page: source.page })) {
    addWorkspaceProblem(problems, 'view.source.page',
      'must have integer limit (1-1000), offset (0-10000), nextOffset (null, or offset plus limit) and an optional total that agrees with them');
  }
}

function generatedLabelValueProblems(entry, path, problems) {
  if (!isObject(entry)) {
    addWorkspaceProblem(problems, path, 'must be an object like {"label":"...","value":"..."}');
    return;
  }
  if (Object.keys(entry).some((key) => !['label', 'value'].includes(key))) {
    addWorkspaceProblem(problems, path, 'has an unexpected property, and takes label and value only');
  }
  addWorkspaceProblem(problems, `${path}.label`, stringProblem(entry.label, 1, 100));
  addWorkspaceProblem(problems, `${path}.value`, stringProblem(entry.value, 0, 2_000));
}

function generatedListItemProblems(item, path, problems, options) {
  if (!isObject(item)) {
    addWorkspaceProblem(problems, path, 'must be an object like {"title":"..."}');
    return;
  }
  if (Object.keys(item).some((key) => !['title', 'description', 'details', 'action'].includes(key))) {
    addWorkspaceProblem(problems, path, 'has an unexpected property, and takes title, description, details and action only');
  }
  addWorkspaceProblem(problems, `${path}.title`, stringProblem(item.title, 1, 200));
  if (item.description !== undefined) addWorkspaceProblem(problems, `${path}.description`, stringProblem(item.description, 0, 2_000));
  if (item.details !== undefined) {
    if (!Array.isArray(item.details) || item.details.length > 10) {
      addWorkspaceProblem(problems, `${path}.details`, 'must be an array of at most 10 {"label","value"} objects');
    } else {
      eachWorkspaceItem(item.details, problems, (detail, index) =>
        generatedLabelValueProblems(detail, `${path}.details[${index}]`, problems));
    }
  }
  if (item.action !== undefined) generatedActionProblems(item.action, `${path}.action`, problems, options, true);
}

function generatedDataProblems(renderer, data, options, problems) {
  if (renderer === 'chart' && options[workspaceChartInput] && isObject(data) && 'forecastId' in data) {
    if (!validData(renderer, data, undefined, true)) addWorkspaceProblem(problems, 'view.data', 'must contain only a valid forecastId');
    return;
  }
  const shape = generatedDataShapes[renderer];
  if (!isObject(data) || Object.keys(data).some((key) => !shape.keys.includes(key)) ||
    shape.required.some((key) => data[key] === undefined)) {
    addWorkspaceProblem(problems, 'view.data', `for renderer ${renderer} must look like ${shape.example}`);
    return;
  }
  const path = 'view.data';
  const collection = (key, max, noun) => {
    if (Array.isArray(data[key]) && data[key].length <= max) return true;
    addWorkspaceProblem(problems, `${path}.${key}`, `must be an array of at most ${max} ${noun}`);
    return false;
  };
  switch (renderer) {
    case 'table': {
      const { columns, rows } = data;
      const columnCount = Array.isArray(columns) && columns.length >= 1 && columns.length <= 20 ? columns.length : undefined;
      if (columnCount === undefined) addWorkspaceProblem(problems, `${path}.columns`, 'must be an array of 1-20 column labels');
      else eachWorkspaceItem(columns, problems, (column, index) =>
        addWorkspaceProblem(problems, `${path}.columns[${index}]`, stringProblem(column, 1, 80)));
      if (collection('rows', rowLimit, 'rows') && columnCount !== undefined) {
        eachWorkspaceItem(rows, problems, (row, index) => {
          const rowPath = `${path}.rows[${index}]`;
          if (!Array.isArray(row)) {
            addWorkspaceProblem(problems, rowPath, 'must be an array of cells');
          } else if (row.length !== columnCount) {
            addWorkspaceProblem(problems, rowPath,
              `has ${countText(row.length, 'cell')} but there ${columnCount === 1 ? 'is' : 'are'} ${countText(columnCount, 'column')}, so give every row exactly one cell per column`);
          } else {
            eachWorkspaceItem(row, problems, (cell, cellIndex) => {
              if (!(cell === null || typeof cell === 'boolean' || (typeof cell === 'number' && Number.isFinite(cell)) ||
                (typeof cell === 'string' && cell.length <= 2_000))) {
                addWorkspaceProblem(problems, `${rowPath}[${cellIndex}]`,
                  'must be a string of at most 2000 characters, a number, a boolean or null');
              }
            });
          }
        });
      }
      break;
    }
    case 'list':
      if (collection('items', rowLimit, 'items')) {
        eachWorkspaceItem(data.items, problems, (item, index) =>
          generatedListItemProblems(item, `${path}.items[${index}]`, problems, options));
      }
      break;
    case 'map':
      if (!isAppleMapsView(data)) addWorkspaceProblem(problems, path, 'must contain a valid Apple Maps result');
      break;
    case 'detail':
      if (collection('fields', 100, 'fields')) {
        eachWorkspaceItem(data.fields, problems, (field, index) =>
          generatedLabelValueProblems(field, `${path}.fields[${index}]`, problems));
      }
      break;
    case 'text':
      if (!['plain', 'markdown'].includes(data.format)) addWorkspaceProblem(problems, `${path}.format`, 'must be plain or markdown');
      addWorkspaceProblem(problems, `${path}.content`, stringProblem(data.content, 0, 10_000));
      break;
    case 'timeline':
      if (collection('events', rowLimit, 'events')) {
        eachWorkspaceItem(data.events, problems, (event, index) => {
          const eventPath = `${path}.events[${index}]`;
          if (!isObject(event)) {
            addWorkspaceProblem(problems, eventPath, 'must be an object like {"at":"2026-01-31","title":"..."}');
            return;
          }
          if (Object.keys(event).some((key) => !['at', 'label', 'title', 'description'].includes(key))) {
            addWorkspaceProblem(problems, eventPath, 'has an unexpected property, and takes at, label, title and description only');
          }
          if (event.at === undefined && event.label === undefined) addWorkspaceProblem(problems, eventPath, 'needs at or label');
          if (event.at !== undefined && !validTimelineDate(event.at)) {
            addWorkspaceProblem(problems, `${eventPath}.at`,
              'must be a real date such as 2026-01-31 or a date-time with a timezone such as 2026-01-31T09:00:00Z (use label for a period)');
          }
          if (event.label !== undefined && !(typeof event.label === 'string' && event.label.length > 0 &&
            Array.from(event.label).length <= 40)) {
            addWorkspaceProblem(problems, `${eventPath}.label`, 'must be a string of 1-40 characters');
          }
          addWorkspaceProblem(problems, `${eventPath}.title`, stringProblem(event.title, 1, 200));
          if (event.description !== undefined) {
            addWorkspaceProblem(problems, `${eventPath}.description`, stringProblem(event.description, 0, 2_000));
          }
        });
      }
      break;
    case 'chart': {
      if (!['line', 'bar', 'area'].includes(data.kind)) addWorkspaceProblem(problems, `${path}.kind`, 'must be line, bar or area');
      if (!Array.isArray(data.series) || data.series.length < 1 || data.series.length > 5) {
        addWorkspaceProblem(problems, `${path}.series`, 'must be an array of 1-5 series');
        break;
      }
      let points = 0;
      eachWorkspaceItem(data.series, problems, (series, index) => {
        const seriesPath = `${path}.series[${index}]`;
        if (!isObject(series)) {
          addWorkspaceProblem(problems, seriesPath, 'must be an object like {"name":"...","points":[{"x":1,"y":2}]}');
          return;
        }
        if (Object.keys(series).some((key) => !['name', 'points'].includes(key))) {
          addWorkspaceProblem(problems, seriesPath, 'has an unexpected property, and takes name and points only');
        }
        addWorkspaceProblem(problems, `${seriesPath}.name`, stringProblem(series.name, 1, 100));
        if (!Array.isArray(series.points)) {
          addWorkspaceProblem(problems, `${seriesPath}.points`, 'must be an array of {"x","y"} points');
          return;
        }
        points += series.points.length;
        eachWorkspaceItem(series.points, problems, (point, pointIndex) => {
          if (!isObject(point) || Object.keys(point).some((key) => !['x', 'y'].includes(key)) ||
            !((typeof point.x === 'number' && Number.isFinite(point.x)) || boundedString(point.x, 200)) ||
            !(Number.isFinite(point.y) || (options[workspaceChartInput] && point.y === null))) {
            addWorkspaceProblem(problems, `${seriesPath}.points[${pointIndex}]`,
              `must be {"x": a number or a string of at most 200 characters, "y": a number${options[workspaceChartInput] ? ' or null' : ''}}`);
          }
        });
      });
      if (points > 1_000) addWorkspaceProblem(problems, `${path}.series`, 'has more than 1000 points in total');
      break;
    }
    case 'task-card':
      addWorkspaceProblem(problems, `${path}.id`, stringProblem(data.id, 1, 64));
      addWorkspaceProblem(problems, `${path}.title`, stringProblem(data.title, 1, 200));
      addWorkspaceProblem(problems, `${path}.state`, stringProblem(data.state, 1, 50));
      if (data.summary !== undefined) addWorkspaceProblem(problems, `${path}.summary`, stringProblem(data.summary, 0, 2_000));
      break;
    case 'status':
      addWorkspaceProblem(problems, `${path}.label`, stringProblem(data.label, 1, 100));
      if (!['ok', 'warning', 'error', 'unknown'].includes(data.state)) {
        addWorkspaceProblem(problems, `${path}.state`, 'must be ok, warning, error or unknown');
      }
      if (data.value !== undefined) addWorkspaceProblem(problems, `${path}.value`, stringProblem(data.value, 0, 500));
      break;
    case 'image':
      if (collection('images', 10, 'images')) {
        eachWorkspaceItem(data.images, problems, (image, index) => {
          const imagePath = `${path}.images[${index}]`;
          if (!isObject(image)) {
            addWorkspaceProblem(problems, imagePath, 'must be an object like {"url":"https://...","alt":"..."}');
            return;
          }
          if (Object.keys(image).some((key) => !['url', 'alt'].includes(key))) {
            addWorkspaceProblem(problems, imagePath, 'has an unexpected property, and takes url and alt only');
          }
          if (!safeHttpsUrl(image.url, imageHosts, options.trustedBlobHost)) {
            addWorkspaceProblem(problems, `${imagePath}.url`,
              `${requiredText(image.url)}must be an https link on github.com, raw.githubusercontent.com, avatars.githubusercontent.com or the trusted image storage host`);
          }
          addWorkspaceProblem(problems, `${imagePath}.alt`, stringProblem(image.alt, 1, 500));
        });
      }
      break;
    case 'html-app':
      if (!validData(renderer, data)) addWorkspaceProblem(problems, `${path}.artifactId`, 'must be the id (a UUID) of an existing HTML app');
      break;
    case 'knowledge-graph':
      if (!boundedString(data.query, 500, 1) || !/\S/u.test(data.query)) {
        addWorkspaceProblem(problems, `${path}.query`, 'must be a non-blank string of 1-500 characters');
      }
      if (!Array.isArray(data.highlight) || data.highlight.length > 50 ||
        !data.highlight.every((id) => typeof id === 'string' && /^[0-9a-f]{64}$/u.test(id)) ||
        new Set(data.highlight).size !== data.highlight.length) {
        addWorkspaceProblem(problems, `${path}.highlight`, 'must be an array of at most 50 different node ids (64 hex characters each)');
      }
      break;
    default:
      if (!isGeneratedCodeData(data)) {
        addWorkspaceProblem(problems, path, 'is not valid code data (repo, path and content are required, and content is at most 400 lines)');
      }
  }
}

function generatedViewProblems(view, options, problems) {
  if (!isObject(view)) {
    addWorkspaceProblem(problems, 'view', `${requiredText(view)}must be a JSON object${typeof view === 'string' ? ', not text containing JSON,' : ''} like ${generatedViewExample}`);
    return;
  }
  let bytes;
  try {
    bytes = new TextEncoder().encode(JSON.stringify(view)).byteLength;
  } catch {
    addWorkspaceProblem(problems, 'view', 'must contain plain JSON data only');
    return;
  }
  if (bytes > maxBytes) {
    addWorkspaceProblem(problems, 'view', 'is larger than 256 KiB, so send fewer rows or shorter text');
    return;
  }
  const before = problems.length;
  if (Object.keys(view).some((key) => !generatedViewKeys.includes(key))) {
    addWorkspaceProblem(problems, 'view', `has an unexpected property, and takes ${listText(generatedViewKeys, 'and')} only`);
  }
  if (view.version !== generatedViewVersion) addWorkspaceProblem(problems, 'view.version', `${requiredText(view.version)}must be the number 1`);
  const modelRenderers = generatedViewRenderers.filter((name) => name !== 'calendar-schedule');
  const renderer = modelRenderers.includes(view.renderer) ? view.renderer : undefined;
  if (renderer === undefined) {
    addWorkspaceProblem(problems, 'view.renderer', `${requiredText(view.renderer)}must be one of ${listText(modelRenderers)}`);
  }
  addWorkspaceProblem(problems, 'view.title', stringProblem(view.title, 1, 200));
  generatedSourceProblems(view.source, problems);
  if (renderer !== undefined) generatedDataProblems(renderer, view.data, options, problems);
  if (view.actions !== undefined) {
    if (!Array.isArray(view.actions) || view.actions.length > 10) {
      addWorkspaceProblem(problems, 'view.actions', 'must be an array of at most 10 actions');
    } else {
      eachWorkspaceItem(view.actions, problems, (action, index) =>
        generatedActionProblems(action, `view.actions[${index}]`, problems, options));
    }
  }
  if (problems.length === before && !isGeneratedView(view, options)) {
    addWorkspaceProblem(problems, 'view', 'does not match the contract for its renderer');
  }
}

function calendarAvailabilityProblems(availability, problems) {
  if (!isObject(availability)) {
    addWorkspaceProblem(problems, 'availability', 'must be an object with timeZone, start, end, minimumMinutes and slots');
    return;
  }
  const allowedKeys = ['timeZone', 'start', 'end', 'minimumMinutes', 'slots'];
  if (Object.keys(availability).some((key) => !allowedKeys.includes(key))) {
    addWorkspaceProblem(problems, 'availability', 'has an unexpected property');
  }
  const timeZoneValid = isValidIanaTimeZone(availability.timeZone);
  if (!timeZoneValid) {
    addWorkspaceProblem(problems, 'availability.timeZone', `${requiredText(availability.timeZone)}must be a valid IANA time zone`);
  }
  const startValid = validIsoDateTime(availability.start);
  if (!startValid) {
    addWorkspaceProblem(problems, 'availability.start',
      `${requiredText(availability.start)}must be a canonical UTC ISO timestamp with milliseconds and Z`);
  }
  const endValid = validIsoDateTime(availability.end);
  if (!endValid) {
    addWorkspaceProblem(problems, 'availability.end',
      `${requiredText(availability.end)}must be a canonical UTC ISO timestamp with milliseconds and Z`);
  }
  const startMs = startValid ? Date.parse(availability.start) : NaN;
  const endMs = endValid ? Date.parse(availability.end) : NaN;
  const rangeValid = timeZoneValid && startValid && endValid && isOneLocalDayRange(availability.timeZone, startMs, endMs);
  if (timeZoneValid && startValid && endValid && !rangeValid) {
    addWorkspaceProblem(problems, 'availability.end', 'must end exactly one local day after start in timeZone');
  }
  const minValid = typeof availability.minimumMinutes === 'number' && Number.isInteger(availability.minimumMinutes) &&
    availability.minimumMinutes >= workspaceCalendarAvailabilityMinMinutes &&
    availability.minimumMinutes <= workspaceCalendarAvailabilityMaxMinutes;
  if (!minValid) {
    addWorkspaceProblem(problems, 'availability.minimumMinutes',
      `${requiredText(availability.minimumMinutes)}must be an integer from ${workspaceCalendarAvailabilityMinMinutes} to ${workspaceCalendarAvailabilityMaxMinutes}`);
  }
  if (!Array.isArray(availability.slots) || availability.slots.length > workspaceCalendarAvailabilityMaxSlots) {
    addWorkspaceProblem(problems, 'availability.slots',
      `${requiredText(availability.slots)}must be an array of at most ${workspaceCalendarAvailabilityMaxSlots} { start, end } intervals`);
    return;
  }
  const minDurationMs = minValid ? availability.minimumMinutes * 60_000 : NaN;
  let previousEndMs = -Infinity;
  eachWorkspaceItem(availability.slots, problems, (slot, index) => {
    const slotPath = `availability.slots[${index}]`;
    if (!isObject(slot) || Object.keys(slot).some((key) => key !== 'start' && key !== 'end')) {
      addWorkspaceProblem(problems, slotPath, 'must be an object with start and end only');
      return;
    }
    const slotStartValid = validIsoDateTime(slot.start);
    const slotEndValid = validIsoDateTime(slot.end);
    if (!slotStartValid) {
      addWorkspaceProblem(problems, `${slotPath}.start`,
        `${requiredText(slot.start)}must be a canonical UTC ISO timestamp with milliseconds and Z`);
    }
    if (!slotEndValid) {
      addWorkspaceProblem(problems, `${slotPath}.end`,
        `${requiredText(slot.end)}must be a canonical UTC ISO timestamp with milliseconds and Z`);
    }
    if (!slotStartValid || !slotEndValid) return;
    const slotStartMs = Date.parse(slot.start);
    const slotEndMs = Date.parse(slot.end);
    if (rangeValid && (slotStartMs < startMs || slotEndMs > endMs)) {
      addWorkspaceProblem(problems, slotPath, 'must stay within the availability start and end range');
    }
    if (minValid && slotEndMs - slotStartMs < minDurationMs) {
      addWorkspaceProblem(problems, slotPath, 'must be at least minimumMinutes long');
    } else if (!minValid && slotEndMs <= slotStartMs) {
      addWorkspaceProblem(problems, slotPath, 'end must be after start');
    }
    if (slotStartMs < previousEndMs) {
      addWorkspaceProblem(problems, slotPath, 'must be sorted and disjoint from earlier slots');
    }
    if (slotEndMs > previousEndMs) previousEndMs = slotEndMs;
  });
}

function workspaceOperationEffectiveShape(operation, value, wire = false) {
  const shapes = wire ? wireWorkspaceOperationShapes : modelWorkspaceOperationShapes;
  const shape = shapes[operation];
  if (operation === 'context-panel') {
    return {
      allowed: value.action !== 'open' ? ['action'] : shape.keys,
      required: shape.required,
    };
  }
  if (!wire) {
    return { allowed: shape.keys, required: shape.required };
  }
  if (operation === 'control') {
    if (value.action === 'append') {
      return { allowed: ['revision', 'ref', 'action', 'text'], required: ['revision', 'ref', 'action', 'text'] };
    }
    if (value.action === 'replace') {
      return { allowed: ['revision', 'ref', 'action', 'match', 'text'], required: ['revision', 'ref', 'action', 'match', 'text'] };
    }
    if (value.action === 'move-before' || value.action === 'move-after') {
      return { allowed: ['revision', 'ref', 'action', 'relativeRef'], required: ['revision', 'ref', 'action', 'relativeRef'] };
    }
    if (typeof value.action === 'string' && workspaceControlActions.includes(value.action)) {
      return { allowed: ['revision', 'ref', 'action'], required: ['revision', 'ref', 'action'] };
    }
    return { allowed: shape.keys, required: shape.required };
  }
  if (operation === 'show-data') {
    switch (value.topic) {
      case 'note':
        return { allowed: ['topic', 'notePath'], required: ['topic', 'notePath'] };
      case 'training':
        return { allowed: ['topic', 'period', 'muscle'], required: ['topic'] };
      case 'tasks':
        return { allowed: ['topic', 'period', 'scope', 'filter'], required: ['topic'] };
      case 'calendar':
        return value.filter === 'free'
          ? { allowed: ['topic', 'period', 'filter', 'availability'], required: ['topic', 'period', 'filter', 'availability'] }
          : { allowed: ['topic', 'period', 'filter'], required: ['topic'] };
      case 'steps':
      case 'sleep':
      case 'usage':
        return { allowed: ['topic', 'period'], required: ['topic'] };
      default:
        return { allowed: shape.keys, required: shape.required };
    }
  }
  return { allowed: shape.keys, required: shape.required };
}

function collectWorkspaceCommandProblems(value, options, wire) {
  if (!isObject(value)) return [{ path: 'arguments', problem: 'must be a JSON object' }];
  const problems = [];
  if (typeof value.commandId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.commandId)) {
    addWorkspaceProblem(problems, 'commandId', `${requiredText(value.commandId)}must be 1-128 letters, digits, _ or -`);
  }
  if (value.target !== undefined && !workspaceCommandTargets.includes(value.target)) {
    addWorkspaceProblem(problems, 'target', `must be one of ${listText(workspaceCommandTargets)}`);
  } else if (value.operation === 'voice-window' && value.target !== undefined && value.target !== 'phone') {
    addWorkspaceProblem(problems, 'target', 'must be phone for a Voice result');
  } else if (wire && (value.operation === 'show-data' ||
    (value.operation === 'control' && typeof value.action === 'string' && workspaceControlExtendedActions.includes(value.action))) &&
    value.target !== undefined && value.target !== 'desktop') {
    addWorkspaceProblem(problems, 'target', 'must be desktop or omitted for this command');
  }
  const shapes = wire ? wireWorkspaceOperationShapes : modelWorkspaceOperationShapes;
  const knownExtraKeys = wire ? wireWorkspaceKnownExtraKeys : modelWorkspaceKnownExtraKeys;
  const operation = typeof value.operation === 'string' && Object.hasOwn(shapes, value.operation)
    ? value.operation : undefined;
  if (operation === undefined) {
    addWorkspaceProblem(problems, 'operation',
      `${requiredText(value.operation)}must be one of ${listText(Object.keys(shapes))}`);
    return problems;
  }
  const shape = shapes[operation];
  const { allowed, required } = workspaceOperationEffectiveShape(operation, value, wire);
  const extra = Object.keys(value).filter((key) => !['commandId', 'operation', 'target', ...allowed].includes(key));
  const knownExtra = extra.filter((key) => knownExtraKeys.has(key));
  if (knownExtra.length > 0) {
    let notAllowed = `not allowed with operation ${operation}, which takes ${allowed.length > 0 ? `${listText(allowed, 'and')} only` : 'no other properties'}`;
    if (operation === 'create' || operation === 'update') {
      notAllowed += ' (position a view with a separate place, arrange, move or resize command)';
    } else if (operation === 'context-panel' && value.action !== 'open') {
      notAllowed += ' (view is only allowed when action is open)';
    } else if (wire && operation === 'control' && typeof value.action === 'string' && workspaceControlActions.includes(value.action)) {
      notAllowed += ` for action ${value.action}`;
    } else if (wire && operation === 'show-data' && typeof value.topic === 'string' && workspaceShowDataTopics.includes(value.topic)) {
      notAllowed += ` for topic ${value.topic}`;
      if (value.topic === 'calendar' && knownExtra.includes('availability')) {
        notAllowed += ' (availability is only allowed when filter is free)';
      }
    }
    addWorkspaceProblem(problems, knownExtra.join(', '), notAllowed);
  }
  if (extra.length > knownExtra.length) addWorkspaceProblem(problems, 'arguments', 'has an unexpected property');
  for (const key of required) {
    if (value[key] !== undefined) continue;
    const hint = key === 'view' ? `a JSON object like ${generatedViewExample}` : workspaceFieldProblem(value, key, wire);
    addWorkspaceProblem(problems, key, `is required${hint === undefined ? '' : `, and ${key === 'view' ? 'must be ' : ''}${hint}`}`);
  }
  for (const key of shape.keys) {
    if (key !== 'view' && key !== 'availability' && allowed.includes(key) && value[key] !== undefined) {
      addWorkspaceProblem(problems, key, workspaceFieldProblem(value, key, wire));
    }
  }
  if (allowed.includes('view') && value.view !== undefined) generatedViewProblems(value.view, options, problems);
  if (wire && allowed.includes('availability') && value.availability !== undefined) {
    calendarAvailabilityProblems(value.availability, problems);
  }
  return problems;
}

/**
 * Explains why `isWorkspaceModelCommand(value, options)` / `workspaceCommandSchema` rejects a command, as up to
 * three `{ path, problem }` entries. Mirrors only the model-facing schema surface (never discloses or coaches
 * server-only `show-data`, v2 extended control actions/fields, or `availability`). Paths are known model property
 * names and array indexes; problems are static text, enumerations and counts, never repeating values from `value`.
 * It returns `[]` when it finds nothing concrete to say.
 */
export function workspaceCommandProblems(value, options = {}) {
  return collectWorkspaceCommandProblems(value, { ...options, [workspaceChartInput]: true }, false);
}

/**
 * Internal/wire diagnostic explainer for full `isWorkspaceCommand(value, options)` payloads (including server-only
 * `show-data`, v2 extended `control` actions/fields, and calendar `availability`). Never expose to model tool refusals.
 */
export function workspaceWireCommandProblems(value, options = {}) {
  return collectWorkspaceCommandProblems(value, options, true);
}

const activityIdPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const toolNamePattern = /^[A-Za-z0-9_-]{1,64}$/;
const activityStateTypes = new Set([
  'listening', 'thinking', 'speaking', 'interrupted', 'reconnecting', 'failed', 'ended',
]);
export const jarvisWorkActivityKinds = Object.freeze([
  'vault_search', 'repo_read', 'repo_search', 'web_search', 'task', 'other',
]);
export const jarvisWorkActivityDetailSchema = Object.freeze(object({
  activityId: { type: 'string', pattern: '^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$' },
  kind: { type: 'string', enum: [...jarvisWorkActivityKinds] },
  text: { ...string(80, 1), pattern: '^[^\\u0000-\\u001f\\u007f]*$(?![\\s\\S])' },
  target: object({ label: { ...string(200, 1), pattern: '\\S' } }),
}, ['activityId', 'kind', 'text']));

export function isJarvisWorkActivityDetail(value) {
  return isObject(value) && Object.keys(value).every((key) =>
    ['activityId', 'kind', 'text', 'target'].includes(key)) &&
    typeof value.activityId === 'string' && activityIdPattern.test(value.activityId) &&
    jarvisWorkActivityKinds.includes(value.kind) && boundedString(value.text, 80, 1) &&
    !Array.from(value.text).some((character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f) &&
    (value.target === undefined || (isObject(value.target) && Object.keys(value.target).length === 1 &&
      boundedString(value.target.label, 200, 1) && /\S/u.test(value.target.label)));
}

export function isJarvisActivityEvent(value) {
  if (isObject(value) && ['work-started', 'work-finished'].includes(value.type)) {
    if (value.source !== undefined && !['chat', 'voice'].includes(value.source)) return false;
    if (value.type === 'work-finished') {
      return Object.keys(value).every((key) => ['type', 'activityId', 'source'].includes(key)) &&
        typeof value.activityId === 'string' && activityIdPattern.test(value.activityId);
    }
    return Object.keys(value).every((key) =>
      ['type', 'source', 'activityId', 'kind', 'text', 'target'].includes(key)) &&
      isJarvisWorkActivityDetail({
        activityId: value.activityId, kind: value.kind, text: value.text,
        ...(value.target === undefined ? {} : { target: value.target }),
      });
  }
  if (!isObject(value) || !activityIdPattern.test(value.activityId) ||
    !['chat', 'voice'].includes(value.source) || typeof value.type !== 'string') return false;
  if (activityStateTypes.has(value.type)) {
    return Object.keys(value).every((key) => ['type', 'activityId', 'source'].includes(key));
  }
  if (!['tool-call-started', 'tool-call-finished'].includes(value.type) ||
    !boundedString(value.toolName, 64, 1) || !toolNamePattern.test(value.toolName)) return false;
  if (value.messageId !== undefined && (typeof value.messageId !== 'string' ||
    !/^[1-9][0-9]{0,18}$/.test(value.messageId) || value.messageId.trim() !== value.messageId || BigInt(value.messageId) > 9223372036854775807n)) return false;
  return value.type === 'tool-call-started'
    ? Object.keys(value).every((key) => ['type', 'activityId', 'source', 'toolName', 'messageId'].includes(key))
    : Object.keys(value).every((key) =>
      ['type', 'activityId', 'source', 'toolName', 'outcome', 'messageId', 'status', 'outcomeUnknown', 'itemNames', 'incomplete'].includes(key)) &&
      (value.incomplete === undefined || (value.incomplete === true && value.messageId !== undefined && value.outcome === 'ok')) &&
      (value.itemNames === undefined || (value.messageId !== undefined && (value.outcome === 'ok' || value.status === 'partial') &&
        Array.isArray(value.itemNames) && value.itemNames.length >= 1 && value.itemNames.length <= 3 &&
        value.itemNames.every(name => boundedString(name, 100, 1) && name.trim() === name && !/\p{Cc}/u.test(name)))) &&
      (value.outcomeUnknown === undefined || (value.outcome !== 'refused' && value.outcomeUnknown === true &&
        (value.status === undefined || value.status === 'partial'))) &&
      ['ok', 'refused', 'error'].includes(value.outcome) &&
      (value.status === undefined || value.status === 'opened_unverified' ||
        (value.outcome !== 'refused' && ['partial', 'not_completed'].includes(value.status)));
}

const wakeTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function isJarvisVoiceWakeEvent(value) {
  return isObject(value) && Object.keys(value).length === 2 && value.type === 'voice.wake' &&
    typeof value.at === 'string' && wakeTimestampPattern.test(value.at) &&
    Number.isFinite(Date.parse(value.at)) && new Date(value.at).toISOString() === value.at;
}

export const backgroundTurnAllowance = Object.freeze({ minimum: 1, maximum: 30, defaultValue: 12 });
export const backgroundJobKinds = Object.freeze(['image', 'html_app', 'embedding', 'proactive']);
export const backgroundJobStatuses = Object.freeze(['running', 'done', 'failed', 'cancelled']);
const jobIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const viewIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

function boundedText(value, maximum) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maximum &&
    !Array.from(value).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}

function isTimestamp(value) {
  return typeof value === 'string' && wakeTimestampPattern.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export function isBackgroundJob(value) {
  if (!isObject(value)) return false;
  const allowed = ['jobId', 'kind', 'title', 'status', 'step', 'steps', 'detail', 'viewId',
    'resultId', 'resultDelivery', 'startedAt', 'updatedAt'];
  if (Object.keys(value).some((key) => !allowed.includes(key))) return false;
  return typeof value.jobId === 'string' && jobIdPattern.test(value.jobId) &&
    (backgroundJobKinds.includes(value.kind) || value.kind === 'research') && boundedText(value.title, 80) &&
    backgroundJobStatuses.includes(value.status) &&
    Number.isSafeInteger(value.steps) && value.steps >= 1 && value.steps <= 20 &&
    Number.isSafeInteger(value.step) && value.step >= 0 && value.step <= value.steps &&
    (value.detail === undefined || boundedText(value.detail, 120)) &&
    (value.viewId === undefined || (typeof value.viewId === 'string' && viewIdPattern.test(value.viewId))) &&
    (value.resultId === undefined && value.resultDelivery === undefined ||
      (value.kind === 'research' || value.kind === 'html_app' && typeof value.resultId === 'string' &&
        value.resultId.startsWith('html_app:')) && value.status === 'done' &&
      typeof value.resultId === 'string' && workspaceItemIdRegex.test(value.resultId) &&
      value.resultDelivery !== undefined && ['pending', 'unknown', 'failed', 'delivered'].includes(value.resultDelivery)) &&
    isTimestamp(value.startedAt) && isTimestamp(value.updatedAt);
}

export function isBackgroundJobStep(value) {
  return isObject(value) &&
    Object.keys(value).every((key) => ['status', 'step', 'detail', 'viewId', 'updatedAt'].includes(key)) &&
    backgroundJobStatuses.includes(value.status) &&
    Number.isSafeInteger(value.step) && value.step >= 0 && value.step <= 20 &&
    (value.detail === undefined || boundedText(value.detail, 120)) &&
    (value.viewId === undefined || (typeof value.viewId === 'string' && viewIdPattern.test(value.viewId))) &&
    isTimestamp(value.updatedAt);
}

export function isBackgroundJobDetails(value) {
  return isObject(value) &&
    Object.keys(value).every((key) => ['job', 'steps', 'error', 'resultWindow', 'retryable'].includes(key)) &&
    isBackgroundJob(value.job) &&
    Array.isArray(value.steps) && value.steps.length <= 100 &&
    value.steps.every((step) => isBackgroundJobStep(step) && step.step <= value.job.steps) &&
    (value.error === undefined || (value.job.status === 'failed' &&
      value.error === value.job.detail && boundedText(value.error, 120))) &&
    (value.resultWindow === undefined ||
      (value.job.viewId === value.resultWindow && typeof value.resultWindow === 'string' && viewIdPattern.test(value.resultWindow))) &&
    typeof value.retryable === 'boolean' &&
    (!value.retryable || (value.job.kind === 'research' && value.job.status === 'failed'));
}

export function isBackgroundJobEvent(value) {
  return isObject(value) && Object.keys(value).length === 2 && value.type === 'job' && isBackgroundJob(value.job);
}

export const nowSseEventNames = Object.freeze([
  'mode', 'now', 'settings_changed', 'mail_send_receipt', 'voice-wake', 'job', 'jarvis-activity', 'workspace-ready', 'workspace-command',
  'workspace-cancel', 'board', 'ui-navigation-command', 'ui-navigation-cancel',
]);
export const factoryBoardColumnIds = Object.freeze([
  'backlog', 'needs_dan', 'ready', 'in_progress', 'in_review', 'done',
]);

const taskEventSources = Object.freeze(['runner', 'backend', 'github', 'dan']);
const taskEventIdPattern = /^[1-9][0-9]{0,18}$/;
const workspaceSessionIdPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const htmlDeliveryIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/** The saved Chat block id and exact version for a live Voice html-app window. Only an html-app create or update carries one. */
function isHtmlDelivery(value, command) {
  return isObject(value) && Object.keys(value).length === 2 &&
    typeof value.id === 'string' && htmlDeliveryIdPattern.test(value.id) &&
    Number.isInteger(value.artifactVersion) && value.artifactVersion >= 1 && value.artifactVersion <= 2147483647 &&
    isObject(command) && (command.operation === 'create' || command.operation === 'update') &&
    isObject(command.view) && command.view.renderer === 'html-app';
}

function isTaskEventId(value) {
  return typeof value === 'string' && taskEventIdPattern.test(value) && BigInt(value) <= maxSqlBigInt;
}

function isEmptyObject(value) {
  return isObject(value) && Object.keys(value).length === 0;
}

export function isTaskEventRecord(value) {
  return isObject(value) &&
    Object.keys(value).length === 7 &&
    Object.keys(value).every((key) => ['id', 'type', 'summary', 'payload', 'payloadTruncated', 'source', 'at'].includes(key)) &&
    isTaskEventId(value.id) &&
    boundedText(value.type, 64) &&
    (value.summary === null || typeof value.summary === 'string' && value.summary.length <= 2_000) &&
    typeof value.payloadTruncated === 'boolean' &&
    taskEventSources.includes(value.source) &&
    isTimestamp(value.at);
}

export function isTaskEventMessage(value) {
  return isObject(value) &&
    Object.keys(value).length === 8 &&
    Object.keys(value).every((key) =>
      ['id', 'type', 'summary', 'payload', 'payloadTruncated', 'source', 'at', 'taskId'].includes(key)) &&
    isTaskEventRecord(Object.fromEntries(
      Object.entries(value).filter(([key]) => key !== 'taskId'),
    )) &&
    isTaskEventId(value.taskId);
}

const boardWorkers = ['Jarvis', 'Copilot', 'Codex', 'Dan'];
const boardTaskStates = ['Ready', 'Running', 'PauseRequested', 'Paused', 'NeedsAttention', 'Done', 'Cancelled'];
const sandboxEndReasons = ['done', 'cancelled', 'crashed', 'idle', 'idle_expired'];
const githubHosts = new Set(['github.com']);

function isBoardCardIssue(value) {
  return isObject(value) &&
    Object.keys(value).length === 10 &&
    Object.keys(value).every((key) =>
      ['number', 'url', 'title', 'taskCode', 'labels', 'worker', 'state', 'updatedAt', 'closedAt', 'blockedBy'].includes(key)) &&
    Number.isSafeInteger(value.number) && value.number > 0 &&
    safeHttpsUrl(value.url, githubHosts) &&
    boundedString(value.title, 500, 1) &&
    (value.taskCode === null || typeof value.taskCode === 'string' && /^P\d{1,2}-\d{2,3}$/.test(value.taskCode)) &&
    Array.isArray(value.labels) && value.labels.length <= 100 &&
    value.labels.every((label) => boundedString(label, 100, 1)) &&
    new Set(value.labels).size === value.labels.length &&
    (value.worker === null || boardWorkers.includes(value.worker)) &&
    ['open', 'closed'].includes(value.state) &&
    validIsoDateTime(value.updatedAt) &&
    (value.closedAt === null || validIsoDateTime(value.closedAt)) &&
    Array.isArray(value.blockedBy) && value.blockedBy.length <= 100 &&
    value.blockedBy.every((number) => Number.isSafeInteger(number) && number > 0) &&
    new Set(value.blockedBy).size === value.blockedBy.length;
}

function isFactoryBoardTask(value) {
  return isObject(value) &&
    Object.keys(value).length === 8 &&
    Object.keys(value).every((key) => [
      'id', 'state', 'activity', 'agent', 'attemptCount', 'branch', 'startedAt', 'latestSessionEndReason',
    ].includes(key)) &&
    isTaskEventId(value.id) &&
    boardTaskStates.includes(value.state) &&
    (value.activity === null || boundedString(value.activity, 2_000)) &&
    ['codex', 'copilot'].includes(value.agent) &&
    Number.isSafeInteger(value.attemptCount) && value.attemptCount >= 0 &&
    (value.branch === null || boundedString(value.branch, 255)) &&
    (value.startedAt === null || validIsoDateTime(value.startedAt)) &&
    (value.latestSessionEndReason === null || sandboxEndReasons.includes(value.latestSessionEndReason));
}

function isBoardCard(value) {
  return isObject(value) &&
    Object.keys(value).length === 3 &&
    Object.keys(value).every((key) => ['issue', 'pr', 'task'].includes(key)) &&
    isBoardCardIssue(value.issue) &&
    (value.pr === null || isObject(value.pr) &&
      Object.keys(value.pr).length === 4 &&
      Object.keys(value.pr).every((key) => ['number', 'url', 'draft', 'checks'].includes(key)) &&
      Number.isSafeInteger(value.pr.number) && value.pr.number > 0 &&
      safeHttpsUrl(value.pr.url, githubHosts) &&
      typeof value.pr.draft === 'boolean' &&
      ['none', 'pending', 'passing', 'failing'].includes(value.pr.checks)) &&
    (value.task === null || isFactoryBoardTask(value.task));
}

export function isFactoryBoard(value) {
  if (!isObject(value) || Object.keys(value).length !== 4 ||
      Object.keys(value).some((key) => !['project', 'fetchedAt', 'stale', 'columns'].includes(key)) ||
      !isObject(value.project) || Object.keys(value.project).length !== 2 ||
      Object.keys(value.project).some((key) => !['id', 'repo'].includes(key)) ||
      !isTaskEventId(value.project.id) ||
      !boundedString(value.project.repo, 140, 3) ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value.project.repo) ||
      !validIsoDateTime(value.fetchedAt) ||
      typeof value.stale !== 'boolean' ||
      !Array.isArray(value.columns) || value.columns.length !== factoryBoardColumnIds.length) return false;
  let cardCount = 0;
  return value.columns.every((column, index) => {
    if (!isObject(column) || Object.keys(column).length !== 2 ||
        Object.keys(column).some((key) => !['id', 'cards'].includes(key)) ||
        column.id !== factoryBoardColumnIds[index] ||
        !Array.isArray(column.cards) || column.cards.length > 2_000) return false;
    cardCount += column.cards.length;
    return cardCount <= 2_000 && column.cards.every(isBoardCard);
  });
}

export function isFactoryBoardUpdate(value) {
  return isObject(value) &&
    Object.keys(value).length === 2 &&
    Object.keys(value).every((key) => ['projectId', 'version'].includes(key)) &&
    isTaskEventId(value.projectId) &&
    Number.isSafeInteger(value.version) && value.version > 0;
}

export const factoryOverviewTones = Object.freeze(['needs_dan', 'working', 'queued', 'done']);
export const factoryOverviewStepIds = Object.freeze([
  'queued', 'coding', 'pull_request', 'checks', 'review', 'merged', 'released',
]);
const overviewStepStates = ['complete', 'current', 'pending', 'needs_dan', 'unknown'];
const overviewRolloutStatuses = ['verified', 'pending', 'failed', 'unknown', 'not_required'];
const overviewRolloutBases = ['exact', 'later_release', 'no_deploy_run', 'none'];
const overviewWorkers = ['Jarvis', 'Copilot', 'CopilotLocal', 'Codex', 'Dan'];
const overviewDriftKinds = ['task_issue', 'task_pull_request', 'missed_event'];

export const factoryTestVerdicts = Object.freeze(['approved', 'failed']);
export const factoryTestReasons = Object.freeze(['not_there', 'doesnt_work', 'looks_wrong', 'crashes', 'too_slow']);
export const factoryTestDeviceKeys = Object.freeze(['iphone', 'windows', 'watch', 'backend', 'other']);
export const factoryWorkingStageKeys = Object.freeze(['coding', 'checks', 'review', 'release', 'other']);
const overviewQueueSections = Object.freeze(['ready', 'backlog']);
const testRevisionPattern = /^[A-Za-z0-9_-]{8,64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hasExactKeys(value, keys, optional = []) {
  return isObject(value) && keys.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => keys.includes(key) || optional.includes(key));
}

function isTestReasons(value) {
  return Array.isArray(value) && value.length <= factoryTestReasons.length &&
    value.every((reason) => factoryTestReasons.includes(reason)) && new Set(value).size === value.length;
}

function isOverviewTest(value) {
  return hasExactKeys(value, ['revision'], ['try', 'expect', 'build']) && testRevisionPattern.test(value.revision) &&
    (value.try === undefined || boundedString(value.try, 500, 1)) &&
    (value.expect === undefined || boundedString(value.expect, 500, 1)) &&
    (value.build === undefined || boundedString(value.build, 60, 1));
}

function isTestFeedback(value) {
  return hasExactKeys(value, ['reasons'], ['note']) && isTestReasons(value.reasons) &&
    (value.note === undefined || boundedString(value.note, 2000, 1)) &&
    (value.reasons.length > 0 || value.note !== undefined);
}

function isCountRecord(value, keys) {
  return hasExactKeys(value, keys) && keys.every((key) =>
    Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= 10_000);
}

const sumOf = (record) => Object.values(record).reduce((sum, count) => sum + count, 0);

/** A cut list may leave out rows of any kind, but never lists more of a kind than is counted. */
function isOverviewWithinCounts({ items, counts }) {
  const tests = counts.awaitingTest ?? 0;
  const counted = { needs_dan: counts.needsDan - tests, working: counts.working, queued: counts.queued, done: counts.done };
  return items.filter((item) => item.awaitingTest).length <= tests && factoryOverviewTones.every((tone) =>
    items.filter((item) => item.tone === tone && !item.awaitingTest).length <= counted[tone]);
}

/** The device a single area stands for: where a test without `testDeviceKeys` is counted. */
export function factoryTestDeviceOf(area) {
  if (area === 'iphone' || area === 'ios') return 'iphone';
  if (area === 'watch' || area === 'watchos') return 'watch';
  return area === 'windows' || area === 'backend' ? area : 'other';
}

/**
 * Totals by device, counted before the list is cut. A listed test counts on its `testDeviceKeys`, else on the one device
 * of its area; only the tests the cut left out may add more.
 */
function isOverviewTestDevices({ testDevices, items, counts }) {
  if (testDevices === undefined) return items.every((item) => item.testDeviceKeys === undefined);
  if (!isCountRecord(testDevices, factoryTestDeviceKeys)) return false;
  const total = counts.awaitingTest ?? 0;
  const tests = items.filter((item) => item.awaitingTest);
  const keyed = tests.filter((item) => item.testDeviceKeys !== undefined);
  if (keyed.length !== 0 && keyed.length !== tests.length) return false;
  const listed = tests.flatMap((item) => item.testDeviceKeys ?? [factoryTestDeviceOf(item.area?.name)]);
  const unlisted = total - tests.length;
  // Without keys every test is on one device. A cut list that shows no test does not say which kind of totals these are.
  const singles = tests.length > 0 && keyed.length === 0;
  if (singles ? sumOf(testDevices) !== total : sumOf(testDevices) < listed.length + unlisted) return false;
  return factoryTestDeviceKeys.every((key) => {
    const shown = listed.filter((entry) => entry === key).length;
    return testDevices[key] >= shown && testDevices[key] <= shown + unlisted;
  });
}

function isTestDeviceKeys(value) {
  return Array.isArray(value) && value.length > 0 && value.every((key) => factoryTestDeviceKeys.includes(key)) &&
    new Set(value).size === value.length;
}

/** Board queue totals, counted before the list is cut; queued work in neither section is only in `counts.queued`. */
function isOverviewQueue({ queueCounts, items, counts, truncated }) {
  if (queueCounts === undefined) return items.every((item) => item.queueSection === undefined);
  return isCountRecord(queueCounts, overviewQueueSections) && sumOf(queueCounts) <= counts.queued &&
    overviewQueueSections.every((section) => {
      const shown = items.filter((item) => item.queueSection === section).length;
      return truncated ? shown <= queueCounts[section] : shown === queueCounts[section];
    });
}

/** A verdict on one tested revision. Failed needs a reason or a note; approved takes neither. */
export function isFactoryTestVerdictRequest(value) {
  if (!hasExactKeys(value, ['project', 'revision', 'requestId', 'verdict', 'reasons'], ['note'])) return false;
  if (!isTaskEventId(value.project) || typeof value.revision !== 'string' || !testRevisionPattern.test(value.revision) ||
      typeof value.requestId !== 'string' || !uuidPattern.test(value.requestId) ||
      !factoryTestVerdicts.includes(value.verdict) || !isTestReasons(value.reasons) ||
      (value.note !== undefined && !boundedString(value.note, 2000))) return false;
  return value.verdict === 'approved'
    ? value.reasons.length === 0 && value.note === undefined
    : value.reasons.length > 0 || (value.note ?? '').trim().length > 0;
}

export function isFactoryTestVerdictReceipt(value) {
  return hasExactKeys(value, ['requestId', 'verdict', 'issue', 'project']) &&
    typeof value.requestId === 'string' && uuidPattern.test(value.requestId) &&
    factoryTestVerdicts.includes(value.verdict) && Number.isSafeInteger(value.issue) && value.issue > 0 &&
    isTaskEventId(value.project);
}

function isOverviewStep(value, index) {
  return hasExactKeys(value, ['id', 'state', 'detail']) &&
    value.id === factoryOverviewStepIds[index] &&
    overviewStepStates.includes(value.state) &&
    (value.detail === null || boundedString(value.detail, 200, 1));
}

function isOverviewRollout(value) {
  return hasExactKeys(value, ['status', 'basis', 'sha', 'detail']) &&
    overviewRolloutStatuses.includes(value.status) &&
    overviewRolloutBases.includes(value.basis) &&
    (value.sha === null || typeof value.sha === 'string' && /^[0-9a-f]{40}$/i.test(value.sha)) &&
    boundedString(value.detail, 200, 1);
}

function isOverviewItem(value) {
  if (!hasExactKeys(value, [
    'issue', 'taskId', 'worker', 'priority', 'area', 'milestone', 'phase', 'tone', 'headline', 'action',
    'steps', 'pr', 'rollout', 'updatedAt', 'evidenceAt', 'stale',
  ], ['awaitingTest', 'test', 'testVerdict', 'testFeedback', 'testDeviceKeys', 'queueSection'])) return false;
  // Only unanswered queued work is in a board queue section.
  if (value.queueSection !== undefined && (value.tone !== 'queued' || value.testVerdict !== undefined ||
      !overviewQueueSections.includes(value.queueSection))) return false;
  // Sent only to clients that ask for it: work that needs Dan because it is ready for his test.
  if (value.awaitingTest !== undefined && (value.awaitingTest !== true || value.tone !== 'needs_dan')) return false;
  if (value.test !== undefined && (value.awaitingTest !== true || !isOverviewTest(value.test))) return false;
  if (value.testDeviceKeys !== undefined && (value.awaitingTest !== true || !isTestDeviceKeys(value.testDeviceKeys))) return false;
  if (value.testVerdict !== undefined &&
      (value.awaitingTest !== undefined || !factoryTestVerdicts.includes(value.testVerdict))) return false;
  if (value.testFeedback !== undefined && (value.testVerdict !== 'failed' || !isTestFeedback(value.testFeedback))) return false;
  const { issue, pr, area } = value;
  return hasExactKeys(issue, ['number', 'url', 'title']) &&
    Number.isSafeInteger(issue.number) && issue.number > 0 &&
    safeHttpsUrl(issue.url, githubHosts) &&
    boundedString(issue.title, 500, 1) &&
    (value.taskId === null || isTaskEventId(value.taskId)) &&
    (value.worker === null || overviewWorkers.includes(value.worker)) &&
    (value.priority === null || ['high', 'normal', 'low'].includes(value.priority)) &&
    (area === null || hasExactKeys(area, ['name', 'source']) &&
      boundedString(area.name, 40, 1) && ['label', 'branch', 'title'].includes(area.source)) &&
    (value.milestone === null || boundedString(value.milestone, 200, 1)) &&
    (value.phase === null || typeof value.phase === 'string' && /^P\d{1,2}$/.test(value.phase)) &&
    factoryOverviewTones.includes(value.tone) &&
    boundedString(value.headline, 200, 1) &&
    // The action is the only place red may ask something of Dan.
    (value.tone === 'needs_dan' ? boundedString(value.action, 300, 1) : value.action === null) &&
    Array.isArray(value.steps) && (value.steps.length === 0 || value.steps.length === factoryOverviewStepIds.length) &&
    value.steps.every(isOverviewStep) &&
    (pr === null || hasExactKeys(pr, ['number', 'url', 'draft', 'checks']) &&
      Number.isSafeInteger(pr.number) && pr.number > 0 &&
      safeHttpsUrl(pr.url, githubHosts) &&
      typeof pr.draft === 'boolean' &&
      ['none', 'pending', 'passing', 'failing'].includes(pr.checks)) &&
    (value.rollout === null || isOverviewRollout(value.rollout)) &&
    validIsoDateTime(value.updatedAt) &&
    validIsoDateTime(value.evidenceAt) &&
    typeof value.stale === 'boolean';
}

export function isFactoryOverview(value) {
  if (!hasExactKeys(value, [
    'project', 'generatedAt', 'reconciledAt', 'reason', 'stale', 'doneWindowHours', 'counts', 'items',
    'truncated', 'drift',
  ], ['testDevices', 'workingStages', 'workingFailing', 'queueCounts'])) return false;
  const { project, counts } = value;
  return hasExactKeys(project, ['id', 'repo']) &&
    isTaskEventId(project.id) &&
    boundedString(project.repo, 140, 3) && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(project.repo) &&
    validIsoDateTime(value.generatedAt) &&
    (value.reconciledAt === null || validIsoDateTime(value.reconciledAt)) &&
    ['request', 'event', 'reconcile'].includes(value.reason) &&
    typeof value.stale === 'boolean' &&
    Number.isSafeInteger(value.doneWindowHours) && value.doneWindowHours > 0 && value.doneWindowHours <= 24 * 14 &&
    hasExactKeys(counts, ['needsDan', 'working', 'queued', 'done', 'total'], ['awaitingTest']) &&
    ['needsDan', 'working', 'queued', 'done', 'total'].every((key) =>
      Number.isSafeInteger(counts[key]) && counts[key] >= 0 && counts[key] <= 10_000) &&
    counts.total === counts.needsDan + counts.working + counts.queued + counts.done &&
    // The tests are part of needsDan; the rest of it are decisions.
    (counts.awaitingTest === undefined ||
      Number.isSafeInteger(counts.awaitingTest) && counts.awaitingTest >= 0 && counts.awaitingTest <= counts.needsDan) &&
    // Totals by device and by stage are counted before the item list is cut.
    (value.workingStages === undefined || isCountRecord(value.workingStages, factoryWorkingStageKeys) &&
      sumOf(value.workingStages) === counts.working) &&
    (value.workingFailing === undefined || value.workingStages !== undefined &&
      isCountRecord(value.workingFailing, factoryWorkingStageKeys) &&
      factoryWorkingStageKeys.every((key) => value.workingFailing[key] <= value.workingStages[key])) &&
    Array.isArray(value.items) && value.items.length <= 150 && value.items.length <= counts.total &&
    value.items.every(isOverviewItem) &&
    isOverviewWithinCounts(value) &&
    isOverviewTestDevices(value) &&
    isOverviewQueue(value) &&
    new Set(value.items.map((item) => item.issue.number)).size === value.items.length &&
    typeof value.truncated === 'boolean' &&
    (value.truncated || value.items.length === counts.total &&
      value.items.filter((item) => item.awaitingTest).length === (counts.awaitingTest ?? 0)) &&
    Array.isArray(value.drift) && value.drift.length <= 100 &&
    value.drift.every((entry) => hasExactKeys(entry, ['kind', 'issue', 'detail']) &&
      overviewDriftKinds.includes(entry.kind) &&
      (entry.issue === null || Number.isSafeInteger(entry.issue) && entry.issue > 0) &&
      boundedString(entry.detail, 300, 1));
}

export function isNowSseEvent(value, options = {}) {
  if (!isObject(value) || Object.keys(value).length !== 2 ||
    !Object.keys(value).every((key) => ['event', 'data'].includes(key)) ||
    !nowSseEventNames.includes(value.event)) return false;
  switch (value.event) {
    case 'mode':
    case 'now':
    case 'settings_changed':
      return isEmptyObject(value.data);
    case 'mail_send_receipt':
      return mailSendEventSchema.safeParse(value.data).success;
    case 'board':
      return isFactoryBoardUpdate(value.data);
    case 'voice-wake':
      return isJarvisVoiceWakeEvent(value.data);
    case 'job':
      return isBackgroundJob(value.data);
    case 'jarvis-activity':
      return isJarvisActivityEvent(value.data);
    case 'workspace-ready':
      return isObject(value.data) &&
        Object.keys(value.data).every((key) =>
          ['sessionId', 'trustedBlobHost', 'windowsControlVersion', 'windowsTurnOrigin', 'windowsVoiceTab', 'pcHost', 'htmlDelivery'].includes(key)) &&
        Object.keys(value.data).includes('sessionId') &&
        typeof value.data.sessionId === 'string' && workspaceSessionIdPattern.test(value.data.sessionId) &&
        (value.data.trustedBlobHost === undefined ||
          boundedText(value.data.trustedBlobHost, 253)) &&
        (value.data.windowsControlVersion === undefined || value.data.windowsControlVersion === 2) &&
        (value.data.windowsTurnOrigin === undefined || value.data.windowsTurnOrigin === true) &&
        (value.data.windowsVoiceTab === undefined || typeof value.data.windowsVoiceTab === 'boolean') &&
        (value.data.pcHost === undefined || value.data.pcHost === true) &&
        (value.data.htmlDelivery === undefined || value.data.htmlDelivery === true);
    case 'workspace-command':
      return isObject(value.data) && Object.keys(value.data).every((key) => ['command', 'expiresAt', 'delivery'].includes(key)) &&
        Object.keys(value.data).includes('command') && Object.keys(value.data).includes('expiresAt') &&
        isWorkspaceCommand(value.data.command, options) &&
        Number.isSafeInteger(value.data.expiresAt) && value.data.expiresAt > 0 &&
        (value.data.delivery === undefined || isHtmlDelivery(value.data.delivery, value.data.command));
    case 'workspace-cancel':
      return isObject(value.data) && Object.keys(value.data).length === 1 &&
        typeof value.data.commandId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value.data.commandId);
    case 'ui-navigation-command':
      return isUiNavigationCommand(value.data);
    case 'ui-navigation-cancel':
      return isUiNavigationCancelFrame(value.data);
    default:
      return false;
  }
}

export function isTaskEventStreamEvent(value) {
  if (!isObject(value) || typeof value.event !== 'string') return false;
  if (value.event === 'ready') {
    return Object.keys(value).length === 2 &&
      Object.keys(value).every((key) => ['event', 'data'].includes(key)) &&
      isEmptyObject(value.data);
  }
  return value.event === 'task' &&
    Object.keys(value).length === 3 &&
    Object.keys(value).every((key) => ['event', 'id', 'data'].includes(key)) &&
    isTaskEventMessage(value.data) && value.id === value.data.id;
}
export const issueAttachmentFields = Object.freeze({
  attachmentIds: {
    type: 'array', maxItems: 5, uniqueItems: true,
    items: { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' },
  },
  publish: { type: 'string', enum: ['description', 'public'], default: 'description' },
});
export const defaultTiboResetWatch = Object.freeze({
  id: 'tibo-resets', handle: 'thsottiaux', interest: 'Codex usage resets', delivery: 'push', enabled: true,
});

export function normalizeXWatchHandle(input) {
  if (typeof input !== 'string') return null;
  const handle = input.trim().replace(/^@/, '');
  return /^[A-Za-z0-9_]{1,15}$/.test(handle) ? handle.toLowerCase() : null;
}

export function normalizeXWatches(value) {
  return normalizeWatchRows(value, false);
}

export function isSourcePriority(value) {
  return value === 'critical' || value === 'high' || value === 'normal';
}

export function normalizePrioritizedXWatches(value) {
  return normalizeWatchRows(value, true);
}

function normalizeWatchRows(value, prioritized) {
  if (!Array.isArray(value) || value.length > 50) return null;
  const watches = [];
  const ids = new Set();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        Object.keys(entry).some(key => !(prioritized && key === 'priority') && !['id', 'handle', 'interest', 'delivery', 'enabled'].includes(key)) ||
        (prioritized && !isSourcePriority(entry.priority)) ||
        typeof entry.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(entry.id) ||
        typeof entry.enabled !== 'boolean' || !['inbox', 'push'].includes(entry.delivery) ||
        typeof entry.interest !== 'string' || /\p{Cc}/u.test(entry.interest.replace(/[\t\r\n]/gu, ''))) return null;
    const id = entry.id.toLowerCase();
    const handle = entry.handle === null ? null : normalizeXWatchHandle(entry.handle);
    const interest = entry.interest.replace(/\r\n?/gu, '\n').trim().replace(/[^\S\n]+/gu, ' ');
    if (ids.has(id) || (entry.handle !== null && !handle) || !/[\p{L}\p{N}]/u.test(interest)) return null;
    ids.add(id);
    watches.push({ id, handle, interest, delivery: entry.delivery, enabled: entry.enabled,
      ...(prioritized ? { priority: entry.priority } : {}) });
  }
  return watches;
}
export * from './mail.js';
export * from './mail-sync.js';
import { mailSendEventSchema } from './mail.js';
export * from './home-briefing.js';
export * from './voice-typed-input.js';
export * from './windows-device-receipt.js';
