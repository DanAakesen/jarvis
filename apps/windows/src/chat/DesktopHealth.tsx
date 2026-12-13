import { usePageState, usePageTopic } from "../design/PageMemory";
import { useEffect, useMemo, useState } from "react";
import { ArrowClockwise, Barbell, Check, Plus } from "@phosphor-icons/react";
import { LayoutTools, PanelGrid, usePageLayout } from "../design/PanelLayout";
import { ChartEditing } from "../design/charts";
import type { Note } from "../library/useLibrary";
import { mobileLog } from "../library/gym-note";
import { clock, Fresh } from "../design/Widget";
import { HealthContext, healthStore, useHealth, useMetric, type Span } from "../health/health-read";
import { useTraining, useWindow } from "../health/HealthParts";
import { Recovery } from "../health/RecoveryPanel";
import { BodyOverview, DayFigures, Energy, NutritionOverview, SessionPanel, SleepStages, Strength, TrainingYear, WeekCatchUp, WorkoutTypes, bodyParts } from "../health/OverviewWidgets";
import { BedtimeWake, BodyChart, BudgetToday, ByWeekday, Composition, Distance, EarlierWeeksPanel, EveryDay, Goals, GymNotes, History, LoggedDays, LoggedYear, Meals, Night, OnLoggedDays, Records, Runs, SessionsTable, SleepTrend, TrainingTime, WeeksTarget, WorkoutLog } from "../health/TabWidgets";
import { BodyTrends } from "./BodyTrends";
import { HealthCapture } from "./HealthCapture";
import { localDate, type Capture, type HealthRoute, type Lift, type Workout } from "./health-data";
import "../design/health.css";

const tabs = [["overview", "Overview"], ["training", "Training"], ["steps", "Steps"], ["sleep", "Sleep"], ["nutrition", "Nutrition"], ["body", "Body"]] as const;
type Tab = typeof tabs[number][0];
const spans: [Span, string][] = [[7, "7 days"], [30, "30 days"], [90, "90 days"], [365, "Year"]];
// A link from Home names a measure and a period; the period control here counts days back from today.
const spanOf = { Day: 7, Week: 7, Month: 30, All: 365 } as const;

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

const topic = (tab: Tab, span: Span) => [tabs.find(([id]) => id === tab)![1], spans.find(([days]) => days === span)![1]].join(" · ");

function useSessionTopic(tab: "overview" | "training", sessions: ReturnType<typeof useTraining>["sessions"], id?: string, day?: string) {
  const { span } = useHealth();
  const picked = sessions.find(s => s.id === id);
  const session = picked && [picked.day !== day && picked.day, picked.kind, picked.minutes !== null && Math.round(picked.minutes) + " min"].filter(Boolean).join(" ");
  usePageTopic([topic(tab, span), day, session].filter(Boolean).join(" · "));
}

/** Overview: the selected day drives the Day figures and the Session. */
function Overview({ today, training }: { today: string; training: () => void }) {
  const { sessions } = useTraining(), [day, setDay] = usePageState("day", today), [session, setSession] = usePageState<string | undefined>("overviewSession", undefined);
  useSessionTopic("overview", sessions, session, day);
  const from = useWindow().days[0];
  // A day or session before the period that is shown gives way to today and the latest session.
  useEffect(() => { setDay(now => now < from ? today : now); setSession(now => now && (sessions.find(s => s.id === now)?.day ?? from) < from ? undefined : now); }, [from, today, sessions]);
  function pick(next: string) {
    // The selected day again: back to today and the latest session.
    if (next === day) { setDay(today); setSession(undefined); return; }
    setDay(next);
    setSession(sessions.filter(s => s.synced && s.day === next).at(-1)?.id ?? session);
  }
  return <>
    <TrainingYear selected={day} onSelect={pick} />
    <DayFigures day={day} onSelect={next => next !== day && pick(next)} /><SessionPanel from={from} id={session} onSelect={id => { setSession(id); setDay(sessions.find(s => s.id === id)?.day ?? day); }} />
    <Strength /><Energy />
    <WorkoutTypes go={training} />
    <WeekCatchUp kind="steps" /><WeekCatchUp kind="deficit" /><SleepStages />
    <Recovery /><BodyOverview /><NutritionOverview />
  </>;
}
function Training({ notes, open, edit }: { notes: Note[]; open: (path: string, directory: string) => void; edit: (entry: Workout | Lift) => void }) {
  const [session, setSession] = usePageState<string | undefined>("trainingSession", undefined);
  useSessionTopic("training", useTraining().sessions, session);
  return <>
    <TrainingTime /><WeeksTarget />
    <SessionsTable selected={session} onSelect={setSession} edit={edit} /><SessionPanel w={5} id={session} onSelect={setSession} />
    <Runs /><Strength w={7} />
    <WorkoutTypes w={6} />
    <Records edit={edit} /><WorkoutLog edit={edit} w={notes.some(note => mobileLog.test(note.id)) ? 3 : 6} /><GymNotes notes={notes} open={open} />
    <History metric="training" />
  </>;
}

export function DesktopHealth({ account, notes, open, initial }: { initial?: HealthRoute; account: string | null; notes: Note[]; open: (path: string, directory: string) => void }) {
  const [tab, setTab] = usePageState<Tab>("tab", initial?.metric ?? "overview", !!initial), [span, setSpan] = usePageState<Span>("span", initial ? spanOf[initial.period] : 30, !!initial);
  usePageTopic(tab === "overview" || tab === "training" ? null : topic(tab, span));
  const [capture, setCapture] = useState<Capture | null>(null), [editing, setEditing] = useState<Workout | Lift | null>(null), [receipt, setReceipt] = useState("");
  const store = useMemo(() => healthStore(account), [account]), today = useMemo(() => localDate(new Date()), []);
  const scope = useMemo(() => ({ store, account, today, span }), [store, account, today, span]);
  const layout = usePageLayout("Health", tab);
  useEffect(() => store.revisit(), [store]);
  // The confirmation of a save goes away by itself.
  useEffect(() => { if (!receipt) return; const timer = window.setTimeout(() => setReceipt(""), 3000); return () => window.clearTimeout(timer); }, [receipt]);
  function saved(message: string, next?: Tab) {
    setCapture(null); setEditing(null); setReceipt(message);
    if (next) setTab(next);
    store.refresh();
  }
  const log = (kind: Capture, primary?: boolean) => <button type="button" key={kind} className={"jv-btn" + (primary ? " jv-btn--primary" : "")} aria-pressed={capture === kind}
    onClick={() => { setReceipt(""); setEditing(null); setCapture(capture === kind ? null : kind); }}>{primary ? <Barbell size={15} aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}Log {kind}</button>;
  return <HealthContext.Provider value={scope}><div className="jv jv-page jv-health-page" onKeyDown={layout.onKeyDown}>
    <header className="jv-pagehead"><h1>Health</h1><Synced /><span className="jv-grow" />
      <div className="jv-seg" role="group" aria-label="Period">{spans.map(([days, name]) => <button type="button" key={days} aria-pressed={span === days} onClick={() => setSpan(days)}>{name}</button>)}</div>
      {!layout.editing && <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Refresh health data" title="Refresh" onClick={() => store.refresh()}><ArrowClockwise size={15} aria-hidden="true" /></button>}
      <LayoutTools layout={layout} beforeEdit={() => { setCapture(null); setEditing(null); }} />
      {!layout.editing && <div className="jv-row" role="group" aria-label="Log health entry">{log("meal")}{log("lift")}{log("workout", true)}</div>}
    </header>
    <nav className="jv-hl-tabs" aria-label="Health sections">{tabs.map(([id, name]) => <button type="button" key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>{name}</button>)}</nav>
    <div className="jv-page__body jv-hl-body">
      {capture && <HealthCapture account={account} key={capture} kind={capture} onClose={() => setCapture(null)} onSaved={message => saved(message, capture === "meal" ? "nutrition" : "training")} />}
      {editing && <HealthCapture account={account} key={editing.id} kind={"sessionType" in editing ? "workout" : "lift"} existing={editing} onClose={() => setEditing(null)} onSaved={message => saved(message)} />}
      {receipt && <div role="status" className="health-receipt jv-toast"><Check size={16} aria-hidden="true" />{receipt}</div>}
      <ChartEditing.Provider value={layout.editing}><PanelGrid layout={layout} className="jv-hl-grid" label={tabs.find(([id]) => id === tab)![1]}>
        {tab === "overview" && <Overview today={today} training={() => setTab("training")} />}
        {tab === "training" && <Training notes={notes} open={open} edit={entry => { setReceipt(""); setCapture(null); setEditing(entry); }} />}
        {tab === "steps" && <><WeekCatchUp kind="steps" w={4} large /><EveryDay /><EarlierWeeksPanel /><History metric="steps" w={8} /><Distance /></>}
        {tab === "sleep" && <><Night /><SleepStages w={7} title="Every night" /><BedtimeWake /><SleepTrend /><Goals metric="sleep" /><ByWeekday /><History metric="sleep" w={8} /></>}
        {tab === "nutrition" && <><LoggedYear /><LoggedDays /><OnLoggedDays /><Energy w={8} /><WeekCatchUp kind="deficit" w={4} /><BudgetToday /><Meals /><Goals metric="nutrition" /><History metric="nutrition" /></>}
        {tab === "body" && <>{bodyParts.map(part => <BodyChart key={part.id} part={part} />)}<Composition /><Strength w={5} title="Strength for your weight" /><BodyTrends account={account} /></>}
      </PanelGrid></ChartEditing.Provider>
    </div>
  </div></HealthContext.Provider>;
}
