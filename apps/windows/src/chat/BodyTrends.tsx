import { Columns } from "../design/Columns";
import { useState } from "react";
import { Scales } from "@phosphor-icons/react";
import { Empty, Failed, Fresh, Loading } from "../design/Widget";
import { refreshDim } from "../design/Loading";
import { Chart, fixed, tone } from "../health/health-charts";
import { pending, reportKey, useHealth, useStored } from "../health/health-read";
import { Panel } from "../health/HealthParts";
import { localDate, number, type QueryPage } from "./health-data";

type Range = { metric_name: string; first_date: string; last_date: string };
type Reading = { metric_date: string; value: number | null; unit: string };
const samples = () => ({ ranges: [{ metric_name: "body_mass", first_date: localDate(new Date(new Date().getFullYear(), 0, 1)), last_date: localDate(new Date()) }] });
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const valid = (data: { ranges: Range[] }) => Array.isArray(data?.ranges) && data.ranges.every(r => typeof r.metric_name === "string" && datePattern.test(r.first_date) && datePattern.test(r.last_date) && r.last_date >= r.first_date);
const label = (s: string) => ({ body_mass: "Body mass", weight_body_mass: "Body mass", body_weight: "Body weight", weight: "Weight", body_fat_percentage: "Body fat", lean_body_mass: "Lean body mass" }[s] ?? s.replaceAll("_", " "));
function dateTitle(v: string) { return new Date(v.slice(0, 10) + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }); }
function sampleReadings(range: Range): Reading[] {
  return [72.1, 72.3, 72, 71.8, 72.2, 71.9].map((value, index) => {
    const date = new Date(range.first_date + "T12:00:00"); date.setMonth(index); return { metric_date: localDate(date), value, unit: "kg" };
  }).filter(r => r.metric_date <= range.last_date);
}
async function readAll(account: string | null, range: Range): Promise<Reading[]> {
  const api = window.jarvisWindow;
  if (!api) return sampleReadings(range);
  if (!account) throw new Error("Sign in to load your health data.");
  const readings: Reading[] = [], seen = new Set<string>();
  let cursor: unknown;
  for (;;) {
    const page = await api.workspace<QueryPage<Reading>>("healthQuery", { source: "daily.health.metrics", metric: range.metric_name, startDate: range.first_date, endDate: range.last_date, limit: 500, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(page?.items) || !page.coverage) throw new Error("Could not read the measurement history.");
    readings.push(...page.items);
    cursor = page.coverage.next;
    if (!page.coverage.hasMore) break;
    const key = JSON.stringify(cursor); if (!cursor || seen.has(key)) throw new Error("Could not finish paging the measurement history.");
    seen.add(key);
  }
  return readings.filter(r => typeof r.value === "number" && Number.isFinite(r.value) && typeof r.metric_date === "string" && typeof r.unit === "string").sort((a, b) => a.metric_date.localeCompare(b.metric_date));
}
function Readings({ range }: { range: Range }) {
  const { account, today } = useHealth();
  const read = useStored(reportKey(account, "healthReadings", { metric: range.metric_name, from: range.first_date, to: range.last_date }, today), () => readAll(account, range));
  const [unit, setUnit] = useState(""), [picked, setPicked] = useState<number | null>(null);
  const values = read.data ?? [];
  const units = [...new Set(values.map(r => r.unit))], currentUnit = units.includes(unit) ? unit : units[0];
  const rows = values.filter(r => r.unit === currentUnit), i = picked !== null && picked < rows.length ? picked : rows.length - 1, selected = rows[i];
  if (read.loading && !read.data) return <Loading shape="chart" bare />;
  if (read.error && !read.data) return <Failed what="the measurements" error={read.error} retry={read.refresh} />;
  const stale = read.error && <Fresh state="stale">Not refreshed</Fresh>;
  if (!selected) return <>{stale}<Empty icon={<Scales aria-hidden="true" />} title="No measurements in this range" /></>;
  return <div className={"jv-hl-measure" + (pending(read) ? refreshDim : "")}>
    <div className="jv-col">
      <div className="jv-hl-stat"><span>{dateTitle(selected.metric_date)}</span><b className="num-md">{number(selected.value!)}<small className="jv-unit">{currentUnit}</small></b></div>
      {stale}
      {units.length > 1 && <label className="jv-label">Unit<select className="jv-select" value={currentUnit} onChange={e => { setUnit(e.target.value); setPicked(null); }}>{units.map(v => <option key={v}>{v}</option>)}</select></label>}
      <Chart label={label(range.metric_name) + " from " + dateTitle(rows[0].metric_date) + " to " + dateTitle(rows.at(-1)!.metric_date)} unit={currentUnit} format={fixed(1)} min="auto" height={200}
        labels={rows.map(r => dateTitle(r.metric_date))} axis={rows.map(r => dateTitle(r.metric_date).replace(/,? \d{4}$/, ""))} picked={i} onPick={setPicked}
        layers={[{ kind: "line", name: label(range.metric_name), colour: tone(1), values: rows.map(r => r.value) }]} />
    </div>
    <div className="jv-scroll jv-hl-tall"><Columns id="bodytrends.1"><table className="jv-table"><thead><tr><th>Date</th><th className="is-num">{label(range.metric_name)}</th></tr></thead>
      <tbody>{rows.map((r, j) => ({ r, j })).reverse().map(({ r, j }) => <tr key={r.metric_date + "-" + j} aria-selected={i === j} className="jv-hl-pick" onClick={() => setPicked(j)}>
        <td><button type="button" className="jv-link" aria-pressed={i === j} onClick={() => setPicked(j)}>{dateTitle(r.metric_date)}</button></td><td className="is-num">{number(r.value!)} {r.unit}</td></tr>)}</tbody></table></Columns></div>
  </div>;
}
/** Every stored body measurement, by measure and year. */
export function BodyTrends({ account }: { account: string | null }) {
  const catalog = useStored(reportKey(account, "healthHistory", { metric: "body" }, useHealth().today), async () => {
    const api = window.jarvisWindow;
    if (api && !account) throw new Error("Sign in to load your health data.");
    const data = api ? await api.workspace<{ ranges: Range[] }>("healthHistory", { metric: "body" }) : samples();
    if (!valid(data)) throw new Error("Jarvis returned an incomplete report. Refresh to try again.");
    return data;
  });
  const [index, setIndex] = useState("0");
  const ranges = catalog.data?.ranges ?? [], range = ranges[Number(index)] ?? ranges[0];
  return <Panel title="Measurements" w={12} reads={[catalog]} sub={"every stored reading" + (range ? " · " + ranges.length + " series" : "")}
    controls={!!ranges.length && <select className="jv-select" aria-label="Metric and year" value={String(ranges.indexOf(range))} onChange={e => setIndex(e.target.value)}>{ranges.map((r, i) => <option key={r.metric_name + r.first_date} value={i}>{label(r.metric_name)} · {r.first_date.slice(0, 4)}</option>)}</select>}>
    {() => range ? <Readings key={range.metric_name + range.first_date} range={range} /> : <Empty icon={<Scales aria-hidden="true" />} title="No measurements recorded" />}
  </Panel>;
}
