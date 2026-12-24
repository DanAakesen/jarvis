import { Roll } from "../design/Roll";
import { useGuidedView } from "../control/useGuidedView";
import { useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { Barbell, BowlFood, Fire, Footprints, Heartbeat, Moon, PersonSimpleRun, Scales } from "@phosphor-icons/react";
import { Chart, HeatDays, Spark, swap, tone, type ChartType, type Mark } from "../design/charts";
import { clock, Failed, Fresh, Widget, WidgetContext } from "../design/Widget";
import { budgetReport, listReport, sampleBudget, type Budget, type HealthRoute, type Period, type QueryPage, type Row, type Workout } from "../chat/health-data";
import type { HealthProgress } from "@jarvis/contracts";
import { progressReport } from "../health/progress-data";
import { sampleProgress } from "../health/progress-sample";
import { ActivityDay } from "./ActivityDay";
import { useSleepTarget } from "../ui/ChartGoals";
import { dayEnergy, dayTotals, sleepPercent } from "../health/health-math.mjs";
import { calendarLastMonth } from "../health/guided-health.mjs";
import { previousBounds } from "../health/health-progress.mjs";
import { changeWay, standing, standingWord, weekStanding, type Tone } from "../design/standing.mjs";
import { addDays, countSessions, daysBetween, hoursText, latest, mean, muscleDays, perDay, periodStart, progress, sessionsOf, sessionsPerDay, tileGrid, watchRanges, weekStart } from "./home-data.mjs";
import { useHomeRead } from "./useHomeRead";

type Page = QueryPage<Row> & { freshness?: { sourceProcessedCommittedAt?: string | null } };
type Targets = { targets: Record<string, number | null> };
type Log = { items: (Workout & { deletedAt?: string | null })[] };
const whole = (value: number) => Math.round(value).toLocaleString();
const targetsReport = (value: Targets) => !!value?.targets && typeof value.targets === "object";
const logReport = (value: Log) => Array.isArray(value?.items);
const sampleTargets = (): Targets => ({ targets: { gymSessionsPerWeek: 3, runSessionsPerWeek: 2, dailySteps: 8000 } });
const sampleLog = (): Log => ({ items: [] });
const tileParts = ["gym", "run", "steps", "sleep", "active", "budget", "deficit", "resting"];
const natural: Record<string, ChartType> = { gym: "bars", run: "bars", steps: "bars", sleep: "area", active: "area", budget: "bars", deficit: "bars", resting: "line" };
const budgetReasons: Record<string, string> = {
  resting_target_not_set: "Set a resting calorie target", deficit_target_not_set: "Set a deficit target",
  active_energy_unknown: "No active calories synced today", meals_incomplete: "A meal has no calorie value", meal_energy_invalid: "A meal has no calorie value",
};

function sample(days: string[], field: string, value: (index: number) => number, extra: Row = {}): () => Page {
  return () => ({ status: "available", coverage: { hasMore: false }, items: days.map((day, i) => ({ ...extra, [field]: day, value: value(i), total_sleep_hours: value(i) })) });
}

/** `more` is what a tile shows below its figures when it has room: its trend drawn large, or its figures in detail. */
/** A tile whose figure is still being read: the figure and its note are drawn as their outline. */
const waitMark = <i className="jv-ph jv-ph--sm jv-ph--wait" role="status" aria-label="Loading" />;

function Tile({ id, colour, icon, label, value, unit, bar, foot, spark, more, live, open, numbers, delta, better, tone, lower }: {
  /** The change against the period before, as a share. It is green or red only when `better` says which way is good for the measure. */ delta?: { share: number; against: string } | null; better?: "up" | "down";
  /** Where the figure stands against its target, which colours the bar. `lower` when the target is a limit to stay under. */ tone?: Tone | null; lower?: boolean;
  id: string; /** The slot of the theme's chart colours the tile is drawn in, when not the first. */ colour?: number; icon: ReactNode; label: string; value: string | null; unit: string; bar?: number | null; foot?: ReactNode; spark?: ReactNode; more?: ReactNode; live?: boolean; open?: () => void; numbers: boolean;
}) {
  const pct = delta && Number.isFinite(delta.share) ? Math.round(Math.abs(delta.share) * 100) : null;
  const way = better && delta ? changeWay(delta.share, better) : null;
  const change = !live && pct !== null && <><span className="jv-grow" /><span className={"jv-delta" + (pct === 0 ? "" : delta!.share > 0 ? " is-up" : " is-down") + (way ? " is-" + way : "")} title={(pct === 0 ? "Level with " : pct + "% " + (delta!.share > 0 ? "above " : "below ")) + delta!.against + (way ? ", which is " + (way === "good" ? "better" : "worse") : "")}>{pct === 0 ? "level" : pct + "%"}</span></>;
  const meter = !numbers && bar !== undefined && <div className={"jv-kpi__bar" + (bar === null ? " is-none" : tone ? " is-" + tone : "")} role="img" aria-label={bar === null ? "No target to measure against" : Math.round(bar) + "% of target" + (tone ? ", " + standingWord(tone, lower) : "")}><i style={{ "--v": bar ?? 0 } as React.CSSProperties} /></div>;
  // With a chart the figures are the button and the chart stands below it, so the chart can be read and focused.
  const head = <>
    <div className="jv-kpi__label">{icon}{label}{live && <><span className="jv-grow" /><span className="jv-status jv-status--accent jv-status--live"><i className="jv-dot" aria-hidden="true" />Live</span></>}{change}</div>
    <div className="jv-kpi__value"><span className="num-lg">{value === null ? "–" : <Roll>{value}</Roll>}</span><span className="jv-unit">{unit}</span></div>
    {meter}
    <div className="jv-kpi__foot"><span>{foot}</span>{!numbers && !more && spark}</div>
  </>;
  const swapped = swap(1, colour);
  if (open && more) return <div className="jv-kpi" data-chart={id} data-swap={swapped}><button type="button" className="jv-kpi__open" onClick={open} title={"Open " + label + " in Health"}>{head}</button>{more}</div>;
  const body = <>
    <div className="jv-kpi__label">{icon}{label}{live && <><span className="jv-grow" /><span className="jv-status jv-status--accent jv-status--live"><i className="jv-dot" aria-hidden="true" />Live</span></>}{change}</div>
    <div className="jv-kpi__value"><span className="num-lg">{value === null ? "–" : <Roll>{value}</Roll>}</span><span className="jv-unit">{unit}</span></div>
    {meter}
    <div className="jv-kpi__foot"><span>{foot}</span>{!numbers && !more && spark}</div>
    {more}
  </>;
  return open ? <button type="button" className="jv-kpi" data-chart={id} data-swap={swapped} onClick={open} title={"Open " + label + " in Health"}>{body}</button> : <div className="jv-kpi" data-chart={id} data-swap={swapped}>{body}</div>;
}

/** A tile's trend drawn large: a real chart with its axis, the days, the target as a line and each value on hover. */
function Trend({ type, name, data, days, unit, format, goal, label, counts, before }: {
  /** The same measure over the days before these, drawn as a dashed line. */ before?: (number | null)[];
  /** The values are whole counts, so the axis steps by one. */ counts?: boolean;
  type: ChartType; name: string; data: (number | null)[]; days: string[]; unit: string; format: (value: number) => string; goal?: { value: number; label: string } | null; label: string;
}) {
  const date = (day: string, options: Intl.DateTimeFormatOptions) => new Date(day + "T12:00:00").toLocaleDateString(undefined, options);
  const labels = days.map(day => date(day, { weekday: "short", day: "numeric", month: "short" }));
  // The tile opens Health when pressed; pointing at the chart reads its values instead.
  return <div className="jv-kpi__chart">{type === "heat" ? <HeatDays data={data} labels={labels} format={format} unit={unit} label={label} />
    : <Chart fill choice={false} type={type} label={label} compare={before ? { name: "Period before", values: before } : null} step={counts ? Math.max(1, Math.ceil(Math.max(0, ...data.map(v => v ?? 0)) / 3)) : undefined} unit={unit} format={format} min={type === "line" || type === "area" || data.some(v => v !== null && v < 0) ? "auto" : 0} goals={goal ? [goal] : []}
        labels={labels} axis={days.map(day => days.length > 7 ? date(day, { day: "numeric" }) : date(day, { weekday: "short" }))}
        layers={[{ kind: "bars", series: [{ name, colour: tone(1), values: data }] }]} />}</div>;
}

export function ActivityWidget({ account, today, period, setPeriod, openHealth, openTargets, onDayRows }: {
  account: string | null; today: string; period: Period; setPeriod: (period: Period) => void; openHealth: (route: HealthRoute) => void; openTargets: () => void;
  onDayRows?: (rows: number | null) => void;
}) {
  const widget = useContext(WidgetContext)!;
  const monday = weekStart(today);
  // This month and the last one are read, so each period can be set against the same dates Health compares it with.
  const first = calendarLastMonth(today).from;
  const days = daysBetween(first, today);
  const range = { startDate: first, endDate: today, limit: 500 };
  const steps = useHomeRead<Page>(account, "healthQuery", { source: "daily.health.metrics", metric: "step_count", ...range },
    useCallback(sample(days, "metric_date", i => 6200 + (i * 811) % 3900), [first, today]), listReport);
  const resting = useHomeRead<Page>(account, "healthQuery", { source: "daily.health.metrics", metric: "resting_heart_rate", ...range },
    useCallback(sample(days, "metric_date", i => 54 - i % 3), [first, today]), listReport);
  const variability = useHomeRead<Page>(account, "healthQuery", { source: "daily.health.metrics", metric: "heart_rate_variability", ...range },
    useCallback(sample(days, "metric_date", i => 58 + i % 5), [first, today]), listReport);
  const burned = useHomeRead<Page>(account, "healthQuery", { source: "daily.health.metrics", metric: "active_energy_burned", ...range },
    useCallback(sample(days, "metric_date", i => 380 + (i * 97) % 260, { unit: "kcal" }), [first, today]), listReport);
  const basal = useHomeRead<Page>(account, "healthQuery", { source: "daily.health.metrics", metric: "basal_energy_burned", ...range },
    useCallback(sample(days, "metric_date", i => 1700 + (i * 37) % 90, { unit: "kcal" }), [first, today]), listReport);
  const meals = useHomeRead<Page>(account, "healthQuery", { source: "daily.nutrition.days", ...range, limit: 100 },
    useCallback((): Page => ({ status: "available", coverage: { hasMore: false }, items: days.filter((_, i) => i % 5 !== 3).map((day, i) => ({ meal_date: day, energy_kcal: 1900 + (i * 173) % 520 })) }), [first, today]), listReport);
  const sleep = useHomeRead<Page>(account, "healthQuery", { source: "daily.health.sleep", ...range },
    useCallback(sample(days, "sleep_date", i => 6.7 + (i % 4) * .3), [first, today]), listReport);
  const workouts = useHomeRead<Page>(account, "healthQuery", { source: "daily.health.workouts", ...watchRanges(monday, today)[0], limit: 100 },
    useCallback((): Page => ({ status: "available", coverage: { hasMore: false }, items: [{ id: "sample", workout_type: "Traditional Strength Training", workout_date: monday, start_at: monday + "T17:30:00" },
      ...(monday === today ? [] : [{ id: "sample-today", workout_type: "Traditional Strength Training", workout_date: today, start_at: today + "T07:30:00", active_energy_value: 187, active_energy_unit: "kcal" }])] }), [monday, today]), listReport);
  // Last week's logs too: a run logged late on Sunday pairs with its watch run after midnight and counts on the log's day.
  const logged = useHomeRead<Log>(account, "workoutLog", { days: 14 }, sampleLog, logReport);
  const training = useHomeRead<Targets>(account, "trainingTargets", {}, sampleTargets, targetsReport);
  const budget = useHomeRead<Budget & { kcal: { state?: string; reasons?: string[] } }>(account, "nutritionBudget", {}, sampleBudget, budgetReport);
  const health = useHomeRead<HealthProgress>(account, "healthProgress", { period: "day" }, useCallback(() => sampleProgress({ period: "day" }, today), [today]), progressReport);
  // The server's burned energy per day, from the same two reads Health uses for this period.
  const history = useHomeRead<HealthProgress>(account, "healthProgress", { period: "30d" }, useCallback(() => sampleProgress({ period: "30d" }, today), [today]), progressReport);
  const span = period === "Day" ? "day" : period === "Week" ? "week" : "month";
  const selected = useHomeRead<HealthProgress>(account, "healthProgress", { period: span }, useCallback(() => sampleProgress({ period: span }, today), [span, today]), progressReport);
  const { value: sleepTarget, unavailable: sleepTargetUnavailable } = useSleepTarget(account);

  // The tiles fill the widget: its size decides the columns, and a tile with room draws its trend large.
  const [box, setBox] = useState({ width: 0, height: 0 });
  const watch = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const observer = new ResizeObserver(() => setBox(now => now.width === node.clientWidth && now.height === node.clientHeight ? now : { width: node.clientWidth, height: node.clientHeight }));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const show = (tile: string) => !widget.off.includes(tile);
  const tiles = tileGrid(box.width, box.height, tileParts.filter(show).length), roomy = tiles.tileHeight >= 170;
  // A tile without room for all its lines drops the smaller ones, so the tiles never scroll.
  const tight = tiles.tileHeight < 60 ? " jv-kpis--tight jv-kpis--tiny" : tiles.tileHeight < 82 ? " jv-kpis--tight jv-kpis--bare" : tiles.tileHeight < 102 ? " jv-kpis--tight" : "";
  // Each tile draws its trend in its own chart type when it was given one, in the widget's otherwise.
  // "auto" is each tile in the way that suits its measure: a level that drifts as an area or a line, a count or a total as bars.
  const numbers = widget.chart === "numbers", typeOf = (tile: string) => { const pick = widget.parts[tile] ?? (numbers ? "line" : widget.chart); return (pick === "auto" ? natural[tile] ?? "bars" : pick) as ChartType; };
  // A small trend beside a figure has no room for a heatmap; it shows bars.
  const markOf = (tile: string) => (typeOf(tile) === "heat" ? "bars" : typeOf(tile)) as Mark;
  const from = periodStart(period === "All" ? "Month" : period, today), window = days.filter(day => day >= from), week = days.slice(-7);
  // Last week's weekdays or last month's dates, the comparison Health draws; `before` lines them up column for column.
  const previous = previousBounds(today, span, from)!, previousDays = daysBetween(previous.from, previous.to);
  const before = window.map((_, i) => previousDays[i] ?? "");
  const series = (read: { data?: Page }, field: string, value: (row: Row) => unknown, list: string[]) => read.data ? perDay(read.data.items, field, value, list) : [];
  const sessions = workouts.data && logged.data ? countSessions(workouts.data.items, logged.data.items, monday, today) : null;
  const targets = training.data?.targets;
  const loading = (read: { loading: boolean; data?: unknown }) => read.loading && !read.data;
  const text = (read: { loading: boolean; data?: unknown; error?: string }, none: string) => read.error && !read.data ? "Unavailable" : loading(read) ? waitMark : none;

  function session(kind: "gym" | "run") {
    const count = sessions?.[kind] ?? null, target = targets?.[kind === "gym" ? "gymSessionsPerWeek" : "runSessionsPerWeek"] ?? null;
    const state = workouts.error || logged.error ? "Unavailable" : !sessions ? waitMark : target === null ? "No weekly target" : count! >= target ? "Target met" : target - count! + " to go";
    const weekdays = daysBetween(monday, addDays(monday, 6));
    const daily = roomy && !numbers && workouts.data && logged.data ? sessionsPerDay(workouts.data.items, logged.data.items, weekdays, today, kind) : null;
    return { value: count === null ? null : String(count), unit: (target === null ? "" : "/ " + target + " ") + "this week", bar: progress(count, target), foot: state, tone: weekStanding(count, target, daysBetween(monday, today).length - 1),
      more: daily && <Trend type={typeOf(kind)} name={kind === "gym" ? "Gym" : "Runs"} data={daily} days={weekdays} unit="" format={whole} counts label={(kind === "gym" ? "Gym sessions" : "Runs") + " per day, Monday to Sunday"} /> };
  }
  const stepOf = (row: Row) => row.value ?? row.avg_value;
  /** The change of a measure's average against the period before. */
  const changed = (read: { data?: Page }, field: string, value: (row: Row) => unknown) => {
    const a = mean(series(read, field, value, window)), b = mean(series(read, field, value, previousDays));
    return a === null || b === null || !b ? null : { share: (a - b) / Math.abs(b), against: previous.name.toLowerCase() };
  };
  const stepValues = series(steps, "metric_date", row => row.value ?? row.avg_value, window), stepWeek = series(steps, "metric_date", row => row.value ?? row.avg_value, week);
  const stepTarget = targets?.dailySteps ?? null;
  const stepNow = mean(stepValues);
  const pendingPeriod = useRef<object | null>(null);
  useGuidedView("steps", request => {
    if (!show("steps")) throw Error("The Steps tile is hidden.");
    const choice = { today:"Day", week:"Week", month:"Month" } as const;
    const span = request.period ?? "today";
    if (!(span in choice)) throw Error("That period is unavailable in Activity.");
    const next = choice[span as keyof typeof choice];
    if (steps.loading) return null;
    if (steps.error || !steps.data) throw Error("Steps could not be loaded.");
    if (period !== next) {
      if (pendingPeriod.current !== request) { pendingPeriod.current = request; setPeriod(next); }
      return null;
    }
    if (stepNow === null) throw Error("No steps synced for that period.");
    return document.querySelector<HTMLElement>('.jv-home-page .jv-kpi[data-chart="steps"], .jv-home-page [data-home-goal="steps"]');
  });
  const sleepValue = (row: Row) => row.total_sleep_hours ?? row.asleep_hours;
  const sleepValues = series(sleep, "sleep_date", sleepValue, window);
  const sleepNow = mean(sleepValues);
  const short = sleepNow === null || sleepTarget === null ? null : Math.round((sleepTarget - sleepNow) * 60);
  const restingValues = series(resting, "metric_date", stepOf, window);
  const restingNow = mean(restingValues);
  const variabilityNow = latest(series(variability, "metric_date", row => row.value, week));
  // Burned and budget come from one read, the same one Health uses, so their active energy cannot differ.
  const todayRead = health.data?.today === today ? health.data : null;
  const kcal = todayRead?.todayBudget.kcal ?? budget.data?.kcal;
  // Active and burned calories are the days Health counts: the server's, otherwise the measured Apple Health day totals.
  const served = [selected.data, history.data].flatMap(report => report?.today === today ? [...report.previousDays, ...report.days] : []);
  const activeRows = dayTotals(burned.data?.items);
  const restingRows = dayTotals(basal.data?.items);
  const energyOf = (list: string[]) => dayEnergy(list, perDay(restingRows, "metric_date", stepOf, list), perDay(activeRows, "metric_date", stepOf, list), served);
  const energy = energyOf(window), activeValues = energy.active;
  const activeAverage = mean(activeValues.filter((_, i) => window[i] !== today));
  const activeKnown = activeValues.filter((value): value is number => value !== null);
  const activeTotal = activeKnown.length ? activeKnown.reduce((sum, value) => sum + value, 0) : null;
  const eatenLogged = series(meals, "meal_date", row => row.energy_kcal, window);
  const eatenValues = eatenLogged.map((value, i) => window[i] === today && typeof kcal?.eatenKcal === "number" ? kcal.eatenKcal : value);
  // Burned less eaten on each logged day, today so far included, as Health averages it.
  const deficitValues = window.map((_, i) => { const out = energy.burned[i], eaten = eatenLogged[i]; return out === null || eaten == null ? null : out - eaten; });
  const eatenAverage = mean(eatenValues.filter((_, i) => window[i] !== today)), deficitAverage = mean(deficitValues);
  const deficitTarget = typeof kcal?.deficitKcal === "number" ? kcal.deficitKcal : null;
  const periodName = period.toLowerCase();
  const budgetNote = kcal?.state === "unknown" ? budgetReasons[kcal.reasons?.[0] ?? ""] ?? "Not enough data today" : null;
  const synced = steps.data?.freshness?.sourceProcessedCommittedAt;
  const failed = [steps, sleep, workouts, budget].every(read => read.error && !read.data);
  const stale = [steps, sleep, workouts, resting, budget, history, selected, burned, basal].some(read => read.error) || !!(health.data && health.error);
  const gym = session("gym"), run = session("run");
  const size = 14;
  const one = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 1 }), known = (values: (number | null)[]) => values.filter(v => v !== null).length;
  const big = (tile: string, name: string, data: (number | null)[], list: string[], unit: string, label: string, goal?: number | null, format = whole, past?: (number | null)[]) => roomy && !numbers
    ? <Trend type={typeOf(tile)} name={name} data={data} days={list} unit={unit} format={format} label={label} before={past} goal={typeof goal === "number" ? { value: goal, label: "Target " + format(goal) } : null} /> : undefined;
  const kcalRow = (name: string, value: number | null | undefined) => <><span>{name}</span><b>{typeof value === "number" ? whole(value) + " kcal" : "–"}</b></>;

  const dayView = period === "Day";
  const todayOf = (read: { data?: Page }, field: string, value: (row: Row) => unknown) => series(read, field, value, [today])[0] ?? null;
  // Burned so far is only the server's merged day totals; a part it does not have stays unknown.
  const burnNow = todayRead?.todayBurn ?? null;
  const serverDay = todayRead?.days.find(day => day.date === today);
  const logMap = new Map((logged.data?.items ?? []).map(entry => [String(entry.id), entry]));
  const todaySessions = workouts.data && logged.data ? sessionsOf(workouts.data.items, logged.data.items, true).filter(s => s.day === today) : null;

  return <Widget flush
    fresh={failed ? <Fresh state="failed">Not loaded</Fresh> : synced ? <Fresh state={stale ? "partial" : undefined}>{(stale ? "Partly loaded · " : "") + "Health " + clock(synced)}</Fresh> : stale ? <Fresh state="partial">Partly loaded</Fresh> : undefined}
    controls={<div className="jv-seg" role="group" aria-label="Activity period" data-control="choice">{(["Day", "Week", "Month"] as const).map(p =>
      <button type="button" key={p} aria-pressed={p === period} onClick={() => setPeriod(p)}>{p}</button>)}</div>}>
    {failed ? <Failed what="activity" error={steps.error!} retry={() => [steps, sleep, workouts, logged, training, budget, health, history, selected, burned, basal, meals, resting, variability].forEach(read => read.refresh())} />
    : dayView ? <ActivityDay show={show} kcal={kcal} restingBurned={burnNow?.restingKcal ?? null} activeBurned={burnNow?.activeKcal ?? null} burnedUnread={burnNow ? undefined : text(health, "Not read today")}
        budgetNote={budgetNote ?? (typeof kcal?.remainingKcal === "number" ? null : text(budget, "Not enough data today"))} protein={todayRead?.todayBudget.protein ?? budget.data?.protein}
        steps={{ value: serverDay ? serverDay.steps : todayOf(steps, "metric_date", stepOf), target: stepTarget, note: serverDay ? "No steps synced today" : text(steps, "No steps synced today") }}
        sleep={{ value: serverDay ? serverDay.sleepHours : todayOf(sleep, "sleep_date", sleepValue), target: sleepTarget, targetUnavailable: sleepTargetUnavailable, note: serverDay ? "No sleep synced for last night" : text(sleep, "No sleep synced for last night") }}
        workouts={todaySessions} log={logMap} muscles={muscleDays(logged.data?.items ?? []).get(today)?.groups ?? []} openHealth={openHealth} openTargets={openTargets} onRows={onDayRows} />
    : <div className={"jv-kpis jv-kpis--fit" + (roomy ? " jv-kpis--roomy" : "") + tight + (tiles.tileWidth < 130 ? " jv-kpis--narrow" : "")} ref={watch} style={{ "--cols": tiles.columns } as React.CSSProperties}>
      {!tileParts.some(show) && <p className="jv-note-line">Protein is shown in the Day view.</p>}
      {show("gym") && <Tile numbers={numbers} icon={<Barbell size={size} />} id="gym" colour={widget.colours.gym} label="Gym" {...gym} open={() => openHealth({ metric: "training", period: "Week" })} />}
      {show("run") && <Tile numbers={numbers} icon={<PersonSimpleRun size={size} />} id="run" colour={widget.colours.run} label="Runs" {...run} open={() => openHealth({ metric: "training", period: "Week" })} />}
      {show("steps") && <Tile numbers={numbers} icon={<Footprints size={size} />} id="steps" colour={widget.colours.steps} label="Steps" value={stepNow === null ? null : whole(stepNow)} unit={stepTarget === null ? "steps" : "/ " + whole(stepTarget)}
        bar={progress(stepNow, stepTarget)} tone={standing(stepNow, stepTarget)} better="up" open={() => openHealth({ metric: "steps", period })} delta={changed(steps, "metric_date", stepOf)}
        foot={stepNow === null ? text(steps, "No steps synced") : "Avg · today " + (latest(stepWeek.slice(-1)) === null ? "–" : whole(stepWeek.at(-1)!))}
        spark={<Spark data={stepValues} mark={markOf("steps")} label={"Steps per day, " + periodName} />}
        more={big("steps", "Steps", series(steps, "metric_date", stepOf, window), window, "steps", "Steps per day, " + periodName, stepTarget, whole, series(steps, "metric_date", stepOf, before))} />}
      {show("sleep") && <Tile numbers={numbers} icon={<Moon size={size} />} id="sleep" colour={widget.colours.sleep} label="Sleep" value={sleepNow === null ? null : hoursText(sleepNow)} unit={sleepTarget === null ? "a night" : "/ " + hoursText(sleepTarget).replace(" 00", "")}
        bar={sleepPercent(sleepNow, sleepTarget)} tone={standing(sleepNow, sleepTarget, { near: .85 })} better="up" open={() => openHealth({ metric: "sleep", period })} delta={changed(sleep, "sleep_date", sleepValue)}
        foot={sleepNow === null ? text(sleep, "No sleep synced") : short === null ? (sleepTargetUnavailable ? "Avg · target unavailable" : "Avg · no target") : "Avg · " + (short > 0 ? short + " min short" : short < 0 ? -short + " min over" : "on target")}
        spark={<Spark data={sleepValues} mark={markOf("sleep")} label={"Sleep per night, " + periodName} />}
        more={big("sleep", "Asleep", series(sleep, "sleep_date", sleepValue, window), window, "h", "Sleep per night, " + periodName, sleepTarget, one, series(sleep, "sleep_date", sleepValue, before))} />}
      {show("active") && <Tile numbers={numbers} icon={<Fire size={size} />} id="active" colour={widget.colours.active} label="Active" value={activeTotal === null ? null : whole(activeTotal)} unit={"kcal in " + window.length + (window.length === 1 ? " day" : " days")}
        tone={null} open={() => openHealth({ metric: "nutrition", period })}
        foot={activeTotal === null ? text(budget, "No active calories synced") : "avg " + whole(activeTotal / activeKnown.length) + " a day · " + activeKnown.length + " of " + window.length + (window.length === 1 ? " day" : " days")}
        spark={<Spark data={activeValues} mark={markOf("active")} label="Active calories per day" />}
        more={roomy && !numbers && activeValues.length ? <Trend type={typeOf("active")} name="Active" data={activeValues} days={window} before={energyOf(before).active} unit="kcal" format={whole} label={"Active calories per day against the average, " + periodName}
          goal={activeAverage === null ? null : { value: activeAverage, label: "Average " + whole(activeAverage) }} /> : undefined} />}
      {show("budget") && <Tile numbers={numbers} icon={<BowlFood size={size} />} id="budget" colour={widget.colours.budget} label="Budget today" open={() => openHealth({ metric: "nutrition", period: "Day" })}
        value={typeof kcal?.remainingKcal === "number" ? whole(Math.abs(kcal.remainingKcal)) : null} unit={typeof kcal?.remainingKcal === "number" && kcal.remainingKcal < 0 ? "kcal over" : "kcal left"}
        bar={progress(kcal?.eatenKcal, kcal?.allowanceKcal)} tone={standing(kcal?.eatenKcal, kcal?.allowanceKcal, { lower: true, near: .9 })} lower
        spark={known(eatenValues) > 1 && <Spark data={eatenValues} mark={markOf("budget")} label="Calories eaten per day" />}
        more={roomy && !numbers && known(eatenValues) > 1 ? <Trend type={typeOf("budget")} name="Eaten" data={eatenValues} days={window} unit="kcal" format={whole} label={"Calories eaten per logged day against today's allowance, " + periodName}
            goal={typeof kcal?.allowanceKcal === "number" ? { value: kcal.allowanceKcal, label: "Allowance " + whole(kcal.allowanceKcal) } : eatenAverage === null ? null : { value: eatenAverage, label: "Average " + whole(eatenAverage) }} />
          : roomy && kcal ? <div className="jv-kpi__rows">{kcalRow("Resting target", kcal.restingKcal)}{kcalRow("Active", kcal.activeKcal)}{kcalRow("Deficit", kcal.deficitKcal)}</div> : undefined}
        foot={typeof kcal?.allowanceKcal === "number" && typeof kcal.eatenKcal === "number" ? whole(kcal.eatenKcal) + " of " + whole(kcal.allowanceKcal) + " eaten" : budgetNote ?? text(budget, "Not enough data today")} />}
      {show("deficit") && <Tile numbers={numbers} icon={<Scales size={size} />} id="deficit" colour={widget.colours.deficit} label="Deficit" value={typeof kcal?.deficitKcal === "number" ? whole(kcal.deficitKcal) : null} unit="kcal/day"
        open={typeof kcal?.deficitKcal === "number" ? () => openHealth({ metric: "nutrition", period: "Week" }) : openTargets}
        bar={deficitTarget === null || deficitAverage === null ? undefined : progress(Math.max(0, deficitAverage), deficitTarget)} tone={standing(deficitAverage, deficitTarget)}
        foot={deficitTarget === null ? text(budget, "No deficit target set") : deficitAverage === null ? "Daily target" : "Target · you averaged " + whole(deficitAverage)}
        spark={known(deficitValues) > 1 && <Spark data={deficitValues} mark={markOf("deficit")} label="Deficit reached per logged day" />}
        more={roomy && !numbers && known(deficitValues) > 1 ? <Trend type={typeOf("deficit")} name="Deficit" data={deficitValues} days={window} unit="kcal" format={whole} label={"Deficit reached per logged day against the target, " + periodName}
          goal={deficitTarget === null ? null : { value: deficitTarget, label: "Target " + whole(deficitTarget) }} /> : undefined} />}
      {show("resting") && <Tile better="down" delta={changed(resting, "metric_date", stepOf)} numbers={numbers} icon={<Heartbeat size={size} />} id="resting" colour={widget.colours.resting} label="Resting HR" value={restingNow === null ? null : whole(restingNow)} unit="bpm avg"
        foot={restingNow === null ? text(resting, "Not synced") : variabilityNow === null ? "HRV not synced" : "HRV " + whole(variabilityNow) + " ms"}
        spark={<Spark data={restingValues} mark={markOf("resting")} label="Resting heart rate per day" />} more={big("resting", "Resting HR", restingValues, window, "bpm", "Resting heart rate per day", null, whole, series(resting, "metric_date", stepOf, before))} />}
    </div>}
  </Widget>;
}
