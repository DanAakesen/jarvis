import { useMemo } from "react";
import { Barbell, BowlFood, Footprints, Heartbeat, Moon, Scales } from "@phosphor-icons/react";
import { Spark } from "../design/charts";
import { Empty } from "../design/Widget";
import { useChartGoal } from "../ui/ChartGoals";
import { addDays, hoursText, length, weekStart } from "../home/home-data.mjs";
import type { Lift, Row } from "../chat/health-data";
import { catchUp, liftsByExercise, streaks, weeksOf, zoneMinutes } from "./health-math.mjs";
import { heartRate, useHealth, useLifts, useMetric, useNutritionTargets, useRows, useStored, valuesOf, yearOf } from "./health-read";
import { Bullet, Chart, DayGrid, Legend, Split, fixed, shade, tone, whole } from "./health-charts";
import { Panel, Stat, Stats, Stepper, average, dayText, known, lastKnown, mondays, signed, sum, useBody, useTraining, useWindow, weekDays, type Session } from "./HealthParts";

const one = fixed(1);
const sleepHours = (row: Row) => row.total_sleep_hours ?? row.asleep_hours;
export type LiftGroup = { name: string; best: LiftEntry; entries: LiftEntry[]; year: LiftEntry[]; last: LiftEntry; change90: number | null };
export type LiftEntry = Lift & { max: number; day: string; gain: number | null };
export const setText = (lift: Lift) => one(lift.weightKg) + " kg × " + lift.reps;

/** Resting and active energy burned and energy eaten, per day of the last year. Eaten exists only on a day with a nutrition log. */
export function useEnergy() {
  const { today } = useHealth();
  const active = useMetric("active_energy_burned"), basal = useMetric("basal_energy_burned"), days = useRows("daily.nutrition.days", {}, false), targets = useNutritionTargets();
  const year = yearOf(today);
  const measured = valuesOf(basal.data?.items, "metric_date", year), target = targets.data?.targets.restingKcal ?? null;
  // Resting energy is the synced figure where the phone sends one; otherwise the resting target from Settings stands in and is named as such.
  const fromTarget = !known(measured).length && target !== null;
  const resting = fromTarget ? year.map(() => target) : measured, burnt = valuesOf(active.data?.items, "metric_date", year);
  const nutrient = (field: string) => valuesOf(days.data?.items, "meal_date", year, row => row[field]);
  const eaten = nutrient("energy_kcal");
  const burned = year.map((_, i) => resting[i] === null || burnt[i] === null ? null : resting[i]! + burnt[i]!);
  return { year, resting, active: burnt, eaten, burned, fromTarget, nutrient, deficit: year.map((_, i) => burned[i] === null || eaten[i] === null ? null : burned[i]! - eaten[i]!),
    deficitTarget: targets.data?.targets.deficitKcal ?? null, proteinTarget: targets.data?.targets.proteinGrams ?? null, reads: [active, basal, days, targets] };
}

export function TrainingYear({ selected, onSelect }: { selected: string; onSelect: (day: string) => void }) {
  const { today } = useHealth(), training = useTraining(), active = useMetric("active_energy_burned");
  const year = yearOf(today), { sessions, gymTarget, runTarget } = training;
  const model = useMemo(() => {
    const byDay = new Map<string, Session[]>();
    for (const session of sessions) byDay.set(session.day, [...(byDay.get(session.day) ?? []), session]);
    const kcal = valuesOf(active.data?.items, "metric_date", year), top = Math.max(1, ...year.map((day, i) => byDay.has(day) ? kcal[i] ?? 0 : 0));
    const firstMonday = weekStart(year[0]), columns = Math.ceil((year.length + (new Date(year[0] + "T12:00:00").getDay() + 6) % 7) / 7);
    const weeks = weeksOf(sessions.filter(s => s.day >= year[0]), Array.from({ length: columns }, (_, c) => addDays(firstMonday, c * 7)), gymTarget, runTarget);
    // The first column starts before the year that is loaded, and the current week is still open: neither can miss a target yet.
    const judged = weeks.slice(1, weeks.at(-1)!.met ? undefined : -1).filter(week => week.met !== null);
    return { byDay, kcal, weeks, judged, run: streaks(judged.map(week => !!week.met)),
      values: year.map((day, i) => byDay.has(day) ? .3 + .7 * Math.min(1, (kcal[i] ?? top / 2) / top) : null) };
  }, [sessions, active.data, today, gymTarget, runTarget]);
  const inYear = sessions.filter(s => s.day >= year[0]), count = (kind: string) => inYear.filter(s => s.kind === kind).length, weeksLoaded = year.length / 7;
  const minutes = sum(inYear.map(s => s.minutes));
  const describe = (i: number) => {
    const list = model.byDay.get(year[i]), spent = list ? sum(list.map(s => s.minutes)) : 0;
    return dayText(year[i], true) + (list ? " · " + (list.length > 1 ? list.length + " sessions" : "1 session") + (spent ? " · " + whole(spent) + " min" : "") : " · no training") + (model.kcal[i] === null ? "" : " · " + whole(model.kcal[i]!) + " kcal active");
  };
  const targetText = gymTarget === null && runTarget === null ? "No weekly targets set" : "Target " + [gymTarget !== null && gymTarget + " gym", runTarget !== null && runTarget + " runs"].filter(Boolean).join(" + ") + " a week";
  return <Panel title="Training year" sub="53 weeks · every training day" w={12} reads={[...training.reads, active]} fresh={<span className="jv-sub">{targetText}</span>}>{() => !inYear.length
    ? <Empty icon={<Barbell aria-hidden="true" />} title="No training in the last year">Workouts synced from Apple Health and sessions you log appear here.</Empty>
    : <>
      <DayGrid days={year} values={model.values} today={today} selected={selected} onSelect={onSelect} describe={describe} label="Training days of the last year"
        weeks={model.weeks.map((week, c) => c === 0 || week.met === null ? null : week.met)} />
      <Stats>
        <Stat label="Sessions" value={whole(inYear.length)} />
        <Stat label="Gym a week" value={one(count("gym") / weeksLoaded)} unit={gymTarget === null ? undefined : "/ " + gymTarget} />
        <Stat label="Runs a week" value={one(count("run") / weeksLoaded)} unit={runTarget === null ? undefined : "/ " + runTarget} />
        {model.judged.length > 0 && <><Stat label="Weeks on target" value={model.judged.filter(week => week.met).length} unit={"of " + model.judged.length} />
          <Stat label="Current run" value={model.run.current} unit={model.run.current === 1 ? "week" : "weeks"} />
          <Stat label="Longest run" value={model.run.longest} unit={model.run.longest === 1 ? "week" : "weeks"} /></>}
        <Stat label="Training time" value={minutes ? whole(minutes / 60) : null} unit="h" />
      </Stats>
      <div className="jv-legend"><span>Less<i className="jv-key" style={{ background: shade(1, .3) }} /><i className="jv-key" style={{ background: shade(1, .65) }} /><i className="jv-key" />more active energy</span>
        {model.judged.length > 0 && <span><i className="jv-key jv-hl-keyweek" />Week on target</span>}</div>
    </>}</Panel>;
}

/** The figures of one day. The drawn 24-hour dial needs hourly steps, a heart-rate line and timed sleep stages, which are not synced. */
export function DayFigures({ day, onSelect }: { day: string; onSelect: (day: string) => void }) {
  const { today } = useHealth(), year = yearOf(today), energy = useEnergy(), training = useTraining();
  const steps = useMetric("step_count"), sleep = useRows("daily.health.sleep"), resting = useMetric("resting_heart_rate");
  const at = year.indexOf(day), value = (rows: Row[] | undefined, field = "metric_date") => valuesOf(rows, field, [day])[0];
  const night = sleep.data?.items.find(row => String(row.sleep_date).slice(0, 10) === day), asleep = night ? sleepHours(night) : null;
  const sessions = training.sessions.filter(s => s.day === day), spent = sum(sessions.map(s => s.minutes));
  const hours = (v: unknown) => typeof v === "number" ? v : null, stepCount = value(steps.data?.items), pulse = value(resting.data?.items);
  return <Panel title="Day" sub="all figures of one day" w={3} reads={[steps, sleep, ...training.reads]}
    controls={<Stepper what="day" label={dayText(day, true)} previous={at > 0 ? () => onSelect(year[at - 1]) : undefined} next={at < year.length - 1 ? () => onSelect(year[at + 1]) : undefined} />}>{() => <>
      <Stat label={energy.fromTarget ? "Energy burned, resting target + active" : "Energy burned"} value={energy.burned[at] === null ? null : whole(energy.burned[at]!)} unit="kcal" />
      <dl className="jv-hl-pairs">
        <dt>Steps</dt><dd>{stepCount === null ? "–" : whole(stepCount)}</dd>
        <dt>Sleep</dt><dd>{typeof asleep === "number" ? hoursText(asleep) : "–"}</dd>
        <dt>Workout</dt><dd>{sessions.length ? spent ? length(spent) : sessions.length + " logged" : "–"}</dd>
        <dt>Active energy</dt><dd>{energy.active[at] === null ? "–" : whole(energy.active[at]!) + " kcal"}</dd>
        <dt>Eaten</dt><dd>{energy.eaten[at] === null ? "not logged" : whole(energy.eaten[at]!) + " kcal"}</dd>
        <dt>Resting heart rate</dt><dd>{pulse === null ? "–" : whole(pulse) + " bpm"}</dd>
      </dl>
      {night && <Split label="Sleep by stage" parts={[
        { name: "Deep", colour: tone(1), value: hours(night.deep_hours), text: hoursText(hours(night.deep_hours) ?? 0) }, { name: "Core", colour: tone(2), value: hours(night.core_hours ?? night.light_hours), text: hoursText(hours(night.core_hours ?? night.light_hours) ?? 0) },
        { name: "REM", colour: tone(3), value: hours(night.rem_hours), text: hoursText(hours(night.rem_hours) ?? 0) }, { name: "Awake", colour: tone(6), value: hours(night.awake_hours), text: hoursText(hours(night.awake_hours) ?? 0) }]} />}
    </>}</Panel>;
}

/** Heart rate per minute of one synced workout over the five zones. */
export function SessionPanel({ id, onSelect, w = 9 }: { id?: string; onSelect: (id: string) => void; w?: number }) {
  const training = useTraining(), lifts = useLifts();
  const measured = training.sessions.filter(s => s.synced), found = id ? measured.findIndex(s => s.id === id) : -1, at = found < 0 ? measured.length - 1 : found;
  const session: Session | undefined = measured[at], peak = training.peak;
  const rate = useStored("heart-rate:" + (session?.id ?? ""), () => session ? heartRate(session.id) : Promise.resolve({ rates: [], partial: false }));
  const rates = rate.data?.rates ?? [], zones = zoneMinutes(rates, peak), beats = known(rates);
  const records = (lifts.data?.items ?? []).filter(lift => session && addDaysKey(lift.performedAt) === session.day);
  const move = (by: number) => measured[at + by] ? () => onSelect(measured[at + by].id) : undefined;
  return <Panel title="Session" w={w} reads={training.reads}
    sub={session ? dayText(session.day, true) + " · " + new Date(session.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) + " · heart rate from Apple Health" : undefined}
    controls={session && <Stepper what="session" label={at === measured.length - 1 ? "Latest" : (session.kind === "gym" ? "Gym" : session.kind === "run" ? "Run" : "Workout")} previous={move(-1)} next={move(1)} />}
    foot={session && peak > 0 ? <span>Zones are five equal steps from 50 to 100% of {whole(peak)} bpm, the highest heart rate a synced workout reached in the last year. Calculated.</span> : undefined}>{() => !session
    ? <Empty icon={<Heartbeat aria-hidden="true" />} title="No synced workout yet">A workout recorded on the watch appears here with its heart rate.</Empty>
    : <>
      {rate.error && !beats.length ? <p className="jv-sub" role="alert">{rate.error} <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={rate.refresh}>Try again</button></p>
        : rate.loading && !rate.data ? <p className="jv-sub" role="status"><span className="jv-wait">Loading heart rate…</span></p>
        : !beats.length ? <p className="jv-sub">No heart rate was recorded for this workout.</p>
        : <><Chart label="Heart rate per minute of the workout" unit="bpm" height={236} labels={rates.map((_, i) => "Minute " + (i + 1))} axis={rates.map((_, i) => i + (i ? "" : " min"))} tickEvery={rates.length > 150 ? 30 : rates.length > 40 ? 10 : 5}
            layers={[{ kind: "line", name: "Heart rate", colour: "var(--accent)", values: rates, area: true }]} min={Math.floor(Math.min(...beats, peak > 0 ? peak * .5 : Infinity) / 10) * 10} max={Math.max(peak, ...beats)}
            bands={peak > 0 ? [0, 1, 2, 3, 4].map(z => ({ from: peak * (.5 + z * .1), to: peak * (.6 + z * .1), label: "Z" + (z + 1), share: .03 + z * .035 })) : []} />
          {peak > 0 && <Split label="Minutes in each heart-rate zone" parts={zones.map((minutes, z) => ({ name: "Z" + (z + 1), colour: shade(1, .28 + z * .18), value: minutes, text: minutes + " min" }))} />}
          {rate.data?.partial && <p className="jv-sub">Showing part of this session.</p>}</>}
      <Stats>
        <Stat label="Duration" value={session.minutes === null ? null : whole(session.minutes)} unit="min" />
        <Stat label="Average" value={session.avg === null ? null : whole(session.avg)} unit="bpm" />
        <Stat label="Max" value={session.max === null ? null : whole(session.max)} unit="bpm" />
        <Stat label="Active" value={session.activeKcal === null ? null : whole(session.activeKcal)} unit="kcal" />
        {session.km !== null && <Stat label="Distance" value={fixed(2)(session.km)} unit="km" />}
        {records.length > 0 && <Stat label="Record logged that day" value={<><span className="jv-hl-pr">PR</span>{records.map(lift => lift.exerciseName + " " + setText(lift)).join(", ")}</>} />}
      </Stats>
    </>}</Panel>;
}
const addDaysKey = (iso: string) => { const d = new Date(iso); return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-"); };

export function useStrength() {
  const { today } = useHealth(), lifts = useLifts(), body = useBody();
  const groups = useMemo(() => liftsByExercise(lifts.data?.items ?? [], today) as LiftGroup[], [lifts.data, today]);
  return { lifts, groups, weight: body.latest };
}
export function Strength({ w = 6, title = "Strength" }: { w?: number; title?: string }) {
  const { lifts, groups, weight } = useStrength();
  return <Panel title={title} sub="from your logged max lifts" w={w} flush reads={[lifts]} fresh={weight !== null && <span className="jv-sub">at {one(weight)} kg body weight</span>}
    foot={<span>Estimated 1RM = weight × (1 + reps ÷ 30), best logged set.{weight !== null && " Ticks at 1, 1.5 and 2 × body weight."} Calculated.</span>}>{() => !groups.length
    ? <Empty icon={<Barbell aria-hidden="true" />} title="No lifts logged">Log a lift when you set a record and it appears here.</Empty>
    : <div className="jv-scroll"><table className="jv-table"><thead><tr><th>Lift, best set</th><th className="is-num">Est. 1RM</th>{weight !== null && <th>× body weight</th>}<th>12 months</th><th className="is-num">90 days</th><th className="is-num">Last record</th></tr></thead>
      <tbody>{groups.map(group => <tr key={group.name}>
        <td className="jv-hl-two"><b>{group.name}</b><small>{setText(group.best)}</small></td>
        <td className="is-num"><b className="num-md">{whole(group.best.max)}</b><span className="jv-unit">kg</span></td>
        {weight !== null && <td><Bullet value={group.best.max / weight} max={2.5} ticks={[1, 1.5, 2]} label={fixed(2)(group.best.max / weight) + " times body weight"} /><b className="jv-hl-x">{fixed(2)(group.best.max / weight)}</b></td>}
        <td>{group.year.length > 1 ? <Spark data={group.year.map(entry => entry.max)} width={84} height={22} label={"Estimated 1RM of " + group.name + " over twelve months, " + group.year.map(entry => whole(entry.max) + " kg").join(", ")} /> : <span className="jv-faint">{group.year.length ? "1 entry" : "–"}</span>}</td>
        <td className="is-num">{group.change90 === null ? <span className="jv-faint">–</span> : <span className={"jv-delta" + (group.change90 > 0 ? " is-up is-good" : "")}>{one(group.change90)} kg</span>}</td>
        <td className="is-num is-dim">{dayText(group.last.day)}</td>
      </tr>)}</tbody></table></div>}</Panel>;
}

export function Energy({ w = 6 }: { w?: number }) {
  const energy = useEnergy(), view = useWindow();
  const cut = view.cut, days = cut(energy.eaten), logged = known(days).length, deficit = average(cut(energy.deficit));
  const anyResting = known(cut(energy.resting)).length > 0, restName = energy.fromTarget ? "Resting target" : "Resting";
  return <Panel title="Energy" sub="burned every day · eaten when logged" w={w} reads={energy.reads}>{() => !known(cut(energy.active)).length
    ? <Empty icon={<BowlFood aria-hidden="true" />} title={"No active energy synced in the last " + view.text} />
    : <>
      <Stats>
        <Stat label="Burned, daily average" value={average(cut(energy.burned)) === null ? null : whole(average(cut(energy.burned))!)} unit="kcal" />
        <Stat label="Active, daily average" value={whole(average(cut(energy.active))!)} unit="kcal" />
        <Stat label="Nutrition logged" value={logged} unit={"of " + days.length + " days"} />
        <Stat label="Deficit on logged days" value={deficit === null ? null : whole(deficit)} unit="kcal" />
      </Stats>
      <Legend items={[...(anyResting ? [{ name: restName, colour: tone(6) }] : []), { name: "Active", colour: tone(1) }, { name: "Eaten, days you logged", colour: "var(--ink)", kind: "line" as const }, { name: "Not logged", kind: "ring" as const }]} />
      <Chart label={"Energy burned and eaten per " + view.per} unit="kcal" labels={view.labels} axis={view.axis}
        layers={[{ kind: "bars", series: [{ name: restName, colour: tone(6), values: view.fold(energy.resting) }, { name: "Active", colour: tone(1), values: view.fold(energy.active) }] },
          { kind: "tick", name: "Eaten", colour: "var(--ink)", values: view.fold(energy.eaten), none: "not logged" }]}
        marks={{ name: "Nutrition", on: view.fold(energy.eaten).map(v => v !== null), yes: "logged", no: "not logged" }} />
    </>}</Panel>;
}

type Week = { monday: string; values: (number | null)[] };
/** The current week against seven times the daily target: finished days as bars, today and the days to come as the outline each of them needs. */
export function useCatchUp(kind: "steps" | "deficit", earlier: number) {
  const { today } = useHealth(), year = yearOf(today), steps = useMetric("step_count"), training = useTraining(), energy = useEnergy();
  const daily = kind === "steps" ? valuesOf(steps.data?.items, "metric_date", year) : energy.deficit;
  const target = kind === "steps" ? training.targets.data?.targets.dailySteps ?? null : energy.deficitTarget;
  const weeks: Week[] = mondays(today, earlier + 1).map(monday => ({ monday, values: weekDays(monday).map(day => day > today ? null : daily[year.indexOf(day)] ?? null) }));
  const week = weeks.at(-1)!, done = weekDays(week.monday).indexOf(today);
  // Today's deficit is not final until the day is over, so only finished days count toward the week.
  const values = kind === "deficit" ? week.values.map((v, i) => i < done ? v : null) : week.values;
  return { kind, target, week: { ...week, values }, done, earlier: weeks.slice(0, -1).reverse(), result: target === null ? null : catchUp(values, done, target, kind === "deficit"),
    reads: kind === "steps" ? [steps, training.targets] : energy.reads };
}
export function WeekCatchUp({ kind, w = 3, large }: { kind: "steps" | "deficit"; w?: number; large?: boolean }) {
  const model = useCatchUp(kind, large ? 0 : 3), { result, target, done } = model, steps = kind === "steps", unit = steps ? "steps" : "kcal";
  const names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], days = weekDays(model.week.monday);
  return <Panel title={steps ? large ? "This week" : "Steps" : "Deficit"} w={w} reads={model.reads}
    sub={result ? steps ? (large ? "" : "this week ") + "against " + whole(result.weekly) : "this week, target " + whole(target!) + " kcal a day" : undefined}>{() => !result
    ? <Empty icon={steps ? <Footprints aria-hidden="true" /> : <Scales aria-hidden="true" />} title={steps ? "No daily step target set" : "No daily deficit target set"}>Set it in Settings, under {steps ? "Training targets" : "Nutrition targets"}.</Empty>
    : <>
      <Stats>
        <Stat label="This week" value={whole(steps ? result.soFar : sum(model.week.values.slice(0, done)))} unit={"/ " + whole(result.weekly)} />
        {steps && <Stat label={result.ahead !== null && result.ahead < 0 ? "Behind" : "Ahead"} value={result.ahead === null ? null : whole(Math.abs(result.ahead))} />}
        <Stat label="Needed a day" value={result.needed === null ? null : whole(result.needed)} />
        {!steps && <Stat label="Logged" value={result.logged} unit={"of " + done + (done === 1 ? " day" : " days")} />}
      </Stats>
      <Chart label={(steps ? "Steps" : "Deficit") + " per day this week against the weekly target"} unit={unit} height={large ? 220 : 150} labels={days.map(day => dayText(day, true))} axis={names} min={steps ? 0 : "auto"}
        layers={[{ kind: "bars", series: [{ name: steps ? "Walked" : "Deficit", colour: tone(1), values: model.week.values }] }, { kind: "outline", name: "Needed", values: days.map((_, i) => i >= done ? result.needed : null) }]}
        goals={[{ value: target!, label: "Target " + whole(target!) }]}
        note={i => !steps && i < done && model.week.values[i] === null ? <div><i className="jv-key" style={{ background: "transparent" }} /><span>Nutrition</span><b>not logged</b></div> : null} />
      <Legend items={[{ name: steps ? "Walked" : "Deficit", colour: tone(1) }, { name: "Needed", kind: "need" }, { name: "Target " + whole(target!), kind: "goal" }]} />
      {large ? <p className="jv-sub jv-hl-wrap">The outlines show what each remaining day needs for the week to reach {whole(result.weekly)}. A slow day raises the rest.</p>
        : <EarlierWeeks weeks={model.earlier} weekly={result.weekly} steps={steps} />}
    </>}</Panel>;
}
export function EarlierWeeks({ weeks, weekly, steps, bare }: { weeks: Week[]; weekly: number; steps: boolean; bare?: boolean }) {
  return <table className="jv-hl-weeks"><caption className={bare ? "jv-sr" : undefined}>{steps ? "Earlier weeks, against " + whole(weekly) : "Earlier weeks, logged days only"}</caption><tbody>{weeks.map(week => {
    const logged = known(week.values).length, total = sum(week.values);
    return <tr key={week.monday}><th scope="row">{dayText(week.monday)}</th>
      <td>{logged ? <Spark data={week.values.map(v => v === null ? null : Math.max(0, v))} mark="bars" width={62} height={16} label={"Per day, Monday to Sunday: " + week.values.map(v => v === null ? "none" : whole(v)).join(", ")} /> : null}</td>
      {steps ? <><td className="is-num"><b>{logged ? whole(total) : "–"}</b></td><td className="is-num is-dim">{logged ? signed(total - weekly, whole) : ""}</td></>
        : <><td className="is-dim">{logged ? logged + " of 7 days" : "not logged"}</td><td className="is-num"><b>{logged ? whole(total) : "–"}</b></td></>}
    </tr>;
  })}</tbody></table>;
}

/** Sleep per night by stage against the sleep goal. */
export function SleepStages({ w = 6, title = "Sleep" }: { w?: number; title?: string }) {
  const sleep = useRows("daily.health.sleep"), view = useWindow(), goal = useChartGoal("Sleep");
  const stage = (value: (row: Row) => unknown) => valuesOf(sleep.data?.items, "sleep_date", view.year, value);
  const total = stage(sleepHours), deep = stage(row => row.deep_hours), core = stage(row => row.core_hours ?? row.light_hours), rem = stage(row => row.rem_hours), awake = stage(row => row.awake_hours);
  // A night with a total but no stages still shows its length, as sleep that is not split.
  const plain = total.map((v, i) => v === null ? null : Math.max(0, v - (deep[i] ?? 0) - (core[i] ?? 0) - (rem[i] ?? 0)) < .02 ? null : v - (deep[i] ?? 0) - (core[i] ?? 0) - (rem[i] ?? 0));
  const nights = view.cut(total), slept = known(nights), mean = (values: (number | null)[]) => average(view.cut(values));
  const series = [{ name: "Deep", colour: tone(1), values: deep }, { name: "Core", colour: tone(2), values: core }, { name: "REM", colour: tone(3), values: rem }, { name: "Not staged", colour: tone(4), values: plain }, { name: "Awake", colour: tone(6), values: awake }]
    .filter(s => known(view.cut(s.values)).length);
  return <Panel title={title} sub={(view.weekly ? "weekly average" : slept.length + " nights") + " by stage"} w={w} reads={[sleep]}>{() => !slept.length
    ? <Empty icon={<Moon aria-hidden="true" />} title={"No sleep synced in the last " + view.text} />
    : <>
      <Stats>
        <Stat label="Average" value={hoursText(average(nights)!)} />
        <Stat label="Nights on target" value={slept.filter(v => v >= goal).length} unit={"of " + slept.length} />
        {mean(deep) !== null && <Stat label="Deep, average" value={hoursText(mean(deep)!)} />}
        {mean(rem) !== null && <Stat label="REM, average" value={hoursText(mean(rem)!)} />}
      </Stats>
      <Legend items={[...series.map(s => ({ name: s.name, colour: s.colour, value: one(mean(s.values)!) + " h" })), { name: "Target " + hoursText(goal), kind: "goal" as const }]} />
      <Chart label={"Sleep per " + (view.weekly ? "week" : "night") + " by stage"} unit="h" format={one} labels={view.labels} axis={view.axis} step={2}
        layers={[{ kind: "bars", series: series.map(s => ({ ...s, values: view.fold(s.values) })) }]} goals={[{ value: goal, label: "Target " + one(goal) + " h" }]}
        note={i => { const asleep = view.fold(total)[i]; return asleep === null ? null : <div className="is-total"><i /><span>Asleep</span><b>{hoursText(asleep)}</b></div>; }} />
    </>}</Panel>;
}

export function Recovery() {
  const view = useWindow(), resting = useMetric("resting_heart_rate"), variability = useMetric("heart_rate_variability"), fitness = useMetric("vo2_max");
  const rows = [{ name: "Resting heart rate", read: resting, unit: "bpm", format: whole }, { name: "Heart rate variability", read: variability, unit: "ms", format: whole }, { name: "VO₂ max", read: fitness, unit: "", format: one }]
    .map(row => ({ ...row, values: view.cut(valuesOf(row.read.data?.items, "metric_date", view.year)) })).filter(row => known(row.values).length);
  return <Panel title="Recovery" sub={view.text} w={3} flush reads={[resting, variability, fitness]}>{() => !rows.length
    ? <Empty icon={<Heartbeat aria-hidden="true" />} title={"No recovery figures synced in the last " + view.text} />
    : rows.map(row => { const list = known(row.values); return <div className="jv-hl-metric" key={row.name}>
        <Stat label={row.name} value={row.format(list.at(-1)!)} unit={row.unit} note={"range " + row.format(Math.min(...list)) + " – " + row.format(Math.max(...list))} />
        <Spark data={list} width={96} height={30} label={row.name + ", " + list.length + " readings in the last " + view.text} />
      </div>; })}</Panel>;
}

export const bodyParts = [{ id: "weight", name: "Weight", unit: "kg", format: one }, { id: "fat", name: "Body fat", unit: "%", format: one }, { id: "lean", name: "Lean mass", unit: "kg", format: one }] as const;
export function BodyOverview() {
  const body = useBody(), view = useWindow();
  const any = bodyParts.some(part => known(view.cut(body[part.id])).length);
  return <Panel title="Body" sub={"weight, body fat, lean mass · " + view.text} w={5} flush reads={body.reads}>{() => !any
    ? <Empty icon={<Scales aria-hidden="true" />} title={"No weigh-in in the last " + view.text} />
    : <div className="jv-hl-thirds">{bodyParts.map(part => {
        const values = view.cut(body[part.id]), list = known(values), change = list.length > 1 ? list.at(-1)! - list[0] : null;
        return <div key={part.id}>
          <Stat label={part.name + (part.id === "lean" && body.calculated ? ", calculated" : "")} value={list.length ? part.format(list.at(-1)!) : null} unit={part.unit}
            note={change === null ? list.length ? "one reading" : "not synced" : signed(change, one) + (part.id === "fat" ? " points" : " kg") + " in " + view.text} />
          {list.length > 1 && <Chart label={part.name + " over the last " + view.text} unit={part.unit} format={one} height={120} min="auto" labels={view.days.map(day => dayText(day, true))} axis={view.days.map(day => dayText(day))}
            layers={[{ kind: "line", name: part.name, colour: tone(1), values: connect(values) }]} />}
        </div>;
      })}</div>}</Panel>;
}
/** Weigh-ins are days apart, so the line runs from one reading to the next; the days between carry no value of their own. */
export function connect(values: (number | null)[]) {
  const out = values.slice();
  let last = -1;
  values.forEach((v, i) => {
    if (v === null) return;
    if (last >= 0) for (let k = last + 1; k < i; k++) out[k] = values[last]! + (v - values[last]!) * (k - last) / (i - last);
    last = i;
  });
  return out;
}

/** Days with a nutrition log. A day without one is empty and is never averaged as zero. */
export function NutritionOverview() {
  const { today } = useHealth(), energy = useEnergy(), view = useWindow();
  const energyGoal = useChartGoal("Energy"), carbGoal = useChartGoal("Carbohydrates"), fatGoal = useChartGoal("Fat");
  const grid = energy.year.slice(-84), logged = energy.eaten.slice(-84).map(v => v === null ? null : 1), count = known(logged).length;
  const lastAt = lastKnown(energy.eaten), last = lastAt < 0 ? null : energy.year[lastAt], quiet = last === null || last < addDays(today, -7);
  const stretches = logged.filter((v, i) => v !== null && (logged[i - 1] ?? null) === null).length;
  const rows = [{ name: "Energy", values: energy.eaten, target: energyGoal as number | null, unit: "kcal" }, { name: "Protein", values: energy.nutrient("protein_grams"), target: energy.proteinTarget, unit: "g" },
    { name: "Carbs", values: energy.nutrient("carbohydrates_grams"), target: carbGoal, unit: "g" }, { name: "Fat", values: energy.nutrient("fat_grams"), target: fatGoal, unit: "g" }]
    .map(row => ({ ...row, mean: average(view.cut(row.values)) })).filter(row => row.mean !== null);
  return <Panel title="Nutrition" sub="logged days only" w={4} reads={energy.reads} fresh={quiet && count > 0 ? <span className="jv-status jv-status--idle"><i className="jv-hl-ring" />Not logging now</span> : undefined}>{() => !count
    ? <Empty icon={<BowlFood aria-hidden="true" />} title="No nutrition logged in 12 weeks">Days you log a meal appear here.</Empty>
    : <>
      <div className="jv-hl-side"><DayGrid days={grid} values={logged} today={today} label="Days with a nutrition log, 12 weeks" describe={i => dayText(grid[i], true) + (logged[i] ? " · logged, " + whole(energy.eaten.slice(-84)[i]!) + " kcal" : " · not logged")} />
        <Stat label="Logged" value={count} unit={"of " + grid.length + " days"} note={<>{stretches} {stretches === 1 ? "stretch" : "stretches"}{last && <> · last log {dayText(last)}</>}</>} /></div>
      {rows.length > 0 && <div className="jv-hl-bars" aria-label={"Averages on logged days, last " + view.text}>{rows.map(row => <div key={row.name}><span>{row.name}</span>
        <i className="jv-kpi__bar" role="img" aria-label={row.target ? Math.round(row.mean! / row.target * 100) + "% of target" : "No target"}><i style={{ "--v": row.target ? Math.min(100, row.mean! / row.target * 100) : 0 } as React.CSSProperties} /></i>
        <b>{whole(row.mean!)}<small className="jv-unit">{row.target ? "/ " + whole(row.target) + " " : ""}{row.unit}</small></b></div>)}</div>}
    </>}</Panel>;
}
