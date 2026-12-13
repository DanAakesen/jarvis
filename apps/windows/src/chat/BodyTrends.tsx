import { Columns } from "../design/Columns";
import { sizeOf, usePanelPlace } from "../health/HealthLayout";
import { useEffect, useState } from "react";
import { Scales } from "@phosphor-icons/react";
import { Empty, Failed, Loading } from "../design/Widget";
import { Chart, fixed, tone } from "../health/health-charts";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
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
function Readings({ range }: { range: Range }) {
  const [values, setValues] = useState<Reading[]>([]), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [version, setVersion] = useState(0), [unit, setUnit] = useState(""), [picked, setPicked] = useState<number | null>(null);
  useEffect(() => {
    let active = true; setBusy(true); setError(""); setPicked(null);
    async function read() {
      const api = window.jarvisWindow;
      if (!api) return sampleReadings(range);
      const readings: Reading[] = [], seen = new Set<string>();
      let cursor: unknown;
      do {
        const page = await api.workspace<QueryPage<Reading>>("healthQuery", { source: "daily.health.metrics", metric: range.metric_name, startDate: range.first_date, endDate: range.last_date, limit: 500, ...(cursor ? { cursor } : {}) });
        if (!active) return [];
        if (!Array.isArray(page?.items) || !page.coverage) throw new Error("Could not read the measurement history.");
        readings.push(...page.items);
        cursor = page.coverage.next;
        if (!page.coverage.hasMore) break;
        const key = JSON.stringify(cursor); if (!cursor || seen.has(key)) throw new Error("Could not finish paging the measurement history.");
        seen.add(key);
      } while (active);
      return readings;
    }
    void read().then(rows => { if (active) setValues(rows.filter(r => typeof r.value === "number" && Number.isFinite(r.value) && typeof r.metric_date === "string" && typeof r.unit === "string").sort((a, b) => a.metric_date.localeCompare(b.metric_date))); })
      .catch(e => { if (active) setError(e.message); }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [range, version]);
  const units = [...new Set(values.map(r => r.unit))], currentUnit = units.includes(unit) ? unit : units[0];
  const rows = values.filter(r => r.unit === currentUnit), i = picked !== null && picked < rows.length ? picked : rows.length - 1, selected = rows[i];
  if (busy) return <Loading shape="chart" bare />;
  if (error) return <Failed what="the measurements" error={error} retry={() => setVersion(n => n + 1)} />;
  if (!selected) return <Empty icon={<Scales aria-hidden="true" />} title="No measurements in this range" />;
  return <div className="jv-hl-measure">
    <div className="jv-col">
      <div className="jv-hl-stat"><span>{dateTitle(selected.metric_date)}</span><b className="num-md">{number(selected.value!)}<small className="jv-unit">{currentUnit}</small></b></div>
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
  const catalog = useWorkspaceRead(account, "healthHistory", { metric: "body" }, samples, valid);
  const [index, setIndex] = useState("0");
  const ranges = catalog.data?.ranges ?? [], range = ranges[Number(index)] ?? ranges[0];
  const place = usePanelPlace("Measurements", 12);
  if (place.hidden) return null;
  return <section className={"jv-panel jv-hl-panel" + (place.moving ? " is-moving" : "")} data-hl-panel="Measurements" data-w={12} data-size={sizeOf(place.w)} style={place.style} aria-label="Measurements">
    <header className="jv-panel__head">{place.grip}<h3>Measurements</h3><span className="jv-sub">every stored reading{range ? " · " + ranges.length + (ranges.length === 1 ? " series" : " series") : ""}</span><span className="jv-grow" />
      {!!ranges.length && <select className="jv-select" aria-label="Metric and year" value={String(ranges.indexOf(range))} onChange={e => setIndex(e.target.value)}>{ranges.map((r, i) => <option key={r.metric_name + r.first_date} value={i}>{label(r.metric_name)} · {r.first_date.slice(0, 4)}</option>)}</select>}{place.tools}</header>
    <div className="jv-panel__body">
      {range ? <Readings key={range.metric_name + range.first_date} range={range} /> : catalog.error ? <Failed what="the measurements" error={catalog.error} retry={catalog.refresh} />
        : catalog.loading ? <Loading shape="chart" bare /> : <Empty icon={<Scales aria-hidden="true" />} title="No measurements recorded" />}
    </div>{place.corners}
  </section>;
}
