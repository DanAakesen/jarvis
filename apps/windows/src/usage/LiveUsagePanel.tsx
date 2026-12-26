import { ArrowRight, CheckCircle, Waveform, WarningCircle } from "@phosphor-icons/react";
import { Columns } from "../design/Columns";
import { Empty } from "../design/Widget";
import { callState, chargeAmount, durationParts, durationText, providerFigure, type LiveCall, type LiveUsage, type LiveUsageView } from "./live-usage";

const fixed = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// The server once dated Live rows from its monotonic clock, so a 1970 time is not when the call happened and the real one is not known.
const moment = (at: string) => new Date(at).getUTCFullYear() === 1970 ? <span className="jv-faint">Date not recorded</span>
  : new Date(at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const callsText = (n: number) => n + (n === 1 ? " call" : " calls");
const Duration = ({ seconds }: { seconds: number }) => <>{durationParts(seconds).map(([value, unit], i) => <span key={i}><span className="num-lg">{value}</span><span className="jv-unit">{unit}</span></span>)}</>;
const NoFigure = () => <span className="jv-faint">No figure</span>;

function estimateNote(live: LiveUsage, currency: "dkk" | "usd") {
  const e = live.estimate;
  if (e === undefined) return "This server gives no estimate";
  if (e === null) return "No call has priced provider seconds";
  const other = currency === "dkk" ? "usd" : "dkk", low = currency === "dkk" ? e.lowDkk : e.lowUsd;
  return [other.toUpperCase() + " " + fixed.format(e[other]), currency.toUpperCase() + " " + fixed.format(low) + " if all standby",
    e.notFinalCalls > 0 && "so far", e.unpricedCalls > 0 && e.pricedCalls + " of " + callsText(live.calls) + " priced"].filter(Boolean).join(" · ");
}

/** The Azure bill line for Live: an actual charge for the period, never split per call. */
function azureNote(azure: LiveUsage["azure"]) {
  if (azure === undefined) return "Only the Azure bill shows it, about a day late";
  if (azure === null) return "No matching bill. Check This month or Last month on Azure.";
  const bill = (azure.scope || "Resource group") + " Azure bill" + (azure.billedThrough ? " to " + azure.billedThrough : "");
  return (azure.total === null ? "No Live line on the " + bill : bill)
    + (azure.delayed ? " · posting delayed" : azure.partial ? " · partial, about a day late" : ", about a day late")
    + (azure.total !== null && azure.standby && azure.currency ? ", of which standby " + fixed.format(azure.standby) + " " + azure.currency : "")
    + (azure.stale ? " · old reading" : "");
}

function Tiles({ live, currency, showAzure }: { live: LiveUsage; currency: "dkk" | "usd"; showAzure: () => void }) {
  const provider = providerFigure(live), legacy = chargeAmount(live.cost, currency), confirmed = live.calls - live.unconfirmedCalls;
  const estimate = live.estimate, azure = live.azure, azureTotal = azure?.total ?? null;
  const estimated = estimate ? { value: estimate[currency], unit: currency.toUpperCase() } : legacy?.estimated ? legacy : null;
  const measured = !azure && legacy && !legacy.estimated ? legacy : null;
  // The server adds up only the calls that have an elapsed time, so one listed without it makes the total a lower bound.
  const partlyTimed = live.elapsedSeconds !== null && live.recent.some(call => call.elapsedSeconds === null);
  return <div className="jv-usage-kpis">
    <div className="jv-kpi"><div className="jv-kpi__label">{provider.kind === "atLeast" ? "Provider-reported time, at least" : "Provider-reported time"}</div>
      <div className="jv-kpi__value">{provider.seconds === null ? <span className="num-lg">–</span> : <Duration seconds={provider.seconds} />}</div>
      <div className="jv-kpi__foot"><span>{provider.kind === "none" ? "No figure reported · " + callsText(provider.calls)
        : provider.kind === "atLeast" ? provider.missing + " of " + callsText(provider.calls) + " not reported, so a lower bound"
        : provider.final === "final" ? "Final · " + callsText(provider.calls) : provider.final === "notFinal" ? "Not final, may still grow · " + callsText(provider.calls) : callsText(provider.calls) + " · not all listed below"}</span></div></div>
    <div className="jv-kpi"><div className="jv-kpi__label">{partlyTimed ? "Elapsed in Jarvis, at least" : "Elapsed in Jarvis"}</div>
      <div className="jv-kpi__value">{live.elapsedSeconds === null ? <span className="num-lg">–</span> : <Duration seconds={live.elapsedSeconds} />}</div>
      <div className="jv-kpi__foot"><span>{live.elapsedSeconds === null ? "No call end seen in Jarvis" : partlyTimed ? "Some calls have no elapsed time, so a lower bound" : "Jarvis's own estimate, for comparison"}</span></div></div>
    <div className="jv-kpi"><div className="jv-kpi__label">Closed by the provider</div>
      <div className="jv-kpi__value"><span className="num-lg">{confirmed}</span><span className="jv-unit">of {callsText(live.calls)}</span></div>
      <div className="jv-kpi__foot">{live.mayStillBeCharging
        ? <span className="jv-status jv-status--caution"><WarningCircle weight="fill" aria-hidden="true" />{live.unconfirmedCalls > 0 ? live.unconfirmedCalls + " without a provider receipt" : "A call may still be open"}</span>
        : <span className="jv-status jv-status--positive"><CheckCircle weight="fill" aria-hidden="true" />Provider confirmed every call</span>}</div></div>
    <div className="jv-kpi"><div className="jv-kpi__label">Estimated cost</div>
      <div className="jv-kpi__value">{estimated ? <><span className="num-lg">{fixed.format(estimated.value)}</span><span className="jv-unit">{estimated.unit} est.</span></> : <span className="num-lg">–</span>}</div>
      <div className="jv-kpi__foot"><span>{!estimate && estimated ? "Jarvis estimate" : estimateNote(live, currency)}</span></div></div>
    <div className="jv-kpi"><div className="jv-kpi__label">Actual charge</div>
      <div className="jv-kpi__value">{measured ? <><span className="num-lg">{fixed.format(measured.value)}</span><span className="jv-unit">{measured.unit}</span></>
        : azureTotal !== null && azure?.currency ? <><span className="num-lg">{fixed.format(azureTotal)}</span><span className="jv-unit">{azure.currency}</span></> : <span className="num-lg">Not known</span>}</div>
      <div className="jv-kpi__foot"><span>{measured ? "Reported by Jarvis" : azureNote(azure)}</span>
        <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={showAzure}>Azure bill<ArrowRight size={13} aria-hidden="true" /></button></div></div>
  </div>;
}

/** One call as a table row. A plain function, not a component, because `Columns` reads the rows' cells from the table's own markup. */
function row(call: LiveCall, index: number, currency: "dkk" | "usd") {
  const state = callState(call), closed = state.confirmed, estimate = call.estimate;
  return <tr key={index}>
    <td className="is-main">{moment(call.startedAt)}</td>
    <td>{call.endedAt ? moment(call.endedAt) : <span className="jv-faint">Not seen</span>}</td>
    <td><span className="jv-usage-two"><span className={"jv-status " + (closed ? "jv-status--positive" : "jv-status--caution")}>{closed ? <CheckCircle weight="fill" aria-hidden="true" /> : <WarningCircle weight="fill" aria-hidden="true" />}{state.label}</span>
      <small className="jv-sub">{state.detail}</small></span></td>
    <td className="is-num">{call.providerSeconds === null ? <NoFigure /> : <>{durationText(call.providerSeconds)} <span className="jv-faint">{call.providerSecondsFinal ? "final" : "not final"}</span></>}</td>
    <td className="is-num is-dim">{call.elapsedSeconds === null ? <NoFigure /> : durationText(call.elapsedSeconds)}</td>
    <td className="is-num">{estimate ? <>{fixed.format(estimate[currency])} {currency.toUpperCase()} <span className="jv-faint">{call.providerSecondsFinal ? "est." : "so far"}</span></> : <span className="jv-faint">–</span>}</td>
  </tr>;
}

const estimateBasis = (rate: NonNullable<LiveUsage["estimate"]>["rate"]) => " Estimated cost is Azure list price, not a charge: USD " + rate.activeUsdPerHour.toFixed(2)
  + " per active hour (" + rate.standbyUsdPerHour.toFixed(2) + " standby), " + rate.minimumSeconds + " s minimum per session, DKK at " + rate.dkkPerUsd
  + " per USD, all time as active. Excludes video surcharge and delegated model or tool cost.";

/** The Live voice (GPT-Live 1.2) panel of the Jarvis estimates view: provider time, Jarvis's own elapsed time, closure, the estimated cost and the Azure charge side by side, each only as far as the server reported it. */
export function LiveUsagePanel({ view, period, allTime, currency, wholePeriod, showAzure }: { view: LiveUsageView; period: string; allTime: boolean; currency: "dkk" | "usd"; wholePeriod: boolean; showAzure: () => void }) {
  const head = (sub: string) => <header className="jv-panel__head"><h3>Live voice</h3><span className="jv-sub">{sub}</span></header>;
  if (view.state === "absent") return <section className="jv-panel is-live" aria-label="Live voice">{head(period + " · UTC")}
    <Empty icon={<Waveform aria-hidden="true" />} title="The server reported no Live calls for this period.">Actual usage is unknown.{allTime ? "" : " Older calls with no recorded date may appear only in All time."}</Empty></section>;
  if (view.state === "unavailable") return <section className="jv-panel is-live" aria-label="Live voice">{head(period + " · UTC")}
    <Empty icon={<WarningCircle aria-hidden="true" />} title="Live usage unavailable">The server could not read its Live voice figures just now, so they are unknown. This is not zero and not "no calls". The rest of Usage is unaffected.</Empty></section>;
  if (view.state === "unreadable") return <section className="jv-panel is-live" aria-label="Live voice">{head(period + " · UTC")}
    <Empty icon={<WarningCircle aria-hidden="true" />} title="Live voice figures not shown">The server sent Live voice figures that could not be read ({view.reason}). The rest of Usage is unaffected.</Empty></section>;
  if (view.calls === 0) return <section className="jv-panel is-live" aria-label="Live voice">{head(view.model + " · " + period + " · UTC")}
    <Empty icon={<Waveform aria-hidden="true" />} title="No Live calls in this period">The server reports no call started in this period.</Empty></section>;
  return <section className="jv-panel is-live" aria-label="Live voice">{head(view.model + " · " + period + " · UTC")}
    <Tiles live={view} currency={currency} showAzure={showAzure} />
    {view.mayStillBeCharging && <p className="jv-usage-note" role="status">A call without a provider receipt may still be open and charging. That is a possibility, not a charge, and it clears only when the provider confirms the close.</p>}
    <div className="jv-panel__body jv-panel__body--flush jv-scroll">{view.recent.length > 0 && <Columns id="usage.6"><table className="jv-table">
      <thead><tr><th>Started</th><th>Ended in Jarvis</th><th>Closure</th><th className="is-num">Provider-reported</th><th className="is-num">Elapsed in Jarvis</th><th className="is-num">Estimated cost</th></tr></thead>
      <tbody>{view.recent.map((call, i) => row(call, i, currency))}</tbody>
    </table></Columns>}</div>
    <footer className="jv-panel__foot">{view.recent.length < view.calls ? "Newest " + view.recent.length + " of " + view.calls + " calls listed; the figures above count every call. " : ""}Call times are local; the period is in UTC. Provider-reported time is not billed time. Elapsed time is Jarvis's estimate and is never added to it. Kept apart from the model figures above, never added to them.{wholePeriod ? " Covers the whole period, not the selected interval." : ""}{view.estimate ? estimateBasis(view.estimate.rate) : ""}</footer>
  </section>;
}
