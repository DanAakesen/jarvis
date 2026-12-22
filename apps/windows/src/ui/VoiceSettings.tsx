import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from "react";
import { ArrowClockwise, ArrowsClockwise, Desktop, WarningCircle } from "@phosphor-icons/react";
import { Loading } from "../design/Loading";
import { Range, Row, Section, Toggle } from "../settings/parts";
import { voiceModelMessages } from "../chat/voice-model";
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
  canEditEagerness,
  canEditEnglishStyle,
  canEditInterruptResponse,
  canEditNoiseReduction,
  canEditSpeed,
  canEditVoiceChoice,
  canEditVoiceModel,
  DEFAULT_ENGLISH_STYLE,
  effectiveVoiceSelection,
  formatEnglishStyle,
  formatLiveChoice,
  formatVoiceEagerness,
  formatVoiceModel,
  formatVoiceName,
  formatVoiceNoiseReduction,
  formatVoiceSpeed,
  friendlyVoiceError,
  hasVoiceScopeMismatch,
  isVoiceSettings,
  readVoiceProfile,
  voiceResponseValidationError,
  type VoiceEditableField,
  type VoiceFieldValues,
  type VoiceNoiseReduction,
  type VoiceSettingsDraft,
  type VoiceModel,
  type VoiceSettingsState,
  type VoiceTurnDetectionEagerness,
} from "./voice-settings";
import { createVoiceAutoSave, type VoiceAutoSave } from "./voice-autosave";

export type VoiceDraftStore = ReturnType<typeof settingsDraft<VoiceSettingsDraft>>;

/** One saver per account's draft, so a save keeps running while Settings is closed and is found again on return. */
const savers = new WeakMap<VoiceDraftStore, VoiceAutoSave>();

function voiceSaver(account: string | null, draft: VoiceDraftStore): VoiceAutoSave {
  let saver = savers.get(draft);
  if (!saver) {
    saver = createVoiceAutoSave({
      draft,
      request: (operation, input) => {
        const api = window.jarvisWindow;
        return api ? api.workspace<unknown>(operation, input) : Promise.reject(new Error("Sign in from the Windows app to change Jarvis’s voice."));
      },
      owns: async () => (await window.jarvisWindow?.account())?.name === account,
    });
    savers.set(draft, saver);
  }
  return saver;
}

function ProfileTag({ state }: { state: VoiceSettingsState | null }) {
  return (
    <span className="jv-tag">
      <ArrowsClockwise />
      {state && state.voiceModelShared === undefined ? "Windows profile · Next call" : "Next call"}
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

const SLIDER_KEYS = /^(Arrow|Page)|^(Home|End)$/;

/** A native select reports nothing when the shown choice is picked again, so that pick is read from the option itself. */
function VoiceSelect({ name, value, choices, disabled, onPick }: {
  name: string;
  value: string;
  choices: { value: string; label: string; disabled?: boolean }[];
  disabled: boolean;
  onPick: (value: string) => void;
}) {
  // A mouse pick of another choice reports the change and then, in the same task, a click on what is now shown.
  const justChanged = useRef(false);
  function repick(target: EventTarget) {
    const option = (target as Element).closest("option");
    if (!justChanged.current && option && !option.disabled && option.value === value) onPick(value);
  }
  return (
    <select
      className="jv-select"
      name={name}
      value={value}
      disabled={disabled}
      onChange={e => {
        justChanged.current = true;
        setTimeout(() => { justChanged.current = false; });
        onPick(e.target.value);
      }}
      onClick={(e: MouseEvent<HTMLSelectElement>) => repick(e.target)}
      onKeyDown={(e: KeyboardEvent<HTMLSelectElement>) => {
        if (e.key === "Enter" || e.key === " ") repick(e.target);
      }}
    >
      {choices.map(choice => (
        <option key={choice.value} value={choice.value} disabled={choice.disabled}>{choice.label}</option>
      ))}
    </select>
  );
}

/** Both positions are offered, so the one already shown can be chosen for iPhone too. */
function SwitchRow({ label, help, checked, dirty, disabled, onChange }: {
  label: string;
  help: string;
  checked: boolean;
  dirty: boolean;
  disabled: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <Row plain label={label} help={help} dirty={dirty}>
      <div className="jv-seg" role="group" aria-label={label}>
        {[false, true].map(on => (
          <button type="button" key={String(on)} aria-pressed={checked === on} disabled={disabled} onClick={() => onChange(on)}>
            {on ? "On" : "Off"}
          </button>
        ))}
      </div>
    </Row>
  );
}

function LiveChoiceRow({ label, name, help, choices, value, dirty, disabled, onChange }: {
  label: string;
  name: string;
  help: string;
  choices: string[];
  value: string | null;
  dirty: boolean;
  disabled: boolean;
  onChange: (value: string | null) => void;
}) {
  if (!choices.length) return null;
  return (
    <Row label={label} help={help} dirty={dirty}>
      <VoiceSelect
        name={name}
        value={value ?? ""}
        choices={["", ...choices].map(choice => ({ value: choice, label: formatLiveChoice(choice || null) }))}
        disabled={disabled}
        onPick={picked => onChange(picked || null)}
      />
    </Row>
  );
}

export function VoiceServerSettings({
  account,
  draft,
  refreshToken,
  onModel,
}: {
  account: string | null;
  draft: VoiceDraftStore;
  refreshToken: number;
  onModel?: (model: VoiceModel | undefined) => void;
}) {
  const staged = useSyncExternalStore(draft.subscribe, draft.get);
  const saver = useMemo(() => voiceSaver(account, draft), [account, draft]);
  const view = useSyncExternalStore(saver.subscribe, saver.get);
  const state = view.profile;
  const [initialLoading, setInitialLoading] = useState<boolean>(() => !!window.jarvisWindow && !!account);
  const [loadError, setLoadError] = useState("");
  const [readError, setReadError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const sequence = useRef(0);
  const refreshingRef = useRef(refreshing);
  refreshingRef.current = refreshing;

  // A quiet read (this window came back) never disables the page or shows a spinner. Reading never writes.
  const loadVoice = useCallback(
    async (fresh: boolean, quiet = false) => {
      const api = window.jarvisWindow;
      if (!api || !account) {
        setInitialLoading(false);
        saver.reset();
        setLoadError("");
        return;
      }
      const run = ++sequence.current;
      const mark = saver.mark();
      if (!quiet) {
        if (!saver.get().profile) setInitialLoading(true);
        else setRefreshing(true);
        setLoadError("");
        setReadError("");
      }
      try {
        const result = await readVoiceProfile(input => api.workspace<unknown>("voiceSettings", input), fresh);
        // A save that overlapped this read holds the newer profile.
        if (run !== sequence.current || saver.stale(mark)) return;
        if (!isVoiceSettings(result)) {
          const reason = voiceResponseValidationError(result, "load") ?? "Jarvis returned an incomplete voice settings response. Refresh to try again.";
          if (hasVoiceScopeMismatch(result)) {
            saver.reset();
            setLoadError(reason);
            return;
          }
          throw new Error(reason);
        }
        saver.adopt(result);
        setLoadError("");
        setReadError("");
        setCheckFailed(false);
      } catch (err) {
        if (run !== sequence.current) return;
        const message = friendlyVoiceError(err, "Could not load voice settings.");
        if (!saver.get().profile) setLoadError(message);
        else if (quiet) setCheckFailed(true);
        else setReadError(message);
      } finally {
        if (run === sequence.current) {
          setInitialLoading(false);
          setRefreshing(false);
        }
      }
    },
    [account, saver]
  );

  useEffect(() => {
    setReadError("");
    setLoadError("");
    setCheckFailed(false);
    const current = saver.get();
    // Nothing still saving or waiting to be seen: read again rather than show an older copy.
    if (!current.saving && !Object.keys(draft.get()).length && !current.error && !current.replaced) saver.reset();
    void loadVoice(true);
  }, [saver, draft, loadVoice]);

  const previousRefreshToken = useRef(refreshToken);
  useEffect(() => {
    if (refreshToken === previousRefreshToken.current) return;
    previousRefreshToken.current = refreshToken;
    if (refreshingRef.current) return;
    void loadVoice(true, true);
  }, [refreshToken, loadVoice]);

  // The model and shared preferences can change on iPhone, so coming back to this window reads them again.
  useEffect(() => {
    const check = () => {
      if (document.visibilityState !== "hidden" && !refreshingRef.current) void loadVoice(true, true);
    };
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [loadVoice]);

  // The model this page shows as chosen (saving, else saved), so the settings outside this list match it.
  const shownModel = state ? staged.voiceModel ?? state.voiceModel : undefined;
  useEffect(() => {
    onModel?.(shownModel);
  }, [onModel, shownModel]);

  const title = (
    <>
      <span>Jarvis’s voice</span>
      <ProfileTag state={state} />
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
            help={<span role="alert">{`${loadError || view.error || "Jarvis could not be reached."} This PC’s audio below still works.`}</span>}
          >
            <button
              type="button"
              className="jv-btn jv-btn--sm"
              disabled={refreshing}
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
  // Each model shows only what its calls read; the other model's settings stay stored.
  const live = selection.voiceModel === "live";
  const liveOptions = state.live ? state.options.live : undefined;
  const modelsDiffer = state.voiceModelShared === false;
  const modelHelp = `${state.voiceModelShared ? "Used by this PC and iPhone. " : ""}Applies from your next call. Changing it never starts or ends a call.${
    liveListed && !liveListed.available
      ? state.voiceModel === "live"
        ? " Live 1.2 is selected but not available right now, so Voice will not start until you choose Realtime 2.1 here."
        : " Live 1.2 is not available right now."
      : liveListed && !liveHost
        ? " This Windows app cannot start Live 1.2 yet."
        : live
          ? " Live 1.2 has its own voice; your Realtime 2.1 settings are kept."
          : ""
  }`;
  const englishChoices = advertisedEnglishStyles(state);
  const englishEditable = canEditEnglishStyle(state);
  const speedEditable = canEditSpeed(state);
  const eagernessEditable = canEditEagerness(state);
  const noiseEditable = canEditNoiseReduction(state);
  const interruptEditable = canEditInterruptResponse(state);
  const hasDraft = selection.dirty;
  const currentVoiceUnavailable = voiceEditable && !voices.includes(state.voice);
  const currentEagernessUnavailable = eagernessEditable && !eagernessChoices.includes(state.turnDetectionEagerness);
  const currentNoiseUnavailable = noiseEditable && !noiseChoices.includes(state.noiseReduction);
  const onlyLiveVoice = liveOptions?.voices.length === 1 ? liveOptions.voices[0] : undefined;
  const speedOption = state.options.speed;
  const saveLabel = view.saving || hasDraft ? "Saving…" : view.error ? "A change was not confirmed" : view.replaced ? "A change was not saved" : "Saved automatically";
  const problem = view.error || readError;
  const shares = state.voiceModelShared !== undefined;
  const locked = refreshing || !shares;

  // Every deliberate change is saved at once; the values shown are the server's once it answers.
  function change<K extends VoiceEditableField>(field: K, value: VoiceFieldValues[K], delayMs = 0) {
    if (refreshing) return;
    setReadError("");
    setCheckFailed(false);
    saver.edit(field, value, delayMs);
  }

  return (
    <div className="jv-setsec" data-voice-settings="ready">
      <Section title={title} className="voice-settings">
        {!shares && (
          <Row plain label="Shared with iPhone" help="This server cannot share Voice settings, so only noise reduction and English delivery can be changed here.">
            <span>Unavailable</span>
          </Row>
        )}

        {state.voiceModel === undefined ? (
          <Row plain label="Voice model" help={voiceModelMessages.noChoice}>
            <span>Unavailable</span>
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
                    locked ||
                    !modelEditable ||
                    ((modelsDiffer || selection.voiceModel !== option.id) && (!option.available || (option.id === "live" && !liveHost)))
                  }
                  onClick={() => {
                    if (option.available && (option.id !== "live" || liveHost)) change("voiceModel", option.id);
                  }}
                >
                  {formatVoiceModel(option.id)}
                </button>
              ))}
            </div>
          </Row>
        )}

        {live && <>
          {liveOptions ? <>
            {liveOptions.voices.length > 1 ? (
              <Row label="Voice" help="If the service refuses a voice, that call fails." dirty={selection.changed.includes("liveVoice")}>
                <VoiceSelect
                  name="live.voice"
                  value={selection.liveVoice ?? ""}
                  choices={liveOptions.voices.map(voice => ({ value: voice.id, label: voice.detail ? `${voice.label} — ${voice.detail}` : voice.label }))}
                  disabled={locked}
                  onPick={value => change("liveVoice", value)}
                />
              </Row>
            ) : onlyLiveVoice && (
              <Row plain label="Voice" help={onlyLiveVoice.id === "marin" ? "Azure only confirms Marin." : "Only voice offered."}>
                <span>{onlyLiveVoice.label}</span>
              </Row>
            )}
            {liveOptions.startupGreeting && (
              <SwitchRow
                label="Opening greeting"
                help="Jarvis speaks first when a call starts."
                checked={!!selection.liveStartupGreetingEnabled}
                dirty={selection.changed.includes("liveStartupGreetingEnabled")}
                disabled={locked}
                onChange={value => change("liveStartupGreetingEnabled", value)}
              />
            )}
            <LiveChoiceRow
              label="Reasoning effort (backend)"
              name="live.reasoningEffort"
              help="How hard the backend thinks about what Live hands it. Not how Live talks."
              choices={liveOptions.reasoningEfforts}
              value={selection.liveReasoningEffort}
              dirty={selection.changed.includes("liveReasoningEffort")}
              disabled={locked}
              onChange={value => change("liveReasoningEffort", value)}
            />
            <LiveChoiceRow
              label="Answer length (backend)"
              name="live.verbosity"
              help="Length of the backend’s written answers, not how long Live speaks."
              choices={liveOptions.verbosities}
              value={selection.liveVerbosity}
              dirty={selection.changed.includes("liveVerbosity")}
              disabled={locked}
              onChange={value => change("liveVerbosity", value)}
            />
          </> : (
            <Row plain label="Live 1.2 settings" help="This server does not offer them.">
              <span>Unavailable</span>
            </Row>
          )}
          {/* The one editable instruction a Live session reads. */}
          <Row plain label="Camera and screen instructions" help="What Live 1.2 follows while you share. Edited under Instructions.">
            <button
              type="button"
              className="jv-btn jv-btn--sm"
              onClick={() => window.dispatchEvent(new CustomEvent("jarvis-settings-category", { detail: "Instructions" }))}
            >
              Open Instructions
            </button>
          </Row>
        </>}

        {!live && <>
        {voiceEditable ? (
          <Row
            label="Voice"
            help={`${voices.length} offered`}
            dirty={selection.changed.includes("voice")}
          >
            <VoiceSelect
              name="voice.voice"
              value={selection.voice}
              choices={[
                ...(currentVoiceUnavailable ? [{ value: state.voice, label: `${formatVoiceName(state.voice)} (not offered now)`, disabled: true }] : []),
                ...voices.map(voice => ({ value: voice, label: formatVoiceName(voice) })),
              ]}
              disabled={locked}
              onPick={value => change("voice", value)}
            />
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
            help="English only, from your next call. A style request, not a guaranteed accent. Kept for this PC."
            dirty={selection.changed.includes("englishStyle")}
          >
            <div className="jv-seg" role="group" aria-label="English delivery">
              {englishChoices.map(style => (
                <button
                  type="button"
                  key={style}
                  aria-pressed={selection.englishStyle === style}
                  disabled={refreshing}
                  onClick={() => change("englishStyle", style)}
                >
                  {formatEnglishStyle(style)}
                </button>
              ))}
            </div>
            {englishChoices.includes(DEFAULT_ENGLISH_STYLE) && state.englishStyle !== DEFAULT_ENGLISH_STYLE && staged.englishStyle !== null && (
              <button
                type="button"
                className="jv-btn jv-btn--sm"
                disabled={refreshing}
                title={`Return to the server default, ${formatEnglishStyle(DEFAULT_ENGLISH_STYLE)}. Applies from your next call.`}
                onClick={() => change("englishStyle", null)}
              >
                Use default
              </button>
            )}
          </Row>
        ) : (
          <Row plain label="English delivery" help="English only, from your next call. Kept for this PC.">
            <span>{formatEnglishStyle(state.englishStyle)}</span>
          </Row>
        )}


        {speedEditable && speedOption ? (
          // Plain: a label row would pass a click on its text to the slider, which counts as picking the value.
          <Row
            plain
            label="Speaking speed"
            help="Slower to faster. Separate from the pause before a reply."
            dirty={selection.changed.includes("speed")}
          >
            <Range
              aria-label="Speaking speed"
              name="voice.speed"
              min={speedOption.min}
              max={speedOption.max}
              step={speedOption.step}
              value={selection.speed}
              displayValue={formatVoiceSpeed(selection.speed)}
              disabled={locked}
              onChange={e => change("speed", Number(e.target.value), 400)}
              // Pressing the slider where it already is fires no change.
              onClick={(e: MouseEvent<HTMLInputElement>) => change("speed", Number(e.currentTarget.value), 400)}
              onKeyUp={(e: KeyboardEvent<HTMLInputElement>) => {
                if (SLIDER_KEYS.test(e.key)) change("speed", Number(e.currentTarget.value), 400);
              }}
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
            dirty={selection.changed.includes("turnDetectionEagerness")}
          >
            <VoiceSelect
              name="voice.turnDetectionEagerness"
              value={selection.turnDetectionEagerness}
              choices={[
                ...(currentEagernessUnavailable
                  ? [{ value: state.turnDetectionEagerness, label: `${formatVoiceEagerness(state.turnDetectionEagerness)} (not offered now)`, disabled: true }]
                  : []),
                ...eagernessChoices.map(option => ({ value: option, label: formatVoiceEagerness(option) })),
              ]}
              disabled={locked}
              onPick={value => change("turnDetectionEagerness", value as VoiceTurnDetectionEagerness)}
            />
          </Row>
        ) : (
          <Row plain label="Pause before reply" help="Not adjustable">
            <span>{formatVoiceEagerness(state.turnDetectionEagerness)}</span>
          </Row>
        )}

        {noiseEditable ? (
          <Row
            label="Noise reduction"
            help="Filters background sound from your microphone. Kept for this PC."
            dirty={selection.noiseReduction !== state.noiseReduction}
          >
            <select
              className="jv-select"
              name="voice.noiseReduction"
              value={selection.noiseReduction}
              disabled={refreshing}
              onChange={e => change("noiseReduction", e.target.value as VoiceNoiseReduction)}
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
          <SwitchRow
            label="Allow interruptions"
            help="Your voice can cut in while Jarvis speaks."
            checked={selection.interruptResponse}
            dirty={selection.changed.includes("interruptResponse")}
            disabled={locked}
            onChange={value => change("interruptResponse", value)}
          />
        ) : (
          <Row plain label="Allow interruptions" help="Not adjustable">
            <span>{state.interruptResponse ? "On" : "Off"}</span>
          </Row>
        )}

        <SwitchRow
          label="Startup greeting"
          help="Jarvis greets you when a session opens."
          checked={selection.startupGreetingEnabled}
          dirty={selection.changed.includes("startupGreetingEnabled")}
          disabled={locked}
          onChange={value => change("startupGreetingEnabled", value)}
        />
        </>}

        <Row plain label={saveLabel} help="Applies from your next call.">
          <button
            type="button"
            className="jv-btn jv-btn--sm"
            disabled={refreshing}
            onClick={() => {
              saver.dismiss();
              setReadError("");
              void loadVoice(true);
            }}
          >
            <ArrowClockwise />
            Refresh
          </button>
        </Row>
      </Section>

      {view.replaced && (
        <section className="jv-conflict voice-conflict" role="alert" aria-label="Voice settings conflict">
          <ArrowsClockwise />
          <span className="jv-grow">
            <b>Changed on another device</b>
            <small>Not saved: {view.replaced}. The newer value is shown.</small>
          </span>
          <button type="button" className="jv-btn jv-btn--sm" onClick={() => saver.dismiss()}>
            Dismiss
          </button>
        </section>
      )}

      {problem && (
        <p className="jv-setalert voice-alert" role="alert">
          <WarningCircle />
          {problem}
        </p>
      )}

      {checkFailed && !problem && (
        <p className="jv-setnote voice-stale" role="status">
          <WarningCircle />
          Could not check for changes made on another device. These are the last values this PC read.
        </p>
      )}
    </div>
  );
}

export function VoiceLocalSettings({ live = false }: { live?: boolean }) {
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
            <span>{live ? "Dictation" : "Captions and dictation"}</span>
            <LocalTag />
          </>
        }
        className="voice-local-settings"
      >
        {/* Live 1.2 sends no transcript, so there are no captions to show; the saved preference is kept. */}
        {!live && <Row label="Live captions" help="Shows the Voice transcript on screen, like the CC button.">
          <Toggle
            name="local.voiceCaptions"
            checked={captions}
            onChange={e => setVoiceCaptions(e.target.checked)}
          />
        </Row>}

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
