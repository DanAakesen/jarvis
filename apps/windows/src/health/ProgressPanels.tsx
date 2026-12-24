import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { Barbell, CaretDown, CaretRight } from "@phosphor-icons/react";
import type { HealthProgress, HealthProgressDay, HealthProgressMetric, HealthProgressRange } from "@jarvis/contracts";
import { BurnFigures } from "../design/BurnFigures";
import { Chart, Spark } from "../design/charts";
import { clock, Empty } from "../design/Widget";
import { number, sessionName } from "../chat/health-data";
import { muscleDays, trainingDay } from "../home/home-data.mjs";
import { fixed, tone, whole } from "./health-charts";
import { Panel, dayText, known, signed, sum, useTraining, useWindow } from "./HealthParts";
import { useHealth, useLifts } from "./health-read";
import { activityName } from "./health-math.mjs";
import { useHealthProgress, useWeeklyAssessment, type ProgressQuery } from "./progress-data";
import { BodyOverview, Strength, WorkoutTypes } from "./OverviewWidgets";
import { briefingView, direction, progressQuery } from "./health-progress.mjs";

const one = fixed(1);
const hoursShort = (v: number) => { const m = Math.round(v * 60); return Math.floor(m / 60) + "h " + String(m % 60).padStart(2, "0") + "m"; };
const rangeText = (range: HealthProgressRange) => range.from === range.to ? dayText(range.from) : dayText(range.from) + " – " + dayText(range.to);

function Briefing() {
  const weekly = useWeeklyAssessment();
  return <Panel title="Health Briefing" w={12} loading="table" reads={[weekly]}>{() => {
    const data = weekly.data!, report = briefingView(data);
    return <details className="jv-hp-brief">
      <summary><span>{report.headline}{report.gaps.length > 0 && <small>{report.gaps.length === 1 ? "1 data gap" : report.gaps.length + " data gaps"}</small>}</span><CaretDown size={14} aria-hidden="true" /></summary>
      <p className="jv-sub">{rangeText(data.current)} compared with {rangeText(data.previous)}. Today is left out.</p>
      <div className="jv-hp-brief__grid">{report.sections.map(section => <section key={section.title} aria-label={section.title}>
        <h4>{section.title}</h4>
        {section.lines.length ? <ul>{section.lines.map(line => <li key={line}>{line}</li>)}</ul> : section.gaps.length === 0 && <p className="jv-faint">Nothing recorded</p>}
        {section.gaps.length > 0 && <ul className="jv-hp-gaps" aria-label={section.title + " data gaps"}>{section.gaps.map(gap => <li key={gap}>{gap}</li>)}</ul>}
      </section>)}</div>
    </details>;
  }}</Panel>;
}

/** Today's energy burned, whatever period the rest of the page shows. */
function BurnedToday() {
  const read = useHealthProgress({ period: "day" }), { today } = useHealth();
  const burn = read.data?.today === today ? read.data.todayBurn : null;
  // The older of the two readings, so neither figure is claimed to be newer than it is.
  const asOf = [burn?.restingAsOf, burn?.activeAsOf].filter((at): at is string => !!at).sort()[0];
  return <Panel title="Burned so far" w={12} loading="tiles" reads={[read]} fresh={asOf && <span className="jv-sub">as of {clock(asOf)}</span>}>
    {() => <BurnFigures resting={burn?.restingKcal ?? null} active={burn?.activeKcal ?? null} />}</Panel>;
}

type BodyField = "fatMassKg" | "muscleMassKg" | "leanBodyMassKg" | "weightKg" | "bodyFatPercent";
type Card = { field: BodyField; name: string; unit: string; points?: string; good?: "up" | "down" };
const bodyCards: Card[] = [
  { field: "fatMassKg", name: "Fat mass", unit: "kg", good: "down" },
  { field: "muscleMassKg", name: "Muscle mass", unit: "kg", good: "up" },
  { field: "leanBodyMassKg", name: "Lean mass", unit: "kg", good: "up" },
  { field: "weightKg", name: "Weight", unit: "kg" },
  { field: "bodyFatPercent", name: "Body fat", unit: "%", points: "pts", good: "down" },
];
const excludedName: Record<string, string> = { weightKg: "weight", bodyFatPercent: "body fat", leanBodyMassKg: "lean mass", muscleMassKg: "muscle mass" };

function BodyProgress({ query }: { query: ProgressQuery }) {
  const read = useHealthProgress(query), view = useWindow(), progress = read.data;
  const single = query.period === "day";
  return <Panel title="Body" w={12} flush loading="chart" reads={[read]}
    foot={progress && !single ? <span>Average readings. The dashed line is {rangeText(progress.previous)}.</span> : undefined}>{() => {
    const data = progress!;
    // Muscle and lean mass appear only when something actually supplies them.
    const cards = bodyCards.filter(card => card.field !== "muscleMassKg" && card.field !== "leanBodyMassKg" || [...data.days, ...data.previousDays].some(day => day[card.field] !== null));
    const has = (field: BodyField) => cards.some(card => card.field === field);
    const rows = data.days.filter(day => bodyCards.some(card => day[card.field] !== null)).slice().reverse();
    const excluded = data.days.filter(day => day.excludedReadings.length);
    const cell = (v: number | null) => v === null ? <span className="jv-faint">–</span> : one(v);
    return <>
      <div className="jv-hp-cards">{cards.map(card => {
        const summary = data.summaries[card.field], value = summary.current.average, previous = summary.previous.average, delta = summary.averageChange, moved = direction(delta);
        const good = moved === null || moved === "steady" || !card.good ? "" : moved === card.good ? " is-good" : " is-bad";
        return <article key={card.field} className="jv-hp-card" aria-label={card.name}>
          <span>{card.name}</span>
          <b className="num-md">{value === null ? "–" : one(value)}{value !== null && <small className="jv-unit">{card.unit}</small>}</b>
          {value === null ? <em>{single ? "No reading this day" : "No reading " + view.inPeriod}</em>
            : single ? <em>{previous === null ? "No reading the day before" : "Previous " + one(previous) + " " + card.unit}</em>
              : delta === null ? <em>{summary.current.recordedDays === 1 ? "1 reading" : summary.current.recordedDays + " readings"} · {previous === null ? "nothing to compare" : "too different to compare"}</em>
                : <em><span className={"jv-delta" + (moved === "steady" ? "" : moved === "up" ? " is-up" : " is-down") + good}>{moved === "steady" ? "Steady" : signed(delta, one) + " " + (card.points ?? card.unit)}</span></em>}
          <Spark data={data.days.map(day => day[card.field])} compare={data.days.map((_, i) => data.previousDays[i]?.[card.field] ?? null)} connect stretch height={36} width={160}
            label={card.name + " " + rangeText(data.current) + ", dashed " + rangeText(data.previous)} />
        </article>;
      })}</div>
      <details className="jv-hp-sources"><summary>Scale readings and sources</summary>
        <p className="jv-sub">Readings come from Apple Health. Fat mass is weight × body fat from the same day. {has("leanBodyMassKg") ? "Lean mass is the scale’s reading; it includes more than muscle and is never counted as muscle. " : ""}Missing readings stay blank.</p>
        {rows.length ? <div className="jv-scroll"><table className="jv-table"><thead><tr><th>Day</th><th className="is-num">Weight kg</th><th className="is-num">Body fat %</th><th className="is-num">Fat mass kg</th>{has("muscleMassKg") && <th className="is-num">Muscle mass kg</th>}{has("leanBodyMassKg") && <th className="is-num">Lean mass kg</th>}</tr></thead>
          <tbody>{rows.map(day => <tr key={day.date}><td>{dayText(day.date, true)}</td><td className="is-num">{cell(day.weightKg)}</td><td className="is-num">{cell(day.bodyFatPercent)}</td><td className="is-num">{cell(day.fatMassKg)}</td>{has("muscleMassKg") && <td className="is-num">{cell(day.muscleMassKg)}</td>}{has("leanBodyMassKg") && <td className="is-num">{cell(day.leanBodyMassKg)}</td>}</tr>)}</tbody></table></div>
          : <p className="jv-sub">No scale readings {view.inPeriod}.</p>}
        {excluded.length > 0 && <p className="jv-sub">Left out as implausible: {excluded.map(day => day.excludedReadings.map(field => excludedName[field]).join(" and ") + " on " + dayText(day.date)).join(", ")}.</p>}
      </details>
    </>;
  }}</Panel>;
}

type HabitKey = "activeKcal" | "proteinGrams" | "steps" | "sleepHours";
const habits: { id: HabitKey; name: string; unit: string; format: (v: number) => string; total: boolean }[] = [
  { id: "activeKcal", name: "Active kcal", unit: "kcal", format: whole, total: true },
  { id: "proteinGrams", name: "Protein", unit: "g", format: whole, total: false },
  { id: "steps", name: "Steps", unit: "steps", format: whole, total: true },
  { id: "sleepHours", name: "Sleep", unit: "h", format: hoursShort, total: false },
];

function habitSummary(data: HealthProgress, metric: typeof habits[number]) {
  const missing = metric.id === "proteinGrams" ? "No meals logged" : "Not recorded";
  if (data.period === "day") {
    const value = data.days[0]?.[metric.id] ?? null;
    return value === null ? { value: null, note: missing } : { value: metric.format(value), note: metric.id === "sleepHours" ? "last night" : "this day" };
  }
  const stat = data.summaries[metric.id as HealthProgressMetric].current;
  if (stat.average === null) return { value: null, note: missing };
  if (metric.total) return { value: metric.format(stat.total!), note: metric.format(stat.average) + " a day" };
  return { value: metric.format(stat.average), note: metric.id === "proteinGrams" ? stat.recordedDays + " of " + data.current.days + " days logged" : "average a night" };
}

/** Today's or one day's calorie budget, written out: resting target + active − deficit goal. */
function dayBudget(data: HealthProgress, day: HealthProgressDay) {
  const { restingKcal, deficitKcal } = data.targets;
  if (restingKcal === null || deficitKcal === null) return "No budget: set a resting target and deficit goal in Settings.";
  if (day.activeKcal === null || day.budgetKcal === null) return "No budget yet: no active calories synced for this day.";
  return "Resting " + whole(restingKcal) + " + active " + whole(day.activeKcal) + " − deficit " + whole(deficitKcal) + " = " + whole(day.budgetKcal) + " kcal budget"
    + (day.eatenKcal === null || !day.mealsLogged ? " · no meals logged" : " · eaten " + whole(day.eatenKcal) + " kcal" + (day.leftKcal === null ? "" : " · " + signed(day.leftKcal, whole) + " kcal left"));
}

function DailyHabits({ query, onDay }: { query: ProgressQuery; onDay: (day: string) => void }) {
  const read = useHealthProgress(query), view = useWindow(), progress = read.data;
  const [picked, setPicked] = useState<HabitKey>("activeKcal");
  const chosen = habits.find(metric => metric.id === picked)!;
  const unknownProtein = progress?.days.reduce((sum, day) => sum + day.unknownProteinMeals, 0) ?? 0;
  return <Panel title="Daily habits" w={12} flush loading="chart" reads={[read]}
    foot={<span>Missing meals are excluded. Workout calories are part of active calories. Past days’ budgets use today’s targets.{unknownProtein > 0 && " " + (unknownProtein === 1 ? "1 meal has" : unknownProtein + " meals have") + " no protein figure."}</span>}>{() => {
    const data = progress!;
    const series = data.days.map(day => day[chosen.id]);
    const eaten = data.summaries.eatenKcal.current, logged = data.loggedDayBudget.current;
    return <>
      <div className="jv-hp-metrics" role="group" aria-label="Habit to chart" data-control="choice">{habits.map(metric => {
        const { value, note } = habitSummary(data, metric);
        return <button type="button" key={metric.id} aria-pressed={picked === metric.id} onClick={() => setPicked(metric.id)}>
          <span>{metric.name}</span><b className="num-md">{value ?? "–"}{value !== null && metric.id !== "sleepHours" && metric.id !== "steps" && <small className="jv-unit">{metric.unit}</small>}</b><em>{note}</em>
        </button>;
      })}</div>
      {data.period === "day" ? <p className="jv-hp-day">{dayBudget(data, data.days[0])}</p> : <>
        <div className="jv-hp-chart">{known(series).length ? <Chart choice={false} height={150} label={chosen.name + " per day " + view.inPeriod} unit={chosen.unit} format={chosen.format}
          labels={data.days.map(day => dayText(day.date, true))} axis={data.days.map(day => dayText(day.date))} layers={[{ kind: "bars", series: [{ name: chosen.name, colour: tone(1), values: series }] }]}
          onPick={i => onDay(data.days[i].date)} />
          : <p className="jv-sub">No {chosen.name.toLowerCase()} recorded {view.inPeriod}.</p>}</div>
        <dl className="jv-hp-eaten">
          <div><dt>Calories eaten</dt><dd>{eaten.total === null ? "–" : whole(eaten.total) + " kcal"}<small>{eaten.recordedDays} of {data.current.days} days logged</small></dd></div>
          <div><dt>Budget on logged days</dt><dd>{logged.budgetKcal === null ? "–" : whole(logged.budgetKcal) + " kcal"}{logged.days !== eaten.recordedDays && <small>{logged.days} logged days have a budget{logged.eatenKcal !== null && "; " + whole(logged.eatenKcal) + " kcal eaten on them"}</small>}</dd></div>
          <div><dt>Left after deficit goal</dt><dd>{logged.leftKcal === null ? "–" : signed(logged.leftKcal, whole) + " kcal"}</dd></div>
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
      <title>{muscle + ": " + (counts.get(muscle) ?? 0) + (counts.get(muscle) === 1 ? " day" : " days")}</title></path>)}</>;
    return <figure key={figure.side}><svg viewBox="0 0 100 207" role="img" aria-label={figure.side + (trained.length ? ": " + [...new Set(trained)].join(", ") + " trained" : ": no muscles trained")}>
      <ellipse className="jv-hp-skin" cx="50" cy="12" rx="9" ry="11" />{half}<g transform="translate(100 0) scale(-1 1)">{half}</g>
    </svg><figcaption>{figure.side}</figcaption></figure>;
  })}</div>;
}

const categoryName = { gym: "Gym", run: "Run", other: "Other" };
const liftsWord = (count: number) => count === 1 ? "1 lift" : count + " lifts";

// The server's progress sessions also count muscle logs, so sessions and muscles are worked out here from Apple Health and the logs.
function Workouts({ query, picked, onPick }: { query: ProgressQuery; picked?: string; onPick: (id?: string) => void }) {
  const read = useHealthProgress(query), view = useWindow(), progress = read.data, training = useTraining(), lifts = useLifts();
  const [all, setAll] = useState(false);
  return <Panel title="Workouts" w={7} flush loading="table" reads={[read, training.workouts, training.log, lifts]}>{() => {
    const { from, to } = progress!.current;
    const inPeriod = (day: string) => day >= from && day <= to;
    const list = training.activities.filter(session => inPeriod(session.day)).reverse();
    const muscles = muscleDays(training.log.data!.items), logs = new Map(training.log.data!.items.map(item => [item.id, item]));
    const periodLifts = lifts.data!.items.filter(lift => inPeriod(trainingDay(lift.performedAt)));
    const gymDays = new Set(list.filter(session => session.kind === "gym").map(session => session.day));
    const loose = periodLifts.filter(lift => !gymDays.has(trainingDay(lift.performedAt)));
    const kcal = list.flatMap(session => session.activeKcal === null ? [] : [session.activeKcal]);
    return <>
      {!list.length ? <Empty icon={<Barbell aria-hidden="true" />} title={"No workouts " + view.inPeriod}>Apple Watch workouts and logged runs appear here.</Empty> : <>
        <dl className="jv-hp-totals">
          <div><dt>Gym sessions</dt><dd>{list.filter(session => session.kind === "gym").length}</dd></div>
          <div><dt>Runs</dt><dd>{list.filter(session => session.kind === "run").length}</dd></div>
          <div><dt>Workout kcal</dt><dd>{kcal.length ? whole(sum(kcal)) : "–"}</dd></div>
        </dl>
        <ul className="jv-hp-rows">{(all ? list : list.slice(0, 3)).map(session => {
          const open = picked === session.id, gym = session.kind === "gym";
          const name = session.kind === "other" ? activityName(session.name) || "Workout" : sessionName(session, logs);
          const dayLifts = gym ? periodLifts.filter(lift => trainingDay(lift.performedAt) === session.day) : [];
          return <li key={session.id}>
            <button type="button" className="jv-hl-rowbtn" aria-expanded={open} onClick={() => onPick(open ? undefined : session.id)}>
              <span><b>{name}</b><small>{[dayText(session.day, true), name !== categoryName[session.kind] && categoryName[session.kind], session.unconfirmed && "type unconfirmed", gym && muscles.get(session.day)?.groups.join(", ")].filter(Boolean).join(" · ")}</small></span>
              <em>{session.activeKcal === null ? "–" : whole(session.activeKcal) + " kcal"}</em>{open ? <CaretDown size={13} aria-hidden="true" /> : <CaretRight size={13} aria-hidden="true" />}
            </button>
            {open && <>
              <dl className="jv-hl-pairs jv-hp-detail">
                <div><dt>Duration</dt><dd>{session.minutes === null ? "–" : whole(session.minutes) + " min"}</dd></div>
                {session.km !== null && <div><dt>Distance</dt><dd>{one(session.km)} km</dd></div>}
                {session.avg !== null && <div><dt>Average heart rate</dt><dd>{whole(session.avg)} bpm</dd></div>}
                <div><dt>Source</dt><dd>{!session.synced ? "Logged in Jarvis" : session.logId ? "Apple Health and your log" : "Apple Health"}</dd></div>
              </dl>
              {dayLifts.length > 0 && <ul className="jv-hp-sets" aria-label="Lifts logged that day">{dayLifts.map(lift => <li key={lift.id}><b>{lift.exerciseName}</b><span>{number(lift.weightKg)} kg × {lift.reps} · {lift.sets} {lift.sets === 1 ? "set" : "sets"}</span></li>)}</ul>}
            </>}
          </li>;
        })}</ul>
        {list.length > 3 && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost jv-hp-more" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show latest 3" : "All " + list.length + " workouts"}</button>}
      </>}
      {loose.length > 0 && <details className="jv-hp-sources"><summary>{liftsWord(loose.length)} without a workout</summary>
        <ul className="jv-hp-sets">{loose.map(lift => <li key={lift.id}><b>{lift.exerciseName}</b><span>{dayText(trainingDay(lift.performedAt))} · {number(lift.weightKg)} kg × {lift.reps}</span></li>)}</ul>
      </details>}
    </>;
  }}</Panel>;
}

function MusclesTrained({ query, picked, onClear }: { query: ProgressQuery; picked?: string; onClear: () => void }) {
  const read = useHealthProgress(query), view = useWindow(), progress = read.data, training = useTraining();
  const selected = training.activities.find(session => session.id === picked && !!progress && session.day >= progress.current.from && session.day <= progress.current.to);
  return <Panel title="Muscles trained" w={5} loading="chart" reads={[read, training.log]}
    foot={<span>Days each muscle was trained, from your logs.</span>}
    controls={selected && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={onClear}>Show all</button>}>{() => {
    const { from, to } = progress!.current, days = muscleDays(training.log.data!.items);
    const counts = new Map<string, number>();
    const trained = selected ? (selected.kind === "gym" ? [days.get(selected.day)] : []) : [...days].filter(([day]) => day >= from && day <= to).map(([, entry]) => entry);
    for (const entry of trained) for (const group of entry?.groups ?? []) counts.set(group, (counts.get(group) ?? 0) + 1);
    return <>
      <BodyMap counts={counts} />
      {counts.size ? <ul className="jv-hp-keys" aria-label="Days per muscle">{[...counts].sort((a, b) => b[1] - a[1]).map(([muscle, count]) => <li key={muscle} className="jv-chip"><b>{muscle}</b>{number(count)} {count === 1 ? "day" : "days"}</li>)}</ul>
        : <p className="jv-sub">{selected ? "No muscles logged for this workout's day." : `No muscles logged ${view.inPeriod}. Log the muscles you trained to fill the map.`}</p>}
    </>;
  }}</Panel>;
}

const set = (kg: number | null): ReactNode => kg === null ? <span className="jv-faint">–</span> : <b>{number(kg)} kg</b>;

function MatchedStrength({ query }: { query: ProgressQuery }) {
  const read = useHealthProgress(query), view = useWindow(), progress = read.data;
  return <Panel title="Strength" w={12} flush reads={[read]}
    foot={progress && <span>Heaviest set at matching reps. Previous is {rangeText(progress.previous)}. A dash means nothing to compare.</span>}>{() => !progress!.strength.length
    ? <Empty icon={<Barbell aria-hidden="true" />} title={"No lifts " + view.inPeriod}>Log a lift when you set a record and it appears here.</Empty>
    : <div className="jv-scroll"><table className="jv-table jv-hp-lifts"><thead><tr><th>Lift</th><th className="is-num">Reps</th><th className="is-num">Previous</th><th className="is-num">Current</th><th className="is-num">Change</th></tr></thead>
      <tbody>{progress!.strength.map(row => <tr key={row.exerciseKey + row.reps}><td><b>{row.exerciseName}</b></td><td className="is-num">{row.reps}</td><td className="is-num">{set(row.previousKg)}</td><td className="is-num">{set(row.currentKg)}</td>
        <td className="is-num">{row.changeKg === null ? <span className="jv-faint">–</span> : row.changeKg === 0 ? "Same" : <span className={"jv-delta " + (row.changeKg > 0 ? "is-up is-good" : "is-down is-bad")}>{signed(row.changeKg, one)} kg</span>}</td></tr>)}</tbody></table></div>}</Panel>;
}

/** Whether fat is going down and muscle up, with the habits behind it. The server compares up to a month; longer
 *  periods keep the long-range Body, Workout types and Strength widgets. */
export function ProgressPanels({ onDay, training }: { onDay: (day: string) => void; training: () => void }) {
  const { today, span, day } = useHealth();
  const [workout, setWorkout] = useState<string>();
  const query = useMemo(() => progressQuery(span, today, day), [span, today, day]);
  return <>
    <Briefing />
    <BurnedToday />
    {query ? <>
      <BodyProgress query={query} />
      <DailyHabits query={query} onDay={onDay} />
      <Workouts query={query} picked={workout} onPick={setWorkout} />
      <MusclesTrained query={query} picked={workout} onClear={() => setWorkout(undefined)} />
      <MatchedStrength query={query} />
    </> : <><BodyOverview w={12} /><WorkoutTypes w={12} go={training} /><Strength w={12} /></>}
  </>;
}
