import { usePageState, usePageTopic } from "../design/PageMemory";
import { LayoutTools, PanelGrid, PanelSlot, usePageLayout } from "../design/PanelLayout";
import { Roll } from "../design/Roll";
import { Columns } from "../design/Columns";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowClockwise, ArrowUpRight, ChartBar } from "@phosphor-icons/react";
import { resolveTask } from "./resolve-task";
import type { FactoryLocation } from "./factory-navigation";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { Empty, Failed, Fresh, Loading, clock } from "../design/Widget";
import { refreshDim, refreshLine } from "../design/Loading";
import { CostChart, FlowChart, groupColour, type Bucket, type CostType } from "../usage/UsageCharts";
import { chartTypes } from "../design/charts";
import { Menu, MenuRow } from "../design/Menu";
import { compactCount, costLead, costState, hasRankedTokens, isPriced, periods, rankByTokens, rankedTokens, shareText, summarize, validCosts, withheldNote, type Currency, type Entry, type Group, type Period, type Report, type Tool } from "./usage-report";
import { useGuidedView } from "../control/useGuidedView";
import { resolveUsageGuide } from "../control/guided-data-views.mjs";
import { AzureUsage } from "../usage/AzureUsage";
import { GitHubUsage } from "../usage/GitHubUsage";
import { LiveUsagePanel } from "../usage/LiveUsagePanel";
import { parseLiveUsage } from "../usage/live-usage";
import { setUsagePeriod, useUsagePeriod } from "../usage/usage-period";
import { azurePeriodName } from "../usage/azure-bill";
import "../design/usage.css";

const dayMs = 86_400_000;
const fixed = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const whole = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const human = (s: string) => s.replaceAll("_", " ");
const sources: Record<string, string> = { jarvis_model: "Foundry models", sandbox: "Sandboxes", voice: "Voice" };
const sourceName = (source: string) => sources[source] ?? human(source);
const groups: Record<Group, { label: string; of: (e: Entry) => string }> = {
  source: { label: "Source", of: e => sourceName(e.source) },
  model: { label: "Model", of: e => e.model ?? "No model" },
  role: { label: "Role", of: e => e.role ? human(e.role) : "No role" },
  agent: { label: "Agent", of: e => human(e.agent) },
  project: { label: "Project", of: e => e.projectName ?? "Unassigned" },
};
const shortPeriods: Record<Period, string> = { today:"Today", current_month: "This month", last_month: "Last month", "7d": "7 d", "30d": "30 d", "90d": "90 d", all: "All time" };
const isTokens = (metric: string) => metric.endsWith("_tokens");
const compact = compactCount;
const plural = (n: number | string | undefined) => String(n) === "1" ? "entry" : "entries";
const bar = (value: number, colour?: string) => ({ "--v": Math.max(0, Math.min(100, value)), ...(colour ? { "--c": colour } : {}) }) as React.CSSProperties;

function valid(r: Report) {
  return !!r && r.period in periods && typeof r.to === "string" && (r.from === null || typeof r.from === "string" && Date.parse(r.from) <= Date.parse(r.to)) && validCosts(r) && Number.isFinite(Date.parse(r.to)) && Array.isArray(r.entries) && r.entries.length <= 1000 &&
    r.entries.every(e => e && typeof e.source === "string" && typeof e.agent === "string" && typeof e.metric === "string" &&
      Number.isFinite(Date.parse(e.at)) && Number.isFinite(e.quantity) && (e.costDkk === null || Number.isFinite(e.costDkk)) && (e.costUsd == null || Number.isFinite(e.costUsd)) &&
      (e.model == null || typeof e.model === "string") && (e.role == null || typeof e.role === "string")) &&
    [r.toolCalls, r.healthToolUsage?.tools, r.codexToolCallsToday].every(group => group == null || Array.isArray(group) && group.every(t => typeof t?.tool === "string" && /^\d+$/.test(t.count)));
}
function demo(period: Period): Report {
  const today = new Date(), year = today.getUTCFullYear(), month = today.getUTCMonth();
  const now = period === "last_month" ? Date.UTC(year, month, 1) - 1 : +today;
  const from = period === "last_month" ? Date.UTC(year, month - 1, 1) : period === "current_month" ? Date.UTC(year, month, 1)
    : period === "today" ? Date.UTC(year,month,today.getUTCDate()) : now - (period === "all" ? 120 : parseInt(period)) * dayMs;
  const days = Math.max(1, Math.ceil((now - from) / dayMs));
  const entries: Entry[] = Array.from({ length: Math.min(96, days * 2) }, (_, i) => {
    const sandbox = i % 4 === 0, voice = !sandbox && i % 3 === 0, small = !sandbox && !voice && i % 5 === 1;
    const costDkk = (i % 13 + 1) * 0.07;
    return {
      at: new Date(now - i * (now - from) / Math.min(96, days * 2)).toISOString(),
      agent: sandbox ? "codex" : "jarvis", source: sandbox ? "sandbox" : voice ? "voice" : "jarvis_model",
      model: sandbox ? null : voice ? "sample-realtime" : small ? "sample-mini" : "sample-large", role: sandbox ? null : voice ? "voice" : small ? "tools" : "chat",
      projectName: sandbox ? "Release review" : null, taskId: sandbox ? "31" : null, taskTitle: sandbox ? "Restore keyboard focus" : null,
      metric: sandbox || voice ? "minutes" : i % 2 ? "input_tokens" : "output_tokens", quantity: sandbox || voice ? 2 + i % 3 : 1150 + i * 26,
      costDkk, costUsd: costDkk / 7, estimated: i % 3 === 0,
    };
  });
  return { period, from: new Date(from).toISOString(), to: new Date(now).toISOString(), entries, totalEntries: String(entries.length), truncated: false, toolCalls: [{ tool: "research", count: "18" }, { tool: "image_generation", count: "6" }],
    pricing: { basis: "estimate", historicalEstimates: "may_include_full_rate_cached_input", unverifiedCosts: "excluded" } };
}

/** Sums the entries under each name. By cost the largest amount leads; otherwise groups with reported tokens lead, largest first, and a group without tokens comes last. */
function tally(entries: Entry[], of: (e: Entry) => string, measure: (e: Entry) => number, byCost: boolean) {
  const sum = new Map<string, { name: string; value: number; entries: number; tokens: number; hasTokens: boolean }>();
  for (const e of entries) {
    const name = of(e), row = sum.get(name) ?? { name, value: 0, entries: 0, tokens: 0, hasTokens: false };
    row.value += measure(e); row.entries++; row.tokens += rankedTokens(e); row.hasTokens ||= hasRankedTokens(e);
    sum.set(name, row);
  }
  const rows = [...sum.values()];
  return byCost ? rows.sort((a, b) => b.value - a.value || b.entries - a.entries || a.name.localeCompare(b.name)) : rankByTokens(rows);
}

function ToolRows({ title, tools }: { title: string; tools: Tool[] | undefined | null }) {
  if (!tools) return null;
  return <>
    <tr className="jv-table__group"><td colSpan={2}>{title}</td></tr>
    {tools.length ? tools.map(t => <tr key={t.tool}><td className="is-main">{human(t.tool)}</td><td className="is-num">{BigInt(t.count).toLocaleString()}</td></tr>)
      : <tr><td className="is-dim" colSpan={2}>No calls recorded.</td></tr>}
  </>;
}

/** Usage: what Jarvis recorded of its own running cost, by interval, source, model, meter, agent and task. */
const costTypes: CostType[] = ["stacked", "grouped", "line", "area"], costTypeKey = "jarvis.windows.usage.chart";
type Extra = "today" | "all";

/** Usage opens on the Azure bill of rg-jarvis. GitHub's billable usage and Jarvis's own estimates are the other views. */
export function DesktopUsage({ account, openTask, initialPeriod, initialView }: { initialPeriod?: Period; initialView?: "azure" | "github"; account: string | null; openTask: (location: FactoryLocation) => void }) {
  const [view, setView] = usePageState<"azure" | "github" | "estimates">("view", initialPeriod === "today" || initialPeriod === "all" ? "estimates" : initialView ?? "azure", !!initialPeriod || !!initialView);
  // The app reports the open view to the server, so a request to show the other one is answered from what is really on screen.
  useEffect(() => {
    window.dispatchEvent(new CustomEvent("jarvis-usage-visible", { detail: view }));
    return () => { window.dispatchEvent(new CustomEvent("jarvis-usage-visible", { detail: null })); };
  }, [view]);
  const switcher = <div className="jv-seg" role="group" aria-label="Usage view" data-control="choice">
    <button type="button" aria-pressed={view === "azure"} onClick={() => setView("azure")}>Azure bill</button>
    <button type="button" aria-pressed={view === "github"} onClick={() => setView("github")}>GitHub</button>
    <button type="button" aria-pressed={view === "estimates"} onClick={() => setView("estimates")}>Jarvis estimates</button></div>;
  return view === "azure" ? <AzureUsage account={account} switcher={switcher} />
    : view === "github" ? <GitHubUsage account={account} switcher={switcher} showAzure={() => setView("azure")} />
    : <UsageEstimates account={account} openTask={openTask} switcher={switcher} showAzure={() => setView("azure")} initialExtra={initialPeriod === "today" || initialPeriod === "all" ? initialPeriod : undefined} />;
}

function UsageEstimates({ account, openTask, initialExtra, switcher, showAzure }: { initialExtra?: Extra; account: string | null; openTask: (location: FactoryLocation) => void; switcher: React.ReactNode; showAzure: () => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  async function inspect(entry: Entry, button: HTMLButtonElement) {
    const taskId = entry.taskId;
    if (!taskId || busy) return;
    setBusy(true); setError("");
    try {
      const projectId = await resolveTask(taskId);
      if (!button.getClientRects().length) return;
      if (entry.projectId && projectId !== entry.projectId) throw Error("This task belongs to a different project.");
      openTask({ projectId, taskId, commandId: crypto.randomUUID() });
    } catch (e) { if (button.isConnected) setError(e instanceof Error ? e.message : "Could not open this task."); }
    finally { setBusy(false); }
  }
  // The five periods are shared with Home and the Azure view; Today and All time exist only for Jarvis's own count.
  const shared = useUsagePeriod(), [extra, setExtra] = usePageState<Extra | null>("extra", initialExtra ?? null, !!initialExtra), [selected, setSelected] = usePageState<number | null>("interval", null, !!initialExtra);
  const period: Period = extra ?? shared;
  const setPeriod = (next: Period) => { if (next === "today" || next === "all") setExtra(next); else { setExtra(null); setUsagePeriod(next); } };
  const [group, setGroup] = usePageState<Group>("group", "source");
  // How the cost chart is drawn; remembered on this PC.
  const [costType, setCostType] = useState<CostType>(() => { try { const saved = localStorage.getItem(costTypeKey) as CostType; return costTypes.includes(saved) ? saved : "stacked"; } catch { return "stacked"; } });
  const [typeMenu, setTypeMenu] = useState<HTMLElement | null>(null), closeTypeMenu = useCallback(() => setTypeMenu(null), []);
  const [wanted, setCurrency] = usePageState<Currency>("currency", "dkk"), [limit, setLimit] = usePageState("limit", 120), [readAt, setReadAt] = useState<Date>();
  const sample = useCallback(() => demo(period), [period]);
  const check = useCallback((r: Report) => valid(r) && r.period === period, [period]);
  const read = useWorkspaceRead(account, "usage", { period }, sample, check);
  const report = read.data;
  // Live voice is read apart from the entries, the totals and the chart: it never feeds them.
  const live = useMemo(() => parseLiveUsage(report?.liveUsage, report?.liveUsageUnavailable), [report]);
  useEffect(() => { if (report) setReadAt(new Date()); }, [report]);

  const costs = report ? costState(report, period) : null;
  const hasUsd = !!costs && costs.usesCost && costs.usdComplete;
  const wantedCurrency: Currency = hasUsd ? wanted : "dkk";
  const { rows, usesCost, withheld, caveat, partial, currency, measure, total, aggregate, estimated, bars, folded, key } = summarize(report, period, selected, wantedCurrency);
  const unit = usesCost ? currency.toUpperCase() : "entries";
  const format = (n: number) => usesCost ? fixed.format(n) : whole.format(n);
  const dateLabel = (at: number) => (at === bars[0]?.[0] && folded ? "Through " : "") + new Date(at).toLocaleDateString(undefined, { timeZone: "UTC", day: period === "all" ? undefined : "numeric", month: "short", year: period === "all" ? "numeric" : undefined });
  const interval = period === "all" ? "month" : period === "90d" ? "week" : "day";

  // Colours follow a group's rank over the whole period, so they hold still while one interval is selected.
  const entries = report?.entries;
  const chart = (() => {
    const ranked = tally(entries ?? [], groups[group].of, measure, usesCost);
    const rank = new Map(ranked.map((row, i) => [row.name, i]));
    const named = ranked.slice(0, 4).map((row, i) => ({ name: row.name, colour: groupColour(i) }));
    const other = ranked.length > 4, parts = new Map<number, number[]>();
    for (const e of entries ?? []) {
      const at = key(Date.parse(e.at)), list = parts.get(at) ?? Array(6).fill(0) as number[];
      list[Math.min(4, rank.get(groups[group].of(e)) ?? 4)] += measure(e);
      parts.set(at, list);
    }
    // The totals count every recorded cost; the detail rows can be cut short. What they do not explain is its own part.
    let unexplained = false;
    const buckets = bars.map(([at, value]) => {
      const list = parts.get(at) ?? Array(6).fill(0) as number[];
      const known = list.reduce((sum, v) => sum + v, 0);
      if (value - known > .005) { list[5] = value - known; unexplained = true; }
      return { at, list, total: Math.max(value, known) };
    });
    const series = [...named, ...(other ? [{ name: "Other", colour: "var(--data-6)" }] : []), ...(unexplained ? [{ name: "Not in the detail rows", colour: "var(--data-4)" }] : [])];
    const pick = [...named.map((_, i) => i), ...(other ? [4] : []), ...(unexplained ? [5] : [])];
    return { rank, series, buckets: buckets.map(({ at, list, total }): Bucket => ({ at, total, parts: pick.map(i => list[i]), label: dateLabel(at), tick: new Date(at).toLocaleDateString(undefined, { timeZone: "UTC", day: period === "all" ? undefined : "numeric", month: "short" }) })) };
  })();

  // The flow starts at the source, so its bands take the same source colours as the chart.
  const sourceRank = new Map(tally(entries ?? [], groups.source.of, measure, usesCost).map((row, i) => [row.name, i]));
  const detail = rows.reduce((sum, e) => sum + measure(e), 0);
  // Without a vouched price a share is a share of reported input and output tokens; a row with none has no share.
  const tokenTotal = rows.reduce((sum, e) => sum + rankedTokens(e), 0);
  const breakdown = tally(rows, groups[group].of, measure, usesCost);
  const bySource = tally(rows, groups.source.of, measure, usesCost);
  const fractionOf = (row: { value: number; tokens: number; hasTokens: boolean }) => usesCost ? (detail > 0 ? row.value / detail : 0) : row.hasTokens && tokenTotal > 0 ? row.tokens / tokenTotal : null;
  const tokens = (list: Entry[], metric?: string) => list.reduce((sum, e) => sum + (metric ? (e.metric === metric ? e.quantity : 0) : rankedTokens(e)), 0);
  const anyTokens = rows.some(hasRankedTokens);
  const periodTotal = bars.reduce((sum, [, v]) => sum + v, 0);
  const peak = bars.reduce<[number, number] | null>((best, b) => !best || b[1] > best[1] ? b : best, null);
  const estimatedCost = rows.reduce((sum, e) => sum + (isPriced(e) && (e.estimated || e.costStatus === "estimated") ? measure(e) : 0), 0);
  const unpriced = rows.filter(e => !isPriced(e)).length;

  const models = (() => {
    const sum = new Map<string, { name: string; roles: Set<string>; input: number; output: number; other: Map<string, number>; entries: number; value: number; hasTokens: boolean }>();
    for (const e of rows) {
      if (!e.model) continue;
      const row = sum.get(e.model) ?? { name: e.model, roles: new Set<string>(), input: 0, output: 0, other: new Map<string, number>(), entries: 0, value: 0, hasTokens: false };
      if (e.role) row.roles.add(human(e.role));
      if (e.metric === "input_tokens") row.input += e.quantity; else if (e.metric === "output_tokens") row.output += e.quantity; else row.other.set(e.metric, (row.other.get(e.metric) ?? 0) + e.quantity);
      row.entries++; row.value += measure(e); row.hasTokens ||= hasRankedTokens(e);
      sum.set(e.model, row);
    }
    const list = [...sum.values()].map(m => ({ ...m, tokens: m.input + m.output }));
    return usesCost ? list.sort((a, b) => b.value - a.value || a.name.localeCompare(b.name)) : rankByTokens(list);
  })();
  const meters = (() => {
    const sum = new Map<string, { id: string; metric: string; source: string; quantity: number; value: number; priced: boolean }>();
    for (const e of rows) {
      const id = e.source + "\n" + e.metric, row = sum.get(id) ?? { id, metric: e.metric, source: e.source, quantity: 0, value: 0, priced: false };
      row.quantity += e.quantity; row.value += measure(e); row.priced ||= isPriced(e);
      sum.set(id, row);
    }
    return [...sum.values()].sort((a, b) => b.value - a.value || b.quantity - a.quantity);
  })();
  // The flow lays itself out again only when the rows or the measure change, not on every render.
  const paths = useMemo(() => rows.map(e => ({ keys: [sourceName(e.source), e.model ?? "No model", human(e.metric)], value: measure(e) })), [entries, selected, currency, period]);

  const title = usesCost ? "Cost per " + interval : "Entries per " + interval;
  const scope = selected === null ? shortPeriods[period] : dateLabel(selected);
  const count = selected === null && aggregate ? report?.totalEntries : rows.length;
  const figure = !report ? "" : usesCost ? costLead({ partial, estimated }) + format(total) + " " + unit
    : [format(total) + " entries", withheld ? "costs not shown: unverified" : "", tokenTotal > 0 ? compact(tokenTotal) + " tokens reported" : ""].filter(Boolean).join(" · ");
  usePageTopic([periods[period], selected !== null && dateLabel(selected), "By " + groups[group].label.toLowerCase(), figure].filter(Boolean).join(" · "));
  const layout = usePageLayout("Usage");
  const breakdownPanel = useRef<HTMLElement>(null);
  useGuidedView("usage", request => resolveUsageGuide(request, {
    signedOut: !!window.jarvisWindow && !account,
    editingLayout: layout.editing,
    breakdownHidden: layout.scope.hidden.includes("Breakdown"),
    period,
    selected,
    loading: read.loading,
    error: !!read.error && !report,
    hasReport: !!report,
    reportPeriod: report?.period ?? null,
    usesCost,
    breakdownCount: breakdown.length,
    breakdownElement: breakdownPanel.current,
  }, {
    setPeriod,
    clearSelected: () => setSelected(null),
  }));
  return <div className="jv jv-page jv-usage-page" onKeyDown={layout.onKeyDown}>
    <header className={"jv-pagehead" + (read.loading && report ? refreshLine : "")}><h1>Usage</h1>{switcher}
      {report && <Fresh state={read.error ? "failed" : "partial"}>
        {read.error ? "Couldn't refresh · showing the read from " + (readAt ? clock(readAt) : "earlier") : (usesCost ? "Jarvis's own estimates, not Azure billing" : "Jarvis's own count, not Azure billing") + (readAt ? " · read " + clock(readAt) : "")}</Fresh>}
      <span className="jv-grow" />
      {!layout.editing && <>{usesCost && hasUsd && <div className="jv-seg" role="group" aria-label="Currency" data-control="choice">{(["dkk", "usd"] as const).map(c => <button type="button" key={c} aria-pressed={currency === c}
        onClick={() => setCurrency(c)}>{c.toUpperCase()}</button>)}</div>}
      <div className="jv-seg" role="group" aria-label="Period" data-control="choice">{(Object.keys(periods) as Period[]).map(p => <button type="button" key={p} aria-pressed={p === period} aria-label={periods[p]}
        onClick={() => { setPeriod(p); setSelected(null); setLimit(120); }}>{shortPeriods[p]}</button>)}</div>
      <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Refresh usage" data-tip="Refresh" data-tip-side="bottom" onClick={read.refresh}><ArrowClockwise size={16} aria-hidden="true" /></button></>}
      {report && <LayoutTools layout={layout} />}
    </header>
    {!report ? read.error ? <section className="jv-panel jv-usage-state"><Failed what="usage" error={read.error} retry={read.refresh} /></section>
      // The page in outline: the figures, the chart and the entries.
      : <div className="jv-page__body jv-usage-body"><section className="jv-panel"><Loading shape="tiles" rows={4} /></section>
        <section className="jv-panel jv-usage-state"><Loading shape="chart" /></section><section className="jv-panel"><Loading shape="table" rows={6} /></section></div>
    : <div className={"jv-page__body jv-usage-body" + (read.loading ? refreshDim : "")}>
      {read.error && <p className="jv-usage-note" role="alert">{read.error}</p>}
      <p className="jv-usage-note">{withheld ? withheldNote[caveat] + " Never added to the Azure figures."
        : usesCost ? "Jarvis's own count from its usage log, not the Azure bill. Costs are estimated at list prices" + (partial ? ". Rows without a verified price are not counted, so these totals are partial" : " and older periods can be incomplete") + ". Never added to the Azure figures."
        : "Jarvis's own count from its usage log, not the Azure bill. No costs are recorded for this period; entries, tokens and minutes are as reported. Never added to the Azure figures."}{extra ? " " + shortPeriods[extra] + " exists only here; Azure shows " + azurePeriodName[shared].toLowerCase() + "." : ""}</p>
      {report.truncated && <p className="jv-usage-note">Showing {report.entries.length} of {report.totalEntries} entries. {aggregate ? "The totals and the chart include all recorded costs. Breakdowns and details cover only the returned entries." : "Totals, shares and rankings cover only the returned entries."}</p>}
      <PanelGrid className="jv-usage-grid" layout={layout}>
        <PanelSlot title="Summary" w={12}><section className="jv-panel" aria-label="Summary"><div className="jv-usage-kpis">
        <div className="jv-kpi"><div className="jv-kpi__label">{usesCost ? (partial ? "Jarvis's count, partial" : "Jarvis's count") : "Activity entries"}</div>
          <div className="jv-kpi__value"><span className="num-lg"><Roll>{format(total)}</Roll></span>{usesCost && <span className="jv-unit">{unit}</span>}</div>
          <div className="jv-kpi__foot"><span>{scope} · UTC · {count} {selected !== null && report.truncated ? "visible " + plural(count) : plural(count)}</span></div></div>
        <div className="jv-kpi"><div className="jv-kpi__label">Average per {interval}</div>
          <div className="jv-kpi__value"><span className="num-lg"><Roll>{format(bars.length ? periodTotal / bars.length : 0)}</Roll></span>{usesCost && <span className="jv-unit">{unit}</span>}</div>
          <div className="jv-kpi__foot"><span>{peak && peak[1] > 0 ? "highest " + format(peak[1]) + " on " + dateLabel(peak[0]) : shortPeriods[period]}</span></div></div>
        {bySource.slice(0, 3).map(source => { const fraction = fractionOf(source); return <div className="jv-kpi" key={source.name}><div className="jv-kpi__label">{source.name}</div>
          <div className="jv-kpi__value">{usesCost ? <><span className="num-lg"><Roll>{format(source.value)}</Roll></span><span className="jv-unit">{unit}</span></>
            : source.hasTokens ? <><span className="num-lg"><Roll>{compact(source.tokens)}</Roll></span><span className="jv-unit">tokens</span></> : <span className="num-lg">–</span>}</div>
          <div className="jv-kpi__foot"><span>{usesCost ? shareText(fraction ?? 0) : fraction === null ? "No tokens reported" : shareText(fraction) + " of tokens reported"} · {whole.format(source.entries)} {plural(source.entries)}</span></div></div>; })}
        <div className="jv-kpi"><div className="jv-kpi__label">Tokens</div>
          <div className="jv-kpi__value">{anyTokens ? <span className="num-lg"><Roll>{compact(tokens(rows))}</Roll></span> : <span className="num-lg">–</span>}</div>
          <div className="jv-kpi__foot"><span>{anyTokens ? compact(tokens(rows, "input_tokens")) + " in · " + compact(tokens(rows, "output_tokens")) + " out" : "No tokens reported"}</span></div></div>
        {usesCost && <div className="jv-kpi"><div className="jv-kpi__label">Estimated</div>
          <div className="jv-kpi__value"><span className="num-lg"><Roll>{format(estimatedCost)}</Roll></span><span className="jv-unit">{unit}</span></div>
          <div className="jv-kpi__foot"><span>{shareText(detail > 0 ? estimatedCost / detail : 0)} of {unpriced ? "priced rows · " + whole.format(unpriced) + " unpriced" : "detail rows"}</span></div></div>}
      </div></section></PanelSlot>
        <PanelSlot title="Live voice" w={12}><LiveUsagePanel view={live} period={periods[period]} allTime={period === "all"} currency={wantedCurrency} wholePeriod={selected !== null} showAzure={showAzure} /></PanelSlot>
        <PanelSlot title="Trend" w={8}><section className="jv-panel is-chart" aria-label={title}>
          <header className="jv-panel__head"><h3>{title}</h3><span className="jv-sub">UTC {interval}s · {unit}</span><span className="jv-grow" />
            {selected !== null && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => setSelected(null)}>Show whole period</button>}
            <div className="jv-seg" role="group" aria-label="Group by" data-control="choice">{(Object.keys(groups) as Group[]).map(g => <button type="button" key={g} aria-pressed={g === group} onClick={() => setGroup(g)}>{groups[g].label}</button>)}</div>
            <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Chart type: " + chartTypes[costType].name} title="Chart type" aria-haspopup="menu" aria-expanded={!!typeMenu}
              onClick={e => setTypeMenu(typeMenu ? null : e.currentTarget)}>{chartTypes[costType].icon}</button>
            {typeMenu && <Menu anchor={typeMenu} label="Chart type" width={190} onClose={closeTypeMenu}>
              <div className="jv-menu-head">Chart type</div>
              {costTypes.map(item => <MenuRow key={item} icon={chartTypes[item].icon} checked={item === costType}
                onSelect={() => { setCostType(item); setTypeMenu(null); try { localStorage.setItem(costTypeKey, item); } catch { /* The choice then lasts until the page closes. */ } }}>{chartTypes[item].name}</MenuRow>)}
            </Menu>}
          </header>
          <div className="jv-panel__body">
            <div className="jv-legend">{chart.series.map(s => <span key={s.name}><i className="jv-key" style={{ "--c": s.colour } as React.CSSProperties} />{s.name}</span>)}</div>
            <CostChart type={costType} buckets={chart.buckets} series={chart.series} unit={unit} format={format} selected={selected} onSelect={setSelected} label={title + ", " + periods[period]} />
          </div>
        </section></PanelSlot>
        <PanelSlot title="Breakdown" w={4}><section ref={breakdownPanel} className="jv-panel is-side" aria-label={"By " + groups[group].label.toLowerCase()}>
          <header className="jv-panel__head"><h3>By {groups[group].label.toLowerCase()}</h3><span className="jv-sub">{scope}{!usesCost && tokenTotal > 0 ? " · share of " + compact(tokenTotal) + " tokens reported" : ""}</span></header>
          <div className="jv-panel__body jv-panel__body--flush jv-scroll">{breakdown.length ? <Columns id="usage.1"><table className="jv-table">
            <thead><tr><th>{groups[group].label}</th><th className="is-num">Entries</th><th className="is-num">{usesCost ? unit : "Tokens"}</th><th>Share</th></tr></thead>
            <tbody>{breakdown.map(row => { const fraction = fractionOf(row), colour = groupColour(chart.rank.get(row.name) ?? 4); return <tr key={row.name}><td className="is-main" title={row.name}><i className="jv-key" style={{ "--c": colour } as React.CSSProperties} />{row.name}</td>
              <td className="is-num is-dim">{whole.format(row.entries)}</td>
              <td className="is-num">{usesCost ? format(row.value) : row.hasTokens ? compact(row.tokens) : <span className="jv-faint">No tokens reported</span>}</td>
              <td className="is-dim">{fraction === null ? "–" : <><span className="jv-cellbar" style={bar(fraction * 100, colour)} /> {shareText(fraction)}</>}</td></tr>; })}</tbody>
          </table></Columns> : <Empty icon={<ChartBar aria-hidden="true" />} title="No detail entries in this interval" />}</div>
        </section></PanelSlot>
        <PanelSlot title="Flow" w={7}><section className="jv-panel is-flow" aria-label={usesCost ? "Where the recorded cost went" : "Where the entries went"}>
          <header className="jv-panel__head"><h3>{usesCost ? "Where the recorded cost went" : "Where the entries went"}</h3><span className="jv-sub">source → model → meter · {format(detail)} {unit} · {scope}</span></header>
          <div className="jv-panel__body jv-scroll">{detail > 0 ? <FlowChart paths={paths} heads={["Source", "Model", "Meter"]} unit={unit} format={format} colour={name => groupColour(sourceRank.get(name) ?? 4)} label={(usesCost ? "Recorded cost" : "Entries") + " from source through model to meter"} />
            : <Empty icon={<ChartBar aria-hidden="true" />} title="Nothing to break down in this interval" />}</div>
        </section></PanelSlot>
        <PanelSlot title="Models" w={5}><section className="jv-panel is-models" aria-label="Models">
          <header className="jv-panel__head"><h3>Models</h3><span className="jv-sub">per model · {scope}</span></header>
          <div className="jv-panel__body jv-panel__body--flush jv-scroll">{models.length ? <Columns id="usage.2"><table className="jv-table">
            <thead><tr><th>Model</th><th className="is-num">In</th><th className="is-num">Out</th><th className="is-num">Other</th><th className="is-num">Entries</th><th className="is-num">{usesCost ? unit : "Tokens"}</th></tr></thead>
            <tbody>{models.map(m => <tr key={m.name}><td className="is-main"><span className="jv-usage-two"><b>{m.name}</b>{m.roles.size > 0 && <small className="jv-sub">{[...m.roles].join(", ")}</small>}</span></td>
              <td className="is-num">{m.input ? compact(m.input) : "–"}</td><td className="is-num">{m.output ? compact(m.output) : "–"}</td>
              <td className="is-num is-dim">{m.other.size ? [...m.other].map(([metric, quantity]) => compact(quantity) + " " + human(metric)).join(", ") : "–"}</td>
              <td className="is-num is-dim">{whole.format(m.entries)}</td><td className="is-num">{usesCost ? format(m.value) : m.hasTokens ? compact(m.tokens) : <span className="jv-faint">No tokens reported</span>}</td></tr>)}</tbody>
          </table></Columns> : <Empty icon={<ChartBar aria-hidden="true" />} title="No model usage in this interval" />}</div>
          <footer className="jv-panel__foot">In and Out are tokens. Counted from Jarvis's own log.</footer>
        </section></PanelSlot>
        <PanelSlot title="Meters" w={7}><section className="jv-panel is-meters" aria-label="Meters">
          <header className="jv-panel__head"><h3>Meters</h3><span className="jv-sub">{meters.length} · {scope}</span></header>
          <div className="jv-panel__body jv-panel__body--flush jv-scroll">{meters.length ? <Columns id="usage.3"><table className="jv-table">
            <thead><tr><th>Meter</th><th>Source</th><th className="is-num">Quantity</th>{usesCost && <th className="is-num">Average price</th>}<th className="is-num">{unit}</th></tr></thead>
            <tbody>{meters.map(m => <tr key={m.id}><td className="is-main">{human(m.metric)}</td><td className="is-dim">{sourceName(m.source)}</td><td className="is-num">{compact(m.quantity)}</td>
              {usesCost && <td className="is-num is-dim">{m.priced && m.quantity > 0 ? isTokens(m.metric) ? fixed.format(m.value / m.quantity * 1e6) + " / M" : number.format(m.value / m.quantity) + " / " + human(m.metric).replace(/s$/, "") : "–"}</td>}
              <td className="is-num">{m.priced || !usesCost ? format(m.value) : "–"}</td></tr>)}</tbody>
          </table></Columns> : <Empty icon={<ChartBar aria-hidden="true" />} title="No meters in this interval" />}</div>
        </section></PanelSlot>
        <PanelSlot title="Tool calls" w={5}><section className="jv-panel is-tools" aria-label="Tool calls">
          <header className="jv-panel__head"><h3>Tool calls</h3><span className="jv-sub">counts, no price</span></header>
          <div className="jv-panel__body jv-panel__body--flush jv-scroll">{report.toolCalls || report.healthToolUsage || report.codexToolCallsToday ? <Columns id="usage.4"><table className="jv-table">
            <thead><tr><th>Tool</th><th className="is-num">Calls</th></tr></thead>
            <tbody>{ToolRows({ title: "Metered tools · " + shortPeriods[period], tools: report.toolCalls })}
              {ToolRows({ title: "Health tools · " + (report.healthToolUsage?.date ?? ""), tools: report.healthToolUsage?.tools })}
              {ToolRows({ title: "Codex tools · today", tools: report.codexToolCallsToday })}</tbody>
          </table></Columns> : <Empty icon={<ChartBar aria-hidden="true" />} title="No tool counts in this report" />}</div>
        </section></PanelSlot>
        <PanelSlot title="Activity" w={12}><section className="jv-panel is-activity" aria-label="Activity">
          <header className="jv-panel__head"><h3>Activity</h3><span className="jv-count">{rows.length}</span><span className="jv-sub">{scope} · tasks, agents and entries</span></header>
          {error && <p className="jv-usage-note" role="alert">{error}</p>}
          <div className="jv-panel__body jv-panel__body--flush jv-scroll">{rows.length ? <Columns id="usage.5"><table className="jv-table">
            <thead><tr><th>Item</th><th>When</th><th>Agent</th><th>Project</th><th>Model</th><th className="is-num">Quantity</th>{usesCost && <th className="is-num">{unit}</th>}</tr></thead>
            <tbody>{rows.slice(0, limit).map((e, i) => <tr key={period + ":" + selected + ":" + i + ":" + e.taskId}>
              <td className="is-main">{e.taskId ? <button type="button" className="jv-link jv-usage-task" disabled={busy} aria-label={"Open Factory task " + (e.taskTitle ?? e.taskId)} onClick={event => void inspect(e, event.currentTarget)}>{e.taskTitle ?? "Open Factory task"}<ArrowUpRight size={13} aria-hidden="true" /></button> : e.taskTitle ?? sourceName(e.source)}</td>
              <td className="is-dim">{new Date(e.at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</td>
              <td>{human(e.agent)}</td><td className="is-dim">{e.projectName ?? "–"}</td><td className="is-dim">{e.model ?? "–"}</td>
              <td className="is-num">{compact(e.quantity)} <span className="jv-faint">{human(e.metric)}</span></td>
              {usesCost && <td className="is-num">{e.costDkk === null ? <span className="jv-faint">No price</span> : <>{fixed.format((currency === "usd" ? e.costUsd : e.costDkk) ?? 0)}{(e.estimated || e.costStatus === "estimated") && <span className="jv-faint"> est.</span>}</>}</td>}</tr>)}</tbody>
          </table></Columns> : <Empty icon={<ChartBar aria-hidden="true" />} title="No detail entries in this interval" />}</div>
          {rows.length > limit && <footer className="jv-panel__foot"><span>Showing {limit} of {rows.length}</span><span className="jv-grow" /><button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => setLimit(rows.length)}>Show all</button></footer>}
        </section></PanelSlot>
      </PanelGrid>
    </div>}
  </div>;
}
