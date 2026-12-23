import type { ReactNode } from "react";
import { ArrowUpRight, Barbell, Footprints, Moon } from "@phosphor-icons/react";
import { Dial } from "../design/charts";
import { dayPace, standing, standingWord, type Tone } from "../design/standing.mjs";
import { sessionName, type Budget, type HealthRoute, type Workout } from "../chat/health-data";
import { hoursText, progress, type sessionsOf } from "./home-data.mjs";

const whole = (value: number) => Math.round(value).toLocaleString();
const or = (value: number | null | undefined, format = whole) => typeof value === "number" ? format(value) : "–";

export type DayGoal = { value: number | null; target: number | null; note: ReactNode };

function Goal({ id, icon, label, value, share, tone: stands, foot, open }: {
  id: string; icon: ReactNode; label: string; value: ReactNode; share: number | null; tone: Tone | null; foot: ReactNode; open: () => void;
}) {
  return <button type="button" className="jv-goal" data-home-goal={id} onClick={open} title={"Open " + label + " in Health"}>
    <span className="jv-goal__label">{icon}{label}</span>
    <b className="num-md">{value}</b>
    <span className={"jv-kpi__bar" + (stands ? " is-" + stands : "")} role="img" aria-label={share === null ? "No target to measure against" : Math.round(share) + "% of target" + (stands ? ", " + standingWord(stands, false) : "")}><i style={{ "--v": share ?? 0 } as React.CSSProperties} /></span>
    <span className="jv-goal__foot">{foot}</span>
  </button>;
}

/** Today on Home: the calories left to eat after the deficit goal, the daily goals and today's workouts. A figure that was not measured is a dash. */
export function ActivityDay({ show, kcal, restingBurned, activeBurned, budgetNote, protein, steps, sleep, workouts, log, openHealth, openTargets }: {
  show: (part: string) => boolean;
  kcal: Budget["kcal"] | undefined; restingBurned: number | null; activeBurned: number | null; budgetNote: ReactNode;
  protein: Budget["protein"] | undefined; steps: DayGoal; sleep: DayGoal & { target: number };
  /** null while the workouts have not been read. */ workouts: ReturnType<typeof sessionsOf> | null; log: Map<string, Workout>;
  openHealth: (route: HealthRoute) => void; openTargets: () => void;
}) {
  const nutrition = () => openHealth({ metric: "nutrition", period: "Day" });
  const remaining = kcal?.remainingKcal ?? null, allowance = kcal?.allowanceKcal ?? null, eaten = kcal?.eatenKcal ?? null;
  const burned = restingBurned === null || activeBurned === null ? null : restingBurned + activeBurned;
  const over = remaining !== null && remaining < 0;
  const row = (name: string, figure: string, className?: string) => <div className={className}><dt>{name}</dt><dd>{figure}</dd></div>;

  const proteinEaten = protein?.eatenKnownGrams ?? null, proteinTarget = protein?.targetGrams ?? null, unknown = protein?.unknownProteinMeals ?? 0;
  const proteinLeft = protein?.remainingGrams ?? null;
  const stepLeft = steps.value === null || steps.target === null ? null : steps.target - steps.value;
  const short = sleep.value === null ? null : Math.round((sleep.target - sleep.value) * 60);

  return <div className="jv-day">
    {show("active") && <div className="jv-burn">
      <div className="jv-burn__top"><span>Burned so far</span><b className="num-md">{or(burned)}{burned !== null && <small> kcal</small>}</b></div>
      <div className="jv-burn__bar" role="img" aria-label={"Burned: " + or(restingBurned) + " resting, " + or(activeBurned) + " active calories"}>
        {!!restingBurned && <i style={{ flexGrow: restingBurned }} />}{!!activeBurned && <i className="is-active" style={{ flexGrow: activeBurned }} />}
      </div>
      <div className="jv-burn__key"><span>{restingBurned === null ? "Resting not synced" : whole(restingBurned) + " resting"}</span><span>{activeBurned === null ? "Active not synced" : whole(activeBurned) + " active"}</span></div>
    </div>}
    <div className="jv-day__hero">
      {show("budget") && <div className="jv-day__budget">
        <Dial share={allowance === null || allowance <= 0 || eaten === null ? null : eaten / allowance} over={over} label={remaining === null ? "Calories left unknown" : whole(Math.abs(remaining)) + (over ? " calories over budget" : " calories left")}>
          <small>Calories</small>
          <b className="num-xl">{remaining === null ? "–" : whole(Math.abs(remaining))}</b>
          <small>{over ? "kcal over" : "kcal left"}</small>
        </Dial>
        <dl className="jv-day__math">
          {row("Resting target", or(kcal?.restingKcal))}
          {row("Active", typeof kcal?.activeKcal === "number" ? "+" + whole(kcal.activeKcal) : "–")}
          {row("Deficit goal", typeof kcal?.deficitKcal === "number" ? "−" + whole(kcal.deficitKcal) : "–")}
          {row("Budget", or(allowance), "is-sum")}
          {row("Eaten", or(eaten), "is-eaten")}
        </dl>
        <p className="jv-day__note">
          {budgetNote && <span>{budgetNote}</span>}
          {budgetNote && (kcal?.restingKcal == null || kcal?.deficitKcal == null)
            ? <button type="button" className="jv-link" onClick={openTargets}>Set targets</button>
            : <button type="button" className="jv-link" onClick={nutrition}>Meals <ArrowUpRight size={12} aria-hidden="true" /></button>}
        </p>
      </div>}
      <div className="jv-day__goals">
        {show("protein") && <Goal id="protein" icon={<Barbell size={15} aria-hidden="true" />} label="Protein" open={nutrition}
          value={proteinLeft === null ? "–" : proteinLeft <= 0 && unknown === 0 ? "Target met" : (unknown ? "up to " : "") + whole(Math.max(0, proteinLeft)) + " g left"}
          share={progress(proteinEaten, proteinTarget)} tone={standing(proteinEaten, proteinTarget, { pace: dayPace() })}
          foot={proteinTarget === null ? "No protein target" : proteinEaten === null ? "Protein not known" : whole(proteinEaten) + " of " + whole(proteinTarget) + " g" + (unknown ? " · " + unknown + (unknown === 1 ? " meal" : " meals") + " without protein" : "")} />}
        {show("steps") && <Goal id="steps" icon={<Footprints size={15} aria-hidden="true" />} label="Steps" open={() => openHealth({ metric: "steps", period: "Day" })}
          value={steps.value === null ? "–" : stepLeft === null ? whole(steps.value) : stepLeft <= 0 ? "Target met" : whole(stepLeft) + " left"}
          share={progress(steps.value, steps.target)} tone={standing(steps.value, steps.target, { pace: dayPace() })}
          foot={steps.value === null ? steps.note : steps.target === null ? "No step target" : whole(steps.value) + " of " + whole(steps.target)} />}
        {show("sleep") && <Goal id="sleep" icon={<Moon size={15} aria-hidden="true" />} label="Sleep" open={() => openHealth({ metric: "sleep", period: "Day" })}
          value={sleep.value === null ? "–" : hoursText(sleep.value)} share={progress(sleep.value, sleep.target)} tone={standing(sleep.value, sleep.target, { near: .85 })}
          foot={short === null ? sleep.note : short > 0 ? hoursText(short / 60) + " short of " + hoursText(sleep.target) : "Target of " + hoursText(sleep.target) + " met"} />}
      </div>
    </div>
    {(show("gym") || show("run")) && <div className="jv-day__foot">
      {workouts === null ? <span className="jv-muted">Workouts not loaded</span>
        : !workouts.length ? <span className="jv-muted">No workout today</span>
          : workouts.map(session => <span key={session.id}><strong>{sessionName(session, log)}</strong> <span className="jv-muted">{session.activeKcal === null ? "no active calories synced" : whole(session.activeKcal) + " kcal included in active"}</span></span>)}
      <span className="jv-grow" />
      <button type="button" className="jv-link" onClick={() => openHealth({ metric: "training", period: "Day" })}>View workout <ArrowUpRight size={12} aria-hidden="true" /></button>
    </div>}
  </div>;
}
