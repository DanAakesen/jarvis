import { Columns } from "../design/Columns";
import { Loading, refreshDim } from "../design/Loading";
import { useState } from "react";
import { pending, reportKey, useHealth, useStored } from "../health/health-read";
import { type Row, sources, dayKey, localDate, number, type Metric, type QueryPage } from "./health-data";

const qty = (v: unknown, unit: string) => typeof v === "number" ? number(v) + (unit ? " " + unit : "") : "–";
/** The columns of one entry, per measure. Every stored figure of the entry has a column. */
const columns: Record<Metric, [string, (r: Row) => string][]> = {
  training: [["Workout", r => String(r.workout_type ?? "Workout").replaceAll("_", " ")], ["Duration", r => typeof r.duration_seconds === "number" ? number(r.duration_seconds / 60) + " min" : "–"],
    ["Active calories", r => qty(r.active_energy_value, String(r.active_energy_unit ?? ""))], ["Average heart rate", r => qty(r.avg_heart_rate, "bpm")], ["Peak heart rate", r => qty(r.max_heart_rate, "bpm")]],
  steps: [["Steps", r => qty(r.value ?? r.avg_value, "")]],
  sleep: [["Asleep", r => qty(r.total_sleep_hours ?? r.asleep_hours, "h")], ["Deep", r => qty(r.deep_hours, "h")], ["REM", r => qty(r.rem_hours, "h")], ["Light", r => qty(r.light_hours ?? r.core_hours, "h")], ["Awake", r => qty(r.awake_hours, "h")]],
  nutrition: [["Calories", r => qty(r.energy_kcal, "kcal")], ["Protein", r => qty(r.protein_grams, "g")], ["Carbohydrates", r => qty(r.carbohydrates_grams, "g")], ["Fat", r => qty(r.fat_grams, "g")]],
};
function sampleRows(metric: Metric, date: string): QueryPage<Row> {
  const values: Record<Metric, Row> = { training: { id: "example", avg_heart_rate: 123, max_heart_rate: 136, active_energy_value: 241, active_energy_unit: "kcal", workout_type: "Cardio", duration_seconds: 1800 }, steps: { value: 7140 }, sleep: { total_sleep_hours: 7.3 }, nutrition: { energy_kcal: 2020 } };
  return { status: "available", coverage: { hasMore: false }, items: [{ ...values[metric], [dayKey[metric]]: date }] };
}

/** The stored entries of one measure for a month or a range of days, a page at a time. The first page is kept with the page's other reads. */
export function HealthReadings({ account, metric, month, from, through }: { account: string | null; metric: Metric; month: string; from?: string; through?: string }) {
  const startDate = from ?? month + "-01";
  async function page(cursor?: unknown) {
    const api = window.jarvisWindow;
    if (api && !account) throw new Error("Sign in to load your readings.");
    const last = new Date(startDate + "T12:00:00"); last.setMonth(last.getMonth() + 1, 0);
    const answer = api ? await api.workspace<QueryPage<Row>>("healthQuery", { source: sources[metric], startDate, endDate: through ?? localDate(last), limit: 100, ...(metric === "steps" ? { metric: "step_count" } : {}), ...(cursor ? { cursor } : {}) }) : sampleRows(metric, startDate);
    if (!Array.isArray(answer?.items) || !answer.coverage || answer.coverage.hasMore && !answer.coverage.next) throw new Error("Could not read all the entries for this period.");
    if (answer.status !== "available" && answer.status !== "empty" && !answer.items.length) throw new Error("This data source is " + answer.status + ".");
    return answer;
  }
  const first = useStored(reportKey(account, "healthEntries", { metric, startDate, through: through ?? "" }, useHealth().today), () => page());
  // Later pages belong to the first page they followed; a newer first page starts again.
  const [later, setLater] = useState<{ after: unknown; rows: Row[]; next: unknown }>(), [busy, setBusy] = useState(false), [failed, setFailed] = useState<{ after: unknown; text: string }>();
  const after = first.data, extra = later?.after === after ? later : undefined;
  const rows = [...(after?.items ?? []), ...(extra?.rows ?? [])];
  const next = extra ? extra.next : after?.coverage.hasMore ? after.coverage.next : null;
  const error = failed && failed.after === after ? failed.text : first.error;
  async function more() {
    setBusy(true); setFailed(undefined);
    try {
      const answer = await page(next);
      setLater({ after, rows: [...(extra?.rows ?? []), ...answer.items], next: answer.coverage.hasMore ? answer.coverage.next : null });
    } catch (e) { setFailed({ after, text: e instanceof Error ? e.message : "Could not read this history." }); }
    finally { setBusy(false); }
  }
  const loading = first.loading && !after;
  return <div className={"health-readings jv-hl-readings" + (after && pending(first) ? refreshDim : "")}>
    {rows.length > 0 && <Columns id="healthreadings.1"><table className="jv-table"><thead><tr><th>Date</th>{columns[metric].map(([name], i) => <th key={name} className={i || metric !== "training" ? "is-num" : undefined}>{name}</th>)}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={String(r.id ?? r[dayKey[metric]]) + "-" + i}><td>{String(r[dayKey[metric]] ?? "").slice(0, 10)}</td>
        {columns[metric].map(([name, value], c) => <td key={name} className={c || metric !== "training" ? "is-num" : undefined}>{value(r)}</td>)}</tr>)}</tbody></table></Columns>}
    {error && <p className="jv-sub" role="alert">{error} <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => first.error ? first.refresh() : void more()}>Retry</button></p>}
    {loading && <Loading shape="table" rows={4} bare />}{!loading && !error && !rows.length && <p className="jv-sub">No entries for this period.</p>}
    {next != null && !error && <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={() => void more()}>More entries</button>}</div>;
}
