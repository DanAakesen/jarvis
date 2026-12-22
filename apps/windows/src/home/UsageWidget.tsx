import { useContext } from "react";
import { ChartBar } from "@phosphor-icons/react";
import { Roll } from "../design/Roll";
import { Columns } from "../design/Columns";
import { HeatDays, TimeChart, type ChartType } from "../design/charts";
import { clock, Empty, Failed, Fresh, Loading, Widget, WidgetContext } from "../design/Widget";
import { GoneState } from "../usage/GoneState";
import { useAzureBill } from "../usage/useAzureBill";
import { setUsagePeriod, useUsagePeriod } from "../usage/usage-period";
import { azurePeriodName, azurePeriods, categorySlot, comparison, hasCredits, dayLabel, dayState, dayTick, hasCost, money, rangeLabel, seriesSlot, sharePercent, type AzurePeriod, type Bill } from "../usage/azure-bill";

const axis = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: value < 10 ? 1 : 0 });
const share = sharePercent;
const key = (slot: number) => ({ "--c": "var(--data-" + slot + ")" }) as React.CSSProperties;

function Body({ bill, open }: { bill: Bill; open: () => void }) {
  const widget = useContext(WidgetContext)!, chart = widget.chart, unit = bill.currency ?? "";
  if (!hasCost(bill)) return <Empty icon={<ChartBar size={24} aria-hidden="true" />} title="No cost recorded" action={<button type="button" className="jv-btn jv-btn--sm" onClick={open}>Open Usage</button>}>
    Azure returned no cost for {rangeLabel(bill.from, bill.to)}.</Empty>;
  // Days Azure has not reported are left out, not drawn as zero.
  const days = bill.daily.filter(d => dayState(bill, d) !== "pending"), compare = comparison(bill);
  const series = bill.series.map((name, i) => ({ name, colour: seriesSlot(i, name), values: days.map(d => d.costs[i]) }));
  const labels = days.map(d => dayTick(d.date)), totals = days.map(d => d.total);
  const breakdown = bill.breakdown.state === "ok" ? bill.breakdown : null;
  const rows = breakdown ? breakdown.categories.map(c => ({ name: c.name, cost: c.cost, slot: categorySlot[c.key] })) : bill.groups.slice(0, 6).map(g => ({ name: g.name, cost: g.cost, slot: seriesSlot(bill.series.indexOf(g.name), g.name) }));
  const change = compare?.change ?? null;
  return <>
    <div className="jv-row jv-between jv-usage-top"><div><span className="num-lg"><Roll>{money.format(bill.total)}</Roll></span> <span className="jv-unit">{unit}</span>
      <div className="jv-sub">rg-jarvis · {rangeLabel(bill.from, bill.to)}</div></div>
      {compare && <span className={"jv-delta " + (change === null ? "" : change > 0 ? "is-up" : change < 0 ? "is-down" : "")}>{change !== null ? Math.round(Math.abs(change) * 100) + "% " + (change < 0 ? "below" : "above") + " " : ""}{compare.range}</span>}</div>
    {days.length === 0 ? <p className="jv-sub jv-wrap-text">Azure has not posted any day of this period yet.</p>
      : chart === "heat" ? <div className="jv-usage-heat"><HeatDays data={totals} labels={labels} format={money.format} unit={unit} label={"Azure cost per day, " + unit + ", UTC days"} /></div>
      : chart !== "numbers" && chart !== "table" && <TimeChart series={series} labels={labels} unit={unit} type={chart as Exclude<ChartType, "heat">} parts={chart !== "bars" && chart !== "line"} label={"Azure cost per day by service, " + unit + ", UTC days"} format={axis} />}
    {chart !== "numbers" && rows.length > 0 && <Columns id="workwidgets.2"><table className="jv-table jv-table--bleed"><thead><tr><th>{breakdown ? "Category" : "Service"}</th><th className="is-num">{unit}</th><th className="is-num">Share</th></tr></thead><tbody>
      {rows.map(row => <tr key={row.name} onClick={open} title="Open Usage"><td><i className="jv-key" style={key(row.slot)} />{row.name}</td><td className="is-num">{money.format(row.cost)}</td><td className="is-num is-dim">{share(row.cost, bill.total)}</td></tr>)}
    </tbody></table></Columns>}
    {bill.breakdown.state === "ok" && bill.breakdown.stale && <p className="jv-sub jv-wrap-text">Categories: last successful read{bill.breakdown.fetchedAt ? " " + clock(bill.breakdown.fetchedAt) : ""}.</p>}
    {hasCredits(bill) && <p className="jv-sub jv-wrap-text">Credits lower this net total. Open Usage to see them below the axis.</p>}
  </>;
}

/** Home's Usage widget: the Azure ActualCost of rg-jarvis for the period Usage shares. It reads only while it is on screen. */
export function UsageWidget({ account, open }: { account: string | null; open: () => void }) {
  const period = useUsagePeriod();
  const read = useAzureBill(account, period, "service");
  const azure = read.azure, bill = azure?.bill.state === "ok" ? azure.bill : undefined, gone = azure && azure.bill.state !== "ok" ? azure.bill : undefined;
  const flags = bill ? [bill.partial && "Partial", bill.delayed && "Delayed"].filter(Boolean).join(" · ") : "";
  const fresh = bill && <Fresh state={read.error || bill.stale ? "stale" : flags ? "partial" : undefined}>
    {read.error || bill.stale ? "Last successful read " + clock(bill.fetchedAt) : (flags ? flags + " · " : "") + "Read " + clock(bill.fetchedAt)}</Fresh>;
  return <Widget sub="Azure" busy={read.loading && !!azure} fresh={fresh}
    controls={<select className="jv-select" aria-label="Usage period" value={period} onChange={event => setUsagePeriod(event.target.value as AzurePeriod)}>
      {azurePeriods.map(p => <option key={p} value={p}>{azurePeriodName[p]}</option>)}</select>}
    footer={bill ? bill.billedThrough ? "Billed through " + dayLabel(bill.billedThrough) : "Nothing billed yet" : undefined}>
    {gone ? <GoneState what="Azure cost" gone={gone} retry={read.refresh} />
      : bill ? <Body bill={bill} open={open} />
      : read.error ? <Failed what="Azure cost" error={read.error} retry={read.refresh} /> : <Loading shape="chart" bare />}
  </Widget>;
}
