import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowClockwise, ArrowsClockwise, Check, WarningCircle } from "@phosphor-icons/react";
import { Loading } from "../design/Loading";
import { Row, Section } from "../settings/parts";
import type { settingsDraft } from "./settingsDraft";
import {
  buildPiSavePayload,
  effectivePiSelection,
  effortsForPiModel,
  formatPiEffort,
  friendlyPiError,
  isHttp404Error,
  isHttp409Error,
  isPiConflict,
  isPiSettings,
  modelsForPi,
  reconcilePiReadback,
  saveReceiptMatches,
  stagePiEffort,
  stagePiModel,
  type PiSavePayload,
  type PiSettingsDraft,
  type PiSettingsState,
} from "./pi-settings";

export type PiDraftStore = ReturnType<typeof settingsDraft<PiSettingsDraft>>;

type ConflictNotice = {
  attemptedModel: string;
  attemptedEffort: string;
  refreshed: PiSettingsState;
};

const PI_NOTE = "Primary. Handles Chat, Voice handoffs and proactive checks. Model and reasoning save together.";

export function PiModelSettings({
  account,
  draft,
  refreshToken,
}: {
  account: string | null;
  draft: PiDraftStore;
  refreshToken: number;
}) {
  const staged = useSyncExternalStore(draft.subscribe, draft.get);
  const [state, setState] = useState<PiSettingsState | null>(null);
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

  const loadPi = useCallback(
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
        const result = await api.workspace<unknown>("piSettings", fresh ? { fresh: true } : {});
        if (run !== sequence.current) return;
        if (!isPiSettings(result)) {
          throw new Error("Jarvis returned an incomplete PI settings response. Refresh to try again.");
        }
        setState(result);
        hasStateRef.current = true;
        const currentDraft = draft.get();
        if (currentDraft.baseVersion && currentDraft.baseVersion !== result.version) {
          if (currentDraft.model === result.model && currentDraft.reasoningEffort === result.reasoningEffort) {
            draft.set({});
          } else {
            draft.set({});
            setConflict({
              attemptedModel: currentDraft.model ?? "",
              attemptedEffort: currentDraft.reasoningEffort ?? "",
              refreshed: result,
            });
          }
        }
      } catch (err) {
        if (run !== sequence.current) return;
        const message = friendlyPiError(err, "Could not load PI model settings.");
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
    void loadPi(false);
  }, [account, loadPi]);

  const previousRefreshToken = useRef(refreshToken);
  useEffect(() => {
    if (refreshToken === previousRefreshToken.current) return;
    previousRefreshToken.current = refreshToken;
    if (busyRef.current || Object.keys(draft.get()).length > 0) return;
    setError("");
    setStatus("");
    setConflict(null);
    void loadPi(true);
  }, [refreshToken, draft, loadPi]);

  if (!window.jarvisWindow) {
    return (
      <Section title="PI" note={PI_NOTE} className="pi-settings">
        <Row
          plain
          label="PI model settings"
          help="Sign in from the Windows app to view and change the verified PI model and reasoning effort."
        >
          Unavailable in preview
        </Row>
      </Section>
    );
  }

  if (initialLoading && !state) {
    return (
      <Section title="PI" note={PI_NOTE} className="pi-settings">
        <Loading shape="form" rows={3} bare />
      </Section>
    );
  }

  if (!state) {
    return (
      <div className="jv-setsec" data-pi-settings="unavailable">
        <Section title="PI" note={PI_NOTE} className="pi-settings">
          <Row
            plain
            label="Model and reasoning"
            help={<span role="alert">{loadError || "PI settings are not available. Other assignments still work."}</span>}
          >
            <button
              type="button"
              className="jv-btn jv-btn--sm"
              disabled={busy !== null}
              onClick={() => void loadPi(true)}
            >
              <ArrowClockwise />
              Retry
            </button>
          </Row>
        </Section>
      </div>
    );
  }

  const selection = effectivePiSelection(state, staged);
  const models = modelsForPi(state);
  const availableEfforts = effortsForPiModel(state, selection.model);
  const validation = buildPiSavePayload(state, staged);
  const hasDraft = Object.keys(staged).length > 0;
  const saveReady = !busy && !!validation.payload;
  const currentModelUnavailable = !models.includes(state.model);
  const currentEffortUnavailable =
    availableEfforts.length > 0 &&
    selection.model === state.model &&
    selection.reasoningEffort === state.reasoningEffort &&
    !!selection.reasoningEffort &&
    !availableEfforts.includes(selection.reasoningEffort);

  function handleModelChange(nextModel: string) {
    if (!state || busy) return;
    setError("");
    setStatus("");
    setConflict(null);
    draft.set(current => stagePiModel(state, current, nextModel));
  }

  function handleEffortChange(nextEffort: string) {
    if (!state || busy) return;
    setError("");
    setStatus("");
    setConflict(null);
    draft.set(current => stagePiEffort(state, current, nextEffort));
  }

  function handleDiscard() {
    if (busy) return;
    draft.set({});
    setError("");
    setStatus("");
    setConflict(null);
  }

  async function refreshAfterConflict(attempted: PiSavePayload) {
    const api = window.jarvisWindow;
    if (!api) return;
    setBusy("verifying");
    try {
      const latest = await api.workspace<unknown>("piSettings", { fresh: true });
      if (!isPiSettings(latest)) {
        throw new Error("Incomplete PI settings response during refresh.");
      }
      setState(latest);
      hasStateRef.current = true;
      draft.set({});
      setConflict({
        attemptedModel: attempted.model,
        attemptedEffort: attempted.reasoningEffort,
        refreshed: latest,
      });
    } catch {
      setError("PI settings changed elsewhere, and Jarvis could not refresh the latest values. Refresh before trying again.");
    }
  }

  async function readbackAfterUncertain(
    previous: PiSettingsState,
    attempted: PiSavePayload,
    originalError: unknown,
    originalMessage: string
  ) {
    const api = window.jarvisWindow;
    if (!api) return;
    setBusy("verifying");
    try {
      const latest = await api.workspace<unknown>("piSettings", { fresh: true });
      if (!isPiSettings(latest)) {
        throw new Error("Incomplete PI settings response during readback.");
      }
      setState(latest);
      hasStateRef.current = true;
      const outcome = reconcilePiReadback(previous, attempted, latest, originalMessage);
      draft.set(outcome.nextDraft);
      setStatus(outcome.status);
      setError(outcome.error);
    } catch (readbackError) {
      if (isHttp404Error(originalError) || isHttp404Error(readbackError)) {
        setError("PI model settings are not available on this server yet. No PI changes were saved.");
      } else {
        const readbackReason =
          readbackError instanceof Error && readbackError.message
            ? readbackError.message
            : "Could not read back current PI settings.";
        setError(`${originalMessage} Readback also failed (${readbackReason}). Refresh before trying again.`);
      }
    }
  }

  async function handleSave() {
    if (!state || busy) return;
    const api = window.jarvisWindow;
    if (!api) return;
    const checked = buildPiSavePayload(state, staged);
    if (!checked.payload) {
      setError(checked.reason ?? "Choose a valid PI model and reasoning effort before saving.");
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
      const response = await api.workspace<unknown>("savePiSettings", payload);
      if (isPiConflict(response)) {
        await refreshAfterConflict(payload);
        return;
      }
      if (saveReceiptMatches(response, payload)) {
        setState(response);
        hasStateRef.current = true;
        draft.saved(submittedDraft);
        setStatus("PI settings saved.");
        return;
      }
      await readbackAfterUncertain(
        previous,
        payload,
        null,
        "The save response could not be confirmed."
      );
    } catch (err) {
      if (isHttp409Error(err)) {
        await refreshAfterConflict(payload);
      } else {
        const message = friendlyPiError(err, "Could not confirm whether PI settings were saved.");
        await readbackAfterUncertain(previous, payload, err, message);
      }
    } finally {
      setBusy(null);
    }
  }

  const effortHelp = !availableEfforts.length
    ? `No reasoning efforts are available for ${selection.model}.`
    : !selection.reasoningEffort
      ? `Choose a reasoning effort supported by ${selection.model} before saving.`
      : `Choices are limited to what ${selection.model} supports.`;

  const actionLabel =
    busy === "saving"
      ? "Saving PI settings…"
      : busy === "verifying"
        ? "Verifying PI setting…"
        : busy === "refreshing"
          ? "Refreshing PI setting…"
          : selection.dirty
            ? validation.payload
              ? "Unsaved PI change"
              : "Selection incomplete"
            : "Saved";

  const actionHelp =
    busy !== null
      ? "Waiting for confirmation from Jarvis."
      : selection.dirty
        ? validation.payload
          ? "Saves model and reasoning effort together."
          : validation.reason
        : "Matches the verified PI setting.";

  return (
    <div className="jv-setsec" data-pi-settings="ready">
      <Section title="PI" note={PI_NOTE} className="pi-settings">
        <Row
          plain
          label="PI"
          help={models.length ? effortHelp : "The server lists no PI models. The saved choice is kept."}
          dirty={selection.model !== state.model || selection.reasoningEffort !== state.reasoningEffort}
        >
          {models.length ? (
            <label className="jv-setpick">
              <span className="jv-sr">PI model</span>
              <select
                className="jv-select"
                name="pi.model"
                value={selection.model}
                disabled={busy !== null}
                onChange={e => handleModelChange(e.target.value)}
              >
                {currentModelUnavailable && (
                  <option value={state.model} disabled>
                    {state.model} (not offered now)
                  </option>
                )}
                {models.map(model => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span className="jv-mono" data-pi-saved="model">{state.model}</span>
          )}
          {availableEfforts.length ? (
            <label className="jv-setpick">
              <span className="jv-sr">PI reasoning effort</span>
              <select
                className="jv-select"
                name="pi.reasoningEffort"
                value={selection.reasoningEffort}
                disabled={busy !== null}
                onChange={e => handleEffortChange(e.target.value)}
              >
                {selection.reasoningEffort === "" && (
                  <option value="" disabled>
                    Choose reasoning effort
                  </option>
                )}
                {currentEffortUnavailable && (
                  <option value={state.reasoningEffort} disabled>
                    {formatPiEffort(state.reasoningEffort)} (not offered now)
                  </option>
                )}
                {availableEfforts.map(effort => (
                  <option key={effort} value={effort}>
                    {formatPiEffort(effort)}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span className="jv-unit2">{selection.reasoningEffort ? formatPiEffort(selection.reasoningEffort) : "No reasoning setting"}</span>
          )}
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
              void loadPi(true);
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
            {busy === "saving" ? "Saving…" : "Save PI settings"}
          </button>
        </Row>
      </Section>

      {conflict && (
        <section className="jv-conflict pi-conflict" role="alert" aria-label="PI settings conflict">
          <ArrowsClockwise />
          <span className="jv-grow">
            <b>PI settings changed elsewhere</b>
            <small>
              Refreshed to {conflict.refreshed.model} · {formatPiEffort(conflict.refreshed.reasoningEffort)}.
              {conflict.attemptedModel &&
                ` Your change (${conflict.attemptedModel}${conflict.attemptedEffort ? " · " + formatPiEffort(conflict.attemptedEffort) : ""}) was not saved.`}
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
        <p className="jv-setalert pi-alert" role="alert">
          <WarningCircle />
          {error}
        </p>
      )}

      {status && !error && (
        <p className="jv-setnote pi-status" role="status" aria-live="polite">
          {status}
        </p>
      )}
    </div>
  );
}
