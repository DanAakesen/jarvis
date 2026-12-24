import { Roll, rolled } from "../design/Roll";
import { Columns } from "../design/Columns";
import { useMemo, type CSSProperties, type ReactNode } from "react";
import { Barbell, BowlFood, Fire, Footprints, Heartbeat, Lightning, Moon, Scales } from "@phosphor-icons/react";
import { Pickable, Spark, type ChartType } from "../design/charts";
import { Empty, clock } from "../design/Widget";
import { BurnFigures } from "../design/BurnFigures";
import { Loading } from "../design/Loading";
import { useChartGoal, useSleepGoal } from "../ui/ChartGoals";
import { addDays, hoursText, length, muscleDays, weekStart } from "../home/home-data.mjs";
import { muscleGroups, type Lift, type Row } from "../chat/health-data";
import { catchUp, dayBudgets, dayEnergy, dayTotals, liftsByExercise, periodBurn, sleepShare, streaks, weeksOf, workoutTypes, zoneMinutes } from "./health-math.mjs";
import { progressQuery } from "./health-progress.mjs";
import { heartRate, useHealth, useLifts, useMetric, useNutritionTargets, useRows, useTrainingTargets, useStored, valuesOf, yearOf } from "./health-read";
import { useHealthProgress } from "./progress-data";
import { dayPace, shareStanding, standing, standingWord, type Tone } from "../design/standing.mjs";
import { Bullet, Chart, DayGrid, Legend, Split, fixed, shade, tone, whole } from "./health-charts";
import { Panel, Stat, Stats, Stepper, average, dayText, known, lastKnown, mondays, signed, sum, useBody, useMusclePick, useTraining, useWindow, weekDays, type Session } from "./HealthParts";

const one = fixed(1);
const sleepHours = (row: Row) => row.total_sleep_hours ?? row.asleep_hours;
export type LiftGroup = { name: string; best: LiftEntry; entries: LiftEntry[]; year: LiftEntry[]; last: LiftEntry; change90: number | null };
export type LiftEntry = Lift & { max: number; day: string; gain: number | null };
export const setText = (lift: Lift) => one(lift.weightKg) + " kg × " + lift.reps;

/** Resting and active energy burned and energy eaten, per day of the last year. Eaten exists only on a day with a nutrition log.
 *  Burned is what Apple Health measured; the resting target only belongs to the food budget. */
export function useEnergy() {
  const { today, span, day } = useHealth();
  const active = useMetric("active_energy_burned"), basal = useMetric("basal_energy_burned"), days = useRows("daily.nutrition.days", {}, false), targets = useNutritionTargets();
  const query = progressQuery(span, today, day), recent = useHealthProgress({ period: "30d" }), selected = useHealthProgress(query ?? { period: "30d" });
  const year = yearOf(today);
  const read = (report: typeof recent.data) => report?.today === today ? report : null;
  const served = [selected.data, recent.data].flatMap(report => read(report) ? [...report!.previousDays, ...report!.days] : []);
  const energy = dayEnergy(year, valuesOf(dayTotals(basal.data?.items), "metric_date", year), valuesOf(dayTotals(active.data?.items), "metric_date", year), served);
  const nutrient = (field: string) => valuesOf(days.data?.items, "meal_date", year, row => row[field]);
  const eaten = nutrient("energy_kcal");
  const restingTarget = targets.data?.targets.restingKcal ?? null, deficitTarget = targets.data?.targets.deficitKcal ?? null;
  return { year, ...energy, eaten, nutrient, deficit: year.map((_, i) => energy.burned[i] === null || eaten[i] === null ? null : energy.burned[i]! - eaten[i]!),
    budget: dayBudgets(year, energy.active, served, restingTarget, deficitTarget),
    /** The server's burned total for the selected period; null where it does not cover it (90 days and a year). */
    periodServed: query && query.period !== "day" ? read(selected.data)?.energyBurned.current ?? null : null,
    deficitTarget, proteinTarget: targets.data?.targets.proteinGrams ?? null, reads: [active, basal, days, targets] };
}

const trainingTypes: ChartType[] = ["heat", "bars", "line", "area", "dots"];
export function TrainingYear({ selected, onSelect }: { selected: string; onSelect: (day: string) => void }) {
  const { today } = useHealth(), training = useTraining(), active = useMetric("active_energy_burned");
  // The days the period control selects; a year is the 53 weeks that are loaded.
  const view = useWindow(), year = view.weekly ? view.year : view.days, { sessions, gymTarget, runTarget } = training;
  const trained = useMemo(() => muscleDays(training.log.data?.items ?? []), [training.log.data]);
  const fromDay = year[0], toDay = year.at(-1)!;
  const model = useMemo(() => {
    const byDay = new Map<string, Session[]>();
    for (const session of sessions) byDay.set(session.day, [...(byDay.get(session.day) ?? []), session]);
    const kcal = valuesOf(active.data?.items, "metric_date", year), top = Math.max(1, ...year.map((day, i) => byDay.has(day) ? kcal[i] ?? 0 : 0));
    const firstMonday = weekStart(fromDay), columns = Math.ceil((year.length + (new Date(fromDay + "T12:00:00").getDay() + 6) % 7) / 7);
    const weeks = weeksOf(sessions.filter(s => s.day >= fromDay && s.day <= toDay), Array.from({ length: columns }, (_, c) => addDays(firstMonday, c * 7)), gymTarget, runTarget);
    // The first column starts before the year that is loaded, and an open current week cannot miss a target yet.
    const openLast = toDay === today && !weeks.at(-1)!.met;
    const judged = weeks.slice(1, openLast ? -1 : undefined).filter(week => week.met !== null);
    return { byDay, kcal, weeks, judged, run: streaks(judged.map(week => !!week.met)),
      values: year.map((day, i) => byDay.has(day) ? .3 + .7 * Math.min(1, (kcal[i] ?? top / 2) / top) : null) };
  }, [sessions, active.data, today, fromDay, toDay, year.length, gymTarget, runTarget]);
  const inYear = sessions.filter(s => s.day >= fromDay && s.day <= toDay), count = (kind: string) => inYear.filter(s => s.kind === kind).length, weeksLoaded = year.length / 7;
  const minutes = sum(inYear.map(s => s.minutes));
  const describe = (i: number) => {
    const list = model.byDay.get(year[i]), spent = list ? sum(list.map(s => s.minutes)) : 0, muscles = trained.get(year[i])?.groups;
    return dayText(year[i], true) + (list ? " · " + (list.length > 1 ? list.length + " sessions" : "1 session") + (spent ? " · " + whole(spent) + " min" : "") : " · no workout") + (muscles?.length ? " · " + muscles.join(", ") : "") + (model.kcal[i] === null ? "" : " · " + whole(model.kcal[i]!) + " kcal active");
  };
  // Drawn as a chart instead of the grid: minutes per day, or per week for a year.
  const per = view.weekly ? 7 : 1, buckets = Array.from({ length: Math.ceil(year.length / per) }, (_, b) => year.slice(b * per, b * per + per));
  return <Panel title="Training year" heading="Training" w={12} reads={[...training.reads, active]}>{() => !inYear.length
    ? <Empty icon={<Barbell aria-hidden="true" />} title={"No training " + view.inPeriod}>Workouts synced from Apple Health and runs you log appear here.</Empty>
    : <Pickable label="Training days" types={trainingTypes} natural="heat">{type => <>
      {type === "heat" || !type ? <DayGrid pick={false} days={year} values={model.values} today={today} selected={selected} onSelect={onSelect} describe={describe} label={"Training days " + view.inPeriod}
        weeks={model.weeks.map((week, c) => c === 0 || week.met === null ? null : week.met)} />
        : <Chart type={type} choice={false} label={"Training minutes per " + view.per} unit="min" labels={buckets.map(days => (view.weekly ? "Week of " : "") + dayText(days[0], !view.weekly))} axis={buckets.map(days => dayText(days[0]))}
          layers={[{ kind: "bars", series: [{ name: "Training", colour: tone(1), values: buckets.map(days => sum(days.flatMap(day => (model.byDay.get(day) ?? []).map(s => s.minutes)))) }] }]}
          onPick={view.weekly ? undefined : i => onSelect(year[i])} />}
      <Stats>
        <Stat label="Sessions" value={whole(inYear.length)} />
        <Stat label="Gym a week" tone={standing(count("gym") / weeksLoaded, gymTarget)} value={one(count("gym") / weeksLoaded)} unit={gymTarget === null ? undefined : "/ " + gymTarget} />
        <Stat label="Runs a week" tone={standing(count("run") / weeksLoaded, runTarget)} value={one(count("run") / weeksLoaded)} unit={runTarget === null ? undefined : "/ " + runTarget} />
        {model.judged.length > 0 && <><Stat label="Weeks on target" tone={shareStanding(model.judged.filter(week => week.met).length, model.judged.length)} value={model.judged.filter(week => week.met).length} unit={"of " + model.judged.length} />
          <Stat label="Current run" value={model.run.current} unit={model.run.current === 1 ? "week" : "weeks"} />
          <Stat label="Longest run" value={model.run.longest} unit={model.run.longest === 1 ? "week" : "weeks"} /></>}
        <Stat label="Training time" value={minutes ? whole(minutes / 60) : null} unit="h" />
      </Stats>
      <div className="jv-legend"><span>Less<i className="jv-key" style={{ background: shade(1, .3) }} /><i className="jv-key" style={{ background: shade(1, .65) }} /><i className="jv-key" />more active calories</span>
        {model.judged.length > 0 && <span><i className="jv-key jv-hl-keyweek" />Week on target</span>}</div>
    </>}</Pickable>}</Panel>;
}

/** One figure of the Day panel: what it is, the value, and a line that sets it against the period. */
function DayTile({ icon, label, value, unit, foot, bar }: { icon: ReactNode; label: string; value: string | null; unit?: string; foot?: string; bar?: { share: number; label: string; /** Where the figure stands against its target. */ tone?: Tone | null } }) {
  return <div className="jv-kpi"><div className="jv-kpi__label">{icon}{label}</div>
    <div className="jv-kpi__value"><span className="num-md">{rolled(value ?? "–")}</span>{unit && value !== null && <span className="jv-unit">{unit}</span>}</div>
    {bar && <div className={"jv-kpi__bar" + (bar.tone ? " is-" + bar.tone : "")} role="img" aria-label={bar.label + (bar.tone ? ", " + standingWord(bar.tone) : "")} style={{ "--v": Math.max(0, Math.min(100, bar.share * 100)) } as unknown as CSSProperties}><i /></div>}
    {foot && <div className="jv-kpi__foot"><span>{foot}</span></div>}</div>;
}
/** Today's energy burned as measured so far, whatever period or day the rest of the page shows. */
function TodayBurn() {
  const read = useHealthProgress({ period: "day" }), { today } = useHealth();
  const burn = read.data?.today === today ? read.data.todayBurn : null;
  // The older of the two readings, so neither figure is claimed to be newer than it is.
  const asOf = [burn?.restingAsOf, burn?.activeAsOf].filter((at): at is string => !!at).sort()[0];
  return <BurnFigures label={"Today so far" + (asOf ? " · as of " + clock(asOf) : "")} resting={burn?.restingKcal ?? null} active={burn?.activeKcal ?? null}
    note={burn ? undefined : read.error ? "Today could not be read" : read.loading ? "Reading today…" : undefined} />;
}

/** The figures of one day, each beside its average in the period. The drawn 24-hour dial needs hourly steps, a heart-rate line and timed sleep stages, which are not synced. */
export function DayFigures({ day, onSelect }: { day: string; onSelect: (day: string) => void }) {
  const { today, span, account } = useHealth(), year = yearOf(today), energy = useEnergy(), training = useTraining(), view = useWindow(), first = view.from, last = view.to, targets = useTrainingTargets(), sleepGoal = useSleepGoal(account);
  const steps = useMetric("step_count"), sleep = useRows("daily.health.sleep"), resting = useMetric("resting_heart_rate");
  const at = year.indexOf(day);
  // The server's figures for this day, as Home and Daily habits show them; the raw rows stand in until it is read.
  const served = useHealthProgress({ period: "day", date: day === today ? undefined : day }).data?.days.find(d => d.date === day);
  const night = sleep.data?.items.find(row => String(row.sleep_date).slice(0, 10) === day), asleep = served ? served.sleepHours : night ? sleepHours(night) : null;
  const sessions = training.sessions.filter(s => s.day === day), spent = sum(sessions.map(s => s.minutes));
  const muscles = useMemo(() => muscleDays(training.log.data?.items ?? []), [training.log.data]).get(day)?.groups.join(", ");
  const trainingFoot = [sessions.length ? sessions.length + (sessions.length === 1 ? " session" : " sessions") : muscles ? "No workout" : "Rest day", muscles].filter(Boolean).join(" · ");
  const hours = (v: unknown) => typeof v === "number" ? v : null;
  const stepsAll = valuesOf(steps.data?.items, "metric_date", view.days), pulseAll = valuesOf(resting.data?.items, "metric_date", view.days), sleepAll = valuesOf(sleep.data?.items, "sleep_date", view.days, row => sleepHours(row));
  const here = view.days.indexOf(day), stepCount = served ? served.steps : here < 0 ? null : stepsAll[here], pulse = here < 0 ? null : pulseAll[here];
  const usual = (values: (number | null)[], text: (v: number) => string) => { const mean = average(values); return mean === null ? undefined : "avg " + text(mean) + " " + view.within; };
  const goal = targets.data?.targets.dailySteps ?? null, burned = served ? served.burnedKcal : energy.burned[at] ?? null, eaten = energy.eaten[at] ?? null, active = served ? served.activeKcal : energy.active[at] ?? null;
  // A day that is still running is judged against what is due by now; its energy is not judged at all, since what was burned is not final.
  const open = day === today, budget = served ? served.budgetKcal : energy.budget[at] ?? null, eatenTone = open ? null : standing(eaten, budget, { lower: true, near: .9 });
  const stages = night ? [
    { name: "Deep", colour: tone(1), value: hours(night.deep_hours), text: hoursText(hours(night.deep_hours) ?? 0) }, { name: "Core", colour: tone(2), value: hours(night.core_hours ?? night.light_hours), text: hoursText(hours(night.core_hours ?? night.light_hours) ?? 0) },
    { name: "REM", colour: tone(3), value: hours(night.rem_hours), text: hoursText(hours(night.rem_hours) ?? 0) }, { name: "Awake", colour: tone(6), value: hours(night.awake_hours), text: hoursText(hours(night.awake_hours) ?? 0) }] : [];
  // The calorie card follows the period control: a period is the sum of its known days, never a single day's figure.
  const periodBurned = view.cut(energy.burned), period = periodBurn(view.days, periodBurned, view.cut(energy.eaten), energy.periodServed);
  const single = span === "day", shownBurned = single ? burned : period.total;
  const compared = single ? burned !== null && eaten !== null ? { burned, eaten, days: 1 } : null : period.compared;
  const card = "Calories burned" + (single ? "" : " · " + view.heading);
  // With one part measured the total is unknown, and the part that is known is still named. Today's parts are listed under "Today so far".
  const restingPart = (served ? served.restingKcal : energy.resting[at]) ?? null;
  const todayShown = single && open;
  const missing = !single || todayShown || burned !== null ? null : restingPart === null ? "Resting not synced" : whole(restingPart) + " resting · Active not synced";
  const barTone = single ? eatenTone : null;
  return <Panel title="Day" w={3} flush fit reads={[steps, sleep, ...training.reads]}
    controls={<Stepper what="day" label={dayText(day, true)} previous={at > 0 && day > first ? () => onSelect(year[at - 1]) : undefined} next={at >= 0 && at < year.length - 1 && day < last ? () => onSelect(year[at + 1]) : undefined} />}>{() => <div className="jv-hl-day">
      <div className="jv-kpi jv-hl-day__top"><div className="jv-kpi__label"><Lightning aria-hidden="true" />{card}</div>
        {todayShown ? <TodayBurn /> : <div className="jv-kpi__value"><span className="num-lg">{shownBurned === null ? "–" : <Roll>{whole(shownBurned)}</Roll>}</span>{shownBurned !== null && <span className="jv-unit">kcal</span>}</div>}
        {compared && compared.burned > 0 && <div className={"jv-kpi__bar" + (barTone ? " is-" + barTone : "")} role="img" aria-label={"Eaten " + whole(compared.eaten) + " of " + whole(compared.burned) + " kcal burned" + (barTone ? ", " + standingWord(barTone, true) + " against your " + whole(budget!) + " kcal budget" : "")} style={{ "--v": Math.min(100, compared.eaten / compared.burned * 100) } as unknown as CSSProperties}><i /></div>}
        {!single && <div className="jv-kpi__foot"><span>{period.total !== null && period.days ? period.days + " of " + periodBurned.length + " days known · avg " + whole(period.total / period.days) + " kcal a day" : "No calories burned synced " + view.inPeriod}</span></div>}
        <div className="jv-kpi__foot"><span>{compared ? whole(Math.abs(compared.burned - compared.eaten)) + " kcal " + (compared.eaten <= compared.burned ? "under" : "over") + " what you burned" + (single ? "" : " on " + compared.days + (compared.days === 1 ? " logged day" : " logged days"))
          : single ? (missing ? missing + " · " : "") + (eaten === null ? "No meals logged this day" : whole(eaten) + " kcal eaten") : "No day with both meals and calories burned"}</span></div>
        {!todayShown && <TodayBurn />}</div>
      <div className="jv-hl-day__grid">
        <DayTile icon={<Footprints aria-hidden="true" />} label="Steps" value={stepCount === null ? null : whole(stepCount)} foot={goal && stepCount !== null ? Math.round(stepCount / goal * 100) + "% of " + whole(goal) : usual(stepsAll, whole)}
          bar={goal && stepCount !== null ? { share: stepCount / goal, label: whole(stepCount) + " of " + whole(goal) + " steps", tone: standing(stepCount, goal, { pace: open ? dayPace() : 1 }) } : undefined} />
        <DayTile icon={<Moon aria-hidden="true" />} label="Sleep" value={typeof asleep === "number" ? hoursText(asleep) : null} foot={usual(sleepAll, hoursText)}
          bar={typeof asleep === "number" && sleepGoal !== null ? { share: sleepShare(asleep, sleepGoal), label: hoursText(asleep) + " of " + hoursText(sleepGoal) + " asleep", tone: standing(asleep, sleepGoal, { near: .85 }) } : undefined} />
        <DayTile icon={<Barbell aria-hidden="true" />} label="Workout" value={sessions.length ? spent ? length(spent) : sessions.length + " logged" : null} foot={trainingFoot} />
        <DayTile icon={<Fire aria-hidden="true" />} label="Active calories" value={active === null ? null : whole(active)} unit="kcal" foot={usual(view.cut(energy.active), v => whole(v) + " kcal")} />
        <DayTile icon={<BowlFood aria-hidden="true" />} label="Eaten" value={eaten === null ? null : whole(eaten)} unit="kcal" foot={eaten === null ? "Not logged" : usual(view.cut(energy.eaten), v => whole(v) + " kcal")} />
        <DayTile icon={<Heartbeat aria-hidden="true" />} label="Resting pulse" value={pulse === null ? null : whole(pulse)} unit="bpm" foot={usual(pulseAll, v => whole(v) + " bpm")} />
      </div>
      {night && <div className="jv-hl-day__sleep"><div className="jv-kpi__label"><Moon aria-hidden="true" />Sleep by stage</div><Split label="Sleep by stage" parts={stages} /></div>}
    </div>}</Panel>;
}
/** Heart rate per minute of one synced workout over the five zones. */
export function SessionPanel({ id, onSelect, other = false, w = 9, from = "", to = "" }: { id?: string; onSelect: (id: string) => void; other?: boolean; w?: number; from?: string; to?: string }) {
  const training = useTraining(), lifts = useLifts();
  // With `from` / `to`, only the sessions of the period that is shown.
  const measured = training.activities.filter(s => (s.kind === "other") === other && s.synced && s.day >= from && (!to || s.day <= to)), found = id ? measured.findIndex(s => s.id === id) : -1, at = found < 0 ? measured.length - 1 : found;
  const session: Session | undefined = measured[at], peak = training.peak;
  const rate = useStored("heart-rate:" + (session?.id ?? ""), () => session ? heartRate(session.id) : Promise.resolve({ rates: [], partial: false }));
  const rates = rate.data?.rates ?? [], zones = zoneMinutes(rates, peak), beats = known(rates);
  const records = (lifts.data?.items ?? []).filter(lift => !other && session && addDaysKey(lift.performedAt) === session.day);
  const move = (by: number) => measured[at + by] ? () => onSelect(measured[at + by].id) : undefined;
  return <Panel title={other ? "Activity" : "Session"} w={w} reads={training.reads}
    controls={session && <Stepper what="session" label={(session.kind === "gym" ? "Gym" : session.kind === "run" ? "Run" : "Activity") + " · " + dayText(session.day, true)} previous={move(-1)} next={move(1)} />}
    foot={session && peak > 0 ? <span>Zones are five equal steps from 50 to 100% of {whole(peak)} bpm, the highest heart rate a synced workout reached in the last year. Calculated.</span> : undefined}>{() => !session
    ? <Empty icon={<Heartbeat aria-hidden="true" />} title={from ? "No synced workout in this period" : "No synced workout yet"}>A workout recorded on the watch appears here with its heart rate.</Empty>
    : <>
      {rate.error && !beats.length ? <p className="jv-sub" role="alert">Could not load the heart rate. {rate.error} <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={rate.refresh}>Retry</button></p>
        : rate.loading && !rate.data ? <div className="jv-hl-ratewait"><Loading shape="chart" bare /></div>
        : !beats.length ? <p className="jv-sub">No heart rate was recorded for this workout.</p>
        : <><Chart label="Heart rate per minute of the workout" unit="bpm" height={236} labels={rates.map((_, i) => "Minute " + (i + 1))} axis={rates.map((_, i) => i + (i ? "" : " min"))} tickEvery={rates.length > 150 ? 30 : rates.length > 40 ? 10 : 5}
            layers={[{ kind: "line", name: "Heart rate", colour: "var(--accent)", values: rates, area: true }]} min={Math.floor(Math.min(...beats, peak > 0 ? peak * .5 : Infinity) / 10) * 10} max={Math.max(peak, ...beats)}
            bands={peak > 0 ? [0, 1, 2, 3, 4].map(z => ({ from: peak * (.5 + z * .1), to: peak * (.6 + z * .1), label: "Z" + (z + 1), share: .03 + z * .035 })) : []} />
          {peak > 0 && <Split label="Minutes in each heart-rate zone" parts={zones.map((minutes, z) => ({ name: "Z" + (z + 1), colour: shade(1, .28 + z * .18), value: minutes, text: minutes + " min" }))} />}
          {rate.data?.partial && <p className="jv-sub">Showing part of this session.</p>}</>}
      <Stats>
        <Stat label="Started" value={new Date(session.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })} />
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
  return <Panel title={title} w={w} flush reads={[lifts]} fresh={weight !== null && <span className="jv-sub">at {one(weight)} kg body weight</span>}
    foot={<span>Estimated 1RM = weight × (1 + reps ÷ 30), best logged set.{weight !== null && " Ticks at 1, 1.5 and 2 × body weight."} Calculated.</span>}>{() => !groups.length
    ? <Empty icon={<Barbell aria-hidden="true" />} title="No lifts logged">Log a lift when you set a record and it appears here.</Empty>
    : <div className="jv-scroll"><Columns id="overviewwidgets.1"><table className="jv-table"><thead><tr><th>Lift, best set</th><th className="is-num">Est. 1RM</th>{weight !== null && <th>× body weight</th>}<th>12 months</th><th className="is-num">90 days</th><th className="is-num">Last record</th></tr></thead>
      <tbody>{groups.map(group => <tr key={group.name}>
        <td className="jv-hl-two"><b>{group.name}</b><small>{setText(group.best)}</small></td>
        <td className="is-num"><b className="num-md">{whole(group.best.max)}</b><span className="jv-unit">kg</span></td>
        {weight !== null && <td><Bullet value={group.best.max / weight} max={2.5} ticks={[1, 1.5, 2]} label={fixed(2)(group.best.max / weight) + " times body weight"} /><b className="jv-hl-x">{fixed(2)(group.best.max / weight)}</b></td>}
        <td>{group.year.length > 1 ? <Spark data={group.year.map(entry => entry.max)} width={84} height={22} label={"Estimated 1RM of " + group.name + " over twelve months, " + group.year.map(entry => whole(entry.max) + " kg").join(", ")} /> : <span className="jv-faint">{group.year.length ? "1 entry" : "–"}</span>}</td>
        <td className="is-num">{group.change90 === null ? <span className="jv-faint">–</span> : <span className={"jv-delta" + (group.change90 > 0 ? " is-up is-good" : "")}>{one(group.change90)} kg</span>}</td>
        <td className="is-num is-dim">{dayText(group.last.day)}</td>
      </tr>)}</tbody></table></Columns></div>}</Panel>;
}

export function Energy({ w = 6 }: { w?: number }) {
  const energy = useEnergy(), view = useWindow();
  const cut = view.cut, days = cut(energy.eaten), logged = known(days).length, deficit = average(cut(energy.deficit));
  const anyResting = known(cut(energy.resting)).length > 0, activeMean = average(cut(energy.active));
  const period = periodBurn(view.days, cut(energy.burned), days, energy.periodServed), burnedMean = period.total !== null && period.days ? period.total / period.days : null;
  return <Panel title="Energy" w={w} reads={energy.reads}>{() => !anyResting && activeMean === null
    ? <Empty icon={<BowlFood aria-hidden="true" />} title={"No calories burned synced " + view.inPeriod} />
    : <>
      <Stats>
        <Stat label="Burned, daily average" value={burnedMean === null ? null : whole(burnedMean)} unit="kcal" />
        <Stat label="Active, daily average" value={activeMean === null ? null : whole(activeMean)} unit="kcal" />
        <Stat label="Nutrition logged" value={logged} unit={"of " + days.length + " days"} />
        <Stat label="Deficit on logged days" value={deficit === null ? null : whole(deficit)} unit="kcal" />
      </Stats>
      <Legend items={[...(anyResting ? [{ name: "Resting", colour: tone(6) }] : []), { name: "Active", colour: tone(1) }, { name: "Eaten, days you logged", colour: "var(--ink)", kind: "line" as const }, { name: "Not logged", kind: "ring" as const }]} />
      <Chart label={"Calories burned and eaten per " + view.per} unit="kcal" labels={view.labels} axis={view.axis}
        layers={[{ kind: "bars", series: [{ name: "Resting", colour: tone(6), values: view.fold(energy.resting) }, { name: "Active", colour: tone(1), values: view.fold(energy.active) }] },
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
  // Against what the finished days should have added up to: level or ahead is good, a little behind is close.
  const due = result && result.ahead !== null ? (steps ? sum(model.week.values.slice(0, done)) : sum(model.week.values)) - result.ahead : null, pace = result && result.ahead !== null && due ? standing(due + result.ahead, due, { near: .85 }) : null;
  return <Panel title={steps ? large ? "This week" : "Steps" : "Deficit"} w={w} reads={model.reads}>{() => !result
    ? <Empty icon={steps ? <Footprints aria-hidden="true" /> : <Scales aria-hidden="true" />} title={steps ? "No daily step target set" : "No daily deficit target set"}>Set it in Settings, under {steps ? "Training targets" : "Nutrition targets"}.</Empty>
    : <>
      <Stats>
        <Stat tone={steps ? null : pace} label="This week" value={whole(steps ? result.soFar : sum(model.week.values.slice(0, done)))} unit={"/ " + whole(result.weekly)} />
        {steps && <Stat tone={pace} label={result.ahead !== null && result.ahead < 0 ? "Behind" : "Ahead"} value={result.ahead === null ? null : whole(Math.abs(result.ahead))} />}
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
      {steps ? <><td className="is-num"><b>{logged ? whole(total) : "–"}</b></td><td className="is-num is-dim">{logged ? <><i className={"jv-dot is-" + standing(total, weekly, { near: .85 })} role="img" aria-label={standingWord(standing(total, weekly, { near: .85 }))} />{signed(total - weekly, whole)}</> : ""}</td></>
        : <><td className="is-dim">{logged ? logged + " of 7 days" : "not logged"}</td><td className="is-num"><b>{logged ? whole(total) : "–"}</b></td></>}
    </tr>;
  })}</tbody></table>;
}

/** Sleep per night by stage against the sleep goal. */
export function SleepStages({ w = 6, title = "Sleep" }: { w?: number; title?: string }) {
  const sleep = useRows("daily.health.sleep"), view = useWindow(), goal = useSleepGoal(useHealth().account);
  const stage = (value: (row: Row) => unknown) => valuesOf(sleep.data?.items, "sleep_date", view.year, value);
  const total = stage(sleepHours), deep = stage(row => row.deep_hours), core = stage(row => row.core_hours ?? row.light_hours), rem = stage(row => row.rem_hours), awake = stage(row => row.awake_hours);
  // A night with a total but no stages still shows its length, as sleep that is not split.
  const plain = total.map((v, i) => v === null ? null : Math.max(0, v - (deep[i] ?? 0) - (core[i] ?? 0) - (rem[i] ?? 0)) < .02 ? null : v - (deep[i] ?? 0) - (core[i] ?? 0) - (rem[i] ?? 0));
  const nights = view.cut(total), slept = known(nights), mean = (values: (number | null)[]) => average(view.cut(values));
  const series = [{ name: "Deep", colour: tone(1), values: deep }, { name: "Core", colour: tone(2), values: core }, { name: "REM", colour: tone(3), values: rem }, { name: "Not staged", colour: tone(4), values: plain }, { name: "Awake", colour: tone(6), values: awake }]
    .filter(s => known(view.cut(s.values)).length);
  return <Panel title={title} w={w} reads={[sleep]}>{() => !slept.length
    ? <Empty icon={<Moon aria-hidden="true" />} title={"No sleep synced " + view.inPeriod} />
    : <>
      <Stats>
        <Stat label="Average" tone={standing(average(nights), goal, { near: .85 })} value={hoursText(average(nights)!)} />
        {goal !== null && <Stat label="Nights on target" tone={shareStanding(slept.filter(v => v >= goal).length, slept.length)} value={slept.filter(v => v >= goal).length} unit={"of " + slept.length} />}
        {mean(deep) !== null && <Stat label="Deep, average" value={hoursText(mean(deep)!)} />}
        {mean(rem) !== null && <Stat label="REM, average" value={hoursText(mean(rem)!)} />}
      </Stats>
      <Legend items={[...series.map(s => ({ name: s.name, colour: s.colour, value: one(mean(s.values)!) + " h" })), ...(goal === null ? [] : [{ name: "Target " + hoursText(goal), kind: "goal" as const }])]} />
      <Chart label={"Sleep per " + (view.weekly ? "week" : "night") + " by stage"} unit="h" format={one} labels={view.labels} axis={view.axis} step={2}
        layers={[{ kind: "bars", series: series.map(s => ({ ...s, values: view.fold(s.values) })) }]} goals={goal === null ? [] : [{ value: goal, label: "Target " + one(goal) + " h" }]}
        note={i => { const asleep = view.fold(total)[i]; return asleep === null ? null : <div className="is-total"><i /><span>Asleep</span><b>{hoursText(asleep)}</b></div>; }} />
    </>}</Panel>;
}

/** What was trained in the period. Every muscle group has a tile, stronger the more days trained it, so a group that
 *  was left out shows as plainly as one that was trained; below, the sessions split by kind of activity. */
export function WorkoutTypes({ w = 4, go }: { w?: number; /** Opens the tab that has the Muscle log, when this one has none. */ go?: () => void }) {
  const view = useWindow(), training = useTraining(), { today } = useHealth(), [picked, pick] = useMusclePick();
  // A tap shows that group alone in the Muscle log; the same tile again shows every entry.
  const choose = (name: string) => { if (go) { pick(name); go(); } else pick(picked === name ? "" : name); };
  const rows = useMemo(() => workoutTypes({ logged: training.log.data?.items ?? [], synced: training.workouts.data?.items ?? [], from: view.from, to: view.to }) as { group: "split" | "activity"; name: string; count: number; last: string }[],
    [training.log.data, training.workouts.data, view.from, view.to]);
  const trained = new Map(rows.filter(row => row.group === "split").map(row => [row.name, row])), activity = rows.filter(row => row.group === "activity");
  const top = Math.max(1, ...muscleGroups.map(name => trained.get(name)?.count ?? 0));
  const ago = (day: string) => { const days = Math.round((Date.parse(today + "T12:00:00") - Date.parse(day + "T12:00:00")) / 86400000); return days <= 0 ? "today" : days === 1 ? "yesterday" : days + " days ago"; };
  const loose = trained.get("No muscle group")?.count ?? 0, sessions = sum(activity.map(row => row.count));
  const partial = !!(training.log.data?.hasMore || training.workouts.data?.partial);
  return <Panel title="Workout types" w={w} flush reads={[training.workouts, training.log]}
    fresh={partial ? <span className="jv-fresh is-partial">Partial history</span> : undefined}
    foot={<span>Each muscle counts once a day, with or without a workout. Sessions are Apple Health workouts and logged runs. See Other in Sessions for other activities.</span>}>{() => !rows.length
    ? <Empty icon={<Barbell aria-hidden="true" />} title={"No training " + view.inPeriod} />
    : <Pickable label="Workout types">{() => <div className="jv-hl-types">
        <div className="jv-kpi__label"><Barbell aria-hidden="true" />Muscle groups<span className="jv-grow" />
          <span className="jv-faint">{muscleGroups.filter(name => trained.has(name)).length} of {muscleGroups.length} trained</span></div>
        <div className="jv-hl-muscles" role="group" aria-label="Muscle groups. Choose one to see its entries in the Muscle log.">{muscleGroups.map(name => { const row = trained.get(name);
          return <button type="button" key={name} disabled={!row} aria-pressed={picked === name} onClick={() => choose(name)} className={"jv-hl-muscle" + (row ? "" : " is-off")} style={{ "--v": row ? row.count / top : 0 } as unknown as CSSProperties}
            title={row ? name + ": " + row.count + (row.count === 1 ? " day" : " days") + ", last " + dayText(row.last, true) + ". Show them in the Muscle log." : name + ": not trained " + view.inPeriod}>
            <span>{name}</span><b className="num-md">{row?.count ?? "–"}</b><small>{row ? ago(row.last) : "not trained"}</small></button>; })}</div>
        {loose > 0 && <p className="jv-faint">{loose} {loose === 1 ? "day has" : "days have"} a log with no muscle groups yet. <button type="button" className="jv-link" onClick={() => choose("No muscle group")}>Show {loose === 1 ? "it" : "them"} in the Muscle log</button> to tap them.</p>}
        {activity.length > 0 && <><div className="jv-kpi__label"><Heartbeat aria-hidden="true" />Activity<span className="jv-grow" /><span className="jv-faint">{sessions} {sessions === 1 ? "session" : "sessions"}</span></div>
          <Split label="Sessions by kind of activity" parts={activity.map((row, i) => ({ name: row.name, colour: tone(i % 6 + 1), value: row.count, text: String(row.count) }))} /></>}
      </div>}</Pickable>}</Panel>;
}
export const bodyParts = [{ id: "weight", name: "Weight", unit: "kg", format: one }, { id: "fat", name: "Body fat", unit: "%", format: one }, { id: "lean", name: "Lean mass", unit: "kg", format: one }] as const;
/** The line of each body figure: one colour per figure wherever it is drawn on this panel. */
const bodyColour = { weight: tone(1), fat: tone(3), lean: tone(2) };
/** Weight, body fat and lean mass as three lines on one chart. Weight and lean mass share the kilo axis at the left; body
 *  fat is a share, so it has its own axis at the right, in its line's colour. The figures above the chart are its key. */
export function BodyOverview({ w = 5 }: { w?: number }) {
  const body = useBody(), view = useWindow();
  const parts = bodyParts.map(part => { const values = view.cut(body[part.id]), list = known(values); return { ...part, values, list, line: lineOf(body[part.id], view.cut), colour: bodyColour[part.id], change: list.length > 1 ? list.at(-1)! - list[0] : null }; });
  const drawn = parts.filter(part => known(part.line).length > 1), kilos = drawn.some(part => part.unit === "kg");
  const left = [...new Set(Object.values(body.out).flat())].filter(i => i >= view.first && i < view.end).sort((a, b) => a - b);
  return <Panel title="Body" w={w} reads={body.reads} foot={leftOut(left, body.year)}>{() => !parts.some(part => part.list.length)
    ? <Empty icon={<Scales aria-hidden="true" />} title={"No weigh-in " + view.inPeriod} />
    : <>
      <Stats>{parts.map(part => <Stat key={part.id} label={<><i className="jv-key" style={{ "--c": part.colour } as CSSProperties} />{part.name + (part.id === "lean" && body.calculated ? ", calculated" : "")}</>}
        value={part.list.length ? part.format(part.list.at(-1)!) : null} unit={part.unit}
        note={part.change === null ? part.list.length ? "one reading" : "not synced" : signed(part.change, one) + (part.id === "fat" ? " points" : " kg") + " " + view.within} />)}</Stats>
      {drawn.length > 0 && <Chart fill choice={false} label={"Weight, body fat and lean mass " + view.inPeriod} unit={kilos ? "kg" : "%"} format={one} min="auto"
        labels={view.days.map(day => dayText(day, true))} axis={view.days.map(day => dayText(day))}
        layers={drawn.map(part => ({ kind: "line" as const, name: part.name, colour: part.colour, values: part.line, ...(kilos && part.unit === "%" ? { side: { unit: "%", format: one, least: 4 } } : {}) }))}
        note={i => parts.every(part => part.values[i] === null) ? <div><i className="jv-key" style={{ background: "transparent" }} /><span>No reading this day</span></div> : null} />}
    </>}</Panel>;
}
/** Says which readings a body figure leaves out, so nothing is hidden without a word. */
export function leftOut(days: number[], year: string[]) {
  if (!days.length) return undefined;
  return <span>{days.length === 1 ? "1 reading is" : days.length + " readings are"} left out, {days.length > 3 ? "the latest " : ""}on {days.slice(-3).map(i => dayText(year[i])).join(", ")}: too far from the readings around {days.length === 1 ? "it" : "them"} to be right. Nothing is deleted.</span>;
}
/** The line of a period, starting at the left edge of the chart: where the line stood when the period began (between the
 *  last reading before it and the first one in it), or level from the first reading when the year has none before it. */
export function lineOf(year: (number | null)[], cut: (values: (number | null)[]) => (number | null)[]) {
  const line = cut(connect(year)), first = line.findIndex(v => v !== null);
  if (first > 0) line.fill(line[first], 0, first);
  return line;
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
  const carbGoal = useChartGoal("Carbohydrates"), fatGoal = useChartGoal("Fat");
  const budgetMean = average(view.cut(energy.budget.map((v, i) => energy.eaten[i] === null ? null : v)));
  const grid = energy.year.slice(-84), logged = energy.eaten.slice(-84).map(v => v === null ? null : 1), count = known(logged).length;
  const lastAt = lastKnown(energy.eaten), last = lastAt < 0 ? null : energy.year[lastAt], quiet = last === null || last < addDays(today, -7);
  const stretches = logged.filter((v, i) => v !== null && (logged[i - 1] ?? null) === null).length;
  // Calories, carbohydrates and fat are limits to stay under; protein is a floor to reach.
  const rows = [{ name: "Calories", values: energy.eaten, target: budgetMean, unit: "kcal", lower: true }, { name: "Protein", values: energy.nutrient("protein_grams"), target: energy.proteinTarget, unit: "g", lower: false },
    { name: "Carbs", values: energy.nutrient("carbohydrates_grams"), target: carbGoal, unit: "g", lower: true }, { name: "Fat", values: energy.nutrient("fat_grams"), target: fatGoal, unit: "g", lower: true }]
    .map(row => ({ ...row, mean: average(view.cut(row.values)) })).filter(row => row.mean !== null).map(row => ({ ...row, tone: standing(row.mean, row.target, { lower: row.lower, near: row.lower ? .9 : .8 }) }));
  return <Panel title="Nutrition" w={4} reads={energy.reads} fresh={quiet && count > 0 ? <span className="jv-status jv-status--idle"><i className="jv-hl-ring" />Not logging now</span> : undefined}
    foot={rows.length > 0 ? <span>Averages are of logged days.</span> : undefined}>{() => !count
    ? <Empty icon={<BowlFood aria-hidden="true" />} title="No nutrition logged in 12 weeks">Days you log a meal appear here.</Empty>
    : <>
      <div className="jv-hl-side"><DayGrid days={grid} values={logged} today={today} label="Days with a nutrition log, 12 weeks" describe={i => dayText(grid[i], true) + (logged[i] ? " · logged, " + whole(energy.eaten.slice(-84)[i]!) + " kcal" : " · not logged")} />
        <Stat label="Logged" value={count} unit={"of " + grid.length + " days"} note={<>{stretches} {stretches === 1 ? "stretch" : "stretches"}{last && <> · last log {dayText(last)}</>}</>} /></div>
      {rows.length > 0 && <div className="jv-hl-bars" aria-label={"Averages on logged days, " + view.heading}>{rows.map(row => <div key={row.name}><span>{row.name}</span>
        <i className={"jv-kpi__bar" + (row.tone ? " is-" + row.tone : "")} role="img" aria-label={row.target ? Math.round(row.mean! / row.target * 100) + "% of target" + (row.tone ? ", " + standingWord(row.tone, row.lower) : "") : "No target"}><i style={{ "--v": row.target ? Math.min(100, row.mean! / row.target * 100) : 0 } as React.CSSProperties} /></i>
        <b>{whole(row.mean!)}<small className="jv-unit">{row.target ? "/ " + whole(row.target) + " " : ""}{row.unit}</small></b></div>)}</div>}
    </>}</Panel>;
}
