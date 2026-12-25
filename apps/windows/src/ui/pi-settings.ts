export type PiBackgroundHealth = {
  status: "ok" | "degraded" | "unknown" | "inactive";
  reason?: "no_model" | "model_not_priced" | "failures";
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
};

export type PiSettingsState = {
  model: string;
  reasoningEffort: string;
  version: string;
  models: string[];
  reasoningEffortsByModel: Record<string, string[]>;
  health?: PiBackgroundHealth;
};

export type PiSettingsDraft = {
  model?: string;
  reasoningEffort?: string;
  baseVersion?: string;
};

export type PiSavePayload = {
  model: string;
  reasoningEffort: string;
  expectedVersion: string;
};

export type PiReadbackOutcome = {
  verified: boolean;
  nextDraft: PiSettingsDraft;
  status: string;
  error: string;
};

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function hasPiChoices(value: Record<string, unknown>): boolean {
  if (!isNonEmptyString(value.version)) return false;
  if (!Array.isArray(value.models) || !value.models.every(isNonEmptyString)) {
    return false;
  }
  if (!isPlainObject(value.reasoningEffortsByModel)) {
    return false;
  }
  for (const key of Object.keys(value.reasoningEffortsByModel)) {
    const efforts = value.reasoningEffortsByModel[key];
    if (!Array.isArray(efforts) || !efforts.every(isNonEmptyString)) {
      return false;
    }
  }
  return true;
}

export function isPiSettings(value: unknown): value is PiSettingsState {
  return isPlainObject(value) && isNonEmptyString(value.model) && isNonEmptyString(value.reasoningEffort) &&
    hasPiChoices(value);
}

function isPiHealth(value: unknown): value is PiBackgroundHealth {
  if (!isPlainObject(value)) return false;
  return ["ok", "degraded", "unknown", "inactive"].includes(value.status as string) &&
    (value.reason === undefined || ["no_model", "model_not_priced", "failures"].includes(value.reason as string)) &&
    typeof value.consecutiveFailures === "number" &&
    [value.lastSuccessAt, value.lastFailureAt].every(at => at === null || typeof at === "string");
}

/** PI's own model exists only while PI judges on its direct route. Null means there is nothing to show. */
export function readPiBackgroundSettings(value: unknown): PiSettingsState | null {
  if (isPlainObject(value)) {
    if (value.available === false) return null;
    const { model, reasoningEffort, health } = value;
    const chosen = (item: unknown) => item === null || isNonEmptyString(item);
    if (value.available === true && chosen(model) && chosen(reasoningEffort) && hasPiChoices(value) && isPiHealth(health)) {
      return {
        model: (model as string | null) ?? "",
        reasoningEffort: (reasoningEffort as string | null) ?? "",
        version: value.version as string,
        models: value.models as string[],
        reasoningEffortsByModel: value.reasoningEffortsByModel as Record<string, string[]>,
        health,
      };
    }
  }
  throw new Error("Jarvis returned an incomplete PI settings response. Refresh to try again.");
}

export function describePiHealth(state: PiSettingsState, time: (iso: string) => string): string {
  const health = state.health;
  if (!health) return "";
  if (health.status === "degraded") {
    if (health.reason === "no_model") {
      return state.model
        ? "The saved model is not offered now. Choose another one; background checks wait."
        : "No model chosen yet. Background checks wait until you save one.";
    }
    if (health.reason === "model_not_priced") {
      return "The saved model has no verified price. Choose another one; background checks wait.";
    }
    const count = health.consecutiveFailures;
    const last = health.lastFailureAt ? ` Last failure ${time(health.lastFailureAt)}.` : "";
    return `${count} ${count === 1 ? "attempt has" : "attempts in a row have"} failed. Waiting changes are kept.${last}`;
  }
  if (health.status === "ok") {
    return health.lastSuccessAt ? `Last answer ${time(health.lastSuccessAt)}.` : "No problems reported.";
  }
  return health.status === "unknown" ? "No answer from this model yet." : "Background checks are not running.";
}

export function isPiConflict(value: unknown): value is { conflict: unknown } {
  return isPlainObject(value) && Object.hasOwn(value, "conflict");
}

export function isHttp404Error(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /\bHTTP 404\b/.test(message);
}

export function isHttp409Error(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /\bHTTP 409\b/.test(message);
}

export function friendlyPiError(error: unknown, fallback: string, name = "PI"): string {
  if (isHttp404Error(error)) {
    return `${name} model settings are not available on this server yet.`;
  }
  return error instanceof Error && error.message ? error.message : fallback;
}

export function formatPiEffort(value: string): string {
  const text = value.replaceAll("_", " ").replaceAll("-", " ");
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : "";
}

export function modelsForPi(state: PiSettingsState): string[] {
  return [...new Set(state.models)];
}

export function effortsForPiModel(state: PiSettingsState, model: string): string[] {
  if (!model || !Object.hasOwn(state.reasoningEffortsByModel, model)) return [];
  return [...new Set(state.reasoningEffortsByModel[model])];
}

export function effectivePiSelection(state: PiSettingsState, draft: PiSettingsDraft) {
  const model = draft.model ?? state.model;
  const reasoningEffort = draft.reasoningEffort ?? state.reasoningEffort;
  const dirty = model !== state.model || reasoningEffort !== state.reasoningEffort;
  return { model, reasoningEffort, dirty };
}

export function stagePiModel(
  state: PiSettingsState,
  currentDraft: PiSettingsDraft,
  nextModel: string
): PiSettingsDraft {
  const allowedEfforts = effortsForPiModel(state, nextModel);
  const previousEffort = currentDraft.reasoningEffort ?? state.reasoningEffort;
  let nextEffort = "";
  if (nextModel === state.model && previousEffort === "") {
    nextEffort = state.reasoningEffort;
  } else if (allowedEfforts.includes(previousEffort)) {
    nextEffort = previousEffort;
  }
  if (nextModel === state.model && nextEffort === state.reasoningEffort) {
    return {};
  }
  return {
    model: nextModel,
    reasoningEffort: nextEffort,
    baseVersion: currentDraft.baseVersion ?? state.version,
  };
}

export function stagePiEffort(
  state: PiSettingsState,
  currentDraft: PiSettingsDraft,
  nextEffort: string
): PiSettingsDraft {
  const model = currentDraft.model ?? state.model;
  if (model === state.model && nextEffort === state.reasoningEffort) {
    return {};
  }
  return {
    model,
    reasoningEffort: nextEffort,
    baseVersion: currentDraft.baseVersion ?? state.version,
  };
}

export function buildPiSavePayload(
  state: PiSettingsState,
  draft: PiSettingsDraft,
  name = "PI"
): { payload?: PiSavePayload; reason?: string } {
  const selection = effectivePiSelection(state, draft);
  if (!selection.dirty) {
    return { reason: "No changes to save." };
  }
  const models = modelsForPi(state);
  if (!models.includes(selection.model)) {
    return { reason: `Choose an available ${name} model before saving.` };
  }
  const efforts = effortsForPiModel(state, selection.model);
  if (!efforts.length) {
    return { reason: `No reasoning efforts are available for ${selection.model}.` };
  }
  if (!selection.reasoningEffort || !efforts.includes(selection.reasoningEffort)) {
    return { reason: `Choose a reasoning effort supported by ${selection.model} before saving.` };
  }
  return {
    payload: {
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
      expectedVersion: draft.baseVersion ?? state.version,
    },
  };
}

export function saveReceiptMatches(receipt: unknown, payload: PiSavePayload): receipt is PiSettingsState {
  return (
    isPiSettings(receipt) &&
    receipt.model === payload.model &&
    receipt.reasoningEffort === payload.reasoningEffort
  );
}

export function reconcilePiReadback(
  previous: PiSettingsState,
  payload: PiSavePayload,
  readback: PiSettingsState,
  originalFailure: string,
  name = "PI"
): PiReadbackOutcome {
  const verifiedSummary = readback.model
    ? `${readback.model} · ${formatPiEffort(readback.reasoningEffort)}`
    : "no model";
  if (readback.model === payload.model && readback.reasoningEffort === payload.reasoningEffort) {
    return {
      verified: true,
      nextDraft: {},
      status: `${originalFailure} Readback verified ${name} is now set to ${verifiedSummary}.`,
      error: "",
    };
  }
  if (readback.version !== previous.version) {
    return {
      verified: false,
      nextDraft: {},
      status: "",
      error: `${originalFailure} Readback shows ${name} changed on the server to ${verifiedSummary}.`,
    };
  }
  const stillValid =
    modelsForPi(readback).includes(payload.model) &&
    effortsForPiModel(readback, payload.model).includes(payload.reasoningEffort);
  return {
    verified: false,
    nextDraft: stillValid
      ? { model: payload.model, reasoningEffort: payload.reasoningEffort, baseVersion: readback.version }
      : {},
    status: "",
    error: `${originalFailure} Readback shows ${name} is still set to ${verifiedSummary}.`,
  };
}
