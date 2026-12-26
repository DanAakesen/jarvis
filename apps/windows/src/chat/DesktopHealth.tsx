import { usePageState, usePageTopic } from "../design/PageMemory";
import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { ArrowClockwise, Barbell, Check, Plus } from "@phosphor-icons/react";
import { LayoutTools, PanelGrid, usePageLayout } from "../design/PanelLayout";
import { ChartEditing } from "../design/charts";
import type { Note } from "../library/useLibrary";
import { mobileLog } from "../library/gym-note";
import { clock, Fresh } from "../design/Widget";
import { refreshLine } from "../design/Loading";
import { useGuidedView } from "../control/useGuidedView";
import { resolveHealthGuide, windowBounds } from "../health/guided-health.mjs";
import { addDays, trainingDay } from "../home/home-data.mjs";
import { PageReadContext } from "../ui/useWorkspaceRead";
import { HealthContext, reportKey, rowsKey, useHealth, useMetric, WORKOUT_LOG_PARAMS, type Rows, type Span, type WorkoutLogReport } from "../health/health-read";
import { Stepper, dayText, useMusclePick, useTraining, useWindow } from "../health/HealthParts";
import { ProgressPanels } from "../health/ProgressPanels";
import { Recovery } from "../health/RecoveryPanel";
import { DayFigures, Energy, NutritionOverview, SessionPanel, SleepStages, Strength, TrainingYear, WeekCatchUp, WorkoutTypes, bodyParts } from "../health/OverviewWidgets";
import { BedtimeWake, BodyChart, BudgetToday, ByWeekday, Composition, Distance, EarlierWeeksPanel, EveryDay, Goals, GymNotes, History, LoggedDays, LoggedYear, Meals, Night, OnLoggedDays, Records, Runs, SessionsTable, SleepTrend, TrainingTime, WeeksTarget, WorkoutLog } from "../health/TabWidgets";
import { BodyTrends } from "./BodyTrends";
import { refreshSleepGoal } from "../ui/ChartGoals";
import { HealthCapture } from "./HealthCapture";
import { localDate, muscleGroups, type Capture, type HealthRoute, type Lift, type Workout } from "./health-data";
import "../design/health.css";

const tabs = [["overview", "Overview"], ["training", "Training"], ["steps", "Steps"], ["sleep", "Sleep"], ["nutrition", "Nutrition"], ["body", "Body"]] as const;
type Tab = typeof tabs[number][0];
const spans = [["day", "Day"], ["week", "Week"], ["month", "Month"], ["year", "Year"]] as const;
// Home links override the remembered period once. Older All links open the longest available period.
const spanOf = { Day: "day", Week: "week", Month: "month", Year: "year", All: "year" } as const;

/** Steps through single days while Day is the period. */
function DayStepper({ today, day, setDay }: { today: string; day: string; setDay: (next: string) => void }) {
  const { from, year } = windowBounds(today, "day", day);
  return <><Stepper what="day" label={dayText(from, true)} previous={from > year[0] ? () => setDay(addDays(from, -1)) : undefined} next={from < today ? () => setDay(addDays(from, 1)) : undefined} />
    {from !== today && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => setDay(today)}>Today</button>}</>;
}

/** When Apple Health data last reached Jarvis. Always words beside the dot. */
function Synced() {
  const steps = useMetric("step_count"), at = steps.data?.synced;
  if (steps.error && !steps.data) return <Fresh state="failed">Not loaded</Fresh>;
  if (!steps.data) return null;
  if (!window.jarvisWindow) return <Fresh state="stale">Preview data</Fresh>;
  if (!at) return <Fresh state="stale">Apple Health · no sync time</Fresh>;
  const day = localDate(new Date(at)) === localDate(new Date()) ? "" : new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" }) + " ";
  return <Fresh state={steps.error ? "stale" : undefined}>Apple Health · synced {day}{clock(at)}</Fresh>;
}

const topic = (tab: Tab, span: Span) => [tabs.find(([id]) => id === tab)![1], span === "last_month" ? "Last month" : spans.find(([days]) => days === span)![1]].join(" · ");

function useSessionTopic(tab: "overview" | "training", sessions: ReturnType<typeof useTraining>["sessions"], id?: string, day?: string) {
  const { span } = useHealth();
  const picked = sessions.find(s => s.id === id);
  const session = picked && [picked.day !== day && picked.day, picked.kind, picked.minutes !== null && Math.round(picked.minutes) + " min"].filter(Boolean).join(" ");
  usePageTopic([topic(tab, span), day, session].filter(Boolean).join(" · "));
}

/** Overview: the briefing and progress first; the selected day drives the Day figures and the Session. */
function Overview({ today, training, onDay }: { today: string; training: () => void; onDay: (day: string) => void }) {
  const { sessions } = useTraining(), [chosen, setDay] = usePageState("day", ""), day = chosen || today, [session, setSession] = usePageState<string | undefined>("overviewSession", undefined);
  useSessionTopic("overview", sessions, session, day);
  const view = useWindow(), from = view.from, to = view.to;
  // A day or session outside the period that is shown gives way to the period's latest day and session.
  useEffect(() => {
    setDay(now => (now || today) < from || (now || today) > to ? (to === today ? "" : to) : now);
    setSession(now => {
      const at = sessions.find(s => s.id === now)?.day;
      return now && (!at || at < from || at > to) ? undefined : now;
    });
  }, [from, to, sessions]);
  function pick(next: string) {
    // The selected day again: back to the period's latest day and session.
    if (next === day) { setDay(to === today ? "" : to); setSession(undefined); return; }
    setDay(next === today ? "" : next);
    setSession(sessions.filter(s => s.synced && s.day === next).at(-1)?.id ?? session);
  }
  return <>
    <ProgressPanels onDay={onDay} training={training} />
    <TrainingYear selected={day} onSelect={pick} />
    <DayFigures day={day} onSelect={next => next !== day && pick(next)} /><SessionPanel from={from} to={to} id={session} onSelect={id => { setSession(id); setDay(sessions.find(s => s.id === id)?.day ?? day); }} />
    <Energy />
    <WeekCatchUp kind="steps" /><WeekCatchUp kind="deficit" />
    <SleepStages w={5} /><Recovery /><NutritionOverview />
  </>;
}
function Training({ notes, open, edit, sessionFilter, onSessionFilter }: { notes: Note[]; open: (path: string, directory: string) => void; edit: (entry: Workout | Lift) => void; sessionFilter: "all" | "gym" | "run" | "other"; onSessionFilter: (next: "all" | "gym" | "run" | "other") => void }) {
  const [session, setSession] = usePageState<string | undefined>("trainingSession", undefined);
  const view = useWindow();
  useSessionTopic("training", useTraining().activities.filter(s => s.day >= view.from && s.day <= view.to), session);
  return <>
    <TrainingTime /><WeeksTarget />
    <SessionsTable selected={session} onSelect={setSession} edit={edit} filter={sessionFilter} onFilter={onSessionFilter} /><SessionPanel from={view.from} to={view.to} other={sessionFilter === "other"} w={5} id={session} onSelect={setSession} />
    <Runs /><Strength w={7} />
    <WorkoutTypes w={6} />
    <Records edit={edit} /><WorkoutLog edit={edit} w={notes.some(note => mobileLog.test(note.id)) ? 3 : 6} /><GymNotes notes={notes} open={open} />
    <History metric="training" />
  </>;
}

/** Registers guided-view handlers for training, sleep, and steps (fallback when Home's Steps tile is hidden). */
function HealthGuidedViews({ root, tab, setTab, span, setSpan, sessionFilter, setSessionFilter, hiddenPanels, busy }: {
  root: RefObject<HTMLDivElement | null>; tab: Tab; setTab: (next: Tab) => void; span: Span; setSpan: (next: Span) => void;
  sessionFilter: "all" | "gym" | "run" | "other"; setSessionFilter: (next: "all" | "gym" | "run" | "other") => void; hiddenPanels: readonly string[]; busy: boolean;
}) {
  const { store, account, today, day } = useHealth();
  const [muscle, setMuscle] = useMusclePick();
  const ctx = {
    today, day, tab, span, muscle, sessionFilter, busy, hiddenPanels,
    muscleChoices: muscleGroups,
    setTab, setSpan,
    setMuscle: (next: string) => setMuscle(next, false),
    setSessionFilter,
    readWorkouts: () => store.get<Rows>(rowsKey(account, today, "daily.health.workouts")),
    readWorkoutLog: () => store.get<WorkoutLogReport>(reportKey(account, "workoutLog", WORKOUT_LOG_PARAMS, today)),
    readSleep: () => store.get<Rows>(rowsKey(account, today, "daily.health.sleep")),
    readSteps: () => store.get<Rows>(rowsKey(account, today, "daily.health.metrics", { metric: "step_count" })),
    findPanel: (title: string) => root.current?.querySelector<HTMLElement>(`[data-layout-panel="${title}"]`) ?? null,
  };
  useGuidedView("training", request => resolveHealthGuide("training", request, ctx));
  useGuidedView("sleep", request => resolveHealthGuide("sleep", request, ctx));
  useGuidedView("steps", request => resolveHealthGuide("steps", request, ctx));
  return null;
}

export function DesktopHealth({ account, notes, open, initial }: { initial?: HealthRoute; account: string | null; notes: Note[]; open: (path: string, directory: string) => void }) {
  const [tab, setTab] = usePageState<Tab>("tab", initial?.metric ?? "overview", !!initial), [span, setSpan] = usePageState<Span>("span", initial ? spanOf[initial.period] : "month", !!initial);
  const [sessionFilter, setSessionFilter] = usePageState<"all" | "gym" | "run" | "other">("workouts", "all");
  usePageTopic(tab === "overview" || tab === "training" ? null : topic(tab, span));
  const [capture, setCapture] = useState<Capture | null>(null), [editing, setEditing] = useState<Workout | Lift | null>(null), [receipt, setReceipt] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const store = useContext(PageReadContext).health;
  const [today, setToday] = useState(() => trainingDay(new Date().toISOString()));
  const [selectedDay, selectDay] = usePageState("periodDay", "", !!initial);
  const day = selectedDay || today;
  const setDay = (next: string) => selectDay(next === today ? "" : next);
  function chooseSpan(next: Span) {
    if (next === "day") setDay(today);
    setSpan(next);
  }
  useEffect(() => {
    const resume = (event?: Event) => {
      if (document.hidden) return;
      const date = trainingDay(new Date().toISOString());
      if (date !== today) setToday(date);
      else if (event) store.checkVisible();
    };
    // Check on the minute boundary, including Copenhagen midnight when travelling.
    let timer: number;
    const tick = () => {
      resume();
      timer = window.setTimeout(tick, 60_000 - Date.now() % 60_000);
    };
    tick();
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [store, today]);
  const scope = useMemo(() => ({ store, account, today, span, day }), [store, account, today, span, day]);
  const layout = usePageLayout("Health", tab);
  // One line under the heading covers all background checks.
  const revalidating = useSyncExternalStore(store.subscribe, store.revalidating);
  // The confirmation of a save goes away by itself.
  useEffect(() => { if (!receipt) return; const timer = window.setTimeout(() => setReceipt(""), 3000); return () => window.clearTimeout(timer); }, [receipt]);
  function saved(message: string, next?: Tab) {
    setCapture(null); setEditing(null); setReceipt(message);
    if (next) setTab(next);
    window.dispatchEvent(new Event("jarvis-health-changed"));
  }
  const log = (kind: Capture, primary?: boolean) => <button type="button" key={kind} className={"jv-btn" + (primary ? " jv-btn--primary" : "")} aria-pressed={capture === kind}
    onClick={() => { setReceipt(""); setEditing(null); setCapture(capture === kind ? null : kind); }}>{primary ? <Barbell size={15} aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}{kind === "workout" ? "Log muscles" : "Log " + kind}</button>;
  return <HealthContext.Provider value={scope}>
    <HealthGuidedViews root={root} tab={tab} setTab={setTab} span={span} setSpan={chooseSpan} sessionFilter={sessionFilter} setSessionFilter={setSessionFilter} hiddenPanels={layout.scope.hidden} busy={layout.editing || !!capture || !!editing} />
    <div ref={root} className="jv jv-page jv-health-page" onKeyDown={layout.onKeyDown}>
    <header className={"jv-pagehead" + (revalidating ? refreshLine : "")}><h1>Health</h1><Synced /><span className="jv-grow" />
      {span === "day" && <DayStepper today={today} day={day} setDay={setDay} />}
      <div className="jv-seg" role="group" aria-label="Period" data-control="choice">{spans.map(([days, name]) => <button type="button" key={days} aria-pressed={span === days} onClick={() => chooseSpan(days)}>{name}</button>)}</div>
      {!layout.editing && <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Refresh health data" title="Refresh" onClick={() => { store.refresh(); refreshSleepGoal(); }}><ArrowClockwise size={15} aria-hidden="true" /></button>}
      <LayoutTools layout={layout} beforeEdit={() => { setCapture(null); setEditing(null); }} />
      {!layout.editing && <div className="jv-row" role="group" aria-label="Log health entry">{log("meal")}{log("lift")}{log("workout", true)}</div>}
    </header>
    <nav className="jv-hl-tabs" aria-label="Health sections" data-control="choice">{tabs.map(([id, name]) => <button type="button" key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>{name}</button>)}</nav>
    <div className="jv-page__body jv-hl-body">
      {capture && <HealthCapture account={account} key={capture} kind={capture} onClose={() => setCapture(null)} onSaved={message => saved(message, capture === "meal" ? "nutrition" : "training")} />}
      {editing && <HealthCapture account={account} key={editing.id} kind={"sessionType" in editing ? "workout" : "lift"} existing={editing} onClose={() => setEditing(null)} onSaved={message => saved(message)} />}
      {receipt && <div role="status" className="health-receipt jv-toast"><Check size={16} aria-hidden="true" />{receipt}</div>}
      <ChartEditing.Provider value={layout.editing}><PanelGrid layout={layout} className="jv-hl-grid" label={tabs.find(([id]) => id === tab)![1]}>
        {tab === "overview" && <Overview today={today} training={() => setTab("training")} onDay={next => { setDay(next); setSpan("day"); }} />}
        {tab === "training" && <Training notes={notes} open={open} edit={entry => { setReceipt(""); setCapture(null); setEditing(entry); }} sessionFilter={sessionFilter} onSessionFilter={setSessionFilter} />}
        {tab === "steps" && <><WeekCatchUp kind="steps" w={4} large /><EveryDay /><EarlierWeeksPanel /><History metric="steps" w={8} /><Distance /></>}
        {tab === "sleep" && <><Night /><SleepStages w={7} title="Every night" /><BedtimeWake /><SleepTrend /><Goals metric="sleep" /><ByWeekday /><History metric="sleep" w={8} /></>}
        {tab === "nutrition" && <><LoggedYear /><LoggedDays /><OnLoggedDays /><Energy w={8} /><WeekCatchUp kind="deficit" w={4} /><BudgetToday /><Meals /><Goals metric="nutrition" /><History metric="nutrition" /></>}
        {tab === "body" && <>{bodyParts.map(part => <BodyChart key={part.id} part={part} />)}<Composition /><Strength w={5} title="Strength for your weight" /><BodyTrends account={account} /></>}
      </PanelGrid></ChartEditing.Provider>
    </div>
  </div></HealthContext.Provider>;
}
