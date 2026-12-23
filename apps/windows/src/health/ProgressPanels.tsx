import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { Barbell, CaretDown, CaretRight } from "@phosphor-icons/react";
import { Chart, Spark } from "../design/charts";
import { Empty } from "../design/Widget";
import { useChartGoal } from "../ui/ChartGoals";
import { dayKey } from "../home/home-data.mjs";
import { number, sessionName } from "../chat/health-data";
import { fixed, tone, whole } from "./health-charts";
import { Panel, dayText, known, signed, useBody, useTraining, useWindow } from "./HealthParts";
import { useHealth, useLifts, useMetric, useRows, useTrainingTargets, useWorkoutLog, valuesOf, yearOf } from "./health-read";
import { useEnergy } from "./OverviewWidgets";
import { bodyHeadline, briefing, budgets, compare, direction, fatMass, habit, matchedSets, trainedMuscles } from "./health-progress.mjs";

/** The metric name a muscle-mass reading arrives under. Lean mass is a different measure and never stands in for it. */
export const MUSCLE_METRIC = "muscle_mass";

const one = fixed(1);
const hoursShort = (v: number) => { const m = Math.round(v * 60); return Math.floor(m / 60) + "h " + String(m % 60).padStart(2, "0") + "m"; };

/** Every daily series the progress view compares, one value per day of the loaded year. */
function useProgress() {
  const { today } = useHealth();
  const body = useBody(), muscleRead = useMetric(MUSCLE_METRIC), energy = useEnergy();
  const steps = useMetric("step_count"), sleep = useRows("daily.health.sleep");
  const year = useMemo(() => yearOf(today), [today]);
  const series = useMemo(() => ({
    muscle: valuesOf(muscleRead.data?.items.filter(row => row.unit === "kg"), "metric_date", year),
    steps: valuesOf(steps.data?.items, "metric_date", year),
    sleep: valuesOf(sleep.data?.items, "sleep_date", year, row => row.total_sleep_hours ?? row.asleep_hours),
  }), [muscleRead.data, steps.data, sleep.data, year]);
  return {
    year, weight: body.weight, fat: body.fat, lean: body.lean, calculatedLean: body.calculated, fatKg: fatMass(body.weight, body.fat),
    ...series, active: energy.active, eaten: energy.eaten, protein: energy.nutrient("protein_grams"),
    restingTarget: energy.restingTarget, deficitTarget: energy.deficitTarget, proteinTarget: energy.proteinTarget,
    bodyReads: [...body.reads, muscleRead], habitReads: [steps, sleep, ...energy.reads],
  };
}

function Briefing() {
  const { today } = useHealth();
  const data = useProgress(), training = useTraining(), targets = useTrainingTargets(), sleepTarget = useChartGoal("Sleep");
  return <Panel title="Health Briefing" w={12} loading="table" reads={[...data.bodyReads, ...data.habitReads, ...training.reads, targets]} sub="last 7 days against the 7 before">{() => {
    const report = briefing({
      today, year: data.year, weight: data.weight, fat: data.fat, muscle: data.muscle, eaten: data.eaten, protein: data.protein, steps: data.steps, sleep: data.sleep,
      sessions: training.sessions, proteinTarget: data.proteinTarget, stepTarget: targets.data?.targets.dailySteps ?? null, sleepTarget,
    });
    return <details className="jv-hp-brief">
      <summary><span><b>{report.headline}</b>{report.gaps.length > 0 && <small>{report.gaps.length === 1 ? "1 data gap" : report.gaps.length + " data gaps"}</small>}</span><CaretDown size={14} aria-hidden="true" /></summary>
      <p className="jv-sub">{dayText(report.week.from)} – {dayText(report.week.to)} compared with {dayText(report.before.from)} – {dayText(report.before.to)}. Today is left out.</p>
      <div className="jv-hp-brief__grid">{report.sections.map(section => <section key={section.title} aria-label={section.title}>
        <h4>{section.title}</h4>
        {section.lines.length ? <ul>{section.lines.map(line => <li key={line}>{line}</li>)}</ul> : <p className="jv-faint">Nothing recorded</p>}
        {section.gaps.length > 0 && <ul className="jv-hp-gaps" aria-label={section.title + " data gaps"}>{section.gaps.map(gap => <li key={gap}>{gap}</li>)}</ul>}
      </section>)}</div>
    </details>;
  }}</Panel>;
}

type Card = { name: string; values: (number | null)[]; unit: string; points?: string; good?: "up" | "down" };

function BodyProgress() {
  const { span } = useHealth();
  const data = useProgress(), view = useWindow();
  const cards: Card[] = [
    { name: "Fat mass", values: data.fatKg, unit: "kg", good: "down" },
    { name: "Muscle mass", values: data.muscle, unit: "kg", good: "up" },
    { name: "Weight", values: data.weight, unit: "kg" },
    { name: "Body fat", values: data.fat, unit: "%", points: "pts", good: "down" },
  ];
  const stats = cards.map(card => ({ ...card, stat: compare(view.cut(card.values), view.earlier(card.values)) }));
  const readings = view.days.map((day, i) => {
    const at = view.first + i;
    return { day, weight: data.weight[at], fat: data.fat[at], fatKg: data.fatKg[at], muscle: data.muscle[at], lean: data.lean[at] };
  }).filter(row => [row.weight, row.fat, row.muscle, row.lean].some(v => v !== null && v !== undefined)).reverse();
  const cell = (v: number | null | undefined) => v === null || v === undefined ? <span className="jv-faint">–</span> : one(v);
  return <Panel title="Body" heading={bodyHeadline(stats[0].stat, stats[1].stat, String(span))} w={12} flush loading="chart" reads={data.bodyReads}
    sub={span === "day" ? undefined : view.previous ? "average readings · dashed is " + view.previous.name.toLowerCase() : "average readings · no earlier period loaded"}>{() => <>
    <div className="jv-hp-cards">{stats.map(card => {
      const { value, previous, delta, count } = card.stat, moved = direction(delta);
      const good = moved === null || moved === "steady" || !card.good ? "" : moved === card.good ? " is-good" : " is-bad";
      return <article key={card.name} className="jv-hp-card" aria-label={card.name}>
        <span>{card.name}</span>
        <b className="num-md">{value === null ? "–" : one(value)}{value !== null && <small className="jv-unit">{card.unit}</small>}</b>
        {value === null ? <em>{span === "day" ? "No reading this day" : "No reading " + view.inPeriod}</em>
          : span === "day" ? <em>{previous === null ? "No reading the day before" : "Previous " + one(previous) + " " + card.unit}</em>
            : delta === null ? <em>{count === 1 ? "1 reading" : count + " readings"} · nothing to compare</em>
              : <em><span className={"jv-delta" + (moved === "steady" ? "" : moved === "up" ? " is-up" : " is-down") + good}>{moved === "steady" ? "Steady" : signed(delta, one) + " " + (card.points ?? card.unit)}</span></em>}
        <Spark data={view.cut(card.values)} compare={view.earlier(card.values)} connect stretch height={36} width={160}
          label={card.name + " " + view.inPeriod + (view.previous ? ", dashed " + view.previous.name.toLowerCase() : "")} />
      </article>;
    })}</div>
    <details className="jv-hp-sources"><summary>Scale readings and sources</summary>
      <p className="jv-sub">Fat mass is weight × body fat from the same day. Lean mass{data.calculatedLean ? " (calculated here)" : ""} includes more than muscle, so it is shown separately and never counted as muscle. Missing readings stay blank.</p>
      {readings.length ? <div className="jv-scroll"><table className="jv-table"><thead><tr><th>Day</th><th className="is-num">Weight kg</th><th className="is-num">Body fat %</th><th className="is-num">Fat mass kg</th><th className="is-num">Muscle mass kg</th><th className="is-num">Lean mass kg</th></tr></thead>
        <tbody>{readings.map(row => <tr key={row.day}><td>{dayText(row.day, true)}</td><td className="is-num">{cell(row.weight)}</td><td className="is-num">{cell(row.fat)}</td><td className="is-num">{cell(row.fatKg)}</td><td className="is-num">{cell(row.muscle)}</td><td className="is-num">{cell(row.lean)}</td></tr>)}</tbody></table></div>
        : <p className="jv-sub">No scale readings {view.inPeriod}.</p>}
    </details>
  </>}</Panel>;
}

type HabitKey = "active" | "protein" | "steps" | "sleep";

function DailyHabits({ onDay }: { onDay: (day: string) => void }) {
  const { span } = useHealth();
  const data = useProgress(), view = useWindow();
  const [picked, setPicked] = useState<HabitKey>("active");
  const single = span === "day";
  const metrics: { id: HabitKey; name: string; values: (number | null)[]; unit: string; format: (v: number) => string; total: boolean }[] = [
    { id: "active", name: "Active kcal", values: data.active, unit: "kcal", format: whole, total: true },
    { id: "protein", name: "Protein", values: data.protein, unit: "g", format: whole, total: false },
    { id: "steps", name: "Steps", values: data.steps, unit: "steps", format: whole, total: true },
    { id: "sleep", name: "Sleep", values: data.sleep, unit: "h", format: hoursShort, total: false },
  ];
  const chosen = metrics.find(metric => metric.id === picked)!;
  // The same formula as Home and the server: resting target + active − deficit goal.
  const budget = budgets(data.active, data.restingTarget, data.deficitTarget);
  const eaten = habit(view.cut(data.eaten));
  // Budget only counts the days with logged meals, so it compares like with like.
  const onLogged = habit(view.cut(data.eaten).map((v, i) => v === null ? null : view.cut(budget)[i] ?? null));
  const summary = (metric: typeof metrics[number]) => {
    const stat = habit(view.cut(metric.values));
    if (stat.perDay === null) return { value: null, note: metric.id === "protein" ? "No meals logged" : "Not recorded" };
    if (single) return { value: metric.format(stat.perDay), note: metric.id === "sleep" ? "last night" : "this day" };
    if (metric.total) return { value: metric.format(stat.sum!), note: metric.format(stat.perDay) + " a day" };
    return { value: metric.format(stat.perDay), note: metric.id === "protein" ? stat.known + " of " + stat.days + " days logged" : "average a night" };
  };
  return <Panel title="Daily habits" w={12} flush loading="chart" reads={data.habitReads}
    foot={<span>Missing meals are excluded. Workout calories are part of active calories.</span>}>{() => {
    const series = view.fold(chosen.values);
    const at = view.first;
    return <>
      <div className="jv-hp-metrics" role="group" aria-label="Habit to chart" data-control="choice">{metrics.map(metric => {
        const { value, note } = summary(metric);
        return <button type="button" key={metric.id} aria-pressed={picked === metric.id} onClick={() => setPicked(metric.id)}>
          <span>{metric.name}</span><b className="num-md">{value ?? "–"}{value !== null && metric.id !== "sleep" && <small className="jv-unit">{metric.id === "steps" ? "" : metric.unit}</small>}</b><em>{note}</em>
        </button>;
      })}</div>
      {single ? <p className="jv-hp-day">{(() => {
        const resting = data.restingTarget, active = data.active[at] ?? null, deficit = data.deficitTarget, day = data.eaten[at] ?? null;
        if (resting === null || deficit === null) return "No budget: set a resting target and deficit goal in Settings.";
        if (active === null) return "No budget yet: no active calories synced for this day.";
        return "Resting " + whole(resting) + " + active " + whole(active) + " − deficit " + whole(deficit) + " = " + whole(budget[at]!) + " kcal budget" + (day === null ? " · no meals logged" : " · eaten " + whole(day) + " kcal");
      })()}</p> : <>
        <div className="jv-hp-chart">{known(series).length ? <Chart choice={false} height={150} label={chosen.name + " per " + view.per + " " + view.inPeriod} unit={chosen.unit} format={chosen.format}
          labels={view.labels} axis={view.axis} layers={[{ kind: "bars", series: [{ name: chosen.name, colour: tone(1), values: series }] }]}
          onPick={view.weekly ? undefined : i => onDay(view.days[i])} />
          : <p className="jv-sub">No {chosen.name.toLowerCase()} recorded {view.inPeriod}.</p>}</div>
        <dl className="jv-hp-eaten">
          <div><dt>Calories eaten</dt><dd>{eaten.sum === null ? "–" : whole(eaten.sum) + " kcal"}<small>{eaten.known} of {eaten.days} days logged</small></dd></div>
          <div><dt>Budget on logged days</dt><dd>{onLogged.sum === null ? "–" : whole(onLogged.sum) + " kcal"}</dd></div>
          <div><dt>Left after deficit goal</dt><dd>{onLogged.sum === null || eaten.sum === null || onLogged.known !== eaten.known ? "–" : signed(onLogged.sum - eaten.sum, whole) + " kcal"}</dd></div>
        </dl>
      </>}
    </>;
  }}</Panel>;
}

// Half a figure is drawn and mirrored; the shapes follow the approved design.
const silhouette = "M50 20L44 19L42 25L30 30L30 47L36 85L32 100L48 112L50 106ZM15 66L24 70L12 98L7 96ZM7 97L12 100L8 111L3 108ZM35 192L42 192L42 201L29 201ZM35 147L42 149L42 153L35 152Z";
const figures: { side: string; shapes: [string, string][] }[] = [
  { side: "Front", shapes: [["Shoulders", "M31 30Q17 29 16 48L29 42Z"], ["Chest", "M31 32L49 35V53Q36 58 29 45Z"], ["Biceps", "M17 49L28 45L24 67L15 65Z"], ["Forearms", "M15 66L24 70L12 98L7 96Z"],
    ["Core", "M33 53L49 57L49 91L37 84Z"], ["Quads", "M34 92Q25 108 35 146L42 148L48 110Z"], ["Calves", "M35 152Q28 165 36 190L41 190L43 154Z"]] },
  { side: "Back", shapes: [["Shoulders", "M31 30Q17 29 16 48L30 42Z"], ["Back", "M49 22L30 30L34 50L49 60ZM32 50L49 63V88L39 84Z"], ["Triceps", "M17 49L29 44L24 68L16 65Z"], ["Forearms", "M15 66L24 70L12 98L7 96Z"],
    ["Glutes", "M36 87L49 90L48 109Q29 113 31 99Z"], ["Hamstrings", "M31 109L47 112L43 149L35 148Z"], ["Calves", "M34 152Q27 167 36 190L41 190L43 154Z"]] },
];

function BodyMap({ counts }: { counts: Map<string, number> }) {
  const most = Math.max(1, ...counts.values());
  return <div className="jv-hp-map">{figures.map(figure => {
    const trained = figure.shapes.map(([muscle]) => muscle).filter(muscle => counts.get(muscle));
    const half = <><path className="jv-hp-skin" d={silhouette} />{figure.shapes.map(([muscle, d]) => <path key={muscle} d={d}
      className={"jv-hp-muscle" + (counts.get(muscle) ? " is-on" : "")} style={{ "--v": (counts.get(muscle) ?? 0) / most } as CSSProperties}>
      <title>{muscle + ": " + (counts.get(muscle) ?? 0) + " sessions"}</title></path>)}</>;
    return <figure key={figure.side}><svg viewBox="0 0 100 207" role="img" aria-label={figure.side + (trained.length ? ": " + [...new Set(trained)].join(", ") + " trained" : ": no muscles trained")}>
      <ellipse className="jv-hp-skin" cx="50" cy="12" rx="9" ry="11" />{half}<g transform="translate(100 0) scale(-1 1)">{half}</g>
    </svg><figcaption>{figure.side}</figcaption></figure>;
  })}</div>;
}

function Workouts({ picked, onPick }: { picked?: string; onPick: (id?: string) => void }) {
  const training = useTraining(), view = useWindow();
  const [all, setAll] = useState(false);
  const log = useMemo(() => new Map((training.log.data?.items ?? []).map(row => [String(row.id), row])), [training.log.data]);
  const list = training.activities.filter(s => s.day >= view.from && s.day <= view.to).slice().reverse();
  const kcal = habit(list.map(s => s.activeKcal)).sum;
  return <Panel title="Workouts" w={7} flush loading="table" reads={training.reads}>{() => !list.length
    ? <Empty icon={<Barbell aria-hidden="true" />} title={"No workouts " + view.inPeriod}>Apple Watch workouts and logged sessions appear here.</Empty>
    : <>
      <dl className="jv-hp-totals">
        <div><dt>Gym sessions</dt><dd>{list.filter(s => s.kind === "gym").length}</dd></div>
        <div><dt>Runs</dt><dd>{list.filter(s => s.kind === "run").length}</dd></div>
        <div><dt>Workout kcal</dt><dd>{kcal === null ? "–" : whole(kcal)}</dd></div>
      </dl>
      <ul className="jv-hp-rows">{(all ? list : list.slice(0, 3)).map(session => {
        const entry = log.get(String(session.logId ?? "")), open = picked === session.id;
        return <li key={session.id}>
          <button type="button" className="jv-hl-rowbtn" aria-expanded={open} onClick={() => onPick(open ? undefined : session.id)}>
            <span><b>{sessionName(session, log)}</b><small>{dayText(session.day, true)}{entry?.muscleGroups?.length ? " · " + (session.kind === "run" ? "Run" : session.kind === "gym" ? "Gym" : session.name.replace(/^HKWorkoutActivityType/, "")) : ""}</small></span>
            <em>{session.activeKcal === null ? "–" : whole(session.activeKcal) + " kcal"}</em>{open ? <CaretDown size={13} aria-hidden="true" /> : <CaretRight size={13} aria-hidden="true" />}
          </button>
          {open && <dl className="jv-hl-pairs jv-hp-detail">
            <div><dt>Duration</dt><dd>{session.minutes === null ? "–" : whole(session.minutes) + " min"}</dd></div>
            {session.km !== null && <div><dt>Distance</dt><dd>{one(session.km)} km</dd></div>}
            <div><dt>Average heart rate</dt><dd>{session.avg === null ? "–" : whole(session.avg) + " bpm"}</dd></div>
            <div><dt>Source</dt><dd>{session.synced ? entry ? "Apple Health and your log" : "Apple Health" : "Logged in Jarvis"}</dd></div>
          </dl>}
        </li>;
      })}</ul>
      {list.length > 3 && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost jv-hp-more" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show latest 3" : "All " + list.length + " workouts"}</button>}
    </>}</Panel>;
}

function MusclesTrained({ picked, onClear }: { picked?: string; onClear: () => void }) {
  const training = useTraining(), log = useWorkoutLog(), view = useWindow();
  const inPeriod = training.activities.filter(s => s.day >= view.from && s.day <= view.to);
  const selected = inPeriod.find(s => s.id === picked);
  const counts = trainedMuscles(selected ? [selected] : inPeriod, log.data?.items ?? []) as Map<string, number>;
  return <Panel title="Muscles trained" w={5} loading="chart" reads={training.reads}
    sub={selected ? dayText(selected.day, true) : view.text}
    controls={selected && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={onClear}>Show all</button>}>{() => <>
    <BodyMap counts={counts} />
    {counts.size ? <ul className="jv-hp-keys" aria-label="Sessions per muscle">{[...counts].sort((a, b) => b[1] - a[1]).map(([muscle, count]) => <li key={muscle} className="jv-chip"><b>{muscle}</b>{number(count)} {count === 1 ? "session" : "sessions"}</li>)}</ul>
      : <p className="jv-sub">No muscle groups logged {view.inPeriod}. Log a workout with its muscles to fill the map.</p>}
  </>}</Panel>;
}

const set = (lift: { weightKg: number; reps: number } | null): ReactNode => lift ? <><b>{number(lift.weightKg)} kg</b><small>× {lift.reps}</small></> : <span className="jv-faint">–</span>;

function MatchedStrength() {
  const lifts = useLifts(), view = useWindow();
  const rows = useMemo(() => matchedSets((lifts.data?.items ?? []).map(lift => ({ ...lift, day: dayKey(new Date(lift.performedAt)) })),
    { from: view.from, to: view.to }, view.previous), [lifts.data, view]);
  return <Panel title="Strength" w={12} flush reads={[lifts]} sub="best set at matching reps · kg"
    foot={<span>{view.previous ? "Previous is " + view.previous.name.toLowerCase() + "." : "No earlier period is loaded to compare with."} A dash means nothing to compare.</span>}>{() => !rows.length
    ? <Empty icon={<Barbell aria-hidden="true" />} title={"No lifts " + view.inPeriod}>Log a lift when you set a record and it appears here.</Empty>
    : <div className="jv-scroll"><table className="jv-table jv-hp-lifts"><thead><tr><th>Lift</th><th className="is-num">Previous</th><th className="is-num">Current</th><th className="is-num">Change</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.name}><td><b>{row.name}</b></td><td className="is-num">{set(row.previous)}</td><td className="is-num">{set(row.current)}</td>
        <td className="is-num">{row.change === null ? <span className="jv-faint">–</span> : row.change === 0 ? "Same" : <span className={"jv-delta " + (row.change > 0 ? "is-up is-good" : "is-down is-bad")}>{signed(row.change, one)} kg</span>}</td></tr>)}</tbody></table></div>}</Panel>;
}

/** Whether fat is going down and muscle up, with the habits behind it. */
export function ProgressPanels({ onDay }: { onDay: (day: string) => void }) {
  const [workout, setWorkout] = useState<string>();
  return <>
    <Briefing />
    <BodyProgress />
    <DailyHabits onDay={onDay} />
    <Workouts picked={workout} onPick={setWorkout} />
    <MusclesTrained picked={workout} onClear={() => setWorkout(undefined)} />
    <MatchedStrength />
  </>;
}
