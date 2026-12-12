import { rolled } from "../design/Roll";
import { useRef, useState, useSyncExternalStore, type FormEvent, type RefObject } from "react";
import { CheckCircle, Heartbeat, MinusCircle, UserCircle, WarningCircle, X } from "@phosphor-icons/react";
import { Menu, MenuRow } from "../design/Menu";
import { Pickable, Spark, fixed, whole, type ChartType, type Mark } from "../design/charts";
import { Empty } from "../design/Widget";
import { Levels } from "./health-charts";
import { useHealth, useMetric, valuesOf } from "./health-read";
import { Panel, average, dayText, known, lastKnown, useWindow } from "./HealthParts";
import { aim, fitnessScale, ownScale, place, readGroup, restingScale, rolling, validGroup, verdict, watchGroup, writeGroup } from "./recovery-levels.mjs";

type Scale = NonNullable<ReturnType<typeof ownScale>>;
type Group = NonNullable<ReturnType<typeof readGroup>>;
const one = fixed(1), trendTypes: ChartType[] = ["line", "area", "bars", "dots"];
/** The three figures. `week` reads the level from the mean of a week, because one day says little; `standard` is the published table, where there is one. */
const metrics = [
  { name: "Resting heart rate", unit: "bpm", format: whole, lower: true, week: true, lead: "Lower is fitter", what: "Heartbeats per minute at rest. A fitter heart needs fewer.", standard: restingScale as ((group: Group, year: number) => Scale) | null },
  { name: "Heart rate variability", unit: "ms", format: whole, lower: false, week: true, lead: "Higher is better recovered", what: "How much the time between heartbeats varies. Higher means rested; a drop below your usual points to strain, poor sleep or illness.", standard: null },
  { name: "VO₂ max", unit: "", format: one, lower: false, week: false, lead: "Higher is fitter", what: "The oxygen your body can use at full effort, per kilo of body weight per minute. Cardio training raises it.", standard: fitnessScale as ((group: Group, year: number) => Scale) | null },
];
const icons = { positive: CheckCircle, caution: MinusCircle, critical: WarningCircle };

/** The figures of one level, such as "63 – 66" or "83 or higher". */
function span(scale: Scale, index: number, figure: (value: number) => string, unit: string) {
  const { cuts, lower, whole: table } = scale, last = cuts.length - 1, step = table ? 1 : 0, format = (value: number) => figure(value) + unit;
  if (index === 0) return table ? format(cuts[0] + (lower ? 1 : -1)) + (lower ? " or higher" : " or lower") : (lower ? "above " : "below ") + format(cuts[0]);
  if (index > last) return format(cuts[last]) + (lower ? " or lower" : " or higher");
  return lower ? figure(cuts[index] + step) + " – " + format(cuts[index - 1]) : figure(cuts[index - 1]) + " – " + format(cuts[index] - step);
}

/** Resting heart rate, heart rate variability and VO₂ max, each with what it means: the level it is at, where that sits
 *  between poor and excellent, whether it moved for the better, and what to aim for. */
export function Recovery() {
  const view = useWindow(), { today, span: days } = useHealth(), group = useSyncExternalStore(watchGroup, readGroup), opener = useRef<HTMLButtonElement>(null);
  const reads = [useMetric("resting_heart_rate"), useMetric("heart_rate_variability"), useMetric("vo2_max")];
  const rows = metrics.map((metric, i) => {
    const year = valuesOf(reads[i].data?.items, "metric_date", view.year), at = lastKnown(year);
    if (at < 0) return null;
    const smooth = metric.week ? rolling(year) : year, now = smooth[at] ?? year[at]!;
    const scale = group && metric.standard ? metric.standard(group, Number(today.slice(0, 4))) : ownScale(metric.week ? smooth.slice(-90) : year, metric.lower);
    // Whether it moved: the period against the same number of days before it; a year against its own last 30 days.
    const recent = average(view.weekly ? year.slice(-30) : view.cut(year)), prior = average(view.weekly ? year : view.before(year)?.values ?? []);
    return { ...metric, now, scale, at: scale && place(scale, now), late: at < year.length - 8 ? view.year[at] : null, trend: known(view.cut(smooth)),
      moved: recent !== null && prior !== null ? verdict(recent, prior, metric.lower) : null, against: view.weekly ? "your year" : "the " + days + " days before" };
  }).filter(row => row !== null);
  const standard = !!group && rows.some(row => row.scale && !row.scale.own);
  return <Panel title="Recovery" sub={view.text} w={3} flush reads={reads} controls={<CompareWith button={opener} group={group} />}
    foot={standard ? <span>Levels for {group!.sex === "male" ? "men" : "women"} aged {Number(today.slice(0, 4)) - group!.born}: a common fitness table for resting heart rate, The Cooper Institute for VO₂ max. Heart rate variability has no standard, so it is set against your own last 90 days.</span>
      : <span>Set against your own history. <button type="button" className="jv-link" onClick={() => opener.current?.click()}>Set age and sex</button> to see the standard fitness levels.</span>}>{() => !rows.length
    ? <Empty icon={<Heartbeat aria-hidden="true" />} title="No recovery figures synced in the last year" />
    : <Pickable label="Recovery trends" types={trendTypes} natural="line">{type => rows.map(row => {
        const { scale, at, moved } = row, Icon = at && icons[at.tone], unit = row.unit ? " " + row.unit : "";
        const goal = scale && at && aim(scale, at.index), way = row.lower ? "lower" : "higher";
        const usual = scale?.own ? [scale.cuts[1], scale.cuts[2]].sort((a, b) => a - b).map(row.format).join(" – ") : "";
        return <div className="jv-hl-rec" key={row.name}>
          <div className="jv-hl-rec__head"><span title={row.what}>{row.name}</span>
            {at && Icon && <span className={"jv-status jv-status--" + at.tone}><Icon weight="fill" aria-hidden="true" />{at.name}</span>}</div>
          <div className="jv-hl-rec__now"><b className="num-md">{rolled(row.format(row.now))}{row.unit && <small className="jv-unit">{row.unit}</small>}</b>
            <span className="jv-faint">{row.late ? "last reading " + dayText(row.late) : row.week ? "7-day average" : "latest"}</span>
            {row.trend.length > 1 && <Spark mark={type as Mark} data={row.trend} width={84} height={26} label={row.name + " over the last " + view.text} />}</div>
          {scale && at && <Levels names={scale.names} tones={scale.tones} index={at.index} share={at.share} cuts={scale.cuts.map(row.format)}
            titles={scale.names.map((name, i) => name + ": " + span(scale, i, row.format, unit))} label={row.name + ": " + at.name + ", level " + (at.index + 1) + " of " + scale.names.length + " from worst to best"} />}
          <p className="jv-hl-rec__note">{row.lead}.{" "}
            {moved && (moved.way === "steady" ? <>Steady against {row.against}. </>
              : <><span className={"jv-delta " + (moved.change > 0 ? "is-up" : "is-down") + " is-" + moved.way}>{row.format(Math.abs(moved.change)) + unit}</span> against {row.against}. </>)}
            {goal && (scale!.own ? (at!.index < 2 ? "Aim for your usual range, " : "Your usual range is ") + usual + unit + "."
              : goal.top ? "Top level: keep it at " + row.format(goal.value) + " or " + way + "."
              : "Next level: " + goal.name + " at " + row.format(goal.value) + " or " + way + ".")}</p>
        </div>; })}</Pickable>}</Panel>;
}

/** Who the standard levels are read for. A level depends on age and sex, and the app knows neither, so the owner says it here once. */
function CompareWith({ button, group }: { button: RefObject<HTMLButtonElement | null>; group: Group | null }) {
  const [open, setOpen] = useState(false), [sex, setSex] = useState(group?.sex ?? null), [born, setBorn] = useState(group ? String(group.born) : ""), [error, setError] = useState("");
  const next = validGroup({ sex, born: Number(born) }), close = () => setOpen(false);
  function save(event: FormEvent) {
    event.preventDefault();
    if (!next) return;
    if (writeGroup(next)) close(); else setError("Could not save on this PC.");
  }
  return <>
    <button ref={button} type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Age and sex for the standard levels" title="Age and sex for the standard levels" aria-haspopup="menu" aria-expanded={open}
      onClick={() => setOpen(!open)}><UserCircle size={15} aria-hidden="true" /></button>
    {open && button.current && <Menu anchor={button.current} label="Standard levels" width={236} onClose={close}>
      <div className="jv-menu-head">Standard levels for</div>
      <form className="jv-menu-form jv-hl-compare" onSubmit={save}>
        <div className="jv-seg" role="group" aria-label="Sex">{(["male", "female"] as const).map(item => <button type="button" key={item} aria-pressed={sex === item} onClick={() => setSex(item)}>{item === "male" ? "Men" : "Women"}</button>)}</div>
        <label className="jv-field"><input inputMode="numeric" aria-label="Year of birth" placeholder="Born, year" maxLength={4} value={born} onChange={event => { setBorn(event.target.value.replace(/\D/g, "")); setError(""); }} /></label>
        <button type="submit" className="jv-btn jv-btn--sm jv-btn--primary" disabled={!next}>Save</button>
      </form>
      {group && <MenuRow icon={<X size={16} aria-hidden="true" />} onSelect={() => { writeGroup(null); setSex(null); setBorn(""); close(); }}>Use my own history only</MenuRow>}
      <div className="jv-menu-head" role={error ? "alert" : undefined}>{error || "Kept on this PC only."}</div>
    </Menu>}
  </>;
}
