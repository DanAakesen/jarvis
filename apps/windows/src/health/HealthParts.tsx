import { rolled } from "../design/Roll";
import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import { panelName, sizeOf, usePanelPlace } from "../design/PanelLayout";
import { CaretLeft, CaretRight } from "@phosphor-icons/react";
import { Failed, Fresh } from "../design/Widget";
import { Loading, refreshDim, refreshLine, type LoadShape } from "../design/Loading";
import { addDays, daysBetween, weekStart } from "../home/home-data.mjs";
import { monthName } from "../chat/health-data";
import { windowBounds } from "./guided-health.mjs";
import { between, previousBounds } from "./health-progress.mjs";
import { sessionsOf, withoutOutliers } from "./health-math.mjs";
import { standingWord, type Tone } from "../design/standing.mjs";
import { useHealth, useMetric, useRows, useTrainingTargets, useWorkoutLog, valuesOf, yearOf, type Read } from "./health-read";

type Reading = Read<unknown> & { refresh: () => void };

/** One block of the Health page: a titled panel that owns the loading and error states of the reads it needs. */
export function Panel({ title, heading, sub, w, controls, fresh, foot, flush, fit, loading, reads = [], children }: {
  /** `title` names the panel in the arrangement; `heading` is shown instead when the text changes with the period. */
  title: string; heading?: string; sub?: ReactNode; w: number; controls?: ReactNode; fresh?: ReactNode; foot?: ReactNode; flush?: boolean; reads?: Reading[]; children: () => ReactNode;
  /** An arranged panel grows past its saved rows rather than cut what it shows. */ fit?: boolean;
  /** The outline drawn the first time the panel waits: a table when the panel is flush, a chart otherwise. */ loading?: LoadShape;
}) {
  const waiting = reads.some(read => read.loading && read.data === undefined), failed = reads.find(read => read.error && read.data === undefined);
  const stale = !failed && reads.some(read => read.error);
  // Read again with something on screen: it stays, dimmed, under a running line.
  const again = !failed && !waiting && reads.some(read => read.loading);
  const place = usePanelPlace(title, w);
  if (place.hidden) return null;
  return <section className="jv-panel jv-hl-panel" data-layout-panel={title} data-w={w} data-size={sizeOf(place.w)} data-fit={fit || undefined} style={place.style} aria-label={panelName(title)}>
    {place.handles}
    <header className={"jv-panel__head" + (again ? refreshLine : "")}><h3>{heading ?? panelName(title)}</h3>{sub && <span className="jv-sub jv-trunc">{sub}</span>}<span className="jv-grow" />
      {stale && <Fresh state="stale">Not refreshed</Fresh>}{fresh}{controls}</header>
    <div className={"jv-panel__body" + (flush ? " jv-panel__body--flush" : "") + (again ? refreshDim : "")}>
      {failed ? <Failed what={panelName(title).toLowerCase()} error={failed.error!} retry={() => reads.forEach(read => { if (read.error) read.refresh(); })} />
        : waiting ? <Loading shape={loading ?? (flush ? "table" : "chart")} rows={flush ? 5 : 4} bare={!flush} /> : children()}
    </div>
    {foot && <footer className="jv-panel__foot">{foot}</footer>}
  </section>;
}

/** A labelled figure. A figure that is not known shows a dash, never a zero. */
export function Stat({ label, value, unit, note, tone, lower }: {
  /** Where the figure stands against its target: a status mark before the label. `lower` when the target is a limit. */ tone?: Tone | null; lower?: boolean;
  label: ReactNode; value: ReactNode | null; unit?: string; note?: ReactNode;
}) {
  return <div className="jv-hl-stat"><span>{tone && value !== null && <i className={"jv-dot is-" + tone} role="img" aria-label={standingWord(tone, lower)} title={standingWord(tone, lower)} />}{label}</span><b className="num-md">{rolled(value ?? "–")}{unit && value !== null && <small className="jv-unit">{unit}</small>}</b>{note && <em>{note}</em>}</div>;
}
export const Stats = ({ children }: { children: ReactNode }) => <div className="jv-hl-stats">{children}</div>;

export function Stepper({ label, previous, next, what }: { label: string; previous?: () => void; next?: () => void; what: string }) {
  return <div className="jv-hl-step">
    <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Previous " + what} disabled={!previous} onClick={previous}><CaretLeft size={14} aria-hidden="true" /></button>
    <b>{label}</b>
    <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Next " + what} disabled={!next} onClick={next}><CaretRight size={14} aria-hidden="true" /></button>
  </div>;
}

const noon = (day: string) => new Date(day + "T12:00:00");
/** "4 Dec", or "Fri 4 Dec" with the weekday. */
export const dayText = (day: string, weekday = false) => noon(day).toLocaleDateString(undefined, { day: "numeric", month: "short", ...(weekday ? { weekday: "short" } : {}) });
export const signed = (value: number, format: (value: number) => string) => (value > 0 ? "+" : value < 0 ? "−" : "") + format(Math.abs(value));
export const sum = (values: (number | null)[]) => values.reduce<number>((total, v) => total + (v ?? 0), 0);
export const known = (values: (number | null)[]) => values.filter((v): v is number => v !== null);
/** The index of the last reading, or -1. */
export const lastKnown = (values: unknown[]) => { for (let i = values.length - 1; i >= 0; i--) if (values[i] !== null && values[i] !== undefined) return i; return -1; };
export const average = (values: (number | null)[]) => { const list = known(values); return list.length ? sum(list) / list.length : null; };

/** The days the period control selects, and how they are drawn: one column per day, or per week for a year. */
export function useWindow() {
  const { today, span, day: selected } = useHealth();
  return useMemo(() => {
    const bounds = windowBounds(today, span, selected), { year, days, first, last, end, from, to, bounded, month } = bounds;
    const weekly = span === 365;
    const groups: number[][] = [];
    if (!weekly) days.forEach((_, i) => groups.push([first + i]));
    else year.forEach((day, i) => { if (!i || weekStart(day) === day) groups.push([]); groups.at(-1)!.push(i); });
    const single = span === "day", current = single && from === today;
    const text = weekly ? "year" : single ? current ? "today" : dayText(from) : span === "week" ? "this week" : month ? monthName(month) : span + " days";
    const inPeriod = single ? current ? "today" : "on " + text : span === "week" ? "this week" : bounded ? "in " + text : "in the last " + text;
    const previous = previousBounds(today, span, from);
    const earlier = (values: (number | null)[]) => previous ? between(year, values, previous.from, previous.to) : [];
    return {
      year, days, first, last, end, from, to, bounded, weekly, per: weekly ? "week" : "day",
      labels: groups.map(group => (weekly ? "Week of " : "") + dayText(year[group[0]], !weekly)), axis: groups.map(group => dayText(year[group[0]])),
      /** One figure per column from a year of daily values: the day's value, or the mean of the week's known days. */
      fold: (values: (number | null)[]) => groups.map(group => average(group.map(i => values[i]))),
      /** The period's part of a year of daily values. */
      cut: <T,>(values: T[]) => first < 0 ? [] : values.slice(first, end),
      /** The comparison period drawn column for column beside this one; null when the loaded year does not cover it. */
      before: (values: (number | null)[]) => previous && days.length ? { name: previous.name, values: days.map((_, i) => earlier(values)[i] ?? null) } : null,
      /** Every day of the comparison period, for totals and averages. */
      earlier, previous,
      text,
      /** "in 30 days", "in December", "this week", "today". */
      within: single || span === "week" ? inPeriod : "in " + text,
      inPeriod,
      heading: bounded ? text : "last " + text,
    };
  }, [today, span, selected]);
}

// The muscle group tapped in Workout types, which the Workout log then shows alone. It lasts while the app is open.
let muscle = "", muscleFresh = false;
const muscleWatchers = new Set<() => void>();
export function useMusclePick() {
  const value = useSyncExternalStore(change => { muscleWatchers.add(change); return () => { muscleWatchers.delete(change); }; }, () => muscle);
  return [value, (next: string, scroll = true) => { muscle = next; muscleFresh = scroll && !!next; muscleWatchers.forEach(change => change()); }] as const;
}
/** True once after a group was tapped, so the log comes into view for that tap and not on every visit. */
export const takeMusclePick = () => { const fresh = muscleFresh; muscleFresh = false; return fresh; };

/** Synced workouts and logged sessions as one list, with the weekly targets. */
export function useTraining() {
  const workouts = useRows("daily.health.workouts"), log = useWorkoutLog(), targets = useTrainingTargets();
  const activities = useMemo(() => workouts.data && log.data ? sessionsOf(workouts.data.items, log.data.items, true) : [], [workouts.data, log.data]);
  const sessions = useMemo(() => activities.filter(s => s.kind !== "other"), [activities]);
  // The highest heart rate any synced workout reached in the year stands in for the maximum heart rate; the app stores none.
  const peak = useMemo(() => Math.max(0, ...activities.map(s => s.max ?? 0)), [activities]);
  return { workouts, log, targets, sessions, activities, peak, gymTarget: targets.data?.targets.gymSessionsPerWeek ?? null, runTarget: targets.data?.targets.runSessionsPerWeek ?? null, reads: [workouts, log, targets] };
}
export type Session = ReturnType<typeof useTraining>["sessions"][number];

/** Mondays of the last weeks, oldest first, ending with the current week. */
export function mondays(today: string, count: number) {
  const last = weekStart(today);
  return Array.from({ length: count }, (_, i) => addDays(last, (i - count + 1) * 7));
}
export const weekDays = (monday: string) => daysBetween(monday, addDays(monday, 6));

/** Weight, body fat and lean mass per day of the last year. Lean mass is calculated from the other two when the phone syncs none. */
export function useBody() {
  const { today } = useHealth();
  const mass = useMetric("body_mass"), legacy = useMetric("weight_body_mass"), fat = useMetric("body_fat_percentage"), lean = useMetric("lean_body_mass");
  const model = useMemo(() => {
    const year = yearOf(today), kg = (rows?: { items: Record<string, unknown>[] }) => valuesOf(rows?.items.filter(row => row.unit === "kg") as never, "metric_date", year);
    const first = kg(mass.data), second = kg(legacy.data), weighed = withoutOutliers(first.map((v, i) => v ?? second[i])), weight = weighed.values;
    // A weigh-in that is left out takes its body fat and lean mass with it: they are one reading of the same scale.
    const same = (values: (number | null)[]) => values.map((v, i) => weighed.out.includes(i) ? null : v);
    const fats = withoutOutliers(same(valuesOf(fat.data?.items, "metric_date", year)), .3), share = fats.values, leans = withoutOutliers(same(kg(lean.data)));
    const calculated = !known(leans.values).length;
    return {
      year, weight, fat: share, calculated,
      lean: calculated ? weight.map((v, i) => v === null || share[i] === null ? null : v * (1 - share[i]! / 100)) : leans.values,
      latest: known(weight).at(-1) ?? null,
      /** The days whose reading is left out of each figure as implausible, as places in `year`. */
      out: { weight: weighed.out, fat: [...new Set([...weighed.out, ...fats.out])].sort((a, b) => a - b), lean: [...new Set([...weighed.out, ...(calculated ? fats.out : leans.out)])].sort((a, b) => a - b) },
    };
  }, [today, mass.data, legacy.data, fat.data, lean.data]);
  return { ...model, reads: [mass, legacy, fat, lean] };
}
