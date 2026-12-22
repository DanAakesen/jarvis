import {
  applyVoicePayload,
  buildVoiceSavePayload,
  changedVoiceFields,
  conflictCurrentProfile,
  describeStagedVoiceChanges,
  formatVoiceModel,
  friendlyVoiceError,
  hasVoiceScopeMismatch,
  isHttp404Error,
  isHttp409Error,
  isVoiceConflict,
  isVoiceModelRefusal,
  isVoiceSettingRefusal,
  isVoiceSettings,
  LOCAL_VOICE_FIELDS,
  normalizeVoiceProfile,
  normalizeVoiceSpeed,
  readDifferently,
  readVoiceProfile,
  reconcileVoiceConflict,
  reconcileVoiceReadback,
  sameVoiceSpeed,
  saveVoiceReceiptMatches,
  voiceResponseValidationError,
  voiceWireVersion,
  type VoiceEditableField,
  type VoiceFieldValues,
  type VoiceSettingsDraft,
  type VoiceSettingsState,
} from "./voice-settings.ts";
import type { settingsDraft } from "./settingsDraft.ts";

export type VoiceAutoSaveView = {
  /** The last profile the server confirmed. */
  profile: VoiceSettingsState | null;
  saving: boolean;
  error: string;
  /** Changes not saved because another device had already saved a newer value for that setting. */
  replaced: string;
};

export type VoiceRequest = (operation: "voiceSettings" | "saveVoiceSettings", input: Record<string, unknown>) => Promise<unknown>;

const REFUSED_SETTINGS: Record<string, VoiceEditableField> = {
  "live.voice": "liveVoice",
  "live.startupGreetingEnabled": "liveStartupGreetingEnabled",
  "live.reasoningEffort": "liveReasoningEffort",
  "live.verbosity": "liveVerbosity",
};

const unsettled = new Set<() => Promise<void>>();

/** Waits, briefly, for changes still being saved, so a call that starts now reads them. */
export function voiceSavesSettled(timeoutMs = 1_500): Promise<void> {
  if (!unsettled.size) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(resolve, timeoutMs);
    void Promise.allSettled([...unsettled].map(settled => settled())).then(() => { clearTimeout(timer); resolve(); });
  });
}

/**
 * The one Voice profile: each deliberate change is saved at once against the revision it was made on, and only the server's values count. Reads never write.
 * The draft holds changes the server has not confirmed. A change is dropped, and said so, when the server refuses it, cannot confirm it or already holds a newer value.
 */
export function createVoiceAutoSave(options: {
  draft: ReturnType<typeof settingsDraft<VoiceSettingsDraft>>;
  request: VoiceRequest;
  /** False once another account is signed in: nothing may be written for this one. */
  owns?: () => Promise<boolean>;
}) {
  const { draft, request } = options;
  let view: VoiceAutoSaveView = { profile: null, saving: false, error: "", replaced: "" };
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | null = null;
  let generation = 0;
  let writes = 0;

  function update(changes: Partial<VoiceAutoSaveView>) {
    view = { ...view, ...changes };
    for (const notify of [...listeners]) notify();
  }

  function confirm(profile: VoiceSettingsState) {
    update({ profile });
  }

  /** Adds to what is already reported, so a later save cannot hide an earlier failure. A new pick clears it. */
  function report(error: string) {
    update({ error: view.error ? `${view.error} ${error}` : error });
  }

  function reset(error = "") {
    generation++;
    clearTimeout(timer);
    timer = undefined;
    if (!running) unsettled.delete(settled);
    draft.set({});
    update({ profile: null, saving: false, error, replaced: "" });
  }

  /** Takes a newer profile: unsaved changes move onto it, except a setting that changed elsewhere since `previous`. */
  function rebase(latest: VoiceSettingsState, previous = view.profile) {
    confirm(latest);
    const unsaved = draft.get();
    if (!previous || previous.revision === latest.revision || !Object.keys(unsaved).length) return;
    const outcome = reconcileVoiceConflict(previous, unsaved, latest);
    draft.set(outcome.nextDraft);
    if (outcome.dropped) update({ replaced: outcome.dropped });
  }

  /** Drops what is still unsaved, names it and says why. Nothing is retried on its own. */
  function abandon(reason: string, label = "Not saved") {
    const profile = view.profile;
    const names = profile ? describeStagedVoiceChanges(profile, { ...draft.get(), baseRevision: profile.revision }) : "";
    draft.set({});
    report(names ? `${label}: ${names}. ${reason}` : reason);
  }

  /** Removes delivered or refused changes, keeping a setting that was changed again meanwhile. */
  function forget(sent: VoiceSettingsDraft, fields: VoiceEditableField[]) {
    const next: VoiceSettingsDraft = { ...draft.get() };
    for (const field of fields) {
      const same = field === "speed" ? sameVoiceSpeed(next.speed as number, sent.speed as number) : next[field] === sent[field];
      if (same) delete next[field];
    }
    draft.set(Object.keys(next).some(key => key !== "baseRevision") ? next : {});
  }

  async function read(previous: VoiceSettingsState): Promise<VoiceSettingsState> {
    const value = await readVoiceProfile(input => request("voiceSettings", input), true, voiceWireVersion(previous));
    if (isVoiceSettings(value)) return value;
    const reason = voiceResponseValidationError(value, "readback") ?? "Jarvis returned an incomplete voice settings response.";
    throw Object.assign(new Error(reason), { scopeMismatch: hasVoiceScopeMismatch(value) });
  }

  /** The profile a refusal or conflict carried, when it is usable; otherwise one fresh read. */
  async function serverProfile(carried: unknown, previous: VoiceSettingsState) {
    const offered = normalizeVoiceProfile(carried);
    return isVoiceSettings(offered) && voiceWireVersion(offered) >= voiceWireVersion(previous) ? offered : read(previous);
  }

  async function drain(mine: number): Promise<void> {
    let conflicts = 0;
    for (;;) {
      const profile = view.profile;
      if (!profile) return draft.set({});
      const unsaved = draft.get();
      const wanted = changedVoiceFields(profile, { ...unsaved, baseRevision: profile.revision });
      if (!wanted.length) return draft.set({});

      // Each change is checked alone, so one the server cannot take does not hold back the others.
      const sending: VoiceSettingsDraft = {};
      const unsupported: VoiceEditableField[] = [];
      const reasons: string[] = [];
      for (const field of wanted) {
        // A server that keeps each device's own values cannot share a change with iPhone, so only device-only settings are written there.
        const checked = profile.voiceModelShared === undefined && !LOCAL_VOICE_FIELDS.includes(field)
          ? { payload: undefined, reason: "This server cannot share Voice settings with iPhone, so this was not changed." }
          : buildVoiceSavePayload(profile, { [field]: unsaved[field] });
        if (checked.payload) Object.assign(sending, { [field]: unsaved[field] });
        else {
          unsupported.push(field);
          if (checked.reason) reasons.push(checked.reason);
        }
      }
      if (unsupported.length) {
        forget(unsaved, unsupported);
        report(`Not saved. ${[...new Set(reasons)].join(" ")}`);
      }
      const { payload } = buildVoiceSavePayload(profile, sending);
      if (!payload) continue;

      update({ saving: true });
      if (options.owns && !(await options.owns())) {
        if (mine === generation) reset("The signed-in account changed. Nothing was saved.");
        return;
      }
      if (mine !== generation) return;
      const fields = changedVoiceFields(profile, sending);
      writes++;
      let response: unknown;
      let failure: unknown;
      try {
        response = await request("saveVoiceSettings", payload);
      } catch (error) {
        failure = error ?? new Error("Could not confirm whether voice settings were saved.");
      }
      writes++;
      if (mine !== generation) return;

      if (isVoiceModelRefusal(response) || isVoiceSettingRefusal(response)) {
        let field: VoiceEditableField | undefined = "voiceModel";
        let message = "That Voice model is not available right now.";
        if (isVoiceModelRefusal(response)) {
          const model = response.refused.model ?? payload.voiceModel;
          if (model) message = `${formatVoiceModel(model)} is not available right now.`;
        } else {
          field = REFUSED_SETTINGS[response.refused.setting ?? ""];
          message = "That Live 1.2 setting is not available on this server.";
        }
        const latest = await serverProfile(response.refused.current, profile);
        if (mine !== generation) return;
        if (field && fields.includes(field)) {
          forget(sending, [field]);
          rebase(latest);
          report(`${message} That change was not saved.`);
          continue;
        }
        confirm(latest);
        return abandon(message);
      }

      if (isVoiceConflict(response) || isHttp409Error(failure)) {
        const latest = await serverProfile(isVoiceConflict(response) ? conflictCurrentProfile(response.conflict) : undefined, profile);
        if (mine !== generation) return;
        rebase(latest);
        if (++conflicts > 2 && Object.keys(draft.get()).length) return abandon("Your voice settings keep changing on another device.");
        continue;
      }

      const receipt = normalizeVoiceProfile(response);
      if (!failure && saveVoiceReceiptMatches(receipt, payload)) {
        confirm(receipt);
        forget(sending, fields);
        conflicts = 0;
        continue;
      }

      const message = failure
        ? friendlyVoiceError(failure, "Could not confirm whether voice settings were saved.")
        : voiceResponseValidationError(response, "receipt") ?? "The save response could not be confirmed.";
      let latest: VoiceSettingsState;
      try {
        latest = await read(profile);
      } catch (error) {
        if (mine !== generation) return;
        if ((error as { scopeMismatch?: boolean }).scopeMismatch) return reset(`${message} ${(error as Error).message}`);
        if (isHttp404Error(failure) || isHttp404Error(error)) return abandon("This server does not offer voice settings.");
        return abandon(`${message} Readback also failed (${friendlyVoiceError(error, "no answer")}). Refresh to check.`, "Could not confirm");
      }
      if (mine !== generation) return;
      const outcome = reconcileVoiceReadback(profile, payload, latest, message);
      if (outcome.verified) {
        forget(sending, fields);
        // A setting that was apart reads the same whether this save or iPhone shared it, so a newer pick for it cannot follow.
        const queued = draft.get();
        const unsure = fields.filter(field => readDifferently(profile, field) && queued[field] !== undefined);
        if (unsure.length) {
          const picks: VoiceSettingsDraft = Object.fromEntries(unsure.map(field => [field, queued[field]]));
          report(`Not saved: ${describeStagedVoiceChanges(latest, picks)}. Jarvis did not confirm the save before it, so pick it again.`);
          forget(queued, unsure);
        }
        // The readback may also hold newer choices from iPhone; this PC's own write is not one of them.
        rebase(latest, applyVoicePayload(profile, payload));
        continue;
      }
      // A sent setting may not be settled, so nothing more is written for it, including a newer pick. Other picks are still saved.
      const picks = draft.get();
      const failed = describeStagedVoiceChanges(latest, Object.fromEntries(fields.map(field => [field, picks[field]])));
      forget(picks, fields);
      // The full readback text names every value, which those later saves may change.
      const reason = changedVoiceFields(latest, draft.get()).length ? message : outcome.error;
      report(failed ? `${outcome.label}: ${failed}. ${reason}` : reason);
      rebase(latest, profile);
    }
  }

  function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (running) return running;
    const mine = generation;
    running = drain(mine)
      .catch(error => {
        if (mine !== generation) return;
        if ((error as { scopeMismatch?: boolean }).scopeMismatch) reset((error as Error).message);
        else abandon(`Could not read your current voice settings. ${friendlyVoiceError(error, "")}`.trim());
      })
      .finally(() => {
        running = null;
        if (timer === undefined && view.profile && Object.keys(draft.get()).length) void flush();
        else {
          if (view.saving) update({ saving: false });
          if (timer === undefined) unsettled.delete(settled);
        }
      });
    return running;
  }

  async function settled() {
    while (timer !== undefined || running) await flush();
  }

  return {
    get: () => view,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    /** Saves one change. `delayMs` groups a continuous control, such as a slider, into one save. */
    edit<K extends VoiceEditableField>(field: K, value: VoiceFieldValues[K], delayMs = 0) {
      const profile = view.profile;
      if (!profile) return;
      const speed = profile.options.speed;
      const next = field === "speed" && speed ? normalizeVoiceSpeed(value as number, speed) : value;
      draft.set(current => ({ ...current, [field]: next, baseRevision: profile.revision }));
      update({ error: "", replaced: "" });
      unsettled.add(settled);
      clearTimeout(timer);
      timer = undefined;
      if (delayMs) timer = setTimeout(() => void flush(), delayMs);
      else void flush();
    },
    /** A profile read from the server. While a save runs, its own answer is the newer truth. */
    adopt(latest: VoiceSettingsState) {
      if (running) return;
      // Shown for the first time again, so a failure from before no longer describes what is on screen.
      if (!view.profile && view.error) update({ error: "" });
      rebase(latest);
    },
    /** A read that overlapped a save may hold the older profile, so the reader drops it. */
    mark: () => writes,
    stale: (mark: number) => mark !== writes,
    reset,
    dismiss: () => update({ error: "", replaced: "" }),
    settled,
  };
}

export type VoiceAutoSave = ReturnType<typeof createVoiceAutoSave>;
