import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { ArrowClockwise, Check } from "@phosphor-icons/react";
import { briefingFor } from "../home/briefing-store.mjs";
import { briefingCall } from "../home/BriefingPresence";
import { briefingStatus } from "../home/briefing-status.mjs";
import { amountOf } from "../../shared/home-briefing-wire.mjs";

type State = import("../home/briefing-store.mjs").BriefingState;
type Draft = { mode: "inherit" | "set"; amount: string };

const nothing = () => () => {};
const idle: State = { loading: false, refreshing: false, server: "empty", failure: null, items: [], generatedAt: null, readAt: null, pending: {}, notice: "", paused: false, coolUntil: 0, holdUntil: 0, lastRefresh: null };
const when = (at: number | string) => {
  const date = new Date(at), today = new Date().toDateString() === date.toDateString();
  return date.toLocaleString([], today ? { hour: "2-digit", minute: "2-digit" } : { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
};

/** Home briefing status, the owner's own "look again" and the Home budget, in Proactive settings so they stay reachable when Home draws no panel.
 * It shares the owner's store with Home. Opening this page makes at most one free status read and the one free read Home makes;
 * only the button asks Jarvis to look, and only Save writes the budget. */
export function HomeBriefingStatus({ account }: { account: string | null }) {
  const store = account ? briefingFor(account, briefingCall).store : null;
  const state = useSyncExternalStore<State>(store?.subscribe ?? nothing, store?.getState ?? (() => idle));
  const [draft, setDraft] = useState<Draft | null>(null);
  useEffect(() => { setDraft(null); if (store && !document.hidden) { void store.ensure(); void store.readStatus(); } }, [store]);
  if (!store || !window.jarvisWindow) return null;
  const words = briefingStatus(state, Date.now(), when);
  const known = state.status;
  const current: Draft | null = known ? known.monthlyCeilingDkk === null ? { mode: "inherit", amount: "" } : { mode: "set", amount: String(known.monthlyCeilingDkk) } : null;
  const shown = draft ?? current;
  const amount = shown?.mode === "set" ? (shown.amount.trim() === "" ? Number.NaN : Number(shown.amount)) : null;
  const valid = shown !== null && (shown.mode === "inherit" || amountOf(amount));
  const changed = draft !== null && current !== null && (draft.mode !== current.mode || draft.mode === "set" && draft.amount !== current.amount);
  const canEdit = !!known && state.statusFailure !== "old";
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!canEdit || !changed || !valid || state.saving || state.ceilingHold) return;
    const sent = amount;
    await store.saveCeiling(sent);
    // The draft is dropped only when the server now shows what was entered; after a conflict or a failure it stays for the owner to look at.
    if (store.getState().status?.monthlyCeilingDkk === sent && !store.getState().ceilingHold) setDraft(null);
  };
  return <dl className="jv-proactive__facts" aria-label="Home briefing">
    <div>
      <dt>Home briefing</dt>
      <dd role="status">{words.headline}</dd>
      {words.lines.map(line => <dd key={line}>{line}</dd>)}
      {words.run.map(line => <dd key={line}>{line}</dd>)}
      {words.request && <dd>{words.request}</dd>}
      {state.statusFailure && state.statusFailure !== "old" && <dd>Could not read the Home status{known ? ". Showing the last values Jarvis sent." : "."}</dd>}
      <dd className="jv-proactive__actions">
        <button type="button" className="jv-btn jv-btn--sm" disabled={!words.canAsk} aria-busy={state.refreshing || undefined} onClick={() => void store.refresh()}>
          <ArrowClockwise className={state.refreshing ? "is-spinning" : undefined} aria-hidden="true" />Ask Jarvis to look again</button>
        <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" disabled={state.loading || state.refreshing || state.statusLoading || !!words.reloadWait}
          onClick={() => { void store.retry(); void store.readStatus(true); }}>Reload</button>
      </dd>
      {words.reloadWait && <dd>{words.reloadWait}</dd>}
      {words.why && <dd>{words.why}</dd>}
    </div>
    {words.budget && <div>
      <dt>Home budget</dt>
      <dd>{words.budget.ceiling}</dd>
      <dd>Spent this month: {words.budget.spent}. Reserved: {words.budget.reserved}.</dd>
      {canEdit && shown && <dd>
        <form className="jv-proactive__ceiling" onSubmit={event => void save(event)} aria-label="Home budget">
          <span className="jv-seg" role="group" aria-label="Home budget mode">
            <button type="button" aria-pressed={shown.mode === "inherit"} onClick={() => setDraft({ mode: "inherit", amount: shown.amount })}>Existing limits</button>
            <button type="button" aria-pressed={shown.mode === "set"} onClick={() => setDraft({ mode: "set", amount: shown.amount })}>Set a ceiling</button>
          </span>
          {shown.mode === "set" && <span className="jv-field">
            <input type="number" inputMode="decimal" aria-label="Home budget per month in DKK" min={0} max={1000} step={0.0001} required value={shown.amount}
              onChange={event => setDraft({ mode: "set", amount: event.target.value })} />
            <span aria-hidden="true">DKK</span></span>}
          <button type="submit" className="jv-btn jv-btn--sm jv-btn--primary" disabled={!changed || !valid || state.saving || state.ceilingHold || !!words.reloadWait}><Check aria-hidden="true" />{state.saving ? "Saving…" : "Save"}</button>
          {changed && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" disabled={state.saving} onClick={() => setDraft(null)}>Discard</button>}
        </form>
        {shown.mode === "set" && !valid && <span role="alert">Enter an amount from 0 to 1000 DKK, with at most four decimals. Zero turns paid Home looks off.</span>}
        {state.ceilingNotice && valid && <span role="status">{state.ceilingNotice}</span>}
      </dd>}
    </div>}
  </dl>;
}
