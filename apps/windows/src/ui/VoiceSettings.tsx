import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowClockwise, ArrowsClockwise, Check, Desktop, WarningCircle } from "@phosphor-icons/react";
import { Loading } from "../design/Loading";
import { Range, Row, Section, Toggle } from "../settings/parts";
import { voiceModels } from "../chat/voice-model";
import type { settingsDraft } from "./settingsDraft";
import {
  setDevicePreferences,
  setVoiceCaptions,
  useDevicePreferences,
  useVoiceCaptions,
} from "./device-preferences";
import {
  advertisedEagerness,
  advertisedEnglishStyles,
  advertisedNoiseReduction,
  advertisedVoiceModels,
  advertisedVoices,
  buildVoiceSavePayload,
  canEditEagerness,
  canEditEnglishStyle,
  canEditInterruptResponse,
  canEditNoiseReduction,
  canEditSpeed,
  canEditVoiceChoice,
  canEditVoiceModel,
  conflictCurrentProfile,
  DEFAULT_ENGLISH_STYLE,
  describeStagedVoiceChanges,
  describeVoiceProfile,
  effectiveVoiceSelection,
  formatEnglishStyle,
  formatVoiceEagerness,
  formatVoiceModel,
  formatVoiceName,
  formatVoiceNoiseReduction,
  formatVoiceSpeed,
  friendlyVoiceError,
  hasVoiceScopeMismatch,
  isHttp404Error,
  isHttp409Error,
  isVoiceConflict,
  isVoiceModelRefusal,
  isVoiceSettings,
  normalizeVoiceProfile,
  readVoiceProfile,
  reconcileVoiceConflict,
  reconcileVoiceReadback,
  saveVoiceReceiptMatches,
  stageEnglishStyleReset,
  stageVoiceField,
  voiceResponseValidationError,
  voiceWireVersion,
  type VoiceNoiseReduction,
  type VoiceSavePayload,
  type VoiceSettingsDraft,
  type VoiceSettingsState,
  type VoiceTurnDetectionEagerness,
} from "./voice-settings";

export type VoiceDraftStore = ReturnType<typeof settingsDraft<VoiceSettingsDraft>>;

type ConflictNotice = {
  attemptedSummary: string;
  refreshed: VoiceSettingsState;
  /** Set when the page re-staged the user's change on the newer settings; absent for a plain refresh that dropped the draft. */
  kept?: string;
  dropped?: string;
};

function conflictText(notice: ConflictNotice): string {
  if (notice.kept === undefined) return notice.attemptedSummary ? ` Your staged changes (${notice.attemptedSummary}) were not saved.` : "";
  const parts = [
    notice.kept && `Your change (${notice.kept}) is staged again on the newer settings. Save to apply it.`,
    notice.dropped && `Not staged again, because the server already holds a newer value: ${notice.dropped}.`,
    !notice.kept && !notice.dropped && notice.attemptedSummary && `Your change (${notice.attemptedSummary}) is already set.`,
  ].filter(Boolean);
  return parts.length ? ` ${parts.join(" ")}` : "";
}

function WindowsProfileTag() {
  return (
    <span className="jv-tag">
      <ArrowsClockwise />
      Windows profile · Next session
    </span>
  );
}

function LocalTag() {
  return (
    <span className="jv-tag is-local">
      <Desktop />
      This PC only
    </span>
  );
}

export function VoiceServerSettings({
  account,
  draft,
  refreshToken,
}: {
  account: string | null;
  draft: VoiceDraftStore;
  refreshToken: number;
}) {
  const staged = useSyncExternalStore(draft.subscribe, draft.get);
  const [state, setState] = useState<VoiceSettingsState | null>(null);
  const [initialLoading, setInitialLoading] = useState<boolean>(() => !!window.jarvisWindow && !!account);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<"saving" | "verifying" | "refreshing" | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [conflict, setConflict] = useState<ConflictNotice | null>(null);
  const sequence = useRef(0);
  const hasStateRef = useRef(false);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  // Every profile the server confirmed here (a read, a refresh, a readback or a save receipt) is the Voice press's answer for the next call. Nothing is stored on this PC.
  useEffect(() => {
    if (state) voiceModels.publish(account, state);
  }, [account, state]);

  const loadVoice = useCallback(
    async (fresh: boolean) => {
      const api = window.jarvisWindow;
      if (!api || !account) {
        setInitialLoading(false);
        setState(null);
        hasStateRef.current = false;
        setLoadError("");
        return;
      }
      const run = ++sequence.current;
      if (!hasStateRef.current) setInitialLoading(true);
      else setBusy("refreshing");
      setLoadError("");
      try {
        const result = await readVoiceProfile(input => api.workspace<unknown>("voiceSettings", input), fresh);
        if (run !== sequence.current) return;
        if (!isVoiceSettings(result)) {
          const reason = voiceResponseValidationError(result, "load") ?? "Jarvis returned an incomplete Windows voice settings response. Refresh to try again.";
          if (hasVoiceScopeMismatch(result)) {
            setState(null);
            hasStateRef.current = false;
            draft.set({});
            setStatus("");
            setConflict(null);
            setError("");
            setLoadError(reason);
            return;
          }
          throw new Error(reason);
        }
        setState(result);
        hasStateRef.current = true;
        const currentDraft = draft.get();
        if (currentDraft.baseRevision && currentDraft.baseRevision !== result.revision) {
          const remaining = effectiveVoiceSelection(result, currentDraft).changed;
          if (!remaining.length) {
            draft.set({});
          } else {
            const summary = describeStagedVoiceChanges(result, currentDraft);
            draft.set({});
            setConflict({
              attemptedSummary: summary,
              refreshed: result,
            });
          }
        }
      } catch (err) {
        if (run !== sequence.current) return;
        const message = friendlyVoiceError(err, "Could not load Windows voice settings.");
        if (!hasStateRef.current) setLoadError(message);
        else setError(message);
      } finally {
        if (run === sequence.current) {
          setInitialLoading(false);
          setBusy(current => (current === "refreshing" ? null : current));
        }
      }
    },
    [account, draft]
  );

  useEffect(() => {
    hasStateRef.current = false;
    setState(null);
    setError("");
    setStatus("");
    setConflict(null);
    setLoadError("");
    void loadVoice(false);
  }, [account, loadVoice]);

  const previousRefreshToken = useRef(refreshToken);
  useEffect(() => {
    if (refreshToken === previousRefreshToken.current) return;
    previousRefreshToken.current = refreshToken;
    if (busyRef.current || Object.keys(draft.get()).length > 0) return;
    setError("");
    setStatus("");
    setConflict(null);
    void loadVoice(true);
  }, [refreshToken, draft, loadVoice]);

  const title = (
    <>
      <span>Jarvis’s voice</span>
      <WindowsProfileTag />
    </>
  );

  if (!window.jarvisWindow) {
    return (
      <Section title={title} className="voice-settings">
        <Row plain label="Voice settings unavailable" help="Sign in from the Windows app to change Jarvis’s voice.">
          Preview
        </Row>
      </Section>
    );
  }

  if (initialLoading && !state) {
    return (
      <Section title={title} className="voice-settings">
        <Loading shape="form" rows={6} bare />
      </Section>
    );
  }

  if (!state) {
    return (
      <div className="jv-setsec" data-voice-settings="unavailable">
        <Section title={title} className="voice-settings">
          <Row
            plain
            label="Jarvis’s voice settings are unavailable"
            help={<span role="alert">{`${loadError || "Jarvis could not be reached."} This PC’s audio below still works.`}</span>}
          >
            <button
              type="button"
              className="jv-btn jv-btn--sm"
              disabled={busy !== null}
              onClick={() => void loadVoice(true)}
            >
              <ArrowClockwise />
              Retry
            </button>
          </Row>
        </Section>
      </div>
    );
  }

  const selection = effectiveVoiceSelection(state, staged);
  const voices = advertisedVoices(state);
  const eagernessChoices = advertisedEagerness(state);
  const noiseChoices = advertisedNoiseReduction(state);
  const voiceEditable = canEditVoiceChoice(state);
  const modelChoices = advertisedVoiceModels(state);
  const modelEditable = canEditVoiceModel(state);
  const liveListed = modelChoices.find(option => option.id === "live");
  // Live is selectable only where the server offers it now and this app can start it; the reason is always written out next to the choice.
  const liveHost = !!window.jarvisLive;
  const modelHelp = `Applies from your next call. Changing it never starts or ends a call.${
    liveListed && !liveListed.available
      ? state.voiceModel === "live"
        ? " Live 1.2 is selected but not available right now, so Voice will not start until you choose Realtime 2.1 here."
        : " Live 1.2 is not available right now."
      : liveListed && !liveHost
        ? " This Windows app cannot start Live 1.2 yet."
        : ""
  }`;
  const englishChoices = advertisedEnglishStyles(state);
  const englishEditable = canEditEnglishStyle(state);
  const speedEditable = canEditSpeed(state);
  const eagernessEditable = canEditEagerness(state);
  const noiseEditable = canEditNoiseReduction(state);
  const interruptEditable = canEditInterruptResponse(state);
  const validation = buildVoiceSavePayload(state, staged);
  const hasDraft = selection.dirty;
  const saveReady = !busy && !!validation.payload;
  const currentVoiceUnavailable = voiceEditable && !voices.includes(state.voice);
  const currentEagernessUnavailable = eagernessEditable && !eagernessChoices.includes(state.turnDetectionEagerness);
  const currentNoiseUnavailable = noiseEditable && !noiseChoices.includes(state.noiseReduction);
  const stagedSummary = hasDraft ? describeStagedVoiceChanges(state, staged) : "";

  function stage<K extends keyof VoiceSettingsDraft>(
    field: Exclude<K, "baseRevision">,
    value: VoiceSettingsState[Exclude<K, "baseRevision">]
  ) {
    if (!state || busy) return;
    setError("");
    setStatus("");
    setConflict(null);
    draft.set(current => stageVoiceField(state, current, field, value));
  }

  function handleDiscard() {
    if (busy) return;
    draft.set({});
    setError("");
    setStatus("");
    setConflict(null);
  }

  // A stale save is answered with the server's current profile, which is adopted as it is; only when the answer carries none is it read once. Only the user's own change is staged
  // again on it, and a setting the server changed meanwhile keeps its newer value. Nothing is saved here.
  async function refreshAfterConflict(previous: VoiceSettingsState, attemptedDraft: VoiceSettingsDraft, carried?: unknown) {
    const api = window.jarvisWindow;
    if (!api) return;
    setBusy("verifying");
    const attemptedSummary = describeStagedVoiceChanges(previous, attemptedDraft);
    try {
      const offered = normalizeVoiceProfile(carried);
      const latest = isVoiceSettings(offered)
        ? offered
        : await readVoiceProfile(input => api.workspace<unknown>("voiceSettings", input), true, voiceWireVersion(previous));
      if (!isVoiceSettings(latest)) {
        const reason =
          voiceResponseValidationError(latest, "readback") ??
          "Incomplete Windows voice settings response during refresh.";
        if (hasVoiceScopeMismatch(latest)) {
          setState(null);
          hasStateRef.current = false;
          draft.set({});
          setStatus("");
          setConflict(null);
          setError("");
          setLoadError(reason);
          return;
        }
        throw new Error(reason);
      }
      setState(latest);
      hasStateRef.current = true;
      const outcome = reconcileVoiceConflict(previous, attemptedDraft, latest);
      draft.set(outcome.nextDraft);
      setConflict({
        attemptedSummary,
        refreshed: latest,
        kept: outcome.kept,
        dropped: outcome.dropped,
      });
    } catch {
      setError("Windows voice settings changed elsewhere, and Jarvis could not refresh the latest values. Refresh before trying again.");
    } finally {
      setBusy(null);
    }
  }

  async function readbackAfterUncertain(
    previous: VoiceSettingsState,
    attempted: VoiceSavePayload,
    originalError: unknown,
    originalMessage: string
  ) {
    const api = window.jarvisWindow;
    if (!api) return;
    setBusy("verifying");
    try {
      const latest = await readVoiceProfile(input => api.workspace<unknown>("voiceSettings", input), true, voiceWireVersion(previous));
      if (!isVoiceSettings(latest)) {
        const reason =
          voiceResponseValidationError(latest, "readback") ??
          "Incomplete Windows voice settings response during readback.";
        if (hasVoiceScopeMismatch(latest)) {
          setState(null);
          hasStateRef.current = false;
          draft.set({});
          setStatus("");
          setConflict(null);
          setError("");
          setLoadError(`${originalMessage} ${reason}`);
          return;
        }
        throw new Error(reason);
      }
      setState(latest);
      hasStateRef.current = true;
      const outcome = reconcileVoiceReadback(previous, attempted, latest, originalMessage);
      draft.set(outcome.nextDraft);
      setStatus(outcome.status);
      setError(outcome.error);
    } catch (readbackError) {
      if (isHttp404Error(originalError) || isHttp404Error(readbackError)) {
        setError("This server does not offer Windows voice settings. Nothing was saved.");
      } else {
        const readbackReason =
          readbackError instanceof Error && readbackError.message
            ? readbackError.message
            : "Could not read back current Windows voice settings.";
        setError(`${originalMessage} Readback also failed (${readbackReason}). Refresh before trying again.`);
      }
    } finally {
      setBusy(null);
    }
  }

  async function handleSave() {
    if (!state || busy) return;
    const api = window.jarvisWindow;
    if (!api) return;
    const checked = buildVoiceSavePayload(state, staged);
    if (!checked.payload) {
      setError(checked.reason ?? "Choose a supported voice setting before saving.");
      return;
    }
    const previous = state;
    const submittedDraft = staged;
    const payload = checked.payload;
    setBusy("saving");
    setError("");
    setStatus("");
    setConflict(null);
    try {
      const response = await api.workspace<unknown>("saveVoiceSettings", payload);
      if (isVoiceModelRefusal(response)) {
        const model = response.refused.model ?? payload.voiceModel;
        const message = `${model ? formatVoiceModel(model) : "That Voice model"} is not available right now. Nothing was saved.`;
        // The refusal carries the profile as the server holds it (a stored Live stays Live): show that, keep only the other edits staged, and never switch the model on the user's behalf.
        const held = normalizeVoiceProfile(response.refused.current);
        if (isVoiceSettings(held)) {
          setState(held);
          hasStateRef.current = true;
          draft.set(reconcileVoiceConflict(previous, submittedDraft, held).nextDraft);
          setError(held.revision === previous.revision ? message : `${message} Your Windows voice profile also changed on the server. Review it before saving again.`);
        } else {
          await readbackAfterUncertain(previous, payload, null, message);
        }
        return;
      }
      if (isVoiceConflict(response)) {
        await refreshAfterConflict(previous, submittedDraft, conflictCurrentProfile(response.conflict));
        return;
      }
      const receipt = normalizeVoiceProfile(response);
      if (saveVoiceReceiptMatches(receipt, payload)) {
        setState(receipt);
        hasStateRef.current = true;
        draft.saved(submittedDraft);
        setStatus("Saved. Applies from your next Windows Voice session.");
        return;
      }
      await readbackAfterUncertain(
        previous,
        payload,
        null,
        voiceResponseValidationError(response, "receipt") ?? "The save response could not be confirmed."
      );
    } catch (err) {
      if (isHttp409Error(err)) {
        await refreshAfterConflict(previous, submittedDraft);
      } else {
        await readbackAfterUncertain(previous, payload, err, friendlyVoiceError(err, "Could not confirm whether Windows voice settings were saved."));
      }
    } finally {
      setBusy(null);
    }
  }

  const actionLabel =
    busy === "saving"
      ? "Saving…"
      : busy === "verifying"
        ? "Verifying…"
        : busy === "refreshing"
          ? "Refreshing…"
          : hasDraft
            ? validation.payload
              ? `${selection.changed.length} unsaved ${selection.changed.length === 1 ? "change" : "changes"}`
              : "Cannot be saved"
            : "Saved";

  const actionHelp =
    busy !== null
      ? undefined
      : hasDraft
        ? validation.payload
          ? stagedSummary
          : validation.reason
        : "Applies from your next Windows Voice session.";

  const speedOption = state.options.speed;

  return (
    <div className="jv-setsec" data-voice-settings="ready">
      <Section title={title} className="voice-settings">
        {state.voiceModel === undefined ? (
          <Row plain label="Voice model" help="This server does not offer a choice. Calls use Realtime 2.1.">
            <span>{formatVoiceModel("realtime")}</span>
          </Row>
        ) : (
          <Row plain label="Voice model" help={modelHelp} dirty={selection.changed.includes("voiceModel")}>
            <div className="jv-seg" role="group" aria-label="Voice model">
              {modelChoices.map(option => (
                <button
                  type="button"
                  key={option.id}
                  aria-pressed={selection.voiceModel === option.id}
                  disabled={
                    busy !== null ||
                    !modelEditable ||
                    (selection.voiceModel !== option.id && (!option.available || (option.id === "live" && !liveHost)))
                  }
                  onClick={() => stage("voiceModel", option.id)}
                >
                  {formatVoiceModel(option.id)}
                </button>
              ))}
            </div>
          </Row>
        )}

        {voiceEditable ? (
          <Row
            label="Voice"
            help={`${voices.length} offered`}
            dirty={selection.voice !== state.voice}
          >
            <select
              className="jv-select"
              name="voice.voice"
              value={selection.voice}
              disabled={busy !== null}
              onChange={e => stage("voice", e.target.value)}
            >
              {currentVoiceUnavailable && (
                <option value={state.voice} disabled>
                  {formatVoiceName(state.voice)} (not offered now)
                </option>
              )}
              {voices.map(voice => (
                <option key={voice} value={voice}>
                  {formatVoiceName(voice)}
                </option>
              ))}
            </select>
          </Row>
        ) : (
          <Row plain label="Voice" help={voices.length === 1 ? "Only voice offered" : "Not adjustable"}>
            <span>{formatVoiceName(state.voice)}</span>
          </Row>
        )}

        {state.englishStyle === undefined ? (
          <Row plain label="English delivery" help="This server does not offer it.">
            <span>Unavailable</span>
          </Row>
        ) : englishEditable ? (
          <Row
            plain
            label="English delivery"
            help="English only, from the next Windows session. A style request, not a guaranteed accent."
            dirty={selection.changed.includes("englishStyle")}
          >
            <div className="jv-seg" role="group" aria-label="English delivery">
              {englishChoices.map(style => (
                <button
                  type="button"
                  key={style}
                  aria-pressed={selection.englishStyle === style}
                  disabled={busy !== null}
                  onClick={() => stage("englishStyle", style)}
                >
                  {formatEnglishStyle(style)}
                </button>
              ))}
            </div>
            {englishChoices.includes(DEFAULT_ENGLISH_STYLE) && state.englishStyle !== DEFAULT_ENGLISH_STYLE && staged.englishStyle !== null && (
              <button
                type="button"
                className="jv-btn jv-btn--sm"
                disabled={busy !== null}
                title={`Return to the server default, ${formatEnglishStyle(DEFAULT_ENGLISH_STYLE)}. Applies when you save.`}
                onClick={() => {
                  if (busy) return;
                  setError("");
                  setStatus("");
                  setConflict(null);
                  draft.set(current => stageEnglishStyleReset(state, current));
                }}
              >
                Use default
              </button>
            )}
          </Row>
        ) : (
          <Row plain label="English delivery" help="English only, from the next Windows session.">
            <span>{formatEnglishStyle(state.englishStyle)}</span>
          </Row>
        )}


        {speedEditable && speedOption ? (
          <Row
            label="Speaking speed"
            help="Slower to faster. Separate from the pause before a reply."
            dirty={selection.changed.includes("speed")}
          >
            <Range
              name="voice.speed"
              min={speedOption.min}
              max={speedOption.max}
              step={speedOption.step}
              value={selection.speed}
              displayValue={formatVoiceSpeed(selection.speed)}
              disabled={busy !== null}
              onChange={e => stage("speed", Number(e.target.value))}
            />
          </Row>
        ) : (
          <Row plain label="Speaking speed" help="Not adjustable">
            <span>{formatVoiceSpeed(state.speed)}</span>
          </Row>
        )}

        {eagernessEditable ? (
          <Row
            label="Pause before reply"
            help="How soon Jarvis answers after you stop talking."
            dirty={selection.turnDetectionEagerness !== state.turnDetectionEagerness}
          >
            <select
              className="jv-select"
              name="voice.turnDetectionEagerness"
              value={selection.turnDetectionEagerness}
              disabled={busy !== null}
              onChange={e => stage("turnDetectionEagerness", e.target.value as VoiceTurnDetectionEagerness)}
            >
              {currentEagernessUnavailable && (
                <option value={state.turnDetectionEagerness} disabled>
                  {formatVoiceEagerness(state.turnDetectionEagerness)} (not offered now)
                </option>
              )}
              {eagernessChoices.map(option => (
                <option key={option} value={option}>
                  {formatVoiceEagerness(option)}
                </option>
              ))}
            </select>
          </Row>
        ) : (
          <Row plain label="Pause before reply" help="Not adjustable">
            <span>{formatVoiceEagerness(state.turnDetectionEagerness)}</span>
          </Row>
        )}

        {noiseEditable ? (
          <Row
            label="Noise reduction"
            help="Filters background sound from your microphone."
            dirty={selection.noiseReduction !== state.noiseReduction}
          >
            <select
              className="jv-select"
              name="voice.noiseReduction"
              value={selection.noiseReduction}
              disabled={busy !== null}
              onChange={e => stage("noiseReduction", e.target.value as VoiceNoiseReduction)}
            >
              {currentNoiseUnavailable && (
                <option value={state.noiseReduction} disabled>
                  {formatVoiceNoiseReduction(state.noiseReduction)} (not offered now)
                </option>
              )}
              {noiseChoices.map(option => (
                <option key={option} value={option}>
                  {formatVoiceNoiseReduction(option)}
                </option>
              ))}
            </select>
          </Row>
        ) : (
          <Row plain label="Noise reduction" help="Not adjustable">
            <span>{formatVoiceNoiseReduction(state.noiseReduction)}</span>
          </Row>
        )}

        {interruptEditable ? (
          <Row
            label="Allow interruptions"
            help="Your voice can cut in while Jarvis speaks."
            dirty={selection.interruptResponse !== state.interruptResponse}
          >
            <Toggle
              name="voice.interruptResponse"
              checked={selection.interruptResponse}
              disabled={busy !== null}
              onChange={e => stage("interruptResponse", e.target.checked)}
            />
          </Row>
        ) : (
          <Row plain label="Allow interruptions" help="Not adjustable">
            <span>{state.interruptResponse ? "On" : "Off"}</span>
          </Row>
        )}

        <Row
          label="Startup greeting"
          help="Jarvis greets you when a session opens."
          dirty={selection.startupGreetingEnabled !== state.startupGreetingEnabled}
        >
          <Toggle
            name="voice.startupGreetingEnabled"
            checked={selection.startupGreetingEnabled}
            disabled={busy !== null}
            onChange={e => stage("startupGreetingEnabled", e.target.checked)}
          />
        </Row>

        <Row plain label={actionLabel} help={actionHelp}>
          <button
            type="button"
            className="jv-btn jv-btn--sm"
            disabled={busy !== null || !hasDraft}
            onClick={handleDiscard}
          >
            Discard
          </button>
          <button
            type="button"
            className="jv-btn jv-btn--sm"
            disabled={busy !== null || (hasDraft && !error)}
            onClick={() => {
              setError("");
              setStatus("");
              setConflict(null);
              void loadVoice(true);
            }}
          >
            <ArrowClockwise />
            Refresh
          </button>
          <button
            type="button"
            className="jv-btn jv-btn--sm jv-btn--primary"
            disabled={!saveReady}
            onClick={() => void handleSave()}
          >
            <Check />
            {busy === "saving" ? "Saving…" : "Save voice settings"}
          </button>
        </Row>
      </Section>

      {conflict && (
        <section className="jv-conflict voice-conflict" role="alert" aria-label="Voice settings conflict">
          <ArrowsClockwise />
          <span className="jv-grow">
            <b>Voice settings changed elsewhere</b>
            <small>
              Refreshed to {describeVoiceProfile(conflict.refreshed)}.{conflictText(conflict)}
            </small>
          </span>
          <button
            type="button"
            className="jv-btn jv-btn--sm"
            onClick={() => setConflict(null)}
          >
            Dismiss
          </button>
        </section>
      )}

      {error && (
        <p className="jv-setalert voice-alert" role="alert">
          <WarningCircle />
          {error}
        </p>
      )}

      {status && !error && (
        <p className="jv-setnote voice-status" role="status" aria-live="polite">
          {status}
        </p>
      )}
    </div>
  );
}

export function VoiceLocalSettings() {
  const settings = useDevicePreferences();
  const captions = useVoiceCaptions();
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [languages, setLanguages] = useState<string[]>([]);
  const [pc, setPc] = useState<PcHostState | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const api = window.jarvisWindow;
    if (!api?.pcSettings) return;
    let active = true;
    void api.pcSettings().then(value => { if (active) setPc(value); }).catch(() => {});
    const off = api.onPcState?.(value => setPc(value));
    return () => { active = false; off?.(); };
  }, []);

  useEffect(() => {
    let active = true;
    const media = navigator.mediaDevices;
    const update = () => {
      void media?.enumerateDevices().then(list => { if (active) setDevices(list); }).catch(() => setError("Could not read Windows audio devices."));
    };
    update();
    media?.addEventListener?.("devicechange", update);
    void window.jarvisWindow?.dictationLanguages?.().then(list => { if (active) setLanguages(list); }).catch(() => setError("Could not read installed dictation languages."));
    return () => { active = false; media?.removeEventListener?.("devicechange", update); };
  }, []);

  const change = (patch: Parameters<typeof setDevicePreferences>[0]) => {
    try {
      setDevicePreferences(patch);
      setError("");
    } catch {
      setError("Windows could not remember this preference.");
    }
  };

  const changePc = (patch: Parameters<NonNullable<typeof window.jarvisWindow>["changePcSettings"]>[0]) => {
    void window.jarvisWindow?.changePcSettings?.(patch).then(setPc).catch(() => setError("Windows could not remember this preference."));
  };

  const names = new Intl.DisplayNames(undefined, { type: "language" });

  return (
    <div className="jv-setsec" data-voice-local="ready">
      {error && (
        <p className="jv-setalert" role="alert">
          <WarningCircle />
          {error}
        </p>
      )}
      <Section
        title={
          <>
            <span>This PC audio</span>
            <LocalTag />
          </>
        }
        note="Saved on this PC only. Volume applies now; devices apply next session."
        className="voice-local-settings"
      >
        {(
          [
            ["microphone", "audioinput", "Microphone", "Input level is set in Windows Sound settings."],
            ["speaker", "audiooutput", "Speaker", undefined],
          ] as const
        ).map(([key, kind, label, helpText]) => {
          const available = devices.filter(d => d.kind === kind && d.deviceId && d.deviceId !== "default");
          const missing = !!settings[key] && !available.some(d => d.deviceId === settings[key]);
          return (
            <Row key={key} label={label} help={missing ? "The saved device is not connected." : helpText}>
              <select
                className="jv-select"
                name={`local.${key}`}
                value={settings[key]}
                onChange={e => change({ [key]: e.target.value })}
              >
                <option value="">Windows default</option>
                {missing && <option value={settings[key]}>Saved device</option>}
                {available.map((d, i) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `${label} ${i + 1}`}
                  </option>
                ))}
              </select>
            </Row>
          );
        })}

        <Row label="Voice playback volume" help="Scales Jarvis’s speech on this PC.">
          <Range
            name="local.voiceVolume"
            min={0}
            max={100}
            step={5}
            value={settings.voiceVolume}
            suffix="%"
            onChange={e => change({ voiceVolume: Number(e.target.value) })}
          />
        </Row>
      </Section>

      <Section
        title={
          <>
            <span>Captions and dictation</span>
            <LocalTag />
          </>
        }
        className="voice-local-settings"
      >
        <Row label="Live captions" help="Shows the Voice transcript on screen, like the CC button.">
          <Toggle
            name="local.voiceCaptions"
            checked={captions}
            onChange={e => setVoiceCaptions(e.target.checked)}
          />
        </Row>

        <Row
          label="Dictation language"
          help={
            languages.includes("mul")
              ? "Handy recognises the language on this PC. Separate from Jarvis’s voice."
              : "Windows Speech with the default microphone. Separate from Jarvis’s voice."
          }
        >
          <select
            className="jv-select"
            name="local.language"
            value={settings.language}
            onChange={e => change({ language: e.target.value })}
          >
            <option value="">
              {languages.includes("mul") ? "Automatic · Handy on this PC" : "Windows default"}
            </option>
            {languages.map(code => (
              <option key={code} value={code}>
                {code === "mul" ? "Handy · Danish, English and more" : names.of(code) ?? code}
              </option>
            ))}
          </select>
        </Row>
      </Section>

      <Section
        title={
          <>
            <span>Hands-free</span>
            <LocalTag />
          </>
        }
        className="voice-local-settings"
      >
        <Row
          label="Wake word"
          help={
            !pc
              ? "Available in the installed Windows app."
              : !pc.wakeWordModelPath
                ? "No keyword model is set up on this PC."
                : pc.listening
                  ? "Listening for “Wake up Jarvis”. Audio stays on this PC until it is heard."
                  : "Say “Wake up Jarvis” to start Voice. Keeps the microphone open."
          }
        >
          <Toggle
            name="local.wakeWord"
            checked={pc?.wakeWord ?? false}
            disabled={!pc?.wakeWordModelPath}
            onChange={e => changePc({ wakeWord: e.target.checked })}
          />
        </Row>

        <Row plain label="Camera and Windows controls" help="Camera, tray notifications and desktop controls.">
          <button
            type="button"
            className="jv-btn jv-btn--sm"
            onClick={() => window.dispatchEvent(new CustomEvent("jarvis-settings-category", { detail: "Windows" }))}
          >
            Open Windows
          </button>
        </Row>
      </Section>
    </div>
  );
}
