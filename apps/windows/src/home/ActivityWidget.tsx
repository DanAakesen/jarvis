import { useCallback, useContext, type ReactNode } from "react";
import { Barbell, BowlFood, Fire, Footprints, Heartbeat, Moon, PersonSimpleRun, Scales } from "@phosphor-icons/react";
import { Spark, type Mark } from "../design/charts";
import { clock, Failed, Fresh, Widget, WidgetContext } from "../design/Widget";
import { budgetReport, listReport, sampleBudget, type Budget, type HealthRoute, type Period, type QueryPage, type Row } from "../chat/health-data";
import { useChartGoal } from "../ui/ChartGoals";
import { addDays, countSessions, daysBetween, hoursText, latest, mean, perDay, periodStart, progress, weekStart } from "./home-data.mjs";
import { useHomeRead } from "./useHomeRead";

type Page = QueryPage<Row> & { freshness?: { sourceProcessedCommittedAt?: string | null } };
type Targets = { targets: Record<string, number | null> };
type Log = { items: { sessionType: string; startedAt: string; deletedAt?: string | null }[] };
const whole = (value: number) => Math.round(value).toLocaleString();
const targetsReport = (value: Targets) => !!value?.targets && typeof value.targets === "object";
const logReport = (value: Log) => Array.isArray(value?.items);
const sampleTargets = (): Targets => ({ targets: { gymSessionsPerWeek: 3, runSessionsPerWeek: 2, dailySteps: 8000 } });
const sampleLog = (): Log => ({ items: [] });
const budgetReasons: Record<string, string> = {
  resting_target_not_set: "Set a resting energy target", deficit_target_not_set: "Set a deficit target",
  active_energy_unknown: "No active energy synced today", meals_incomplete: "A meal has no energy value", meal_energy_invalid: "A meal has no energy value",
};

function sample(days: string[], field: string, value: (index: number) => number, extra: Row = {}): () => Page {
  return () => ({ status: "available", coverage: { hasMore: false }, items: days.map((day, i) => ({ ...extra, [field]: day, value: value(i), total_sleep_hours: value(i) })) });
}

function Tile({ icon, label, value, unit, bar, foot, spark, live, open, numbers }: {
  icon: ReactNode; label: string; value: string | null; unit: string; bar?: number | null; foot?: ReactNode; spark?: ReactNode; live?: boolean; open?: () => void; numbers: boolean;
}) {
  const body = <>
    <div className="jv-kpi__label">{icon}{label}{live && <><span className="jv-grow" /><span className="jv-status jv-status--accent jv-status--live"><i className="jv-dot" aria-hidden="true" />Live</span></>}</div>
    <div className="jv-kpi__value"><span className="num-lg">{value ?? "–"}</span><span className="jv-unit">{unit}</span></div>
    {!numbers && bar !== undefined && <div className="jv-kpi__bar" role="img" aria-label={bar === null ? "No target to measure against" : Math.round(bar) + "% of target"}><i style={{ "--v": bar ?? 0 } as React.CSSProperties} /></div>}
    <div className="jv-kpi__foot"><span>{foot}</span>{!numbers && spark}</div>
  </>;
  return open ? <button type="button" className="jv-kpi" onClick={open} title={"Open " + label + " in Health"}>{body}</button> : <div className="jv-kpi">{body}</div>;
}

export function ActivityWidget({ account, today, period, setPeriod, openHealth, openTargets }: {
  account: string | null; today: string; period: Period; setPeriod: (period: Period) => void; openHealth: (route: HealthRoute) => void; openTargets: () => void;
}) {
  const widget = useContext(WidgetContext)!;
  const monday = weekStart(today);
  const first = [addDays(today, -29), monday].sort()[0];
  const days = daysBetween(first, today);
  const range = { startDate: first, endDate: today, limit: 100 };
  const steps = useHomeRead<Page>(account, "healthQuery", { source: "daily.health.metrics", metric: "step_count", ...range },
    useCallback(sample(days, "metric_date", i => 6200 + (i * 811) % 3900), [first, today]), listReport);
  const resting = useHomeRead<Page>(account, "healthQuery", { source: "daily.health.metrics", metric: "resting_heart_rate", ...range },
    useCallback(sample(days, "metric_date", i => 54 - i % 3), [first, today]), listReport);
  const variability = useHomeRead<Page>(account, "healthQuery", { source: "daily.health.metrics", metric: "heart_rate_variability", ...range },
    useCallback(sample(days, "metric_date", i => 58 + i % 5), [first, today]), listReport);
  const sleep = useHomeRead<Page>(account, "healthQuery", { source: "daily.health.sleep", ...range },
    useCallback(sample(days, "sleep_date", i => 6.7 + (i % 4) * .3), [first, today]), listReport);
  const workouts = useHomeRead<Page>(account, "healthQuery", { source: "daily.health.workouts", startDate: monday, endDate: today, limit: 100 },
    useCallback((): Page => ({ status: "available", coverage: { hasMore: false }, items: [{ id: "sample", workout_type: "Traditional Strength Training", workout_date: monday, start_at: monday + "T17:30:00" }] }), [monday]), listReport);
  const logged = useHomeRead<Log>(account, "workoutLog", { days: 7 }, sampleLog, logReport);
  const training = useHomeRead<Targets>(account, "trainingTargets", {}, sampleTargets, targetsReport);
  const budget = useHomeRead<Budget & { kcal: { state?: string; reasons?: string[] } }>(account, "nutritionBudget", {}, sampleBudget, budgetReport);
  const sleepTarget = useChartGoal("Sleep");

  const numbers = widget.chart === "numbers", mark = (numbers ? "line" : widget.chart) as Mark;
  const from = periodStart(period === "All" ? "Month" : period, today), window = days.filter(day => day >= from), week = days.slice(-7);
  const series = (read: { data?: Page }, field: string, value: (row: Row) => unknown, list: string[]) => read.data ? perDay(read.data.items, field, value, list) : [];
  const sessions = workouts.data && logged.data ? countSessions(workouts.data.items, logged.data.items, monday, today) : null;
  const targets = training.data?.targets;
  const loading = (read: { loading: boolean; data?: unknown }) => read.loading && !read.data;
  const text = (read: { loading: boolean; data?: unknown; error?: string }, none: string) => read.error && !read.data ? "Unavailable" : loading(read) ? "Loading" : none;

  function session(kind: "gym" | "run") {
    const count = sessions?.[kind] ?? null, target = targets?.[kind === "gym" ? "gymSessionsPerWeek" : "runSessionsPerWeek"] ?? null;
    const state = workouts.error || logged.error ? "Unavailable" : !sessions ? "Loading" : target === null ? "No weekly target" : count! >= target ? "Target met" : target - count! + " to go";
    return { value: count === null ? null : String(count), unit: (target === null ? "" : "/ " + target + " ") + "this week", bar: progress(count, target), foot: state };
  }
  const stepValues = series(steps, "metric_date", row => row.value ?? row.avg_value, window), stepWeek = series(steps, "metric_date", row => row.value ?? row.avg_value, week);
  const stepTarget = targets?.dailySteps ?? null;
  const stepNow = period === "Day" ? latest(stepValues) : mean(stepValues), stepAverage = mean(stepWeek);
  const sleepValue = (row: Row) => row.total_sleep_hours ?? row.asleep_hours;
  const sleepValues = series(sleep, "sleep_date", sleepValue, window);
  const sleepNow = period === "Day" ? latest(sleepValues) : mean(sleepValues);
  const short = sleepNow === null ? null : Math.round((sleepTarget - sleepNow) * 60);
  const restingValues = series(resting, "metric_date", row => row.value, period === "Day" ? week : window);
  const restingNow = period === "Day" ? latest(restingValues) : mean(restingValues);
  const variabilityNow = latest(series(variability, "metric_date", row => row.value, week));
  const kcal = budget.data?.kcal;
  const budgetNote = kcal?.state === "unknown" ? budgetReasons[kcal.reasons?.[0] ?? ""] ?? "Not enough data today" : null;
  const synced = steps.data?.freshness?.sourceProcessedCommittedAt;
  const failed = [steps, sleep, workouts, budget].every(read => read.error && !read.data);
  const stale = [steps, sleep, workouts, resting, budget].some(read => read.error);
  const gym = session("gym"), run = session("run");
  const average = period === "Day" ? "" : " avg";
  const size = 14;

  return <Widget sub="against your targets" flush
    fresh={failed ? <Fresh state="failed">Not loaded</Fresh> : synced ? <Fresh state={stale ? "partial" : undefined}>{(stale ? "Partly loaded · " : "") + "Health " + clock(synced)}</Fresh> : stale ? <Fresh state="partial">Partly loaded</Fresh> : undefined}
    controls={<div className="jv-seg" role="group" aria-label="Period">{(["Day", "Week", "Month"] as const).map(p =>
      <button type="button" key={p} aria-pressed={p === period} onClick={() => setPeriod(p)}>{p}</button>)}</div>}>
    {failed ? <Failed what="activity" error={steps.error!} retry={() => [steps, sleep, workouts, logged, training, budget, resting, variability].forEach(read => read.refresh())} />
    : <div className="jv-kpis">
      <Tile numbers={numbers} icon={<Barbell size={size} />} label="Gym" {...gym} open={() => openHealth({ metric: "training", period: "Week" })} />
      <Tile numbers={numbers} icon={<PersonSimpleRun size={size} />} label="Runs" {...run} open={() => openHealth({ metric: "training", period: "Week" })} />
      <Tile numbers={numbers} icon={<Footprints size={size} />} label="Steps" value={stepNow === null ? null : whole(stepNow)} unit={stepTarget === null ? "steps" : "/ " + whole(stepTarget)}
        bar={progress(stepNow, stepTarget)} open={() => openHealth({ metric: "steps", period })}
        foot={stepNow === null ? text(steps, "No steps synced") : period === "Day" ? (stepAverage === null ? "" : "7-day avg " + whole(stepAverage)) : "Avg · today " + (latest(stepWeek.slice(-1)) === null ? "–" : whole(stepWeek.at(-1)!))}
        spark={period !== "Day" && <Spark data={stepValues} mark={mark} label={"Steps per day, " + period.toLowerCase()} />} />
      <Tile numbers={numbers} icon={<Moon size={size} />} label="Sleep" value={sleepNow === null ? null : hoursText(sleepNow)} unit={"/ " + hoursText(sleepTarget).replace(" 00", "")}
        bar={progress(sleepNow, sleepTarget)} open={() => openHealth({ metric: "sleep", period })}
        foot={short === null ? text(sleep, period === "Day" ? "No sleep synced for last night" : "No sleep synced") : (period === "Day" ? "" : "Avg · ") + (short > 0 ? short + " min short" : short < 0 ? -short + " min over" : "on target")}
        spark={period !== "Day" && <Spark data={sleepValues} mark={mark} label={"Sleep per night, " + period.toLowerCase()} />} />
      <Tile numbers={numbers} icon={<Fire size={size} />} label="Active" live={typeof kcal?.activeKcal === "number"} value={typeof kcal?.activeKcal === "number" ? whole(kcal.activeKcal) : null} unit="kcal burned"
        open={() => openHealth({ metric: "nutrition", period: "Day" })} foot={typeof kcal?.activeKcal === "number" ? "Today so far" : text(budget, "No active energy synced today")} />
      <Tile numbers={numbers} icon={<BowlFood size={size} />} label="Budget" open={() => openHealth({ metric: "nutrition", period: "Day" })}
        value={typeof kcal?.remainingKcal === "number" ? whole(Math.abs(kcal.remainingKcal)) : null} unit={typeof kcal?.remainingKcal === "number" && kcal.remainingKcal < 0 ? "kcal over" : "kcal left"}
        bar={progress(kcal?.eatenKcal, kcal?.allowanceKcal)}
        foot={typeof kcal?.allowanceKcal === "number" && typeof kcal.eatenKcal === "number" ? whole(kcal.eatenKcal) + " of " + whole(kcal.allowanceKcal) + " eaten" : budgetNote ?? text(budget, "Not enough data today")} />
      <Tile numbers={numbers} icon={<Scales size={size} />} label="Deficit" value={typeof kcal?.deficitKcal === "number" ? whole(kcal.deficitKcal) : null} unit="kcal/day"
        open={typeof kcal?.deficitKcal === "number" ? () => openHealth({ metric: "nutrition", period: "Week" }) : openTargets}
        foot={typeof kcal?.deficitKcal === "number" ? "Daily target" : text(budget, "No deficit target set")} />
      <Tile numbers={numbers} icon={<Heartbeat size={size} />} label="Resting HR" value={restingNow === null ? null : whole(restingNow)} unit={"bpm" + average}
        foot={restingNow === null ? text(resting, "Not synced") : variabilityNow === null ? "HRV not synced" : "HRV " + whole(variabilityNow) + " ms"}
        spark={<Spark data={restingValues} mark={mark} label="Resting heart rate per day" />} />
    </div>}
  </Widget>;
}
