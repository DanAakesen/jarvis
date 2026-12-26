import { usePageState } from "../design/PageMemory";
import { Columns } from "../design/Columns";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Barbell, BowlFood, CaretRight, Footprints, Moon, NotePencil, PencilSimple, Scales, X } from "@phosphor-icons/react";
import type { Note } from "../library/useLibrary";
import { mobileLog } from "../library/gym-note";
import { Empty } from "../design/Widget";
import { ChartGoals, useChartGoal, useSleepGoal } from "../ui/ChartGoals";
import { addDays, hoursText, length, loggedKind, muscleDays, trainingDay, weekStart } from "../home/home-data.mjs";
import { dayPace, shareStanding, standing, standingWord } from "../design/standing.mjs";
import { budgetReport, listReport, localTime, metrics, monthName, monthReport, quantity, sampleBudget, sampleHistory, sampleMeals, sessions as sessionNames, workoutName, type Budget, type HealthHistory, type Lift, type Meal, type MealPage, type Metric, type Row, type Workout } from "../chat/health-data";
import { HealthReadings } from "../chat/HealthReadings";
import { filterWorkoutLog } from "./guided-health.mjs";
import { activityName, rolling, streaks, weeksOf } from "./health-math.mjs";
import { pending, useHealth, useLifts, useMetric, useReport, useRows, valuesOf } from "./health-read";
import { useHealthProgress } from "./progress-data";
import { Chart, DayGrid, Legend, Split, fixed, tone, whole } from "./health-charts";
import { Panel, Stat, Stats, Stepper, average, dayText, known, lastKnown, mondays, signed, sum, takeMusclePick, useBody, useMusclePick, useTraining, useWindow, type Session } from "./HealthParts";
import { sizeOf, usePanelPlace } from "../design/PanelLayout";
import { EarlierWeeks, bodyParts, leftOut, lineOf, setText, useCatchUp, useEnergy, useStrength, type LiftEntry } from "./OverviewWidgets";

const one = fixed(1), two = fixed(2);
const clockOf = (hours: number) => { const m = Math.round(((hours % 24) + 24) % 24 * 60) % 1440; return String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0"); };
const kindName = { gym: "Gym", run: "Run", other: "Other" } as const;
const sleepHours = (row: Row) => row.total_sleep_hours ?? row.asleep_hours;

// Training

export function TrainingTime() {
  const { today } = useHealth(), training = useTraining(), weeks = mondays(today, 26);
  const inWeek = (monday: string, kind: string) => sum(training.sessions.filter(s => s.kind === kind && s.day >= monday && s.day < addDays(monday, 7)).map(s => s.minutes));
  const recent = training.sessions.filter(s => s.day >= weeks[0]), count = (kind: string) => recent.filter(s => s.kind === kind).length;
  const series = (["gym", "run"] as const).map((kind, i) => ({ name: kindName[kind], colour: tone([1, 2, 6][i]), values: weeks.map(monday => inWeek(monday, kind) || null) })).filter(s => known(s.values).length);
  return <Panel title="Training time" sub="per week · 26 weeks" w={8} reads={training.reads}>{() => !recent.length
    ? <Empty icon={<Barbell aria-hidden="true" />} title="No training in 26 weeks" />
    : <>
      <Stats>
        <Stat label="Sessions" value={recent.length} />
        <Stat label="Gym a week" tone={standing(count("gym") / 26, training.gymTarget)} value={one(count("gym") / 26)} unit={training.gymTarget === null ? undefined : "/ " + training.gymTarget} />
        <Stat label="Runs a week" tone={standing(count("run") / 26, training.runTarget)} value={one(count("run") / 26)} unit={training.runTarget === null ? undefined : "/ " + training.runTarget} />
        <Stat label="Training time" value={whole(sum(recent.map(s => s.minutes)) / 60)} unit="h" />
      </Stats>
      <Legend items={series.map(s => ({ name: s.name, colour: s.colour, value: whole(sum(s.values) / 26) + " min a week" }))} />
      <Chart label="Training minutes per week" unit="min" labels={weeks.map(monday => "Week of " + dayText(monday))} axis={weeks.map(monday => dayText(monday))} layers={[{ kind: "bars", series }]} />
    </>}</Panel>;
}

export function WeeksTarget() {
  const { today } = useHealth(), training = useTraining(), { gymTarget, runTarget } = training;
  const weeks = weeksOf(training.sessions, mondays(today, 9), gymTarget, runTarget).reverse();
  const dots = (done: number, target: number | null, colour: string) => <span className="jv-hl-dots" role="img" aria-label={done + (target === null ? "" : " of " + target)}>
    {Array.from({ length: Math.max(done, target ?? 0) }, (_, i) => <i key={i} className={i < done ? "is-on" : ""} style={{ "--c": colour } as React.CSSProperties} />)}</span>;
  return <Panel title="Weeks against target" w={4} flush reads={training.reads}
    sub={gymTarget === null && runTarget === null ? "no weekly targets set" : [gymTarget !== null && gymTarget + " gym", runTarget !== null && runTarget + " runs"].filter(Boolean).join(" + ")}>{() =>
    <div className="jv-scroll"><Columns id="tabwidgets.1"><table className="jv-table"><thead><tr><th>Week of</th><th>Gym</th><th>Runs</th><th>Against target</th><th className="is-num">Minutes</th></tr></thead>
      <tbody>{weeks.map((week, i) => <tr key={week.monday}>
        <td>{i ? dayText(week.monday) : <b>This week</b>}</td><td>{dots(week.gym, gymTarget, tone(1))}</td><td>{dots(week.run, runTarget, tone(2))}</td>
        <td>{week.met === null ? <span className="jv-faint">–</span> : week.met ? <span className="jv-status jv-status--positive"><i className="jv-dot" />On target</span> : i ? <span className="jv-status"><i className={"jv-dot is-" + (week.short === 1 ? "caution" : "critical")} />{week.short} short</span> : <span className="jv-status jv-status--idle"><i className="jv-hl-ring" />{week.short} short so far</span>}</td>
        <td className="is-num">{whole(week.minutes)}</td></tr>)}</tbody></table></Columns></div>}</Panel>;
}

export function SessionsTable({ selected, onSelect, edit, filter: controlledFilter, onFilter }: { selected?: string; onSelect: (id: string) => void; /** Opens a lift, the muscle log of a gym session's day, or a run logged by hand, to change it. */ edit: (entry: Workout | Lift) => void; filter?: "all" | "gym" | "run" | "other"; onFilter?: (next: "all" | "gym" | "run" | "other") => void }) {
  const training = useTraining(), lifts = useLifts(), view = useWindow(), [storedFilter, setStoredFilter] = usePageState<"all" | "gym" | "run" | "other">("workouts", "all");
  const filter = controlledFilter ?? storedFilter, setFilter = onFilter ?? setStoredFilter;
  const rows = (filter === "other" ? training.activities : training.sessions).filter(s => s.day >= view.from && s.day <= view.to && (filter === "all" || s.kind === filter)).reverse();
  const trained = useMemo(() => muscleDays(training.log.data?.items ?? []), [training.log.data]);
  const record = (session: Session) => (lifts.data?.items ?? []).filter(lift => trainingDay(lift.performedAt) === session.day);
  const show = (value: number | null, digits = 0) => value === null ? <span className="jv-faint">–</span> : fixed(digits)(value);
  const pencil = (workout: Workout, label: string) => <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={label} onClick={e => { e.stopPropagation(); edit(workout); }}><PencilSimple size={14} aria-hidden="true" /></button>;
  return <Panel title={filter === "other" ? "Other activities" : "Sessions"} sub={rows.length + " " + view.inPeriod + (filter === "other" ? " · newest first" : " · Apple Health + logged runs")} w={7} flush reads={training.reads}
    controls={<div className="jv-seg" role="group" aria-label="Kind of session" data-control="choice">{(["all", "gym", "run", "other"] as const).map(kind => <button type="button" key={kind} aria-pressed={filter === kind} onClick={() => setFilter(kind)}>{kind === "all" ? "Workouts" : kindName[kind]}</button>)}</div>}>{() => !rows.length
    ? <Empty icon={<Barbell aria-hidden="true" />} title={"No " + (filter === "all" ? "" : kindName[filter].toLowerCase() + " ") + "sessions " + view.inPeriod} />
    : <div className="jv-scroll jv-hl-tall"><Columns id="tabwidgets.2"><table className="jv-table"><thead><tr><th>Date</th><th>Kind</th><th>Start</th><th className="is-num">Duration</th><th className="is-num">Avg bpm</th><th className="is-num">Max bpm</th><th className="is-num">Active kcal</th><th className="is-num">km</th><th>Lift</th><th className="is-num">kg</th><th className="is-num">Reps</th><th className="is-num">Sets</th><th>PR</th><th><span className="jv-sr">Change</span></th></tr></thead>
      <tbody>{rows.map(session => <tr key={session.id} aria-selected={session.id === selected} className={session.synced ? "jv-hl-pick" : undefined} onClick={session.synced ? () => onSelect(session.id) : undefined}>
        <td>{session.synced ? <button type="button" className="jv-link" aria-label={"Show the heart rate of the session on " + dayText(session.day, true)} onClick={e => { e.stopPropagation(); onSelect(session.id); }}>{dayText(session.day, true)}</button> : dayText(session.day, true)}</td>
        <td>{session.kind === "other" ? activityName(session.name) : kindName[session.kind]}{session.kind === "gym" && !!trained.get(session.day)?.groups.length && <span className="jv-faint"> · {trained.get(session.day)!.groups.join(", ")}</span>}{!session.synced && <span className="jv-faint"> · logged</span>}{session.unconfirmed && <span className="jv-faint"> · type unconfirmed</span>}</td>
        <td>{new Date(session.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</td>
        <td className="is-num">{session.minutes === null ? <span className="jv-faint">–</span> : whole(session.minutes) + " min"}</td>
        <td className="is-num">{show(session.avg)}</td><td className="is-num">{show(session.max)}</td><td className="is-num">{show(session.activeKcal)}</td><td className="is-num">{show(session.km, 2)}</td>
        {/* The lifts logged that day, one line each, the same line in every column. PR is the server's mark on the best entry of an exercise. */}
        {(lifts => [<td key="lift">{each(lifts, lift => <button type="button" className="jv-link" title={"Change " + lift.exerciseName} onClick={e => { e.stopPropagation(); edit(lift); }}>{lift.exerciseName}</button>)}</td>, <td key="kg" className="is-num">{each(lifts, lift => fixed(lift.weightKg % 1 ? 1 : 0)(lift.weightKg))}</td>,
          <td key="reps" className="is-num">{each(lifts, lift => lift.reps)}</td>, <td key="sets" className="is-num">{each(lifts, lift => lift.sets)}</td>,
          <td key="pr">{each(lifts, lift => lift.isBest ? <span className="jv-hl-pr">PR</span> : " ")}</td>])(record(session))}
        {/* A gym session changes the muscle logs of its day, a run or other logged activity its own log; a watch session on its own has nothing to change here. */}
        <td>{session.kind === "gym"
          ? (trained.get(session.day)?.logs ?? []).map(log => <div key={log.id} className="jv-hl-line">{pencil(log, "Change the muscles of " + localTime(log.startedAt))}</div>)
          : (workout => workout && pencil(workout, "Change the " + (session.kind === "run" ? "run" : "activity") + " of " + dayText(session.day, true)))(training.log.data?.items.find(workout => workout.id === session.logId))}</td>
      </tr>)}</tbody></table></Columns></div>}</Panel>;
}
const each = (lifts: Lift[], cell: (lift: Lift) => ReactNode) => lifts.map(lift => <div key={lift.id} className="jv-hl-line">{cell(lift)}</div>);

export function Runs() {
  const { today } = useHealth(), training = useTraining();
  const runs = training.sessions.filter(s => s.kind === "run" && s.km !== null && s.km > 0 && s.minutes !== null).slice(-20);
  const pace = runs.map(run => run.minutes! / run.km!), month = runs.filter(run => run.day >= addDays(today, -29));
  const paceText = (value: number) => Math.floor(value) + ":" + String(Math.round((value % 1) * 60) % 60).padStart(2, "0");
  if (!pending(training.workouts) && !training.workouts.error && !runs.length) return null;
  return <Panel title="Runs" sub={"last " + runs.length + " runs with a distance"} w={5} reads={training.reads}>{() => <>
    <Stats>
      <Stat label="Distance, 30 days" value={one(sum(month.map(run => run.km)))} unit="km" />
      <Stat label="Longest" value={one(Math.max(...runs.map(run => run.km!)))} unit="km" />
      <Stat label="Average pace" value={paceText(sum(runs.map(run => run.minutes)) / sum(runs.map(run => run.km)))} unit="/km" />
      {average(runs.map(run => run.avg)) !== null && <Stat label="Average heart rate" value={whole(average(runs.map(run => run.avg))!)} unit="bpm" />}
    </Stats>
    <Chart label="Pace of the last runs, minutes per kilometre" unit="min/km" format={paceText} min="auto" labels={runs.map(run => dayText(run.day, true) + " · " + two(run.km!) + " km")} axis={runs.map(run => dayText(run.day))}
      layers={[{ kind: "line", name: "Pace", colour: tone(2), values: pace }]} />
  </>}</Panel>;
}

export function Records({ edit }: { edit: (lift: Lift) => void }) {
  const { lifts, groups } = useStrength();
  const all: LiftEntry[] = groups.flatMap(group => group.entries).sort((a, b) => b.performedAt.localeCompare(a.performedAt));
  return <Panel title="Records" sub="every lift you logged" w={6} flush reads={[lifts]} fresh={lifts.data?.partial ? <span className="jv-fresh is-partial">Newest {all.length} shown</span> : undefined}>{() => !all.length
    ? <Empty icon={<Barbell aria-hidden="true" />} title="No lifts logged" />
    : <div className="jv-scroll jv-hl-tall"><Columns id="tabwidgets.3"><table className="jv-table"><thead><tr><th>Date</th><th>Lift</th><th>Set</th><th className="is-num">Est. 1RM</th><th className="is-num">Gain</th><th><span className="jv-sr">Change</span></th></tr></thead>
      <tbody>{all.map(lift => <tr key={lift.id}>
        <td>{dayText(lift.day)}</td><td><b>{lift.exerciseName}</b>{lift.isBest && <span className="jv-status jv-status--positive jv-hl-best" title={"Your best " + lift.exerciseName}><i className="jv-led" />Best</span>}</td><td>{setText(lift)} · {lift.sets} {lift.sets === 1 ? "set" : "sets"}{lift.vault === "pending" && <span className="jv-faint"> · vault copy pending</span>}</td>
        <td className="is-num">{whole(lift.max)} kg</td><td className="is-num is-dim">{lift.gain === null ? "first" : signed(lift.gain, one) + " kg"}</td>
        <td><button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Change " + lift.exerciseName + " of " + dayText(lift.day)} onClick={() => edit(lift)}><PencilSimple size={14} aria-hidden="true" /></button></td>
      </tr>)}</tbody></table></Columns></div>}</Panel>;
}

export function WorkoutLog({ edit, w }: { edit: (workout: Workout) => void; w: number }) {
  const { log } = useTraining(), view = useWindow(), [muscle, setMuscle] = useMusclePick();
  const items = filterWorkoutLog(log.data?.items ?? [], { from: view.from, to: view.to, muscle });
  // A group tapped in Workout types brings this list into view.
  useEffect(() => { if (muscle && takeMusclePick()) document.querySelector("[data-layout-panel=\"Workout log\"]")?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, [muscle]);
  // The panel keeps its layout key; its heading names what it lists.
  return <Panel title="Workout log" heading="Muscle log" sub={items.length + (items.length === 1 ? " entry" : " entries") + " · " + view.text} w={w} flush reads={[log]}
    fresh={log.data?.hasMore ? <span className="jv-fresh is-partial">Newest {log.data.items.length} loaded</span> : undefined}
    controls={muscle ? <button type="button" className="jv-chip jv-hl-filter" title="Show every entry" onClick={() => setMuscle("")}>{muscle}<X size={11} weight="bold" aria-hidden="true" /><span className="jv-sr">, remove the filter</span></button> : undefined}>{() => !items.length
    ? <Empty icon={<NotePencil aria-hidden="true" />} title={muscle ? "Nothing logged for " + muscle.toLowerCase() + " " + view.inPeriod : "No muscles logged " + view.inPeriod} />
    : <div className="jv-scroll jv-hl-tall">{items.map(workout => <button type="button" className="jv-hl-rowbtn" key={workout.id} aria-label={"Change the muscles of " + localTime(workout.startedAt)} onClick={() => edit(workout)}>
        <span><b>{workoutName(workout)}</b><small>{localTime(workout.startedAt)}{workout.vault === "pending" ? " · vault copy pending" : ""}</small></span>
        <em>{loggedKind(workout) === "run" && workout.durationMinutes != null ? workout.durationMinutes + " min" : ""}</em><PencilSimple size={14} aria-hidden="true" /></button>)}</div>}</Panel>;
}

export function GymNotes({ notes, open }: { notes: Note[]; open: (path: string, directory: string) => void }) {
  const [limit, setLimit] = usePageState("gymNotes", 16);
  const logs = notes.filter(note => mobileLog.test(note.id)).sort((a, b) => b.id.localeCompare(a.id));
  const place = usePanelPlace("Gym notes", 3, !!logs.length);
  if (!logs.length || place.hidden) return null;
  // The heading is a direct child so the live read check finds the first note under it.
  return <section className="jv-panel jv-hl-panel" data-layout-panel="Gym notes" data-w={3} data-size={sizeOf(place.w)} style={place.style} aria-label="Gym notes">
    {place.handles}
    <h2 className="jv-hl-head">Gym notes</h2>
    <div className="jv-panel__body jv-panel__body--flush"><div className="jv-scroll jv-hl-tall">{logs.slice(0, limit).map(note => {
      const [, date, hour, minute, kind] = note.id.match(mobileLog)!;
      return <button type="button" key={note.id} className="jv-hl-rowbtn" onClick={() => open(note.id, note.folder)}>
        <span><b>{sessionNames[kind] ?? note.title}</b><small>{localTime(date + "T" + hour + ":" + minute)}</small></span><CaretRight size={14} aria-hidden="true" /></button>;
    })}
      {logs.length > limit && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => setLimit(limit + 16)}>Earlier gym notes</button>}</div></div>
  </section>;
}

// Steps

export function EveryDay() {
  const { today } = useHealth(), steps = useMetric("step_count"), targets = useTraining().targets, view = useWindow();
  const year = valuesOf(steps.data?.items, "metric_date", view.year), values = view.cut(year), list = known(values), target = targets.data?.targets.dailySteps ?? null;
  const best = list.length ? values.indexOf(Math.max(...list)) : -1;
  const todayAt = view.year.indexOf(today), todaySteps = todayAt >= 0 ? year[todayAt] : null;
  // Today is still open, so it cannot break a run of days on target.
  const judged = target === null ? [] : view.year.map((day, i) => day === today && (year[i] ?? 0) < target ? null : (year[i] ?? 0) >= target).filter((v): v is boolean => v !== null), run = streaks(judged);
  return <Panel title="Every day" sub={view.text + (view.weekly ? " · weekly average" : "")} w={8} reads={[steps, targets]}>{() => !list.length
    ? <Empty icon={<Footprints aria-hidden="true" />} title={"No steps synced " + view.inPeriod} />
    : <>
      <Stats>
        {view.to === today && <Stat label="Today" tone={standing(todaySteps, target, { pace: dayPace() })} value={todaySteps === null ? null : whole(todaySteps)} />}
        <Stat label="Daily average" tone={standing(average(values), target)} value={whole(average(values)!)} />
        {target !== null && <Stat label="Days on target" tone={shareStanding(list.filter(v => v >= target).length, list.length)} value={list.filter(v => v >= target).length} unit={"of " + list.length} />}
        <Stat label="Best day" value={whole(values[best]!)} note={dayText(view.days[best], true)} />
        {target !== null && <><Stat label="Days in a row on target" value={run.current} /><Stat label="Longest run, last year" value={run.longest} unit="days" /></>}
      </Stats>
      <Chart label={"Steps per " + view.per + " against the daily target"} unit="steps" height={220} labels={view.labels} axis={view.axis} layers={[{ kind: "bars", series: [{ name: "Steps", colour: tone(1), values: view.fold(year) }] }]} compare={view.before(year)} legend
        goals={target === null ? [] : [{ value: target, label: "Target " + whole(target) }]} />
    </>}</Panel>;
}

export function EarlierWeeksPanel() {
  const model = useCatchUp("steps", 10), weekly = model.result?.weekly ?? null;
  const reached = weekly === null ? 0 : model.earlier.filter(week => sum(week.values) >= weekly).length;
  return <Panel title="Earlier weeks" sub={weekly === null ? undefined : "total against " + whole(weekly)} w={4} reads={model.reads}
    fresh={weekly === null ? undefined : <span className="jv-sub">{reached} of {model.earlier.length} reached</span>}>{() => weekly === null
    ? <Empty icon={<Footprints aria-hidden="true" />} title="No daily step target set">Set it in Settings, under Training targets.</Empty>
    : <EarlierWeeks weeks={model.earlier} weekly={weekly} steps bare />}</Panel>;
}

export function Distance() {
  const view = useWindow(), distance = useMetric("walking_running_distance"), flights = useMetric("flights_climbed");
  const parts = [{ name: "Walking and running", unit: "km a day", values: valuesOf(distance.data?.items.filter(row => row.unit === "m"), "metric_date", view.year).map(v => v === null ? null : v / 1000), format: one, total: " km " + view.within },
    { name: "Flights climbed", unit: "a day", values: valuesOf(flights.data?.items, "metric_date", view.year), format: whole, total: " flights " + view.within }]
    .map(part => ({ ...part, cut: view.cut(part.values) })).filter(part => known(part.cut).length);
  if (!pending(distance) && !pending(flights) && !parts.length) return null;
  return <Panel title="Distance and floors" sub={view.text} w={12} flush loading="chart" reads={[distance, flights]}>{() => <div className="jv-hl-thirds">{parts.map(part => <div key={part.name}>
    <Stat label={part.name} value={part.format(average(part.cut)!)} unit={part.unit} note={part.format(sum(part.cut)) + part.total} />
    <Chart label={part.name + " per " + view.per} unit={part.unit.replace(" a day", "")} format={part.format} height={140} labels={view.labels} axis={view.axis} layers={[{ kind: "bars", series: [{ name: part.name, colour: tone(1), values: view.fold(part.values) }] }]} />
  </div>)}</div>}</Panel>;
}

/** Every synced month of one measure. Selecting a month lists its entries. */
export function History({ metric, w = 12 }: { metric: Metric; w?: number }) {
  const { account } = useHealth(), [picked, setPicked] = usePageState<string | null>("history." + metric, null), info = metrics[metric];
  const report = useReport<HealthHistory>("healthHistory", { metric }, () => sampleHistory(metric), monthReport);
  const months = report.data?.months ?? [], at = months.findIndex(m => m.month === picked), selected = months[at];
  const per = metric === "training" ? "" : metric === "sleep" ? " a night" : " a day";
  return <Panel title="By month" sub={"all synced months · " + info.unit + per + " · select a month for its entries"} w={w} reads={[report]}>{() => !months.length
    ? <Empty icon={<Scales aria-hidden="true" />} title={"No " + info.label.toLowerCase() + " history yet"} />
    : <>
      <Chart label={info.label + " per month"} unit={info.unit + per} format={metric === "sleep" ? one : whole} height={150} labels={months.map(m => monthName(m.month))} axis={months.map(m => monthName(m.month, true))}
        layers={[{ kind: "bars", series: [{ name: info.label, colour: tone(1), values: months.map(m => quantity(metric, m)) }] }]} picked={at < 0 ? null : at} onPick={i => setPicked(months[i].month === picked ? null : months[i].month)}
        note={i => <div><i className="jv-key" style={{ background: "transparent" }} /><span>Recorded</span><b>{months[i].days} {metric === "sleep" ? "nights" : "days"}</b></div>} />
      <div className="jv-hl-months" role="group" aria-label="Month">{months.slice(-18).map(m => <button type="button" key={m.month} className="jv-chip" aria-pressed={m.month === picked} onClick={() => setPicked(m.month === picked ? null : m.month)}>{monthName(m.month, true)} {m.month.slice(0, 4)}</button>)}</div>
      {selected && <><div className="jv-hl-subhead">{monthName(selected.month)}<span className="jv-sub">{selected.days} recorded {metric === "sleep" ? "nights" : "days"}{metric === "training" && selected.activeKcal != null ? " · " + whole(selected.activeKcal) + " workout kcal" : ""}</span></div>
        <HealthReadings key={selected.month} account={account} metric={metric} month={selected.month} /></>}
    </>}</Panel>;
}

// Sleep

export function Night() {
  const sleep = useRows("daily.health.sleep"), goal = useSleepGoal(useHealth().account);
  const nights = (sleep.data?.items ?? []).filter(row => typeof sleepHours(row) === "number").sort((a, b) => String(a.sleep_date).localeCompare(String(b.sleep_date)));
  const [picked, setPicked] = usePageState<string | null>("night", null), found = nights.findIndex(row => row.sleep_date === picked), at = found < 0 ? nights.length - 1 : found, night = nights[at];
  const hours = (v: unknown) => typeof v === "number" ? v : null, time = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : null;
  const asleep = night ? sleepHours(night) as number : 0, day = night ? String(night.sleep_date).slice(0, 10) : "";
  return <Panel title="Night" sub={night ? "woke on " + dayText(day, true) : undefined} w={5} reads={[sleep]}
    controls={night && <Stepper what="night" label={at === nights.length - 1 ? "Latest" : dayText(day)} previous={at > 0 ? () => setPicked(String(nights[at - 1].sleep_date)) : undefined} next={at < nights.length - 1 ? () => setPicked(String(nights[at + 1].sleep_date)) : undefined} />}>{() => !night
    ? <Empty icon={<Moon aria-hidden="true" />} title="No sleep synced in the last year" />
    : <>
      <Stats>
        <Stat label="Asleep" tone={standing(asleep, goal, { near: .85 })} value={hoursText(asleep)} note={goal === null ? undefined : asleep >= goal ? "on target" : length((goal - asleep) * 60) + " short of " + hoursText(goal)} />
        {time(night.sleep_start) && time(night.sleep_end) && <Stat label="In bed" value={time(night.sleep_start) + " – " + time(night.sleep_end)} note={hours(night.in_bed_hours) === null ? undefined : hoursText(hours(night.in_bed_hours)!)} />}
        {hours(night.awake_hours) !== null && <Stat label="Awake" value={length(hours(night.awake_hours)! * 60)} />}
      </Stats>
      <Split label="Sleep by stage" parts={[{ name: "Deep", colour: tone(1), value: hours(night.deep_hours) }, { name: "Core", colour: tone(2), value: hours(night.core_hours ?? night.light_hours) }, { name: "REM", colour: tone(3), value: hours(night.rem_hours) }, { name: "Awake", colour: tone(6), value: hours(night.awake_hours) }]
        .map(part => ({ ...part, text: part.value === null ? "" : hoursText(part.value) }))} />
    </>}</Panel>;
}

export function BedtimeWake() {
  const sleep = useRows("daily.health.sleep"), view = useWindow();
  // Hours from the midnight of the wake date: a bedtime before midnight is negative.
  const clock = (field: string) => view.cut(view.year.map(day => {
    const row = sleep.data?.items.find(item => String(item.sleep_date).slice(0, 10) === day), at = row ? Date.parse(String(row[field])) : NaN;
    return Number.isFinite(at) ? (at - new Date(day + "T00:00:00").getTime()) / 3_600_000 : null;
  }));
  const bed = clock("sleep_start"), wake = clock("sleep_end"), beds = known(bed), mean = average(bed);
  const spread = mean === null ? null : Math.sqrt(sum(beds.map(v => (v - mean) ** 2)) / beds.length) * 60;
  const fold = (values: (number | null)[]) => view.weekly ? view.fold([...view.year.slice(0, view.first).map(() => null), ...values]) : values;
  return <Panel title="Bedtime and wake" sub={beds.length + " nights"} w={4} reads={[sleep]}>{() => !beds.length
    ? <Empty icon={<Moon aria-hidden="true" />} title={"No bedtimes synced " + view.inPeriod} />
    : <>
      <Stats><Stat label="Bedtime" value={clockOf(mean!)} /><Stat label="Wake" value={average(wake) === null ? null : clockOf(average(wake)!)} /><Stat label="Bedtime varies by" value={"± " + whole(spread!)} unit="min" /></Stats>
      <Chart label={"Bedtime to wake per " + (view.weekly ? "week" : "night")} unit="" format={clockOf} flip min="auto" step={2} labels={view.labels} axis={view.axis} layers={[{ kind: "range", name: "In bed", colour: tone(2), from: fold(bed), to: fold(wake) }]} />
    </>}</Panel>;
}

export function ByWeekday() {
  const sleep = useRows("daily.health.sleep"), view = useWindow(), goal = useSleepGoal(useHealth().account);
  const values = view.cut(valuesOf(sleep.data?.items, "sleep_date", view.year, sleepHours)), names = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const means = names.map((_, weekday) => average(values.filter((_, i) => (new Date(view.days[i] + "T12:00:00").getDay() + 6) % 7 === weekday)));
  return <Panel title="By weekday" sub={"average · " + view.text} w={4} reads={[sleep]}>{() => !known(means).length
    ? <Empty icon={<Moon aria-hidden="true" />} title={"No sleep synced " + view.inPeriod} />
    : <Chart label="Average sleep per weekday" unit="h" format={one} step={2} labels={names} axis={names.map(name => name.slice(0, 3))} layers={[{ kind: "bars", series: [{ name: "Asleep", colour: tone(2), values: means }] }]} goals={goal === null ? [] : [{ value: goal, label: "Target " + one(goal) + " h" }]} />}</Panel>;
}

export function SleepTrend() {
  const { today, account } = useHealth(), sleep = useRows("daily.health.sleep"), view = useWindow(), goal = useSleepGoal(account);
  const year = valuesOf(sleep.data?.items, "sleep_date", view.year, sleepHours), values = view.cut(year), list = known(values);
  const week = view.year.map((day, i) => day >= weekStart(today) ? year[i] : null).filter((v): v is number => v !== null), owed = goal === null ? 0 : goal * week.length - sum(week);
  return <Panel title="Trend" sub={"7-night average · " + view.text} w={5} reads={[sleep]}>{() => !list.length
    ? <Empty icon={<Moon aria-hidden="true" />} title={"No sleep synced " + view.inPeriod} />
    : <>
      <Stats>
        <Stat label="Average" tone={standing(average(values), goal, { near: .85 })} value={hoursText(average(values)!)} />
        {goal !== null && <><Stat label="Nights on target" tone={shareStanding(list.filter(v => v >= goal).length, list.length)} value={list.filter(v => v >= goal).length} unit={"of " + list.length} />
          <Stat label={owed >= 0 ? "Sleep owed this week" : "Sleep ahead this week"} tone={week.length ? standing(sum(week), goal * week.length, { near: .85 }) : null} value={week.length ? length(Math.abs(owed) * 60) : null} note={week.length ? week.length + (week.length === 1 ? " night" : " nights") + " so far" : "no night yet"} /></>}
      </Stats>
      <Chart label="Seven-night average of sleep" unit="h" format={one} min="auto" labels={view.days.map(day => dayText(day, true))} axis={view.days.map(day => dayText(day))}
        layers={[{ kind: "line", name: "7-night average", colour: tone(2), values: view.cut(rolling(year, 7)) }]} compare={view.before(rolling(year, 7))} legend goals={goal === null ? [] : [{ value: goal, label: "Target " + one(goal) + " h" }]} />
    </>}</Panel>;
}

export function Goals({ metric }: { metric: "sleep" | "nutrition" }) {
  const { account } = useHealth();
  return <Panel title="Chart goals" sub="drawn on these charts" w={3}>{() => <details className="jv-hl-goals" open><summary>Change the goals</summary><ChartGoals metric={metric} account={account} /></details>}</Panel>;
}

// Nutrition

export function LoggedYear() {
  const { today } = useHealth(), energy = useEnergy(), logged = energy.eaten.map(v => v === null ? null : 1), count = known(logged).length;
  const run = streaks(logged.map(v => v !== null)), stretches = logged.filter((v, i) => v !== null && (logged[i - 1] ?? null) === null).length;
  const lastAt = lastKnown(logged), last = lastAt < 0 ? null : energy.year[lastAt], week = energy.year.filter((day, i) => day >= weekStart(today) && logged[i]).length;
  return <Panel title="Logged days" sub="53 weeks · a day without a log is empty, never zero" w={12} reads={energy.reads}
    fresh={count > 0 && (last === null || last < addDays(today, -7)) ? <span className="jv-status jv-status--idle"><i className="jv-hl-ring" />Not logging now</span> : undefined}>{() => !count
    ? <Empty icon={<BowlFood aria-hidden="true" />} title="No nutrition logged in the last year">Log a meal and the day appears here.</Empty>
    : <>
      <DayGrid days={energy.year} values={logged} today={today} label="Days with a nutrition log, last year" describe={i => dayText(energy.year[i], true) + (logged[i] ? " · " + whole(energy.eaten[i]!) + " kcal eaten" : " · not logged")} />
      <Stats><Stat label="Logged days" value={count} unit={"of " + energy.year.length} /><Stat label="Stretches" value={stretches} /><Stat label="Longest stretch" value={run.longest} unit="days" />
        <Stat label="Last log" value={last ? dayText(last) : null} /><Stat label="Logged this week" value={week} unit="days" /></Stats>
    </>}</Panel>;
}

export function LoggedDays() {
  const energy = useEnergy(), view = useWindow(), protein = energy.nutrient("protein_grams"), carbs = energy.nutrient("carbohydrates_grams"), fat = energy.nutrient("fat_grams");
  const rows = view.year.map((day, i) => ({ day, i })).slice(view.first, view.end).filter(row => energy.eaten[row.i] !== null).reverse();
  const cell = (value: number | null, unit = "") => value === null ? <span className="jv-faint">–</span> : whole(value) + unit;
  return <Panel title="Days you logged" sub={rows.length + " " + view.inPeriod + " · newest first"} w={7} flush reads={energy.reads}>{() => !rows.length
    ? <Empty icon={<BowlFood aria-hidden="true" />} title={"No nutrition logged " + view.inPeriod} />
    : <div className="jv-scroll jv-hl-tall"><Columns id="tabwidgets.4"><table className="jv-table"><thead><tr><th>Date</th><th className="is-num">Eaten kcal</th><th className="is-num">Burned kcal</th><th className="is-num">Deficit kcal</th><th className="is-num">Protein</th><th className="is-num">Carbs</th><th className="is-num">Fat</th></tr></thead>
      <tbody>{rows.map(({ day, i }) => <tr key={day}><td>{dayText(day, true)}</td><td className="is-num"><b>{cell(energy.eaten[i])}</b></td><td className="is-num">{cell(energy.burned[i])}</td>
        <td className="is-num">{energy.deficit[i] === null ? <span className="jv-faint">–</span> : signed(energy.deficit[i]!, whole)}</td><td className="is-num">{cell(protein[i], " g")}</td><td className="is-num">{cell(carbs[i], " g")}</td><td className="is-num">{cell(fat[i], " g")}</td></tr>)}</tbody></table></Columns></div>}</Panel>;
}

export function OnLoggedDays() {
  const energy = useEnergy(), view = useWindow(), body = useBody(), carbGoal = useChartGoal("Carbohydrates"), fatGoal = useChartGoal("Fat");
  const mean = (values: (number | null)[]) => average(view.cut(values)), eaten = mean(energy.eaten), protein = mean(energy.nutrient("protein_grams")), carbs = mean(energy.nutrient("carbohydrates_grams")), fat = mean(energy.nutrient("fat_grams"));
  const deficitTarget = energy.deficitTarget, judged = view.cut(energy.year.map((_, i) => energy.eaten[i] === null || energy.budget[i] === null ? null : energy.eaten[i]! <= energy.budget[i]!));
  const budgetMean = mean(energy.budget.map((v, i) => energy.eaten[i] === null ? null : v));
  // Calories, carbohydrates and fat are limits to stay under; protein is a floor to reach.
  const rows = [{ name: "Calories", value: eaten, target: budgetMean, unit: "kcal", lower: true }, { name: "Protein", value: protein, target: energy.proteinTarget, unit: "g", lower: false }, { name: "Carbs", value: carbs, target: carbGoal, unit: "g", lower: true }, { name: "Fat", value: fat, target: fatGoal, unit: "g", lower: true }].filter(row => row.value !== null)
    .map(row => ({ ...row, tone: standing(row.value, row.target, { lower: row.lower, near: row.lower ? .9 : .8 }) }));
  const within = judged.filter(v => v === true).length, judgedDays = judged.filter(v => v !== null).length;
  return <Panel title="On the days you logged" sub={"averages · " + view.heading} w={5} loading="tiles" reads={[...energy.reads, ...body.reads]}>{() => eaten === null
    ? <Empty icon={<BowlFood aria-hidden="true" />} title={"No nutrition logged " + view.inPeriod} />
    : <>
      <div className="jv-hl-bars">{rows.map(row => <div key={row.name}><span>{row.name}</span>
        <i className={"jv-kpi__bar" + (row.tone ? " is-" + row.tone : "")} role="img" aria-label={row.target ? Math.round(row.value! / row.target * 100) + "% of target" + (row.tone ? ", " + standingWord(row.tone, row.lower) : "") : "No target"}><i style={{ "--v": row.target ? Math.min(100, row.value! / row.target * 100) : 0 } as React.CSSProperties} /></i>
        <b>{whole(row.value!)}<small className="jv-unit">{row.target ? "/ " + whole(row.target) + " " : ""}{row.unit}</small></b></div>)}</div>
      {protein !== null && carbs !== null && fat !== null && <Split label="Share of energy by macro" parts={[{ name: "Protein", colour: tone(1), value: protein * 4 }, { name: "Carbs", colour: tone(2), value: carbs * 4 }, { name: "Fat", colour: tone(3), value: fat * 9 }]
        .map(part => ({ ...part, text: Math.round(part.value / (protein * 4 + carbs * 4 + fat * 9) * 100) + "%" }))} />}
      <Stats>
        {protein !== null && body.latest !== null && <Stat label="Protein per kg" value={two(protein / body.latest)} unit="g" />}
        <Stat label="Average deficit" tone={standing(mean(energy.deficit), deficitTarget)} value={mean(energy.deficit) === null ? null : signed(mean(energy.deficit)!, whole)} unit="kcal" />
        {known(judged as (number | null)[]).length > 0 && <Stat label="Days within budget" tone={shareStanding(within, judgedDays)} value={within} unit={"of " + judgedDays} />}
      </Stats>
    </>}</Panel>;
}

export function BudgetToday() {
  const { today } = useHealth(), progress = useHealthProgress({ period: "day" });
  const report = useReport<Budget>("nutritionBudget", {}, sampleBudget, value => budgetReport(value) && value.localDate === today);
  // Today's figures are the progress budget, the same as on Home.
  const served = progress.data?.today === today ? progress.data.todayBudget : null;
  const data = report.data && { ...report.data, kcal: served?.kcal ?? report.data.kcal, protein: served?.protein ?? report.data.protein };
  const kcal = (value: number | null) => value === null || value === undefined ? "–" : whole(value) + " kcal";
  return <Panel title="Energy budget" sub={data ? dayText(data.localDate, true) : undefined} w={3} loading="tiles" reads={[report]}>{() => data && <>
    <Stat lower tone={standing(data.kcal.eatenKcal, data.kcal.allowanceKcal, { lower: true, near: .9 })} label={data.kcal.remainingKcal !== null && data.kcal.remainingKcal < 0 ? "Over the allowance" : "Remaining"} value={data.kcal.remainingKcal === null ? null : whole(Math.abs(data.kcal.remainingKcal))} unit="kcal" />
    <dl className="jv-hl-pairs">{([["Resting target", "restingKcal"], ["Active", "activeKcal"], ["Deficit target", "deficitKcal"], ["Allowance", "allowanceKcal"], ["Logged", "eatenKcal"]] as const).map(([label, key]) => <div key={key}><dt>{label}</dt><dd>{kcal(data.kcal[key])}</dd></div>)}
      {data.protein && <div><dt>Protein remaining</dt><dd>{data.protein.remainingGrams === null ? "–" : (data.protein.state === "partial" ? "up to " : "") + whole(data.protein.remainingGrams) + " g"}</dd></div>}</dl>
    {data.protein && data.protein.unknownProteinMeals > 0 && <p className="jv-sub jv-hl-wrap">Some logged meals have no protein measurement.</p>}
  </>}</Panel>;
}

export function Meals() {
  const valid = (page: MealPage) => listReport(page) && page.items.every(meal =>
    typeof meal?.id === "string" && typeof meal.name === "string" && typeof meal.occurredAt === "string");
  const report = useReport<MealPage>("mealLog", {}, sampleMeals, valid);
  const [later, setLater] = useState<{ after?: MealPage; items: Meal[]; next: MealPage["next"] }>();
  const extra = later?.after === report.data ? later : undefined;
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const cursor = extra ? extra.next : report.data?.next;
  async function more() {
    if (!cursor || !window.jarvisWindow || busy) return;
    setBusy(true); setError("");
    try {
      const page = await window.jarvisWindow.workspace<MealPage>("mealLog", { beforeAt: cursor.occurredAt, beforeId: cursor.id });
      if (!valid(page)) throw new Error("Could not read meal history.");
      setLater({ after: report.data, items: [...(extra?.items ?? []), ...page.items], next: page.next });
    } catch (e) { setError(e instanceof Error ? e.message : "Could not load earlier meals."); } finally { setBusy(false); }
  }
  const meals = [...(report.data?.items ?? []), ...(extra?.items ?? [])], grams = (value?: number | null) => value == null ? <span className="jv-faint">–</span> : whole(value) + " g";
  return <Panel title="Meals" sub="newest first" w={6} flush reads={[report]}>{() => !meals.length
    ? <Empty icon={<BowlFood aria-hidden="true" />} title="No meals logged" />
    : <div className="jv-scroll jv-hl-tall"><Columns id="tabwidgets.5"><table className="jv-table"><thead><tr><th>Meal</th><th>When</th><th className="is-num">Calories</th><th className="is-num">Protein</th><th className="is-num">Carbs</th><th className="is-num">Fat</th></tr></thead>
      <tbody>{meals.map(meal => <tr key={meal.id}><td className="is-main">{meal.name}</td><td className="is-dim">{localTime(meal.occurredAt)}</td><td className="is-num">{meal.kcal == null ? <span className="jv-faint">–</span> : whole(meal.kcal) + " kcal"}</td><td className="is-num">{grams(meal.protein)}</td><td className="is-num">{grams(meal.carbs)}</td><td className="is-num">{grams(meal.fat)}</td></tr>)}</tbody></table></Columns>
      {error && <p className="jv-sub jv-hl-pad" role="alert">{error}</p>}
      {cursor && <p className="jv-hl-pad"><button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={() => void more()}>Earlier meals</button></p>}</div>}</Panel>;
}

// Body

export function BodyChart({ part }: { part: typeof bodyParts[number] }) {
  const body = useBody(), view = useWindow(), values = view.cut(body[part.id]), list = known(values), line = lineOf(body[part.id], view.cut);
  const first = values.findIndex(v => v !== null), last = lastKnown(values), change = list.length > 1 ? list.at(-1)! - list[0] : null, unit = part.id === "fat" ? " points" : " kg";
  return <Panel title={part.name} sub={(part.id === "lean" && body.calculated ? "calculated from weight and body fat · " : "") + view.text} w={4} reads={body.reads} foot={leftOut(body.out[part.id].filter(i => i >= view.first && i < view.end), body.year)}>{() => !list.length
    ? <Empty icon={<Scales aria-hidden="true" />} title={part.id === "weight" ? "No weigh-in " + view.inPeriod : part.name + " is not synced " + view.inPeriod} />
    : <>
      <Stats><Stat label="Now" value={part.format(list.at(-1)!)} unit={part.unit} note={dayText(view.days[last])} />
        <Stat label="Change" value={change === null ? null : signed(change, one)} unit={unit.trim()} />
        <Stat label="Pace a week" value={change === null || last === first ? null : signed(change / ((last - first) / 7), two)} unit={unit.trim()} /></Stats>
      {known(line).length > 1 ? <Chart label={part.name + " " + view.inPeriod} unit={part.unit} format={one} min="auto" labels={view.days.map(day => dayText(day, true))} axis={view.days.map(day => dayText(day))}
        layers={[{ kind: "line", name: part.name, colour: tone(1), values: line, area: true }]} note={i => values[i] === null ? <div><i className="jv-key" style={{ background: "transparent" }} /><span>No reading this day</span></div> : null} />
        : <p className="jv-sub">One reading in this period.</p>}
    </>}</Panel>;
}

export function Composition() {
  const body = useBody(), months = [...new Set(body.year.map(day => day.slice(0, 7)))];
  const mean = (values: (number | null)[], month: string) => average(values.filter((_, i) => body.year[i].startsWith(month)));
  const lean = months.map(month => mean(body.lean, month)), fat = months.map(month => { const weight = mean(body.weight.map((v, i) => body.lean[i] === null ? null : v), month), slim = mean(body.lean, month); return weight === null || slim === null ? null : weight - slim; });
  const view = useWindow(), cutLean = known(view.cut(body.lean)), weights = view.cut(body.weight.map((v, i) => body.lean[i] === null ? null : v)), cutWeight = known(weights);
  const leanChange = cutLean.length > 1 ? cutLean.at(-1)! - cutLean[0] : null, weightChange = cutWeight.length > 1 ? cutWeight.at(-1)! - cutWeight[0] : null;
  if (!body.reads.some(pending) && !known(lean).length) return null;
  return <Panel title="What the weight is made of" sub={"lean mass and fat mass per month" + (body.calculated ? " · calculated" : "")} w={7} reads={body.reads}>{() => <>
    {leanChange !== null && weightChange !== null && <Stats>
      <Stat label={"Weight, " + view.heading} value={signed(weightChange, one)} unit="kg" /><Stat label="Of it fat" value={signed(weightChange - leanChange, one)} unit="kg" /><Stat label="Of it lean mass" value={signed(leanChange, one)} unit="kg" /></Stats>}
    <Legend items={[{ name: "Lean mass", colour: tone(2) }, { name: "Fat mass", colour: tone(1) }]} />
    <Chart label="Lean mass and fat mass per month" unit="kg" format={one} labels={months.map(month => monthName(month))} axis={months.map(month => monthName(month, true))}
      layers={[{ kind: "bars", series: [{ name: "Lean mass", colour: tone(2), values: lean }, { name: "Fat mass", colour: tone(1), values: fat }] }]} />
  </>}</Panel>;
}

