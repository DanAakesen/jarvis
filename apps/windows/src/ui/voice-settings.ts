export type VoiceSettingsScope = "windows";
export type VoiceTurnDetectionEagerness = "auto" | "low" | "medium" | "high";
export type VoiceNoiseReduction = "near_field" | "far_field" | "off";
export type VoiceEnglishStyle = "natural" | "british_masculine";
/** The Voice model this device's calls use: Realtime 2.1 (the default) or Live 1.2. Chosen per device and applied from the next call. */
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
  /** Present only on a version 3 response, together with `voiceModel`. */
  voiceModels?: VoiceModelOption[];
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
  /** Present only on a version 3 response. Absent means the server does not offer a Voice model choice and every call uses Realtime. */
  voiceModel?: VoiceModel;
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
  | "speed";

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
};

export type VoiceSavePayload = {
  expectedRevision: string;
  /** The version the profile was read with. Version 2 may carry englishStyle; version 3 may also carry voiceModel. */
  version?: 2 | 3;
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
];

function isEnglishStyle(value: unknown): value is VoiceEnglishStyle {
  return typeof value === "string" && (ENGLISH_STYLES as readonly string[]).includes(value);
}

function isVoiceModel(value: unknown): value is VoiceModel {
  return typeof value === "string" && (VOICE_MODELS as readonly string[]).includes(value);
}

/** A non-empty list of unique, known models that always includes Realtime, the default every device can fall back to. */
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

  const { voices, turnDetectionEagerness, noiseReduction, speed, interruptResponse, englishStyle: styles, voiceModels } = value.options;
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
  if (value.voiceModel !== undefined) {
    if (!isVoiceModel(value.voiceModel) || !isVoiceModelList(voiceModels)) return false;
  }

  return true;
}

/** The wire version that produced this profile: 3 carries the Voice model, 2 carries englishStyle, anything else is the exact version 1 route. */
export function voiceWireVersion(state: VoiceSettingsState): 1 | 2 | 3 {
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

/** A choice exists only when another model than the current one can be used right now. */
export function canEditVoiceModel(state: VoiceSettingsState): boolean {
  return advertisedVoiceModels(state).some(option => option.id !== state.voiceModel && option.available);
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

export function isLegacyVoiceVersionRefusal(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.refused)) return false;
  const { status, message } = value.refused;
  return status === 400 && typeof message === "string" && message.trim() === LEGACY_VOICE_VERSION_ERROR;
}

/**
 * One read that tries the newest wire version. It steps down from version 3 only when the server says it does not know version 3 (the legacy refusal above), so a failed, missing or
 * unavailable route never passes for an older server. From version 2 it steps down to the exact version 1 route as before.
 */
export async function readVoiceProfile(
  read: (input: { fresh?: boolean; version: 1 | 2 | 3 }) => Promise<unknown>,
  fresh: boolean,
  prefer: 1 | 2 | 3 = 3
): Promise<unknown> {
  const ask = (version: 1 | 2 | 3) => read(fresh ? { fresh: true, version } : { version });
  const refused = (value: unknown): value is { refused: { status: number } } => isRecord(value) && isRecord(value.refused);
  for (let version = prefer; ; version--) {
    const answer = await ask(version as 1 | 2 | 3);
    if (!refused(answer)) return normalizeVoiceProfile(answer);
    const canStepDown = version === 3 ? isLegacyVoiceVersionRefusal(answer) : version === 2;
    if (!canStepDown) throw new Error(`Jarvis returned HTTP ${answer.refused.status}.`);
  }
}

/** The server refused a Voice model it cannot offer right now (voice_model_unavailable): nothing was saved, and `current` is the profile as the server holds it. */
export type VoiceModelRefusal = { refused: { status: 422; message: "voice_model_unavailable"; model?: VoiceModel; current?: unknown } };

export function isVoiceModelRefusal(value: unknown): value is VoiceModelRefusal {
  return isRecord(value) && isRecord(value.refused) && value.refused.status === 422 && value.refused.message === "voice_model_unavailable";
}

/** The profile a 409 (voice_settings_changed) carries, or undefined when the body has none. */
export function conflictCurrentProfile(conflict: unknown): unknown {
  return isRecord(conflict) ? conflict.current : undefined;
}

export type VoiceConflictOutcome = {
  nextDraft: VoiceSettingsDraft;
  /** The edits staged again on the newer settings. */
  kept: string;
  /** The edits not staged again because the server holds a newer, different choice for that setting. */
  dropped: string;
};

/**
 * After a stale save the page adopts the server's current profile and stages only what the user changed, on that profile. A setting someone else changed since the page read it keeps
 * the newer value: the user's older edit to that same setting is not staged again. Nothing is saved here; the user saves the result.
 */
export function reconcileVoiceConflict(previous: VoiceSettingsState, attempted: VoiceSettingsDraft, latest: VoiceSettingsState): VoiceConflictOutcome {
  const wanted = changedVoiceFields(previous, attempted);
  const serverChanged = (field: VoiceEditableField) =>
    field === "speed" ? !sameVoiceSpeed(previous.speed, latest.speed) : previous[field] !== latest[field];
  const payload: Record<string, unknown> = { expectedRevision: latest.revision };
  for (const field of wanted) if (!serverChanged(field)) payload[field] = attempted[field];
  const nextDraft = payloadToDraft(latest, payload as VoiceSavePayload);
  const staged = new Set(changedVoiceFields(latest, nextDraft));
  const lost: VoiceSettingsDraft = { baseRevision: previous.revision };
  for (const field of wanted) if (!staged.has(field)) (lost as Record<string, unknown>)[field] = attempted[field];
  return {
    nextDraft,
    kept: describeStagedVoiceChanges(latest, nextDraft),
    dropped: describeStagedVoiceChanges(latest, lost),
  };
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
        return 'The save response omitted scope "windows". Verifying your Windows voice profile.';
      }
      if (context === "readback") {
        return 'Readback returned unscoped voice settings instead of the Windows profile (missing scope "windows"). Editing is disabled until the server confirms the Windows scope.';
      }
      return 'The server returned unscoped voice settings instead of the Windows profile (missing scope "windows"). Editing is disabled to protect shared defaults.';
    }
    if (value.scope !== "windows") {
      const actual = typeof value.scope === "string" ? value.scope.trim() || "invalid" : String(value.scope);
      if (context === "receipt") {
        return `The save response echoed scope "${actual}" instead of "windows". Verifying your Windows voice profile.`;
      }
      if (context === "readback") {
        return `Readback returned scope "${actual}" instead of "windows". Editing is disabled until the server confirms the Windows scope.`;
      }
      return `The server returned voice settings for scope "${actual}" instead of "windows". Editing is disabled to protect other devices.`;
    }
  }
  if (context === "receipt") return "The save response could not be confirmed.";
  if (context === "readback") {
    return "Jarvis returned an incomplete Windows voice settings response during readback. Refresh before trying again.";
  }
  return "Jarvis returned an incomplete Windows voice settings response. Refresh to try again.";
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
  value: VoiceSettingsState[K]
): VoiceSettingsDraft {
  const next: VoiceSettingsDraft = { ...draft };
  let normalized: VoiceSettingsState[K] = value;

  if (field === "speed" && state.options.speed && typeof value === "number" && Number.isFinite(value)) {
    normalized = normalizeVoiceSpeed(value, state.options.speed) as VoiceSettingsState[K];
  }

  const unchanged =
    field === "speed"
      ? typeof normalized === "number" && sameVoiceSpeed(normalized, state.speed)
      : normalized === state[field];

  if (unchanged) {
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

export function changedVoiceFields(state: VoiceSettingsState, draft: VoiceSettingsDraft): VoiceEditableField[] {
  return EDITABLE_FIELDS.filter(field => {
    if (!Object.hasOwn(draft, field) || draft[field] === undefined) return false;
    if (field === "speed") return !sameVoiceSpeed(draft.speed as number, state.speed);
    if (field === "englishStyle") return (draft.englishStyle ?? DEFAULT_ENGLISH_STYLE) !== state.englishStyle;
    return draft[field] !== state[field];
  });
}

export function countVoiceDraftChanges(draft: VoiceSettingsDraft): number {
  return EDITABLE_FIELDS.filter(field => Object.hasOwn(draft, field) && draft[field] !== undefined).length;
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
  const payload: VoiceSavePayload = { expectedRevision: state.revision, ...(wire > 1 ? { version: wire as 2 | 3 } : {}) };

  for (const field of changed) {
    if (field === "voiceModel") {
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

export function payloadMatchesVoiceState(state: VoiceSettingsState, payload: VoiceSavePayload): boolean {
  if (payload.voice !== undefined && state.voice !== payload.voice) return false;
  if (payload.voiceModel !== undefined && state.voiceModel !== payload.voiceModel) return false;
  if (payload.englishStyle !== undefined && state.englishStyle !== (payload.englishStyle ?? DEFAULT_ENGLISH_STYLE)) return false;
  if (payload.turnDetectionEagerness !== undefined && state.turnDetectionEagerness !== payload.turnDetectionEagerness) return false;
  if (payload.startupGreetingEnabled !== undefined && state.startupGreetingEnabled !== payload.startupGreetingEnabled) return false;
  if (payload.noiseReduction !== undefined && state.noiseReduction !== payload.noiseReduction) return false;
  if (payload.interruptResponse !== undefined && state.interruptResponse !== payload.interruptResponse) return false;
  if (payload.speed !== undefined && !sameVoiceSpeed(state.speed, payload.speed)) return false;
  return true;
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
  return draft;
}

export type VoiceReadbackOutcome = {
  verified: boolean;
  nextDraft: VoiceSettingsDraft;
  status: string;
  error: string;
};

export function reconcileVoiceReadback(
  previous: VoiceSettingsState,
  payload: VoiceSavePayload,
  latest: VoiceSettingsState,
  originalMessage: string
): VoiceReadbackOutcome {
  if (payloadMatchesVoiceState(latest, payload)) {
    return {
      verified: true,
      nextDraft: {},
      status: `Readback verified Windows voice profile (${describeVoiceProfile(latest)}) for your next Windows Voice session.`,
      error: "",
    };
  }
  if (latest.revision === previous.revision) {
    return {
      verified: false,
      nextDraft: payloadToDraft(latest, payload),
      status: "",
      error: `${originalMessage} Readback confirmed your Windows voice profile is still set to ${describeVoiceProfile(latest)}.`,
    };
  }
  return {
    verified: false,
    nextDraft: {},
    status: "",
    error: `${originalMessage} Readback showed your Windows voice profile changed on the server to ${describeVoiceProfile(latest)}. Review before saving again.`,
  };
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

export function describeVoiceProfile(state: VoiceSettingsState): string {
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
  const changed = changedVoiceFields(state, draft);
  return changed
    .map(field => {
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
      }
    })
    .join(", ");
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
    return "This server does not offer Windows voice settings yet.";
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return fallback;
}
