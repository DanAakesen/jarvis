export type PiSettingsState = {
  model: string;
  reasoningEffort: string;
  version: string;
  models: string[];
  reasoningEffortsByModel: Record<string, string[]>;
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

export function isPiSettings(value: unknown): value is PiSettingsState {
  if (!isPlainObject(value)) return false;
  if (!isNonEmptyString(value.model) || !isNonEmptyString(value.reasoningEffort) || !isNonEmptyString(value.version)) {
    return false;
  }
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

export function friendlyPiError(error: unknown, fallback: string): string {
  if (isHttp404Error(error)) {
    return "PI model settings are not available on this server yet.";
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
  draft: PiSettingsDraft
): { payload?: PiSavePayload; reason?: string } {
  const selection = effectivePiSelection(state, draft);
  if (!selection.dirty) {
    return { reason: "No changes to save." };
  }
  const models = modelsForPi(state);
  if (!models.includes(selection.model)) {
    return { reason: "Choose an available PI model before saving." };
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
  originalFailure: string
): PiReadbackOutcome {
  const verifiedSummary = `${readback.model} · ${formatPiEffort(readback.reasoningEffort)}`;
  if (readback.model === payload.model && readback.reasoningEffort === payload.reasoningEffort) {
    return {
      verified: true,
      nextDraft: {},
      status: `${originalFailure} Readback verified PI is now set to ${verifiedSummary}.`,
      error: "",
    };
  }
  if (readback.version !== previous.version) {
    return {
      verified: false,
      nextDraft: {},
      status: "",
      error: `${originalFailure} Readback shows PI changed on the server to ${verifiedSummary}.`,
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
    error: `${originalFailure} Readback shows PI is still set to ${verifiedSummary}.`,
  };
}
