import { useEffect, useMemo, useReducer, useSyncExternalStore } from "react";
import { ArrowClockwise, GithubLogo } from "@phosphor-icons/react";
import { Empty, Failed, Fresh, Loading, clock } from "../design/Widget";
import { refreshDim, refreshLine } from "../design/Loading";
import { usePageTopic } from "../design/PageMemory";
import { Roll } from "../design/Roll";
import { Columns } from "../design/Columns";
import { useGuidedView } from "../control/useGuidedView";
import { dayLabel, shareOf, sharePercent } from "./azure-bill";
import {
  billable, decimals, monthName, oldNote, present, readerFor, resetLabel, units,
  type GitHubUsage as Reading, type Snapshot, type View,
} from "./github-usage";
import "../design/usage.css";

const empty: Snapshot = { held: null, gone: null, error: null, loading: false };
const idle = { get: () => empty, subscribe: () => () => {} };
const read = async () => {
  const api = window.jarvisWindow;
  if (!api) throw Error("GitHub usage is read in the Jarvis desktop app.");
  return api.workspace<unknown>("githubUsage", {});
};
const bar = (value: number) => ({ "--v": Math.max(0, Math.min(100, value)), "--c": "var(--data-1)" }) as React.CSSProperties;

function Tile({ label, value, unit, foot, plain }: { label: string; value: string; unit?: string; foot?: React.ReactNode; plain?: boolean }) {
  return <div className="jv-kpi"><div className="jv-kpi__label">{label}</div>
    <div className="jv-kpi__value"><span className="num-lg">{plain ? value : <Roll>{value}</Roll>}</span>{unit && <span className="jv-unit">{unit}</span>}</div>
    {foot && <div className="jv-kpi__foot"><span>{foot}</span></div>}</div>;
}

const goneTitle = (part: Extract<View, { kind: "gone" }>["part"]) => part.state === "not_connected" ? "GitHub usage is not connected"
  : part.state === "unavailable" ? "GitHub usage did not answer" : part.state === "missing" ? "GitHub usage is not on this server yet" : "GitHub usage is not shown";
function goneText(part: Extract<View, { kind: "gone" }>["part"]) {
  if (part.state === "missing") return "This server does not offer GitHub usage yet. Nothing is assumed in its place.";
  if (part.state === "unknown") return "GitHub usage answered in a state this version of Jarvis does not know yet, so nothing is shown.";
  if (part.state === "invalid") return "GitHub usage came back in a shape this version cannot read, so nothing is shown.";
  return part.reason || (part.state === "not_connected" ? "GitHub billing is not set up for this account." : "GitHub did not answer.");
}

function Figure({ usage, failed, now, loading }: { usage: Reading; failed: string | null; now: number; loading: boolean }) {
  const reset = resetLabel(usage.month), old = oldNote(usage, now);
  const days = usage.premium?.daily.filter(day => day.count > 0) ?? [], peak = days.reduce((top, day) => Math.max(top, day.count), 0);
  const runners = usage.actions ? [...usage.actions.byRunner].filter(row => row.minutes > 0).sort((a, b) => b.minutes - a.minutes) : [];
  return <div className={"jv-page__body jv-usage-body" + (loading ? refreshDim : "")}>
    {failed && <p className="jv-usage-note" role="alert">Could not refresh · showing what was read before. {failed}</p>}
    <section className="jv-panel" aria-label="Billable usage"><div className="jv-usage-kpis">
      <Tile plain label="Billable usage so far" value={usage.billedUsd === null ? "Not reported" : billable.format(usage.billedUsd)}
        foot={<>After discounts · excludes subscriptions · {monthName(usage.month)} · resets {reset}</>} />
    </div>
    {usage.billedUsd === null && <p className="jv-usage-note">GitHub did not report billable usage, so none is assumed.</p>}</section>
    <section className="jv-panel" aria-label="Activity"><header className="jv-panel__head"><h3>Activity this month</h3><span className="jv-sub">Units, not money{usage.plan ? " · " + usage.plan + " plan" : ""}</span></header>
      <div className="jv-usage-kpis">
        <Tile plain={!usage.actions} label="Actions minutes" value={usage.actions ? units.format(usage.actions.minutes) : "Not reported"} unit={usage.actions ? "min" : undefined} foot="Includes public repositories" />
        <Tile plain={usage.storageGb === null} label="Storage, average" value={usage.storageGb === null ? "Not reported" : decimals.format(usage.storageGb)} unit={usage.storageGb === null ? undefined : "GB"} foot="Over the month so far" />
        <Tile plain={!usage.premium} label="Copilot requests" value={usage.premium ? units.format(usage.premium.used) : "Not reported"} unit={usage.premium ? "requests" : undefined} foot="Premium requests" />
      </div>
      <p className="jv-usage-note">Activity is counted in units. Only the billable figure above is what GitHub may charge.</p></section>
    {runners.length > 0 && usage.actions && <section className="jv-panel" aria-label="Actions by runner"><header className="jv-panel__head"><h3>Actions by runner</h3><span className="jv-sub">minutes, including public repositories</span></header>
      <Columns id="usage.github.runners"><table className="jv-table"><thead><tr><th>Runner</th><th className="is-num">Minutes</th><th>Share</th></tr></thead>
        <tbody>{runners.map(row => <tr key={row.runner}><td className="is-main">{row.runner}</td><td className="is-num">{units.format(row.minutes)}</td>
          <td className="is-dim"><span className="jv-cellbar" style={bar(shareOf(row.minutes, usage.actions!.minutes) ?? 0)} /> {sharePercent(row.minutes, usage.actions!.minutes)}</td></tr>)}</tbody></table></Columns></section>}
    {days.length > 0 && <section className="jv-panel" aria-label="Copilot requests per day"><header className="jv-panel__head"><h3>Copilot requests per day</h3><span className="jv-sub">UTC days</span></header>
      <div className="jv-panel__body jv-panel__body--flush jv-scroll jv-usage-days"><Columns id="usage.github.days"><table className="jv-table"><thead><tr><th>Day</th><th className="is-num">Requests</th><th>Relative</th></tr></thead>
        <tbody>{days.map(day => <tr key={day.date}><td className="is-main">{dayLabel(day.date)}</td><td className="is-num">{units.format(day.count)}</td>
          <td className="is-dim"><span className="jv-cellbar" style={bar(peak ? 100 * day.count / peak : 0)} /></td></tr>)}</tbody></table></Columns></div></section>}
    <p className="jv-usage-note">{usage.fetchedAt && !Number.isNaN(Date.parse(usage.fetchedAt)) ? "Read " + clock(usage.fetchedAt) : "Read time unknown"}{old ? " · " + old : ""}. Subscriptions are not part of this figure.</p>
  </div>;
}

/** Usage, GitHub view: what GitHub may bill after discounts, with the month's activity in units beside it. */
export function GitHubUsage({ account, switcher, showAzure }: { account: string | null; switcher: React.ReactNode; showAzure: () => void }) {
  const reader = useMemo(() => readerFor(account, read), [account]);
  const snapshot = useSyncExternalStore(reader ? reader.subscribe : idle.subscribe, reader ? reader.get : idle.get);
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const now = Date.now(), view = present(snapshot, now);
  useEffect(() => { void reader?.refresh(false); }, [reader]);
  // The page re-reads on demand only; this timer just notices when the UTC month turns over under an open page.
  useEffect(() => {
    const timer = window.setInterval(() => { tick(); reader?.rollover(); }, 60_000);
    return () => window.clearInterval(timer);
  }, [reader]);
  useGuidedView("usage", () => { showAzure(); return null; });
  const usage = view.kind === "figure" ? view.usage : null;
  usePageTopic(usage ? ["GitHub usage", monthName(usage.month), usage.billedUsd === null ? "billable usage not reported" : "billable usage so far " + billable.format(usage.billedUsd) + " after discounts"].join(" · ") : null);
  const refresh = () => void reader?.refresh(true);
  const signedOut = !!window.jarvisWindow && !account;
  const refreshFailed = view.kind === "figure" && (!!view.failed || (!!usage && usage.stale && !!usage.refreshError));
  const freshness = usage && <Fresh state={refreshFailed || oldNote(usage, now) ? "stale" : undefined}>
    {refreshFailed ? "Couldn't refresh · showing the read before" : "GitHub · " + monthName(usage.month) + " (UTC)"}</Fresh>;
  const header = <header className={"jv-pagehead" + (snapshot.loading && usage ? refreshLine : "")}><h1>Usage</h1>{switcher}{freshness}<span className="jv-grow" />
    <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Refresh GitHub usage" data-tip="Refresh" data-tip-side="bottom" disabled={snapshot.loading || !reader} onClick={refresh}><ArrowClockwise size={16} aria-hidden="true" /></button></header>;
  let body: React.ReactNode;
  if (signedOut) body = <section className="jv-panel jv-usage-state"><Failed what="GitHub usage" error="Sign in to load your workspace." retry={refresh} /></section>;
  else if (view.kind === "figure") body = <Figure usage={view.usage} failed={view.failed} now={now} loading={snapshot.loading} />;
  else if (view.kind === "gone") body = <div className="jv-page__body jv-usage-body"><section className="jv-panel jv-usage-state"><Empty icon={<GithubLogo size={24} aria-hidden="true" />} title={goneTitle(view.part)}
    action={view.part.state !== "not_connected" && view.part.state !== "missing" ? <button type="button" className="jv-btn jv-btn--sm" onClick={refresh}>Try again</button> : undefined}>{goneText(view.part)}</Empty></section></div>;
  else if (view.kind === "error") body = <section className="jv-panel jv-usage-state"><Failed what="GitHub usage" error={view.message} retry={refresh} /></section>;
  else body = <div className="jv-page__body jv-usage-body"><section className="jv-panel"><Loading shape="tiles" rows={3} /></section><section className="jv-panel"><Loading shape="table" rows={4} /></section></div>;
  return <div className="jv jv-page jv-usage-page">{header}{body}</div>;
}
