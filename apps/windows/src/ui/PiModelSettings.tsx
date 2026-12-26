import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowClockwise, ArrowsClockwise, Check, WarningCircle } from "@phosphor-icons/react";
import { Loading } from "../design/Loading";
import { Row, Section } from "../settings/parts";
import type { settingsDraft } from "./settingsDraft";
import {
  buildPiSavePayload,
  describePiHealth,
  effectivePiSelection,
  effortsForPiModel,
  formatPiEffort,
  friendlyPiError,
  isHttp404Error,
  isHttp409Error,
  isPiConflict,
  isPiSettings,
  modelsForPi,
  readPiBackgroundSettings,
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

/** Which selection a section edits: the Foundry agent behind Chat, or PI's own model on its direct route. */
type PiRole = {
  read: "piSettings" | "piBackgroundSettings";
  save: "savePiSettings" | "savePiBackgroundSettings";
  field: "pi" | "pi-background";
  /** Null means this server has no such selection. */
  parse: (value: unknown) => PiSettingsState | null;
};

const AGENT_ROLE: PiRole = {
  read: "piSettings",
  save: "savePiSettings",
  field: "pi",
  parse: value => {
    if (isPiSettings(value)) return value;
    throw new Error("Jarvis returned an incomplete PI settings response. Refresh to try again.");
  },
};

const BACKGROUND_ROLE: PiRole = {
  read: "piBackgroundSettings",
  save: "savePiBackgroundSettings",
  field: "pi-background",
  parse: readPiBackgroundSettings,
};

const PI_NOTE = "Primary. Handles Chat, Voice handoffs and proactive checks. Model and reasoning save together.";
const CHAT_NOTE = "Primary. Handles Chat and Voice handoffs. Model and reasoning save together.";
const BACKGROUND_NOTE = "Runs proactive checks in the background on its own model. Model and reasoning save together.";
const HEALTH_LABEL = { ok: "Working", degraded: "Needs attention", unknown: "Not checked yet", inactive: "Off" };
const DROPPED_NOTICE = "PI has no model of its own right now, so your change is not in use.";
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function PiModelSettings({
  account,
  draft,
  refreshToken,
  background = false,
  split,
  chatRead = false,
  onRead,
}: {
  account: string | null;
  draft: PiDraftStore;
  refreshToken: number;
  /** PI's own model. Shows nothing while this server has none. */
  background?: boolean;
  /** PI has its own model, so the first section is Chat's alone. */
  split?: boolean;
  /** Chat's selection loaded, so an unreadable PI model is worth saying. */
  chatRead?: boolean;
  onRead?: (present: boolean | undefined) => void;
}) {
  const role = background ? BACKGROUND_ROLE : AGENT_ROLE;
  const name = split !== false && !background ? "Chat" : "PI";
  const staged = useSyncExternalStore(draft.subscribe, draft.get);
  const [state, setState] = useState<PiSettingsState | null>(null);
  const note = background
    ? state ? BACKGROUND_NOTE : "Could not verify which model runs proactive checks."
    : split === false ? PI_NOTE : CHAT_NOTE;
  const [initialLoading, setInitialLoading] = useState<boolean>(() => !!window.jarvisWindow && !!account);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<"saving" | "verifying" | "refreshing" | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [conflict, setConflict] = useState<ConflictNotice | null>(null);
  const [notice, setNotice] = useState("");
  const sequence = useRef(0);
  const hasStateRef = useRef(false);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const onReadRef = useRef(onRead);
  onReadRef.current = onRead;
  const nameRef = useRef(name);
  nameRef.current = name;

  // The server has no such selection: the current route, an older server or a rollback.
  const drop = useCallback(() => {
    if (Object.keys(draft.get()).length) setNotice(DROPPED_NOTICE);
    setState(null);
    hasStateRef.current = false;
    setLoadError("");
    setError("");
    setStatus("");
    setConflict(null);
    draft.set({});
    onReadRef.current?.(false);
  }, [draft]);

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
        const answer = await api.workspace<unknown>(role.read, fresh ? { fresh: true } : {});
        if (run !== sequence.current) return;
        const result = role.parse(answer);
        if (!result) {
          drop();
          return;
        }
        setState(result);
        hasStateRef.current = true;
        setNotice("");
        onReadRef.current?.(true);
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
        onReadRef.current?.(undefined);
        const message = friendlyPiError(err, `Could not load ${nameRef.current} model settings.`, nameRef.current);
        if (!hasStateRef.current) setLoadError(message);
        else setError(message);
      } finally {
        if (run === sequence.current) {
          setInitialLoading(false);
          setBusy(current => (current === "refreshing" ? null : current));
        }
      }
    },
    [account, draft, role, background, drop]
  );

  useEffect(() => {
    onReadRef.current?.(undefined);
    setBusy(null);
    hasStateRef.current = false;
    setState(null);
    setError("");
    setStatus("");
    setConflict(null);
    setNotice("");
    setLoadError("");
    void loadPi(false);
    return () => { sequence.current++; };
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
    return background ? null : (
      <Section title={name} note={note} className="pi-settings">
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
    return background ? null : (
      <Section title={name} note={note} className="pi-settings">
        <Loading shape="form" rows={3} bare />
      </Section>
    );
  }

  if (!state) {
    if (background && (!chatRead || !loadError)) {
      return notice ? <p className="jv-setnote pi-status" role="status">{notice}</p> : null;
    }
    return (
      <div className="jv-setsec" data-pi-settings={background ? undefined : "unavailable"} data-pi-background={background ? "unavailable" : undefined}>
        <Section title={name} note={note} className="pi-settings">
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
  const validation = buildPiSavePayload(state, staged, name);
  const hasDraft = Object.keys(staged).length > 0;
  const saveReady = !busy && !!validation.payload;
  const currentModelUnavailable = !!state.model && !models.includes(state.model);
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
    const run = sequence.current;
    setBusy("verifying");
    try {
      const latest = role.parse(await api.workspace<unknown>(role.read, { fresh: true }));
      if (run !== sequence.current) return;
      if (!latest) {
        drop();
        return;
      }
      onReadRef.current?.(true);
      setState(latest);
      hasStateRef.current = true;
      draft.set({});
      setConflict({
        attemptedModel: attempted.model,
        attemptedEffort: attempted.reasoningEffort,
        refreshed: latest,
      });
    } catch {
      if (run !== sequence.current) return;
      onReadRef.current?.(undefined);
      setError(`${name} settings changed elsewhere, and Jarvis could not refresh the latest values. Refresh before trying again.`);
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
    const run = sequence.current;
    setBusy("verifying");
    try {
      const latest = role.parse(await api.workspace<unknown>(role.read, { fresh: true }));
      if (run !== sequence.current) return;
      if (!latest) {
        drop();
        return;
      }
      onReadRef.current?.(true);
      setState(latest);
      hasStateRef.current = true;
      const outcome = reconcilePiReadback(previous, attempted, latest, originalMessage, name);
      draft.set(outcome.nextDraft);
      setStatus(outcome.status);
      setError(outcome.error);
    } catch (readbackError) {
      if (run !== sequence.current) return;
      onReadRef.current?.(undefined);
      if (isHttp404Error(originalError)) {
        setError(`${name} model settings are not available on this server yet. No ${name} changes were saved.`);
      } else {
        const readbackReason =
          readbackError instanceof Error && readbackError.message
            ? readbackError.message
            : `Could not read back current ${name} settings.`;
        setError(`${originalMessage} Readback also failed (${readbackReason}). Refresh before trying again.`);
      }
    }
  }

  async function handleSave() {
    if (!state || busy) return;
    const api = window.jarvisWindow;
    if (!api) return;
    const checked = buildPiSavePayload(state, staged, name);
    if (!checked.payload) {
      setError(checked.reason ?? `Choose a valid ${name} model and reasoning effort before saving.`);
      return;
    }
    const run = ++sequence.current;
    const previous = state;
    const submittedDraft = staged;
    const payload = checked.payload;
    setBusy("saving");
    setError("");
    setStatus("");
    setConflict(null);
    try {
      const response = await api.workspace<unknown>(role.save, payload);
      if (run !== sequence.current) return;
      if (isPiConflict(response)) {
        await refreshAfterConflict(payload);
        return;
      }
      if (saveReceiptMatches(response, payload)) {
        // A background receipt carries availability and health, so it is read like any other answer.
        const verified = role.parse(response);
        if (!verified) throw new Error("The save response could not be confirmed.");
        onReadRef.current?.(true);
        setState(verified);
        hasStateRef.current = true;
        draft.saved(submittedDraft);
        setStatus(`${name} settings saved.`);
        return;
      }
      await readbackAfterUncertain(
        previous,
        payload,
        null,
        "The save response could not be confirmed."
      );
    } catch (err) {
      if (run !== sequence.current) return;
      if (isHttp409Error(err)) {
        await refreshAfterConflict(payload);
      } else {
        const message = friendlyPiError(err, `Could not confirm whether ${name} settings were saved.`, name);
        await readbackAfterUncertain(previous, payload, err, message);
      }
    } finally {
      if (run === sequence.current) setBusy(null);
    }
  }

  const effortHelp = !selection.model
    ? "Choose a model first."
    : !availableEfforts.length
      ? `No reasoning efforts are available for ${selection.model}.`
      : !selection.reasoningEffort
        ? `Choose a reasoning effort supported by ${selection.model} before saving.`
        : `Choices are limited to what ${selection.model} supports.`;

  const nothingSaved = !state.model && !selection.dirty;
  const actionLabel =
    busy === "saving"
      ? `Saving ${name} settings…`
      : busy === "verifying"
        ? `Verifying ${name} setting…`
        : busy === "refreshing"
          ? `Refreshing ${name} setting…`
          : selection.dirty
            ? validation.payload
              ? `Unsaved ${name} change`
              : "Selection incomplete"
            : nothingSaved
              ? "Not chosen"
              : "Saved";

  const actionHelp =
    busy !== null
      ? "Waiting for confirmation from Jarvis."
      : selection.dirty
        ? validation.payload
          ? "Saves model and reasoning effort together."
          : validation.reason
        : nothingSaved
          ? "Nothing saved yet."
          : `Matches the verified ${name} setting.`;

  const health = state.health;

  return (
    <div className="jv-setsec" data-pi-settings={background ? undefined : "ready"} data-pi-background={background ? "ready" : undefined}>
      <Section title={name} note={note} className="pi-settings">
        <Row
          plain
          label={name}
          help={models.length ? effortHelp : `The server lists no ${name} models. The saved choice is kept.`}
          dirty={selection.model !== state.model || selection.reasoningEffort !== state.reasoningEffort}
        >
          {models.length ? (
            <label className="jv-setpick">
              <span className="jv-sr">{name} model</span>
              <select
                className="jv-select"
                name={`${role.field}.model`}
                value={selection.model}
                disabled={busy !== null}
                onChange={e => handleModelChange(e.target.value)}
              >
                {selection.model === "" && (
                  <option value="" disabled>
                    Choose a model
                  </option>
                )}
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
            <span className="jv-mono" data-pi-saved="model">{state.model || "Not chosen"}</span>
          )}
          {availableEfforts.length ? (
            <label className="jv-setpick">
              <span className="jv-sr">{name} reasoning effort</span>
              <select
                className="jv-select"
                name={`${role.field}.reasoningEffort`}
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
          ) : selection.model ? (
            <span className="jv-unit2">{selection.reasoningEffort ? formatPiEffort(selection.reasoningEffort) : "No reasoning setting"}</span>
          ) : null}
        </Row>
        {health && (
          <Row plain label="Background checks" help={describePiHealth(state, when)}>
            <span className={health.status === "degraded" ? "jv-status jv-status--caution" : "jv-status"}>
              <i className="jv-dot" />
              {HEALTH_LABEL[health.status]}
            </span>
          </Row>
        )}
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
            {busy === "saving" ? "Saving…" : `Save ${name} settings`}
          </button>
        </Row>
      </Section>

      {conflict && (
        <section className="jv-conflict pi-conflict" role="alert" aria-label={`${name} settings conflict`}>
          <ArrowsClockwise />
          <span className="jv-grow">
            <b>{name} settings changed elsewhere</b>
            <small>
              Refreshed to {conflict.refreshed.model ? `${conflict.refreshed.model} · ${formatPiEffort(conflict.refreshed.reasoningEffort)}` : "no model"}.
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
