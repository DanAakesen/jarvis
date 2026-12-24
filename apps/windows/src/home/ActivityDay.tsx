import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { ArrowUpRight, Barbell, Footprints, Moon } from "@phosphor-icons/react";
import { BurnFigures } from "../design/BurnFigures";
import { Dial } from "../design/charts";
import { dayPace, standing, standingWord, type Tone } from "../design/standing.mjs";
import { sessionName, type Budget, type HealthRoute, type Workout } from "../chat/health-data";
import { hoursText, progress, type sessionsOf } from "./home-data.mjs";
import { sleepPercent } from "../health/health-math.mjs";

const whole = (value: number) => Math.round(value).toLocaleString();
const or = (value: number | null | undefined, format = whole) => typeof value === "number" ? format(value) : "–";

export type DayGoal = { value: number | null; target: number | null; note: ReactNode; targetUnavailable?: boolean };

function Goal({ id, icon, label, value, share, tone: stands, foot, open }: {
  id: string; icon: ReactNode; label: string; value: ReactNode; share: number | null; tone: Tone | null; foot: ReactNode; open: () => void;
}) {
  return <button type="button" className="jv-daygoal" data-home-goal={id} onClick={open} title={"Open " + label + " in Health"}>
    <span className="jv-daygoal__label">{icon}{label}</span>
    <b className="num-md">{value}</b>
    <span className={"jv-kpi__bar" + (share === null ? " is-none" : stands ? " is-" + stands : "")} role="img" aria-label={share === null ? "No target to measure against" : Math.round(share) + "% of target" + (stands ? ", " + standingWord(stands, false) : "")}><i style={{ "--v": share ?? 0 } as React.CSSProperties} /></span>
    <span className="jv-daygoal__foot">{foot}</span>
  </button>;
}

/** Reports the grid rows the card needs to show this content, so Home can leave out the rest of a taller saved size. */
function useRows(onRows?: (rows: number | null) => void) {
  const root = useRef<HTMLDivElement>(null);
  const measure = useCallback(() => {
    const node = root.current, section = node?.closest<HTMLElement>("[data-widget]"), grid = section?.parentElement;
    if (!node || !section || !grid || !onRows) return;
    const style = getComputedStyle(grid), gap = parseFloat(style.rowGap) || 0, row = parseFloat(style.gridAutoRows);
    const content = [...node.children].reduce((sum, child) => sum + (child as HTMLElement).offsetHeight, 0);
    if (row && content) onRows(Math.ceil((section.offsetHeight - node.clientHeight + content + gap) / (row + gap)));
  }, [onRows]);
  useLayoutEffect(() => { measure(); });
  useEffect(() => {
    const observer = new ResizeObserver(measure);
    if (root.current) observer.observe(root.current);
    return () => { observer.disconnect(); onRows?.(null); };
  }, [measure, onRows]);
  return root;
}

/** Today on Home: the calories left to eat after the deficit goal, the daily goals and today's workouts. A figure that was not measured is a dash. */
export function ActivityDay({ show, kcal, restingBurned, activeBurned, burnedUnread, budgetNote, protein, steps, sleep, workouts, log, muscles, openHealth, openTargets, onRows }: {
  show: (part: string) => boolean;
  onRows?: (rows: number | null) => void;
  kcal: Budget["kcal"] | undefined; restingBurned: number | null; activeBurned: number | null; burnedUnread?: ReactNode; budgetNote: ReactNode;
  protein: Budget["protein"] | undefined; steps: DayGoal; sleep: DayGoal;
  /** null while the workouts have not been read. */ workouts: ReturnType<typeof sessionsOf> | null; log: Map<string, Workout>;
  /** The muscles logged as trained today, with or without a workout. */ muscles: string[];
  openHealth: (route: HealthRoute) => void; openTargets: () => void;
}) {
  const root = useRows(onRows);
  const nutrition = () => openHealth({ metric: "nutrition", period: "Day" });
  const remaining = kcal?.remainingKcal ?? null, allowance = kcal?.allowanceKcal ?? null, eaten = kcal?.eatenKcal ?? null;
  const over = remaining !== null && remaining < 0;
  const row = (name: string, figure: string, className?: string) => <div className={className}><dt>{name}</dt><dd>{figure}</dd></div>;

  const proteinEaten = protein?.eatenKnownGrams ?? null, proteinTarget = protein?.targetGrams ?? null, unknown = protein?.unknownProteinMeals ?? 0;
  const proteinLeft = protein?.remainingGrams ?? null;
  const stepLeft = steps.value === null || steps.target === null ? null : steps.target - steps.value;
  const short = sleep.value === null || sleep.target === null ? null : Math.round((sleep.target - sleep.value) * 60);

  return <div className="jv-actday" ref={root}>
    {show("active") && <BurnFigures label="Burned so far" resting={restingBurned} active={activeBurned} note={burnedUnread} />}
    <div className="jv-actday__hero">
      {show("budget") && <div className="jv-actday__budget">
        <Dial share={allowance === null || allowance <= 0 || eaten === null ? null : eaten / allowance} over={over} label={remaining === null ? "Calories left unknown" : whole(Math.abs(remaining)) + (over ? " calories over budget" : " calories left")}>
          <small>Calories</small>
          <b className="num-xl">{remaining === null ? "–" : whole(Math.abs(remaining))}</b>
          <small>{over ? "kcal over" : "kcal left"}</small>
        </Dial>
        <dl className="jv-actday__math">
          {row("Resting target", or(kcal?.restingKcal))}
          {row("Active", typeof kcal?.activeKcal === "number" ? "+" + whole(kcal.activeKcal) : "–")}
          {row("Deficit goal", typeof kcal?.deficitKcal === "number" ? (kcal.deficitKcal ? "−" : "") + whole(kcal.deficitKcal) : "–")}
          {row("Budget", or(allowance), "is-sum")}
          {row("Eaten", or(eaten), "is-eaten")}
        </dl>
        <p className="jv-actday__note">
          {budgetNote && <span>{budgetNote}</span>}
          {budgetNote && (kcal?.restingKcal == null || kcal?.deficitKcal == null)
            ? <button type="button" className="jv-link" onClick={openTargets}>Set targets</button>
            : <button type="button" className="jv-link" onClick={nutrition}>Meals <ArrowUpRight size={12} aria-hidden="true" /></button>}
        </p>
      </div>}
      <div className="jv-actday__goals">
        {show("protein") && <Goal id="protein" icon={<Barbell size={15} aria-hidden="true" />} label="Protein" open={nutrition}
          value={proteinLeft === null ? "–" : proteinLeft <= 0 && unknown === 0 ? "Target met" : (unknown ? "up to " : "") + whole(Math.max(0, proteinLeft)) + " g left"}
          share={progress(proteinEaten, proteinTarget)} tone={standing(proteinEaten, proteinTarget, { pace: dayPace() })}
          foot={proteinTarget === null ? "No protein target" : proteinEaten === null ? "Protein not known" : whole(proteinEaten) + " of " + whole(proteinTarget) + " g" + (unknown ? " · " + unknown + (unknown === 1 ? " meal" : " meals") + " without protein" : "")} />}
        {show("steps") && <Goal id="steps" icon={<Footprints size={15} aria-hidden="true" />} label="Steps" open={() => openHealth({ metric: "steps", period: "Day" })}
          value={steps.value === null ? "–" : stepLeft === null ? whole(steps.value) : stepLeft <= 0 ? "Target met" : whole(stepLeft) + " left"}
          share={progress(steps.value, steps.target)} tone={standing(steps.value, steps.target, { pace: dayPace() })}
          foot={steps.value === null ? steps.note : steps.target === null ? "No step target" : whole(steps.value) + " of " + whole(steps.target)} />}
        {show("sleep") && <Goal id="sleep" icon={<Moon size={15} aria-hidden="true" />} label="Sleep" open={() => openHealth({ metric: "sleep", period: "Day" })}
          value={sleep.value === null ? "–" : hoursText(sleep.value)} share={sleepPercent(sleep.value, sleep.target)} tone={standing(sleep.value, sleep.target, { near: .85 })}
          foot={sleep.value === null ? sleep.note : short === null ? (sleep.targetUnavailable ? "Sleep target unavailable" : "No sleep target") : short > 0 ? hoursText(short / 60) + " short of " + hoursText(sleep.target!) : "Target of " + hoursText(sleep.target!) + " met"} />}
      </div>
    </div>
    {(show("gym") || show("run")) && <div className="jv-actday__foot">
      {workouts === null ? <span className="jv-muted">Workouts not loaded</span>
        : !workouts.length ? <span className="jv-muted">No workout today</span>
          : workouts.map(session => <span key={session.id}><strong>{sessionName(session, log)}</strong> <span className="jv-muted">{session.activeKcal === null ? "no active calories synced" : whole(session.activeKcal) + " kcal included in active"}</span></span>)}
      {show("gym") && muscles.length > 0 && <span><strong>Muscles</strong> <span className="jv-muted">{muscles.join(", ")}</span></span>}
      <span className="jv-grow" />
      {!!workouts?.length && <button type="button" className="jv-link" onClick={() => openHealth({ metric: "training", period: "Day" })}>View workout <ArrowUpRight size={12} aria-hidden="true" /></button>}
    </div>}
  </div>;
}
