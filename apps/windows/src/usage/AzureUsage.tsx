import { useCallback, useRef, useState } from "react";
import { ArrowClockwise, ChartBar } from "@phosphor-icons/react";
import { usePageState, usePageTopic } from "../design/PageMemory";
import { LayoutTools, PanelGrid, PanelSlot, usePageLayout } from "../design/PanelLayout";
import { Roll } from "../design/Roll";
import { Columns } from "../design/Columns";
import { Empty, Failed, Loading, clock } from "../design/Widget";
import { refreshDim, refreshLine } from "../design/Loading";
import { Menu, MenuRow } from "../design/Menu";
import { chartTypes } from "../design/charts";
import { CostChart, type Bucket, type CostType } from "./UsageCharts";
import { useGuidedView } from "../control/useGuidedView";
import { resolveUsageGuide } from "../control/guided-data-views.mjs";
import {
  azureGroupName, azureGroups, azurePeriodName, azurePeriodShort, azurePeriods, billNotes, categorySlot, comparison, dayLabel, dayNote, dayState, dayStats, dayTick, forecastNote,
  hasCost, hasGroupComparison, money, rangeLabel, seriesSlot, shareOf, sharePercent, type Azure, type AzureGroup, type AzurePeriod, type Bill, type Breakdown, type Gone,
} from "./azure-bill";
import { setUsagePeriod, useUsagePeriod } from "./usage-period";
import { useAzureBill } from "./useAzureBill";
import { postingFlags, staleParts } from "./azure-status";
import { StatusChip, useStaleNotice } from "./AzureStatus";
import { GoneState } from "./GoneState";
import { AzureOverview } from "./AzureOverview";
import "../design/usage.css";

const costTypes: CostType[] = ["stacked", "grouped", "line", "area"], costTypeKey = "jarvis.windows.usage.chart";
const slotColour = (slot: number) => "var(--data-" + slot + ")";
const key = (colour: string) => ({ "--c": colour }) as React.CSSProperties;
const bar = (value: number, colour: string) => ({ "--v": Math.max(0, Math.min(100, value)), "--c": colour }) as React.CSSProperties;
const share = sharePercent, fill = (part: number, total: number) => shareOf(part, total) ?? 0;
const whole = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const at = (date: string) => Date.parse(date + "T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** "+12 %" or "−5 %" of the previous period; nothing when the previous period had no cost to compare with. */
const change = (value: number | null) => value === null ? "" : (value > 0 ? "+" : value < 0 ? "−" : "") + Math.round(Math.abs(value) * 100) + " %";


function Tile({ label, value, unit, foot, plain }: { label: string; value: string; unit?: string; foot?: React.ReactNode; plain?: boolean }) {
  return <div className="jv-kpi"><div className="jv-kpi__label">{label}</div>
    <div className="jv-kpi__value"><span className="num-lg">{plain ? value : <Roll>{value}</Roll>}</span>{unit && <span className="jv-unit">{unit}</span>}</div>
    {foot && <div className="jv-kpi__foot"><span>{foot}</span></div>}</div>;
}

function Categories({ bill, breakdown }: { bill: Bill; breakdown: Breakdown }) {
  if (breakdown.state !== "ok") {
    if (breakdown.state === "missing") return <Empty icon={<ChartBar aria-hidden="true" />} title="No breakdown from this server">The server does not report infrastructure, models, Voice and Factory yet.</Empty>;
    if ("checkedAt" in breakdown) return <GoneState what="The breakdown" gone={breakdown} />;
    return <Empty icon={<ChartBar aria-hidden="true" />} title="Breakdown not shown">{breakdown.reason}</Empty>;
  }
  const unit = bill.currency ?? "";
  const note = breakdown.stale ? "Last successful read" + (breakdown.fetchedAt ? " " + clock(breakdown.fetchedAt) : "") + (breakdown.refreshError ? " · " + breakdown.refreshError : "")
    : breakdown.fetchedAt ? "Read " + clock(breakdown.fetchedAt) : "";
  return <>{note && <p className="jv-usage-cats-note"><span className={"jv-fresh" + (breakdown.stale ? " is-stale" : "")}>{note}</span></p>}<Columns id="usage.a2"><table className="jv-table">
    <thead><tr><th>Category</th><th className="is-num">{unit}</th><th>Share</th></tr></thead>
    <tbody>{breakdown.categories.map(c => <tr key={c.key}><td className="is-main"><i className="jv-key" style={key(slotColour(categorySlot[c.key]))} />{c.name}</td>
      <td className="is-num">{money.format(c.cost)}</td>
      <td className="is-dim"><span className="jv-cellbar" style={bar(fill(c.cost, bill.total), slotColour(categorySlot[c.key]))} /> {share(c.cost, bill.total)}</td></tr>)}
      {!breakdown.reconciles && <tr><td className="is-main">Not in any category</td><td className="is-num">{money.format(breakdown.gap)}</td><td className="is-dim">{share(breakdown.gap, bill.total)}</td></tr>}</tbody>
    <tfoot><tr><td className="is-main">Total</td><td className="is-num">{money.format(bill.total)}</td><td /></tr></tfoot>
  </table></Columns></>;
}

/** Usage, Azure view: the ActualCost of rg-jarvis for the period every usage surface shares. */
export function AzureUsage({ account, switcher }: { account: string | null; switcher: React.ReactNode }) {
  const period = useUsagePeriod();
  const [group, setGroup] = usePageState<AzureGroup>("azureGroup", "service"), [day, setDay] = usePageState<string | null>("azureDay", null);
  const [costType, setCostType] = useState<CostType>(() => { try { const saved = localStorage.getItem(costTypeKey) as CostType; return costTypes.includes(saved) ? saved : "stacked"; } catch { return "stacked"; } });
  const [typeMenu, setTypeMenu] = useState<HTMLElement | null>(null), closeTypeMenu = useCallback(() => setTypeMenu(null), []);
  const read = useAzureBill(account, period, group);
  const azure: Azure | undefined = read.azure && read.azure.period === period && read.azure.group === group ? read.azure : undefined;
  const bill = azure && azure.bill.state === "ok" ? azure.bill as Bill : undefined;
  const gone = azure && !bill ? azure.bill as Gone : undefined;
  const picked = bill?.daily.find(d => d.date === day);
  const layout = usePageLayout("Usage", "azure");
  const breakdownPanel = useRef<HTMLElement>(null);
  const names = bill ? bill.series.map((name, i) => ({ name, colour: slotColour(seriesSlot(i, name)) })) : [];
  const keyOf = (name: string) => { const i = bill?.series.indexOf(name) ?? -1; return slotColour(i < 0 ? 6 : seriesSlot(i, name)); };
  const posted = bill ? bill.daily.filter(d => dayState(bill, d) !== "pending") : [];
  const pending = bill ? bill.daily.filter(d => dayState(bill, d) === "pending") : [];
  const stats = bill ? dayStats(bill) : undefined, compare = bill ? comparison(bill) : null, grouped = !!bill && hasGroupComparison(bill);
  const buckets: Bucket[] = bill ? posted.map(d => ({ at: at(d.date), total: d.total, parts: d.costs, tick: dayTick(d.date),
    label: dayLabel(d.date) + (dayNote(dayState(bill, d)) ? " · " + dayNote(dayState(bill, d)) : "") })) : [];
  const unit = bill?.currency ?? "";
  const scope = picked ? dayLabel(picked.date) : azurePeriodName[period];

  usePageTopic(azure ? [bill ? "Azure cost, rg-jarvis ActualCost" : "Azure", bill && azurePeriodName[period], bill && rangeLabel(bill.from, bill.to), bill && (hasCost(bill) ? money.format(bill.total) + " " + unit : "no cost recorded"), picked && dayLabel(picked.date),
    azure.subscription.state === "ok" && "whole subscription (separate) " + (azure.subscription.currency === null ? "no cost recorded" : money.format(azure.subscription.total) + " " + azure.subscription.currency),
    azure.budget.state === "ok" && "monthly budget " + azure.budget.month + ": " + money.format(azure.budget.spent) + " of " + money.format(azure.budget.amount) + " " + azure.budget.currency + " billed (" + forecastNote(azure.budget.forecast, azure.budget.currency, azure.budget.amount).toLowerCase() + ")",
  ].filter(Boolean).join(" · ") : null);
  useGuidedView("usage", request => resolveUsageGuide(request, {
    signedOut: !!window.jarvisWindow && !account, editingLayout: layout.editing, breakdownHidden: layout.scope.hidden.includes("Breakdown"),
    period, selected: day ? 1 : null, loading: read.loading, error: !!read.error && !azure, hasReport: !!bill, reportPeriod: azure?.period ?? null,
    usesCost: !!bill && hasCost(bill), breakdownCount: bill?.groups.length ?? 0, breakdownElement: breakdownPanel.current,
  }, { setPeriod: next => setUsagePeriod(next as AzurePeriod), clearSelected: () => setDay(null) }));

  const notes = bill ? billNotes(bill) : [];
  const stale = staleParts(azure, read.error);
  useStaleNotice(account, stale, read.loading, read.refresh);
  const freshness = azure && <StatusChip bill={bill} parts={stale} loading={read.loading} refresh={read.refresh} />;

  const header = <header className={"jv-pagehead" + (read.loading && azure ? refreshLine : "")}><h1>Usage</h1>{switcher}{freshness}<span className="jv-grow" />
    {!layout.editing && <><div className="jv-seg" role="group" aria-label="Period" data-control="choice">{azurePeriods.map(p => <button type="button" key={p} aria-pressed={p === period} aria-label={azurePeriodName[p]}
      onClick={() => { setUsagePeriod(p); setDay(null); }}>{azurePeriodShort[p]}</button>)}</div>
      <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Refresh Azure cost" data-tip="Refresh" data-tip-side="bottom" disabled={read.loading} onClick={read.refresh}><ArrowClockwise size={16} aria-hidden="true" /></button></>}
    {bill && <LayoutTools layout={layout} />}
  </header>;

  if (!azure) return <div className="jv jv-page jv-usage-page">{header}
    {read.error ? <section className="jv-panel jv-usage-state"><Failed what="Azure cost" error={read.error} retry={read.refresh} /></section>
      : <div className="jv-page__body jv-usage-body"><section className="jv-panel"><Loading shape="tiles" rows={4} /></section>
        <section className="jv-panel jv-usage-state"><Loading shape="chart" /></section><section className="jv-panel"><Loading shape="table" rows={6} /></section></div>}
  </div>;
  if (!bill) return <div className="jv jv-page jv-usage-page">{header}
    <div className="jv-page__body jv-usage-body"><AzureOverview azure={azure} retry={read.refresh} />
      <section className="jv-panel jv-usage-state"><GoneState what="Azure cost" gone={gone!} retry={read.refresh} /></section></div></div>;

  return <div className="jv jv-page jv-usage-page" onKeyDown={layout.onKeyDown}>{header}
    <div className={"jv-page__body jv-usage-body" + (read.loading ? refreshDim : "")}>
      {notes.map(note => <p key={note} className="jv-usage-note">{note}</p>)}
      <PanelGrid className="jv-usage-grid" layout={layout}>
        <PanelSlot title="Overview" w={12}><AzureOverview azure={azure} retry={read.refresh} /></PanelSlot>
        <PanelSlot title="Cost" w={12}><section className="jv-panel" aria-label="Cost"><div className="jv-usage-kpis">
          <Tile plain={!hasCost(bill)} label={"Azure cost · " + (bill.scope ?? "resource group")} value={hasCost(bill) ? money.format(bill.total) : "No cost recorded"} unit={hasCost(bill) ? [unit, ...postingFlags(bill)].join(" · ") : undefined}
            foot={<>{azurePeriodName[period]} · {rangeLabel(bill.from, bill.to)}{bill.basis ? " · " + bill.basis : ""}</>} />
          {hasCost(bill) && compare && <Tile label="Previous period" value={money.format(compare.total)} unit={unit} foot={<>{compare.range}{compare.change !== null ? " · " + change(compare.change) + " now" : ""}</>} />}
          {hasCost(bill) && stats && <Tile label="Average per day" value={stats.average === null ? "–" : money.format(stats.average)} unit={stats.average === null ? undefined : unit} plain={stats.average === null}
            foot={whole.format(stats.posted) + " complete " + (stats.posted === 1 ? "day" : "days")} />}
          {hasCost(bill) && stats?.peak && <Tile label="Highest day" value={money.format(stats.peak.total)} unit={unit} foot={dayLabel(stats.peak.date)} />}
          {hasCost(bill) && picked && <Tile label={"Day · " + dayLabel(picked.date)} value={money.format(picked.total)} unit={unit} foot={dayNote(dayState(bill, picked)) || "Complete day"} />}
        </div></section></PanelSlot>
        <PanelSlot title="Daily cost" w={8}><section className="jv-panel is-chart" aria-label="Daily cost">
          <header className="jv-panel__head"><h3>Daily cost</h3><span className="jv-sub">{unit || "no cost"} · UTC days · {rangeLabel(bill.from, bill.to)}</span><span className="jv-grow" />
            {picked && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => setDay(null)}>Show whole period</button>}
            <div className="jv-seg" role="group" aria-label="Group by" data-control="choice">{azureGroups.map(g => <button type="button" key={g} aria-pressed={g === group} onClick={() => { setGroup(g); setDay(null); }}>{azureGroupName[g]}</button>)}</div>
            <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Chart type: " + chartTypes[costType].name} title="Chart type" aria-haspopup="menu" aria-expanded={!!typeMenu}
              onClick={e => setTypeMenu(typeMenu ? null : e.currentTarget)}>{chartTypes[costType].icon}</button>
            {typeMenu && <Menu anchor={typeMenu} label="Chart type" width={190} onClose={closeTypeMenu}>
              <div className="jv-menu-head">Chart type</div>
              {costTypes.map(item => <MenuRow key={item} icon={chartTypes[item].icon} checked={item === costType}
                onSelect={() => { setCostType(item); setTypeMenu(null); try { localStorage.setItem(costTypeKey, item); } catch { /* The choice then lasts until the page closes. */ } }}>{chartTypes[item].name}</MenuRow>)}
            </Menu>}
          </header>
          <div className="jv-panel__body">{hasCost(bill) && buckets.length ? <>
            <div className="jv-legend">{names.map(s => <span key={s.name}><i className="jv-key" style={key(s.colour)} />{s.name}</span>)}</div>
            <CostChart type={costType} buckets={buckets} series={names} unit={unit} format={money.format} selected={picked ? at(picked.date) : null}
              onSelect={ms => setDay(ms === null ? null : iso(ms))} label={"Daily Azure cost by " + azureGroupName[group].toLowerCase() + ", " + azurePeriodName[period]} />
          </> : <Empty icon={<ChartBar aria-hidden="true" />} title={hasCost(bill) ? "No day reported yet" : "No cost recorded"}>{hasCost(bill) ? "Azure has not posted any day of this period." : "Azure returned no cost for this period."}</Empty>}</div>
          {pending.length > 0 && hasCost(bill) && <footer className="jv-panel__foot">Not yet reported by Azure: {rangeLabel(pending[0].date, pending[pending.length - 1].date)}. These days are left out of the chart, not counted as zero.</footer>}
        </section></PanelSlot>
        <PanelSlot title="Breakdown" w={4}><section ref={breakdownPanel} className="jv-panel is-side" aria-label={"By " + azureGroupName[group].toLowerCase()}>
          <header className="jv-panel__head"><h3>By {azureGroupName[group].toLowerCase()}</h3><span className="jv-sub">{scope}</span></header>
          <div className="jv-panel__body jv-panel__body--flush jv-scroll">{!hasCost(bill) ? <Empty icon={<ChartBar aria-hidden="true" />} title="No cost recorded" />
            : picked ? <Columns id="usage.a1"><table className="jv-table">
              <thead><tr><th>{azureGroupName[group]}</th><th className="is-num">{unit}</th><th>Share</th></tr></thead>
              <tbody>{bill.series.map((name, i) => ({ name, cost: picked.costs[i] })).filter(row => row.cost !== 0).sort((a, b) => b.cost - a.cost).map(row => <tr key={row.name}>
                <td className="is-main"><i className="jv-key" style={key(keyOf(row.name))} />{row.name}</td><td className="is-num">{money.format(row.cost)}</td>
                <td className="is-dim"><span className="jv-cellbar" style={bar(fill(row.cost, picked.total), keyOf(row.name))} /> {share(row.cost, picked.total)}</td></tr>)}</tbody>
              <tfoot><tr><td className="is-main">{dayLabel(picked.date)}</td><td className="is-num">{money.format(picked.total)}</td><td className="is-dim">{dayNote(dayState(bill, picked))}</td></tr></tfoot>
            </table></Columns> : bill.groups.length ? <Columns id="usage.a1"><table className="jv-table">
              <thead><tr><th>{azureGroupName[group]}</th><th className="is-num">{unit}</th><th>Share</th>{grouped && <th className="is-num">Previous</th>}</tr></thead>
              <tbody>{bill.groups.map(g => <tr key={g.name}><td className="is-main"><i className="jv-key" style={key(keyOf(g.name))} />{g.name}</td><td className="is-num">{money.format(g.cost)}</td>
                <td className="is-dim"><span className="jv-cellbar" style={bar(fill(g.cost, bill.total), keyOf(g.name))} /> {share(g.cost, bill.total)}</td>
                {grouped && <td className="is-num is-dim">{g.previousCost === null ? "–" : money.format(g.previousCost)}</td>}</tr>)}
                {bill.groupCount > bill.groups.length && <tr><td className="is-dim" colSpan={grouped ? 4 : 3}>{whole.format(bill.groupCount - bill.groups.length)} smaller {azureGroupName[group].toLowerCase()}s are not listed, but are in the total.</td></tr>}</tbody>
              <tfoot><tr><td className="is-main">Total</td><td className="is-num">{money.format(bill.total)}</td><td />{grouped && <td className="is-num is-dim">{compare ? money.format(compare.total) : ""}</td>}</tr></tfoot>
            </table></Columns> : <Empty icon={<ChartBar aria-hidden="true" />} title="Nothing to break down" />}</div>
        </section></PanelSlot>
        <PanelSlot title="Categories" w={7}><section className="jv-panel is-cats" aria-label="Categories">
          <header className="jv-panel__head"><h3>Where the cost goes</h3><span className="jv-sub">whole period · {rangeLabel(bill.from, bill.to)}</span></header>
          <div className="jv-panel__body jv-panel__body--flush jv-scroll"><Categories bill={bill} breakdown={bill.breakdown} /></div>
        </section></PanelSlot>
      </PanelGrid>
    </div>
  </div>;
}
