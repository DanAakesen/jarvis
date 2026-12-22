export type VoiceSettingsScope = "windows";
export type VoiceTurnDetectionEagerness = "auto" | "low" | "medium" | "high";
export type VoiceNoiseReduction = "near_field" | "far_field" | "off";
export type VoiceEnglishStyle = "natural" | "british_masculine";
/** The Voice model calls use: Realtime 2.1 (the default) or Live 1.2. Applied from the next call; a current server keeps one choice for this PC and iPhone, an older one one per device. */
export type VoiceModel = "realtime" | "live";

export type VoiceModelOption = {
  id: VoiceModel;
  /** False while the server cannot offer that model right now; the choice is shown but cannot be selected. */
  available: boolean;
};

export type VoiceSpeedOption = {
  min: number;
  max: number;
  step: number;
};

export type VoiceSettingsOptions = {
  voices: string[];
  turnDetectionEagerness: VoiceTurnDetectionEagerness[];
  noiseReduction: VoiceNoiseReduction[];
  speed: VoiceSpeedOption | null;
  interruptResponse: boolean;
  englishStyle?: VoiceEnglishStyle[];
  /** Present only on a version 3 or 4 response, together with `voiceModel`. */
  voiceModels?: VoiceModelOption[];
  /** Present only on a version 4 response, together with `live`. */
  live?: VoiceLiveOptions;
};

/** Live 1.2 preferences, shared with iPhone by a current server. A null effort or verbosity is the service's own default. */
export type VoiceLiveSettings = {
  voice: string;
  startupGreetingEnabled: boolean;
  reasoningEffort: string | null;
  verbosity: string | null;
};

export type VoiceLiveOptions = {
  voices: { id: string; label: string; detail: string | null }[];
  /** Empty when the server cannot set the effort. */
  reasoningEfforts: string[];
  verbosities: string[];
  startupGreeting: boolean;
};

export type VoiceSettingsState = {
  scope: VoiceSettingsScope;
  revision: string;
  voice: string;
  turnDetectionEagerness: VoiceTurnDetectionEagerness;
  startupGreetingEnabled: boolean;
  noiseReduction: VoiceNoiseReduction;
  interruptResponse: boolean;
  speed: number;
  /** Present only on a version 2 or 3 response. Absent means the server does not offer English delivery. */
  englishStyle?: VoiceEnglishStyle;
  /** Present only on a version 3 or 4 response. Absent means the server does not offer a Voice model choice and every call uses Realtime. */
  voiceModel?: VoiceModel;
  /** Present when the server keeps one Voice model for iPhone and Windows; false while their earlier separate choices still differ. */
  voiceModelShared?: boolean;
  /** Shared settings iPhone still reads differently from this PC; absent when there are none. */
  unsharedSettings?: string[];
  /** Present only on a version 4 response. Absent means the server does not offer Live 1.2 preferences. */
  live?: VoiceLiveSettings;
  options: VoiceSettingsOptions;
  appliesTo: "next_session";
};

export type VoiceEditableField =
  | "voice"
  | "voiceModel"
  | "englishStyle"
  | "turnDetectionEagerness"
  | "startupGreetingEnabled"
  | "noiseReduction"
  | "interruptResponse"
  | "speed"
  | "liveVoice"
  | "liveStartupGreetingEnabled"
  | "liveReasoningEffort"
  | "liveVerbosity";

/** What the server resolves an unset English delivery to; a Save with `englishStyle: null` returns to it. */
export const DEFAULT_ENGLISH_STYLE: VoiceEnglishStyle = "british_masculine";

export type VoiceSettingsDraft = {
  baseRevision?: string;
  voice?: string;
  voiceModel?: VoiceModel;
  /** `null` is a staged reset to the server default, sent as `englishStyle: null` only when saved. */
  englishStyle?: VoiceEnglishStyle | null;
  turnDetectionEagerness?: VoiceTurnDetectionEagerness;
  startupGreetingEnabled?: boolean;
  noiseReduction?: VoiceNoiseReduction;
  interruptResponse?: boolean;
  speed?: number;
  liveVoice?: string;
  liveStartupGreetingEnabled?: boolean;
  /** `null` is a staged reset to the service default. */
  liveReasoningEffort?: string | null;
  liveVerbosity?: string | null;
};

export type VoiceFieldValues = Required<Omit<VoiceSettingsDraft, "baseRevision">>;

export type VoiceSavePayload = {
  expectedRevision: string;
  /** The version the profile was read with. Version 2 may carry englishStyle; version 3 may also carry voiceModel; version 4 may also carry live. */
  version?: 2 | 3 | 4;
  live?: Partial<VoiceLiveSettings>;
  voice?: string;
  voiceModel?: VoiceModel;
  englishStyle?: VoiceEnglishStyle | null;
  turnDetectionEagerness?: VoiceTurnDetectionEagerness;
  startupGreetingEnabled?: boolean;
  noiseReduction?: VoiceNoiseReduction;
  interruptResponse?: boolean;
  speed?: number;
};

export type VoiceConflictResponse = {
  conflict: unknown;
};

const REVISION_PATTERN = /^[a-f0-9]{64}$/;
const EAGERNESS_VALUES: readonly VoiceTurnDetectionEagerness[] = ["auto", "low", "medium", "high"];
const NOISE_VALUES: readonly VoiceNoiseReduction[] = ["near_field", "far_field", "off"];
const ENGLISH_STYLES: readonly VoiceEnglishStyle[] = ["natural", "british_masculine"];
const VOICE_MODELS: readonly VoiceModel[] = ["realtime", "live"];
const EDITABLE_FIELDS: readonly VoiceEditableField[] = [
  "voice",
  "voiceModel",
  "englishStyle",
  "speed",
  "turnDetectionEagerness",
  "noiseReduction",
  "interruptResponse",
  "startupGreetingEnabled",
  "liveVoice",
  "liveStartupGreetingEnabled",
  "liveReasoningEffort",
  "liveVerbosity",
];
/** Draft fields that live under `live` on the wire, never in the Realtime fields. */
const LIVE_FIELDS = {
  liveVoice: "voice",
  liveStartupGreetingEnabled: "startupGreetingEnabled",
  liveReasoningEffort: "reasoningEffort",
  liveVerbosity: "verbosity",
} as const satisfies Partial<Record<VoiceEditableField, keyof VoiceLiveSettings>>;
type LiveField = keyof typeof LIVE_FIELDS;

function isLiveField(field: VoiceEditableField): field is LiveField {
  return Object.hasOwn(LIVE_FIELDS, field);
}

/** Kept for each device by design. Every other setting is one value for iPhone and Windows. */
export const LOCAL_VOICE_FIELDS: readonly VoiceEditableField[] = ["noiseReduction", "englishStyle"];

const shownVoiceValue = (state: VoiceSettingsState, field: VoiceEditableField): unknown =>
  isLiveField(field) ? state.live?.[LIVE_FIELDS[field]] : state[field];

/** True while iPhone still holds another value, so the one shown here is this PC's alone. */
export function readDifferently(state: VoiceSettingsState, field: string): boolean {
  return field === "voiceModel" ? state.voiceModelShared === false : !!state.unsharedSettings?.includes(field);
}

/** Saving a setting shares it, so a sent one that iPhone still reads differently was not saved, whatever is shown here. */
function sentStillApart(state: VoiceSettingsState, payload: VoiceSavePayload): boolean {
  return Object.keys(payload).some(field => readDifferently(state, field));
}

/** True when the profile already holds this value wherever it applies. A null English delivery means the server default. */
function voiceValueHeld(state: VoiceSettingsState, field: VoiceEditableField, value: unknown): boolean {
  if (readDifferently(state, field)) return false;
  if (field === "speed") return typeof value === "number" && sameVoiceSpeed(value, state.speed);
  return shownVoiceValue(state, field) === (field === "englishStyle" ? value ?? DEFAULT_ENGLISH_STYLE : value);
}

function putVoiceValue(payload: VoiceSavePayload, field: VoiceEditableField, value: unknown) {
  if (isLiveField(field)) payload.live = { ...payload.live, [LIVE_FIELDS[field]]: value } as Partial<VoiceLiveSettings>;
  else (payload as Record<string, unknown>)[field] = value;
}

/** Why the server cannot take this Live value, or null when it can. Turning the greeting off is always allowed. */
function liveChoiceRefusal(options: VoiceLiveOptions, field: LiveField, value: unknown): string | null {
  switch (field) {
    case "liveVoice":
      return options.voices.some(voice => voice.id === value) ? null : "That Live 1.2 voice is not offered by this server.";
    case "liveStartupGreetingEnabled":
      if (typeof value !== "boolean") return "Choose whether the opening greeting is enabled.";
      return value && !options.startupGreeting ? "This server cannot play an opening greeting with Live 1.2." : null;
    case "liveReasoningEffort":
      return value === null || options.reasoningEfforts.includes(value as string) ? null : "That reasoning effort is not offered by this server.";
    case "liveVerbosity":
      return value === null || options.verbosities.includes(value as string) ? null : "That answer length is not offered by this server.";
  }
}

function isLiveSettings(value: unknown): value is VoiceLiveSettings {
  return (
    isRecord(value) &&
    isVoiceToken(value.voice) &&
    typeof value.startupGreetingEnabled === "boolean" &&
    (value.reasoningEffort === null || isVoiceToken(value.reasoningEffort, 64)) &&
    (value.verbosity === null || isVoiceToken(value.verbosity, 64))
  );
}

function isLiveOptions(value: unknown): value is VoiceLiveOptions {
  if (!isRecord(value) || !Array.isArray(value.voices) || !Array.isArray(value.reasoningEfforts) || !Array.isArray(value.verbosities)) return false;
  const ids = new Set<string>();
  for (const voice of value.voices) {
    if (!isRecord(voice) || !isVoiceToken(voice.id) || ids.has(voice.id) || !isVoiceToken(voice.label)) return false;
    if (voice.detail !== null && !isVoiceToken(voice.detail, 200)) return false;
    ids.add(voice.id);
  }
  return (
    value.reasoningEfforts.every(item => isVoiceToken(item, 64)) &&
    value.verbosities.every(item => isVoiceToken(item, 64)) &&
    typeof value.startupGreeting === "boolean"
  );
}

function isEnglishStyle(value: unknown): value is VoiceEnglishStyle {
  return typeof value === "string" && (ENGLISH_STYLES as readonly string[]).includes(value);
}

function isVoiceModel(value: unknown): value is VoiceModel {
  return typeof value === "string" && (VOICE_MODELS as readonly string[]).includes(value);
}

/** A non-empty list of unique, known models that always includes Realtime, the model when none was ever chosen. */
function isVoiceModelList(value: unknown): value is VoiceModelOption[] {
  if (!Array.isArray(value) || !value.length) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (!isRecord(item) || !isVoiceModel(item.id) || typeof item.available !== "boolean" || seen.has(item.id)) return false;
    seen.add(item.id);
  }
  return seen.has("realtime");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isVoiceToken(value: unknown, maxLength = 128): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    value.trim() === value &&
    !/[\x00-\x1f]/.test(value)
  );
}

function isEagerness(value: unknown): value is VoiceTurnDetectionEagerness {
  return typeof value === "string" && (EAGERNESS_VALUES as readonly string[]).includes(value);
}

function isNoiseReduction(value: unknown): value is VoiceNoiseReduction {
  return typeof value === "string" && (NOISE_VALUES as readonly string[]).includes(value);
}

function isSpeedOption(value: unknown): value is VoiceSpeedOption {
  if (!isRecord(value)) return false;
  const { min, max, step } = value;
  return (
    typeof min === "number" &&
    Number.isFinite(min) &&
    min > 0 &&
    typeof max === "number" &&
    Number.isFinite(max) &&
    max > min &&
    typeof step === "number" &&
    Number.isFinite(step) &&
    step > 0 &&
    step <= max - min
  );
}

export function isVoiceSettings(value: unknown): value is VoiceSettingsState {
  if (!isRecord(value)) return false;
  if (value.scope !== "windows") return false;
  if (typeof value.revision !== "string" || !REVISION_PATTERN.test(value.revision)) return false;
  if (!isVoiceToken(value.voice)) return false;
  if (!isEagerness(value.turnDetectionEagerness)) return false;
  if (typeof value.startupGreetingEnabled !== "boolean") return false;
  if (!isNoiseReduction(value.noiseReduction)) return false;
  if (typeof value.interruptResponse !== "boolean") return false;
  if (typeof value.speed !== "number" || !Number.isFinite(value.speed) || value.speed <= 0) return false;
  if (value.appliesTo !== "next_session") return false;
  if (!isRecord(value.options)) return false;

  const { voices, turnDetectionEagerness, noiseReduction, speed, interruptResponse, englishStyle: styles, voiceModels, live: liveOptions } = value.options;
  if (!Array.isArray(voices) || !voices.every(item => isVoiceToken(item))) return false;
  if (!Array.isArray(turnDetectionEagerness) || !turnDetectionEagerness.every(isEagerness)) return false;
  if (!Array.isArray(noiseReduction) || !noiseReduction.every(isNoiseReduction)) return false;
  if (speed !== null && !isSpeedOption(speed)) return false;
  if (typeof interruptResponse !== "boolean") return false;
  // Version 2 and 3 fields are optional, but when they are present they must be exactly what the contract allows.
  if (value.englishStyle !== undefined && !isEnglishStyle(value.englishStyle)) return false;
  if (styles !== undefined && (!Array.isArray(styles) || !styles.every(isEnglishStyle))) return false;
  // The Voice model and its offered list come together or not at all. Like the contract, a stored model the list does not name is still a valid profile.
  if ((value.voiceModel === undefined) !== (voiceModels === undefined)) return false;
  if (value.voiceModelShared !== undefined && typeof value.voiceModelShared !== "boolean") return false;
  if (value.unsharedSettings !== undefined && (!Array.isArray(value.unsharedSettings) || !value.unsharedSettings.every(item => isVoiceToken(item)))) return false;
  if (value.voiceModel !== undefined) {
    if (!isVoiceModel(value.voiceModel) || !isVoiceModelList(voiceModels)) return false;
  }
  if ((value.live === undefined) !== (liveOptions === undefined)) return false;
  if (value.live !== undefined && (value.voiceModel === undefined || !isLiveSettings(value.live) || !isLiveOptions(liveOptions))) return false;

  return true;
}

/** The wire version that produced this profile: 4 carries Live preferences, 3 the Voice model, 2 englishStyle, anything else is the exact version 1 route. */
export function voiceWireVersion(state: VoiceSettingsState): 1 | 2 | 3 | 4 {
  if (state.live !== undefined) return 4;
  if (state.voiceModel !== undefined) return 3;
  return state.englishStyle !== undefined ? 2 : 1;
}

export function advertisedEnglishStyles(state: VoiceSettingsState): VoiceEnglishStyle[] {
  return state.englishStyle === undefined ? [] : [...new Set(state.options.englishStyle ?? [])];
}

export function canEditEnglishStyle(state: VoiceSettingsState): boolean {
  const choices = advertisedEnglishStyles(state);
  return choices.length > 1 || (choices.length === 1 && choices[0] !== state.englishStyle);
}

export function formatEnglishStyle(value: VoiceEnglishStyle): string {
  return value === "british_masculine" ? "British male" : "Natural";
}

/** The Voice models this server lists for the device, in its order. Empty when the server offers no choice. A stored model the list leaves out is shown as unavailable, never dropped. */
export function advertisedVoiceModels(state: VoiceSettingsState): VoiceModelOption[] {
  if (state.voiceModel === undefined) return [];
  const listed = [...(state.options.voiceModels ?? [])];
  if (!listed.some(option => option.id === state.voiceModel)) listed.push({ id: state.voiceModel, available: false });
  return listed;
}

export function voiceModelAvailable(state: VoiceSettingsState, model: VoiceModel): boolean {
  return advertisedVoiceModels(state).some(option => option.id === model && option.available);
}

/** A choice exists when a usable model would change something: another model, or one the devices do not agree on. */
export function canEditVoiceModel(state: VoiceSettingsState): boolean {
  return advertisedVoiceModels(state).some(option => option.available && !voiceValueHeld(state, "voiceModel", option.id));
}

export function formatVoiceModel(value: VoiceModel): string {
  return value === "live" ? "Live 1.2" : "Realtime 2.1";
}

/** A version 3 answer that lists the Voice models but leaves the current one unset means the default, Realtime 2.1. */
export function normalizeVoiceProfile(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.options) || !Array.isArray(value.options.voiceModels)) return value;
  if (value.voiceModel !== undefined && value.voiceModel !== null) return value;
  return { ...value, voiceModel: "realtime" };
}

/** What a server that predates version 3 answers to a version 3 read: the one refusal that means "an older server". Every other refusal or failure is a failure, not an older server. */
export const LEGACY_VOICE_VERSION_ERROR = "version must be 1 or 2, and version 2 requires scope=windows";
/** What a server with version 3 but no Live preferences answers to a version 4 read. */
export const PRE_LIVE_VOICE_VERSION_ERROR = "version must be 1, 2 or 3; version 2 requires scope=windows and version 3 requires scope=windows or iphone";

function isVersionRefusal(value: unknown, error: string): boolean {
  if (!isRecord(value) || !isRecord(value.refused)) return false;
  const { status, message } = value.refused;
  return status === 400 && typeof message === "string" && message.trim() === error;
}

export function isLegacyVoiceVersionRefusal(value: unknown): boolean {
  return isVersionRefusal(value, LEGACY_VOICE_VERSION_ERROR);
}

/**
 * One read that tries the newest wire version. It steps down from version 4 or 3 only when the server says it does not know that version (the exact refusals above), so a failed,
 * missing or unavailable route never passes for an older server. From version 2 it steps down to the exact version 1 route as before.
 */
export async function readVoiceProfile(
  read: (input: { fresh?: boolean; version: 1 | 2 | 3 | 4 }) => Promise<unknown>,
  fresh: boolean,
  prefer: 1 | 2 | 3 | 4 = 4
): Promise<unknown> {
  const ask = (version: 1 | 2 | 3 | 4) => read(fresh ? { fresh: true, version } : { version });
  const refused = (value: unknown): value is { refused: { status: number } } => isRecord(value) && isRecord(value.refused);
  for (let version = prefer; ; version--) {
    const answer = await ask(version as 1 | 2 | 3 | 4);
    if (!refused(answer)) return normalizeVoiceProfile(answer);
    const canStepDown =
      version === 4
        ? isVersionRefusal(answer, PRE_LIVE_VOICE_VERSION_ERROR) || isLegacyVoiceVersionRefusal(answer)
        : version === 3
          ? isLegacyVoiceVersionRefusal(answer)
          : version === 2;
    if (!canStepDown) throw new Error(`Jarvis returned HTTP ${answer.refused.status}.`);
  }
}

/** The server refused a Voice model it cannot offer right now (voice_model_unavailable): nothing was saved, and `current` is the profile as the server holds it. */
export type VoiceModelRefusal = { refused: { status: 422; message: "voice_model_unavailable"; model?: VoiceModel; current?: unknown } };

export function isVoiceModelRefusal(value: unknown): value is VoiceModelRefusal {
  return isRecord(value) && isRecord(value.refused) && value.refused.status === 422 && value.refused.message === "voice_model_unavailable";
}

/** The server refused a Live preference it cannot apply (voice_setting_unavailable): nothing was saved. */
export type VoiceSettingRefusal = { refused: { status: 422; message: "voice_setting_unavailable"; setting?: string; current?: unknown } };

export function isVoiceSettingRefusal(value: unknown): value is VoiceSettingRefusal {
  return isRecord(value) && isRecord(value.refused) && value.refused.status === 422 && value.refused.message === "voice_setting_unavailable";
}

/** The profile a 409 (voice_settings_changed) carries, or undefined when the body has none. */
export function conflictCurrentProfile(conflict: unknown): unknown {
  return isRecord(conflict) ? conflict.current : undefined;
}

export type VoiceConflictOutcome = {
  nextDraft: VoiceSettingsDraft;
  /** The edits not staged again because the server holds a newer, different choice for that setting. */
  dropped: string;
};

/**
 * Moves unsaved changes onto a newer profile. A setting someone else changed since it was read keeps the newer value: the older change to that same setting is dropped.
 */
export function reconcileVoiceConflict(previous: VoiceSettingsState, attempted: VoiceSettingsDraft, latest: VoiceSettingsState): VoiceConflictOutcome {
  const wanted = changedVoiceFields(previous, attempted);
  // Another device that joined two separate choices made a newer one, even when it kept the value shown here.
  const serverChanged = (field: VoiceEditableField) =>
    (readDifferently(previous, field) && !readDifferently(latest, field)) ||
    (field === "speed" ? !sameVoiceSpeed(previous.speed, latest.speed) : shownVoiceValue(previous, field) !== shownVoiceValue(latest, field));
  const payload: VoiceSavePayload = { expectedRevision: latest.revision };
  for (const field of wanted) if (!serverChanged(field)) putVoiceValue(payload, field, attempted[field]);
  const nextDraft = payloadToDraft(latest, payload);
  const staged = new Set(changedVoiceFields(latest, nextDraft));
  const lost: VoiceSettingsDraft = { baseRevision: previous.revision };
  for (const field of wanted) {
    if (!staged.has(field) && !voiceValueHeld(latest, field, attempted[field])) (lost as Record<string, unknown>)[field] = attempted[field];
  }
  return { nextDraft, dropped: describeStagedVoiceChanges(latest, lost) };
}

export function hasVoiceScopeMismatch(value: unknown): boolean {
  return isRecord(value) && value.scope !== "windows";
}

export function voiceResponseValidationError(
  value: unknown,
  context: "load" | "receipt" | "readback" = "load"
): string | null {
  if (isVoiceSettings(value)) return null;
  if (isRecord(value)) {
    const missing = !Object.hasOwn(value, "scope") || value.scope === undefined || value.scope === null || value.scope === "";
    if (missing) {
      if (context === "receipt") {
        return 'The save response omitted scope "windows". Verifying your voice settings.';
      }
      if (context === "readback") {
        return 'Readback returned unscoped voice settings (missing scope "windows"). Editing is disabled until the server confirms the Windows scope.';
      }
      return 'The server returned unscoped voice settings (missing scope "windows"). Editing is disabled to protect shared defaults.';
    }
    if (value.scope !== "windows") {
      const actual = typeof value.scope === "string" ? value.scope.trim() || "invalid" : String(value.scope);
      if (context === "receipt") {
        return `The save response echoed scope "${actual}" instead of "windows". Verifying your voice settings.`;
      }
      if (context === "readback") {
        return `Readback returned scope "${actual}" instead of "windows". Editing is disabled until the server confirms the Windows scope.`;
      }
      return `The server returned voice settings for scope "${actual}" instead of "windows". Editing is disabled to protect other devices.`;
    }
  }
  if (context === "receipt") return "The save response could not be confirmed.";
  if (context === "readback") {
    return "Jarvis returned an incomplete voice settings response during readback. Refresh before trying again.";
  }
  return "Jarvis returned an incomplete voice settings response. Refresh to try again.";
}

export function isVoiceConflict(value: unknown): value is VoiceConflictResponse {
  return isRecord(value) && Object.hasOwn(value, "conflict");
}

export function advertisedVoices(state: VoiceSettingsState): string[] {
  return [...new Set(state.options.voices)];
}

export function advertisedEagerness(state: VoiceSettingsState): VoiceTurnDetectionEagerness[] {
  return [...new Set(state.options.turnDetectionEagerness)];
}

export function advertisedNoiseReduction(state: VoiceSettingsState): VoiceNoiseReduction[] {
  return [...new Set(state.options.noiseReduction)];
}

export function canEditVoiceChoice(state: VoiceSettingsState): boolean {
  const choices = advertisedVoices(state);
  return choices.length > 1 || (choices.length === 1 && choices[0] !== state.voice);
}

export function canEditEagerness(state: VoiceSettingsState): boolean {
  const choices = advertisedEagerness(state);
  return choices.length > 1 || (choices.length === 1 && choices[0] !== state.turnDetectionEagerness);
}

export function canEditNoiseReduction(state: VoiceSettingsState): boolean {
  const choices = advertisedNoiseReduction(state);
  return choices.length > 1 || (choices.length === 1 && choices[0] !== state.noiseReduction);
}

export function canEditSpeed(state: VoiceSettingsState): boolean {
  return state.options.speed !== null;
}

export function canEditInterruptResponse(state: VoiceSettingsState): boolean {
  return state.options.interruptResponse === true;
}

function stepDecimals(step: number): number {
  const text = step.toString();
  if (text.includes("e-")) {
    const exp = Number(text.split("e-")[1]);
    return Number.isFinite(exp) ? Math.min(4, Math.max(0, exp)) : 2;
  }
  const dot = text.indexOf(".");
  return dot === -1 ? 0 : Math.min(4, text.length - dot - 1);
}

export function normalizeVoiceSpeed(raw: number, option: VoiceSpeedOption): number {
  const decimals = Math.max(stepDecimals(option.step), stepDecimals(option.min));
  const clamped = Math.max(option.min, Math.min(option.max, raw));
  const steps = Math.round((clamped - option.min) / option.step);
  const snapped = Math.min(option.max, option.min + steps * option.step);
  return Number(snapped.toFixed(decimals));
}

export function sameVoiceSpeed(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-4;
}

export function stageVoiceField<K extends VoiceEditableField>(
  state: VoiceSettingsState,
  draft: VoiceSettingsDraft,
  field: K,
  value: VoiceFieldValues[K]
): VoiceSettingsDraft {
  const next: VoiceSettingsDraft = { ...draft };
  let normalized: VoiceFieldValues[K] = value;

  if (field === "speed" && state.options.speed && typeof value === "number" && Number.isFinite(value)) {
    normalized = normalizeVoiceSpeed(value, state.options.speed) as VoiceFieldValues[K];
  }

  // A shared setting stays staged when the shown value is picked: the other device may still hold its own.
  if (LOCAL_VOICE_FIELDS.includes(field) && voiceValueHeld(state, field, normalized)) {
    delete next[field];
  } else {
    next[field] = normalized as VoiceSettingsDraft[K];
  }

  const hasChanges = EDITABLE_FIELDS.some(key => Object.hasOwn(next, key) && next[key] !== undefined);
  if (!hasChanges) return {};
  next.baseRevision = state.revision;
  return next;
}

/** Stage or clear a reset of English delivery to the server default. A style that already is the default needs no reset. */
export function stageEnglishStyleReset(state: VoiceSettingsState, draft: VoiceSettingsDraft): VoiceSettingsDraft {
  const next: VoiceSettingsDraft = { ...draft };
  if (state.englishStyle === DEFAULT_ENGLISH_STYLE) delete next.englishStyle;
  else next.englishStyle = null;
  const hasChanges = EDITABLE_FIELDS.some(key => Object.hasOwn(next, key) && next[key] !== undefined);
  if (!hasChanges) return {};
  next.baseRevision = state.revision;
  return next;
}

/** The staged edits to save. A device-only setting needs a different value; a shared one is saved on any pick. */
export function changedVoiceFields(state: VoiceSettingsState, draft: VoiceSettingsDraft): VoiceEditableField[] {
  return EDITABLE_FIELDS.filter(field =>
    Object.hasOwn(draft, field) && draft[field] !== undefined &&
    !(LOCAL_VOICE_FIELDS.includes(field) && voiceValueHeld(state, field, draft[field])));
}

export function effectiveVoiceSelection(state: VoiceSettingsState, draft: VoiceSettingsDraft) {
  const changed = changedVoiceFields(state, draft);
  return {
    voice: draft.voice ?? state.voice,
    voiceModel: draft.voiceModel ?? state.voiceModel,
    englishStyle: draft.englishStyle === null ? DEFAULT_ENGLISH_STYLE : draft.englishStyle ?? state.englishStyle,
    turnDetectionEagerness: draft.turnDetectionEagerness ?? state.turnDetectionEagerness,
    startupGreetingEnabled: draft.startupGreetingEnabled ?? state.startupGreetingEnabled,
    noiseReduction: draft.noiseReduction ?? state.noiseReduction,
    interruptResponse: draft.interruptResponse ?? state.interruptResponse,
    speed: draft.speed ?? state.speed,
    liveVoice: draft.liveVoice ?? state.live?.voice,
    liveStartupGreetingEnabled: draft.liveStartupGreetingEnabled ?? state.live?.startupGreetingEnabled,
    liveReasoningEffort: draft.liveReasoningEffort !== undefined ? draft.liveReasoningEffort : state.live?.reasoningEffort ?? null,
    liveVerbosity: draft.liveVerbosity !== undefined ? draft.liveVerbosity : state.live?.verbosity ?? null,
    changed,
    dirty: changed.length > 0,
  };
}

export function buildVoiceSavePayload(
  state: VoiceSettingsState,
  draft: VoiceSettingsDraft
): { payload?: VoiceSavePayload; reason?: string } {
  if (draft.baseRevision && draft.baseRevision !== state.revision) {
    return { reason: "Voice settings changed on the server. Review the refreshed values before saving." };
  }
  const changed = changedVoiceFields(state, draft);
  if (!changed.length) return {};

  const wire = voiceWireVersion(state);
  const payload: VoiceSavePayload = { expectedRevision: state.revision, ...(wire > 1 ? { version: wire as 2 | 3 | 4 } : {}) };

  for (const field of changed) {
    if (isLiveField(field)) {
      if (!state.live || !state.options.live) return { reason: "Live 1.2 settings are not available on this server." };
      const value = draft[field];
      const reason = liveChoiceRefusal(state.options.live, field, value);
      if (reason) return { reason };
      putVoiceValue(payload, field, value);
    } else if (field === "voiceModel") {
      const value = draft.voiceModel;
      if (!value || !advertisedVoiceModels(state).some(option => option.id === value)) {
        return { reason: "That Voice model is not offered by this server." };
      }
      if (!voiceModelAvailable(state, value)) {
        return { reason: `${formatVoiceModel(value)} is not available right now. Nothing was changed.` };
      }
      payload.voiceModel = value;
    } else if (field === "englishStyle") {
      const value = draft.englishStyle === null ? DEFAULT_ENGLISH_STYLE : draft.englishStyle;
      if (!value || !advertisedEnglishStyles(state).includes(value)) {
        return { reason: "That English delivery is not offered by this server." };
      }
      payload.englishStyle = draft.englishStyle === null ? null : value;
    } else if (field === "voice") {
      const value = draft.voice;
      if (!value || !advertisedVoices(state).includes(value)) {
        return { reason: "Selected voice is not supported by this server." };
      }
      payload.voice = value;
    } else if (field === "turnDetectionEagerness") {
      const value = draft.turnDetectionEagerness;
      if (!value || !advertisedEagerness(state).includes(value)) {
        return { reason: "Selected pause sensitivity is not supported by this server." };
      }
      payload.turnDetectionEagerness = value;
    } else if (field === "noiseReduction") {
      const value = draft.noiseReduction;
      if (!value || !advertisedNoiseReduction(state).includes(value)) {
        return { reason: "Selected noise reduction mode is not supported by this server." };
      }
      payload.noiseReduction = value;
    } else if (field === "speed") {
      const option = state.options.speed;
      const value = draft.speed;
      if (!option) {
        return { reason: "Speaking speed cannot be adjusted on this server." };
      }
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { reason: "Enter a valid speaking speed." };
      }
      if (value < option.min - 1e-6 || value > option.max + 1e-6) {
        return { reason: `Speaking speed must be between ${formatVoiceSpeed(option.min)} and ${formatVoiceSpeed(option.max)}.` };
      }
      const aligned = normalizeVoiceSpeed(value, option);
      if (Math.abs(value - aligned) > 1e-4) {
        return { reason: `Speaking speed must use steps of ${option.step}.` };
      }
      payload.speed = aligned;
    } else if (field === "interruptResponse") {
      if (!state.options.interruptResponse) {
        return { reason: "Interruptions cannot be adjusted on this server." };
      }
      if (typeof draft.interruptResponse !== "boolean") {
        return { reason: "Choose whether interruptions are allowed." };
      }
      payload.interruptResponse = draft.interruptResponse;
    } else if (field === "startupGreetingEnabled") {
      if (typeof draft.startupGreetingEnabled !== "boolean") {
        return { reason: "Choose whether the startup greeting is enabled." };
      }
      payload.startupGreetingEnabled = draft.startupGreetingEnabled;
    }
  }

  return { payload };
}

function shownValuesMatch(state: VoiceSettingsState, payload: VoiceSavePayload): boolean {
  if (payload.voice !== undefined && state.voice !== payload.voice) return false;
  if (payload.voiceModel !== undefined && state.voiceModel !== payload.voiceModel) return false;
  if (payload.englishStyle !== undefined && state.englishStyle !== (payload.englishStyle ?? DEFAULT_ENGLISH_STYLE)) return false;
  if (payload.turnDetectionEagerness !== undefined && state.turnDetectionEagerness !== payload.turnDetectionEagerness) return false;
  if (payload.startupGreetingEnabled !== undefined && state.startupGreetingEnabled !== payload.startupGreetingEnabled) return false;
  if (payload.noiseReduction !== undefined && state.noiseReduction !== payload.noiseReduction) return false;
  if (payload.interruptResponse !== undefined && state.interruptResponse !== payload.interruptResponse) return false;
  if (payload.speed !== undefined && !sameVoiceSpeed(state.speed, payload.speed)) return false;
  for (const [key, value] of Object.entries(payload.live ?? {})) {
    if (state.live?.[key as keyof VoiceLiveSettings] !== value) return false;
  }
  return true;
}

export function payloadMatchesVoiceState(state: VoiceSettingsState, payload: VoiceSavePayload): boolean {
  return shownValuesMatch(state, payload) && !sentStillApart(state, payload);
}

/** The profile this PC's write leaves behind: what was sent, now read by iPhone too. */
export function applyVoicePayload(state: VoiceSettingsState, payload: VoiceSavePayload): VoiceSettingsState {
  const { expectedRevision: _revision, version: _version, live, englishStyle, ...sent } = payload;
  return {
    ...state,
    ...sent,
    ...(englishStyle !== undefined ? { englishStyle: englishStyle ?? DEFAULT_ENGLISH_STYLE } : {}),
    ...(sent.voiceModel ? { voiceModelShared: true } : {}),
    ...(live && state.live ? { live: { ...state.live, ...live } } : {}),
    unsharedSettings: state.unsharedSettings?.filter(field => !Object.hasOwn(sent, field)),
  };
}

export function saveVoiceReceiptMatches(response: unknown, payload: VoiceSavePayload): response is VoiceSettingsState {
  return isVoiceSettings(response) && payloadMatchesVoiceState(response, payload);
}

export function payloadToDraft(state: VoiceSettingsState, payload: VoiceSavePayload): VoiceSettingsDraft {
  let draft: VoiceSettingsDraft = {};
  if (payload.voice !== undefined && advertisedVoices(state).includes(payload.voice)) {
    draft = stageVoiceField(state, draft, "voice", payload.voice);
  }
  if (payload.voiceModel !== undefined && voiceModelAvailable(state, payload.voiceModel)) {
    draft = stageVoiceField(state, draft, "voiceModel", payload.voiceModel);
  }
  if (payload.englishStyle === null && advertisedEnglishStyles(state).includes(DEFAULT_ENGLISH_STYLE)) {
    draft = stageEnglishStyleReset(state, draft);
  } else if (payload.englishStyle && advertisedEnglishStyles(state).includes(payload.englishStyle)) {
    draft = stageVoiceField(state, draft, "englishStyle", payload.englishStyle);
  }
  if (
    payload.turnDetectionEagerness !== undefined &&
    advertisedEagerness(state).includes(payload.turnDetectionEagerness)
  ) {
    draft = stageVoiceField(state, draft, "turnDetectionEagerness", payload.turnDetectionEagerness);
  }
  if (payload.noiseReduction !== undefined && advertisedNoiseReduction(state).includes(payload.noiseReduction)) {
    draft = stageVoiceField(state, draft, "noiseReduction", payload.noiseReduction);
  }
  if (payload.speed !== undefined && state.options.speed !== null) {
    draft = stageVoiceField(state, draft, "speed", payload.speed);
  }
  if (payload.interruptResponse !== undefined && state.options.interruptResponse) {
    draft = stageVoiceField(state, draft, "interruptResponse", payload.interruptResponse);
  }
  if (payload.startupGreetingEnabled !== undefined) {
    draft = stageVoiceField(state, draft, "startupGreetingEnabled", payload.startupGreetingEnabled);
  }
  for (const field of Object.keys(LIVE_FIELDS) as LiveField[]) {
    const value = payload.live?.[LIVE_FIELDS[field]];
    if (value !== undefined && state.options.live && !liveChoiceRefusal(state.options.live, field, value)) {
      draft = stageVoiceField(state, draft, field, value as VoiceFieldValues[LiveField]);
    }
  }
  return draft;
}

export type VoiceReadbackOutcome = {
  verified: boolean;
  error: string;
  /** How the lost change is named when it was not verified. */
  label?: "Not saved" | "Could not confirm";
};

export function reconcileVoiceReadback(
  previous: VoiceSettingsState,
  payload: VoiceSavePayload,
  latest: VoiceSettingsState,
  originalMessage: string
): VoiceReadbackOutcome {
  // Picking the shown value matches before it is written, so matching values with an unmoved revision prove nothing.
  const moved = latest.revision !== previous.revision;
  const matches = shownValuesMatch(latest, payload);
  const apart = sentStillApart(latest, payload);
  if (moved && matches && !apart) return { verified: true, error: "" };
  const profile = describeVoiceProfile(latest);
  const found = apart && matches
    ? `This PC reads ${profile}, but iPhone still has a different choice.`
    : moved
      ? `Readback showed your voice settings changed on the server to ${profile}.`
      : matches
        ? `This PC reads ${profile}, but the readback cannot show whether the choice reached iPhone.`
        : `Readback confirmed your voice settings are still set to ${profile}.`;
  return { verified: false, error: `${originalMessage} ${found}`, label: apart || (!moved && !matches) ? "Not saved" : "Could not confirm" };
}

export function formatVoiceName(voice: string): string {
  const clean = voice.replaceAll("_", " ").trim();
  if (!clean) return "Unknown";
  if (/^[a-z]+$/.test(clean)) return clean.charAt(0).toUpperCase() + clean.slice(1);
  return clean;
}

export function formatVoiceEagerness(value: VoiceTurnDetectionEagerness): string {
  switch (value) {
    case "auto":
      return "Automatic";
    case "low":
      return "Patient (low)";
    case "medium":
      return "Balanced (medium)";
    case "high":
      return "Quick (high)";
  }
}

export function formatVoiceNoiseReduction(value: VoiceNoiseReduction): string {
  switch (value) {
    case "near_field":
      return "Close mic (near field)";
    case "far_field":
      return "Room mic (far field)";
    case "off":
      return "Off";
  }
}

export function formatVoiceSpeed(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const rounded = Number(value.toFixed(2));
  return `${rounded}×`;
}

export function formatLiveVoice(options: VoiceLiveOptions | undefined, id: string): string {
  return options?.voices.find(voice => voice.id === id)?.label ?? formatVoiceName(id);
}

export function formatLiveChoice(value: string | null): string {
  if (value === null) return "Service default";
  return value === "xhigh" ? "Extra high" : formatVoiceName(value);
}

export function describeVoiceProfile(state: VoiceSettingsState): string {
  // Live 1.2 reads none of the settings below, only its own preferences when the server offers them.
  if (state.voiceModel === "live") {
    const live = state.live;
    if (!live) return formatVoiceModel("live");
    return [
      formatVoiceModel("live"),
      `${formatLiveVoice(state.options.live, live.voice)} voice`,
      ...(live.reasoningEffort ? [`${formatLiveChoice(live.reasoningEffort)} reasoning`] : []),
      ...(live.verbosity ? [`${formatLiveChoice(live.verbosity)} answer length`] : []),
      ...(state.options.live?.startupGreeting ? [`Greeting ${live.startupGreetingEnabled ? "on" : "off"}`] : []),
    ].join(" · ");
  }
  return [
    formatVoiceName(state.voice),
    ...(state.voiceModel ? [formatVoiceModel(state.voiceModel)] : []),
    ...(state.englishStyle ? [`${formatEnglishStyle(state.englishStyle)} English`] : []),
    `${formatVoiceSpeed(state.speed)} speed`,
    `${formatVoiceEagerness(state.turnDetectionEagerness)} pause`,
    formatVoiceNoiseReduction(state.noiseReduction),
    `Interruptions ${state.interruptResponse ? "on" : "off"}`,
    `Greeting ${state.startupGreetingEnabled ? "on" : "off"}`,
  ].join(" · ");
}

export function describeStagedVoiceChanges(state: VoiceSettingsState, draft: VoiceSettingsDraft): string {
  const chosen = draft.voiceModel ?? state.voiceModel ?? "realtime";
  return changedVoiceFields(state, draft)
    .map(field => {
      // The other model's rows are hidden, so their staged changes say which model they belong to.
      const owner: VoiceModel = isLiveField(field) ? "live" : "realtime";
      const hidden = field !== "voiceModel" && owner !== chosen;
      return `${describeStagedVoiceChange(field, state, draft)}${hidden ? ` (${formatVoiceModel(owner)})` : ""}`;
    })
    .join(", ");
}

function describeStagedVoiceChange(
  field: VoiceEditableField,
  state: VoiceSettingsState,
  draft: VoiceSettingsDraft,
): string {
  switch (field) {
    case "voice":
      return `Voice → ${formatVoiceName(draft.voice ?? state.voice)}`;
    case "voiceModel":
      return `Voice model → ${formatVoiceModel(draft.voiceModel ?? state.voiceModel ?? "realtime")}`;
    case "englishStyle":
      return draft.englishStyle === null
        ? `English → Default (${formatEnglishStyle(DEFAULT_ENGLISH_STYLE)})`
        : `English → ${formatEnglishStyle(draft.englishStyle ?? state.englishStyle ?? "natural")}`;
    case "speed":
      return `Speed → ${formatVoiceSpeed(draft.speed ?? state.speed)}`;
    case "turnDetectionEagerness":
      return `Pause → ${formatVoiceEagerness(draft.turnDetectionEagerness ?? state.turnDetectionEagerness)}`;
    case "noiseReduction":
      return `Noise → ${formatVoiceNoiseReduction(draft.noiseReduction ?? state.noiseReduction)}`;
    case "interruptResponse":
      return `Interruptions → ${draft.interruptResponse ? "On" : "Off"}`;
    case "startupGreetingEnabled":
      return `Greeting → ${draft.startupGreetingEnabled ? "On" : "Off"}`;
    case "liveVoice":
      return `Voice → ${formatLiveVoice(state.options.live, draft.liveVoice ?? state.live?.voice ?? "")}`;
    case "liveStartupGreetingEnabled":
      return `Opening greeting → ${draft.liveStartupGreetingEnabled ? "On" : "Off"}`;
    case "liveReasoningEffort":
      return `Reasoning effort → ${formatLiveChoice(draft.liveReasoningEffort ?? null)}`;
    case "liveVerbosity":
      return `Answer length → ${formatLiveChoice(draft.liveVerbosity ?? null)}`;
  }
}

export function isHttp404Error(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\b404\b/.test(message);
}

export function isHttp409Error(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\b409\b/.test(message);
}

export function friendlyVoiceError(error: unknown, fallback: string): string {
  if (isHttp404Error(error)) {
    return "This server does not offer voice settings yet.";
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return fallback;
}
