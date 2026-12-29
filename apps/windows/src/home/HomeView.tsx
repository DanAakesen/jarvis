import { useReflow } from "../design/useReflow";
import { notify } from "../design/Feedback";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "../design/tokens.css";
import "../design/components.css";
import "../design/polish.css";
import "./home.css";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Hash, MagicWand, PencilSimple, Plus, SquaresFour, Table } from "@phosphor-icons/react";
import { ChatComposer } from "../chat/ChatComposer";
import type { FactoryLocation } from "../chat/factory-navigation";
import type { HealthRoute, Period } from "../chat/health-data";
import type { PreviewChat } from "../chat/usePreviewChat";
import { useControl, useControlPart, type ControlItem } from "../control/useWorkspaceControl";
import { Menu, MenuRow } from "../design/Menu";
import { LayoutsMenu } from "../design/LayoutsMenu";
import { chartTypes, type ChartType } from "../design/charts";
import { ThemeButton } from "./ThemeButton";
import type { AppearanceController } from "../ui/useAppearance";
import { clock, Empty, Fresh, WidgetContext, type WidgetControls } from "../design/Widget";
import { localDate, type Library, type Scope } from "../library/useLibrary";
import { ActivityWidget } from "./ActivityWidget";
import { useLayoutCommands } from "./useLayoutCommands";
import { CalendarWidget } from "./CalendarWidget";
import { buildHomeControls, chartPickerFromTarget, documentHomeEnv, homeChartSummary, type HomeControlState, type OpenChartPicker } from "./home-control.mjs";
import { adoptAuto, adoptDay, change, chartNames, defaultLayout, hideWidget, move, normalize, reclaimRows, resize, restoreWidget, shift, shownItems, span, titleOf, widgets } from "./home-layout.mjs";
import { NotesWidget, TasksWidget } from "./ListWidgets";
import { MailWidget } from "./MailWidget";
import { openMailWith } from "../mail/assist";
import { HomeRefresh } from "./useHomeRead";
import { FactoryWidget } from "./WorkWidgets";
import { UsageWidget } from "./UsageWidget";
import { BriefingWidget } from "./BriefingWidget";
import { BriefingQuiet, useBriefingPresent } from "./BriefingPresence";

type Layout = ReturnType<typeof defaultLayout>;
type Item = Layout["items"][number];
type Props = {
  beside: boolean;
  account: string | null; library: Library; chat: PreviewChat; reduced: boolean;
  records: { inspectNote: (id: string) => void; inspectTask: (id: string) => void; createRecord: (kind: "notes" | "tasks", date?: string, scope?: Scope, title?: string) => void };
  navigate: (section: "chat" | "tasks" | "notes" | "usage" | "settings" | "calendar" | "mail") => void;
  appearance: AppearanceController; openHealth: (route: HealthRoute) => void; openFactory: (location?: FactoryLocation) => void;
};
const storage = "jarvis.windows.home.v1";
const chartIcon = (id: string): ReactNode => id === "auto" ? <MagicWand size={16} aria-hidden="true" /> : id === "numbers" ? <Hash size={16} aria-hidden="true" /> : id === "table" ? <Table size={16} aria-hidden="true" /> : chartTypes[id as ChartType].icon;
function stored(): Layout {
  try {
    let layout = normalize(JSON.parse(localStorage.getItem(storage) ?? "null"));
    // Each once: a layout from before "Best for each" or the Day card takes it.
    for (const [key, adopt] of [[".auto", adoptAuto], [".day", adoptDay]] as const) {
      if (localStorage.getItem(storage + key)) continue;
      localStorage.setItem(storage + key, "1");
      layout = adopt(layout);
      localStorage.setItem(storage, JSON.stringify(layout));
    }
    return layout;
  } catch { return defaultLayout(); }
}

export function HomeView({ beside, account, appearance, library, chat, reduced, records, navigate, openHealth, openFactory }: Props) {
  const [saved, setSaved] = useState(stored), [draft, setDraft] = useState<Layout | null>(null);
  const [adding, setAdding] = useState(false), [leaving, setLeaving] = useState(false), [dayRows, setDayRows] = useState<number | null>(null);
  const [tick, setTick] = useState(0), [read, setRead] = useState(() => new Date());
  const [saveError, setSaveError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null), add = useRef<HTMLButtonElement>(null);
  const page = useRef<HTMLDivElement>(null), editBtn = useRef<HTMLButtonElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const trackedPicker = useRef<OpenChartPicker | null>(null);
  const control = useControl();
  const today = localDate();
  const editing = !!draft, layout = draft ?? saved;
  const grid = useReflow<HTMLDivElement>(draft);
  const live = useRef({ saved, draft });
  live.current = { saved, draft };

  function persist(next: Layout) {
    try {
      localStorage.setItem(storage, JSON.stringify(next));
      setSaved(next); setSaveError(""); return true;
    } catch { setSaveError("Could not save the layout on this PC."); return false; }
  }
  function saveLayout(next: Layout) {
    if (live.current.draft !== next || !persist(next)) return false;
    setAdding(false);
    setDraft(null);
    notify("Layout saved");
    return true;
  }
  const applyDraft = useCallback((next: Layout) => {
    live.current = { saved: live.current.saved, draft: next };
    setAdding(false);
    setDraft(next);
  }, []);
  useLayoutCommands({ page, saveButton, addButton: add, editButton: editBtn, saved, draft, saveError, setDraft: applyDraft, saveLayout });
  // Outside edit mode a widget's own setting is kept at once. In edit mode every change waits for Save layout.
  function update(next: (layout: Layout) => Layout, forceDraft = false) {
    const { saved, draft } = live.current;
    if (draft || forceDraft) { const value = next(draft ?? saved); live.current = { saved, draft: value }; setDraft(value); }
    else persist(next(saved));
  }
  const enterEdit = useCallback(() => {
    const { saved: currentSaved, draft: currentDraft } = live.current;
    const value = currentDraft ?? currentSaved;
    live.current = { saved: currentSaved, draft: value };
    setDraft(value);
  }, []);

  const controlEnv = useMemo(() => documentHomeEnv(document, () => page.current, () => editBtn.current), []);
  const [homeControl, setHomeControl] = useState<{ items: ControlItem[]; state: HomeControlState; fingerprint: string }>(() => ({
    items: [],
    state: { editing, openPicker: null, charts: homeChartSummary(layout) },
    fingerprint: "",
  }));
  const scanControls = useCallback(() => {
    if (!control) return;
    const currentEditing = !!live.current.draft;
    const currentLayout = live.current.draft ?? live.current.saved;
    if (!currentEditing || controlEnv.chartMenus().length === 0) trackedPicker.current = null;
    const next = buildHomeControls({
      env: controlEnv,
      layout: currentLayout,
      editing: currentEditing,
      trackedPicker: trackedPicker.current,
      getLive: () => ({
        editing: !!live.current.draft,
        layout: live.current.draft ?? live.current.saved,
        trackedPicker: trackedPicker.current,
      }),
      enterEdit,
      setTrackedPicker: picker => { trackedPicker.current = picker; },
    });
    setHomeControl(prev => prev.fingerprint === next.fingerprint ? prev : next);
  }, [control, controlEnv, enterEdit]);

  useLayoutEffect(() => { scanControls(); }, [scanControls, editing, layout, adding]);
  useEffect(() => {
    if (!control || !page.current) return;
    const root = page.current;
    let quickTimer = 0, settleTimer = 0, moveTimer = 0;
    const soon = () => {
      if (quickTimer) return;
      quickTimer = window.setTimeout(() => {
        quickTimer = 0;
        scanControls();
        // Menu portals mount with visibility:hidden before their layout effect places them; re-check once if pending.
        if (controlEnv.chartMenus().some(menu => (menu as unknown as HTMLElement).style?.visibility === "hidden")) {
          window.clearTimeout(settleTimer);
          settleTimer = window.setTimeout(scanControls, 30);
        }
      }, 0);
    };
    const onMove = () => { window.clearTimeout(moveTimer); moveTimer = window.setTimeout(scanControls, 90); };
    const observer = new MutationObserver(soon);
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["aria-checked", "aria-expanded", "aria-hidden", "aria-disabled", "disabled", "hidden", "inert", "data-chart"],
    });
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(onMove) : null;
    resize?.observe(root);
    window.addEventListener("scroll", onMove, { capture: true, passive: true });
    window.addEventListener("resize", onMove);
    return () => {
      window.clearTimeout(quickTimer);
      window.clearTimeout(settleTimer);
      window.clearTimeout(moveTimer);
      observer.disconnect();
      resize?.disconnect();
      window.removeEventListener("scroll", onMove, { capture: true });
      window.removeEventListener("resize", onMove);
    };
  }, [control, controlEnv, scanControls]);
  useControlPart(control, "home", homeControl.items, homeControl.state);

  useEffect(() => {
    const again = () => { if (!document.hidden) { setTick(n => n + 1); setRead(new Date()); } };
    const timer = window.setInterval(again, 60_000);
    window.addEventListener("focus", again);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", again); };
  }, []);
  // Typing anywhere on Home starts a message.
  useEffect(() => {
    if (beside) return;
    const type = (event: KeyboardEvent) => {
      // A dialog over Home (a note opened from it) keeps the keys, also when its focus fell back to the page.
      if (live.current.draft || document.querySelector("[role=dialog][aria-modal=true]")) return;
      const target = event.target as HTMLElement | null;
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.key.length !== 1 || event.isComposing) return;
      if (target?.closest("input, textarea, select, [contenteditable=true], [role=menu], [role=dialog], [data-inline-entry=true]") || event.key === " " && target?.closest("button, a, summary")) return;
      input.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", type);
    return () => window.removeEventListener("keydown", type);
  }, [beside]);

  function controls(item: Item): WidgetControls {
    const spec = widgets[item.id];
    return {
      editing, title: titleOf(item), defaultTitle: spec.title, chart: item.chart, parts: item.parts, colours: item.colours, off: item.off,
      pieces: Object.entries(spec.pieces ?? {}).map(([id, name]) => ({ id, name, on: !item.off.includes(id) })),
      togglePiece: piece => update(l => { const off = l.items.find(i => i.id === item.id)!.off; return change(l, item.id, { off: off.includes(piece) ? off.filter(id => id !== piece) : [...off, piece] }); }),
      size: span(layout, item) + " × " + item.h, bare: !!spec.bare,
      charts: spec.charts.map(id => ({ id, name: chartNames[id as keyof typeof chartNames], icon: chartIcon(id) })),
      rename: title => update(l => change(l, item.id, { title })),
      // One chart of the widget gets its own type; a type for the whole widget replaces those.
      setChart: (chart, part) => update(l => change(l, item.id, part ? { parts: { ...l.items.find(i => i.id === item.id)!.parts, [part]: chart } } : { chart, parts: {} })),
      setColour: (part, slot) => update(l => change(l, item.id, { colours: { ...l.items.find(i => i.id === item.id)!.colours, [part]: slot } })),
      remove: () => update(l => hideWidget(l, item.id), true),
      edit: () => update(l => l, true),
      grow: (dw, dh, corner) => update(() => resize(layout, item.id, corner, { w: item.w + dw, h: item.h + dh }), true),
      move: (dx, dy, over) => {
        const target = layout.items.find(i => i.id === over);
        update(() => !target ? shift(layout, item.id, dx, dy)
          : layout.grid === "free" ? change(layout, item.id, { x: target.x, y: target.y }) : move(layout, item.id, target.id), true);
      },
    };
  }
  function startVoice() { navigate("chat"); chat.dispatch({ type: "voice", active: true }); if (!chat.busy) chat.dispatch({ type: "capture", input: "voice" }); }
  // A call about one Home message is always a new connection: never started while a call is open.
  function talkAbout(ref: { id: string; revision: string }) {
    if (chat.state.voice) return;
    navigate("chat");
    chat.dispatch({ type: "voice", active: true, homeBriefingRef: ref });
    if (!chat.busy) chat.dispatch({ type: "capture", input: "voice" });
  }
  function body(item: Item) {
    const set = (view: string) => update(l => change(l, item.id, { view }));
    switch (item.id) {
      case "briefing": return <BriefingWidget account={account} controls={controls(item)} reduced={reduced} voice={chat.state.voice}
        onChat={() => navigate("chat")} onVoice={talkAbout} />;
      case "activity": return <ActivityWidget account={account} today={today} period={item.view as Period} setPeriod={set} openHealth={openHealth} openTargets={() => navigate("settings")} onDayRows={setDayRows} />;
      case "calendar": return <CalendarWidget account={account} today={today} view={item.view as "agenda"} setView={set} tasks={library.tasks.items} openCalendar={() => navigate("calendar")} />;
      case "tasks": return <TasksWidget library={library} today={today} scope={item.view as Scope} setScope={set} inspect={records.inspectTask} create={title => records.createRecord("tasks", undefined, item.view as Scope, title)}
        openAll={() => { library.setScope(item.view as Scope); library.tasks.setQuery(""); library.tasks.close(); navigate("tasks"); }} />;
      case "notes": return <NotesWidget account={account} library={library} today={today} inspect={records.inspectNote} create={() => records.createRecord("notes")} openNotes={() => navigate("notes")} />;
      case "mail": return <MailWidget account={account} view={item.view} setView={set}
        open={(thread, folder) => { openMailWith({ thread: { threadId: thread.threadId, messageId: thread.messageId, folder } }); navigate("mail"); }}
        compose={() => { openMailWith({ compose: true }); navigate("mail"); }} openMail={() => navigate("mail")} openSettings={() => navigate("settings")} />;
      case "factory": return <FactoryWidget account={account} open={openFactory} />;
      case "usage": return <UsageWidget account={account} open={() => navigate("usage")} />;
    }
  }
  const briefingOn = layout.items.some(item => item.id === "briefing" && !item.hidden);
  const { present: briefingPresent, store: briefingStore } = useBriefingPresent(account, briefingOn);
  // The Home message takes room only while it has one to show, and always in Edit Home so it stays configurable. Nothing here changes the layout that is saved.
  const quiet = briefingOn && !editing && !briefingPresent;
  const fit = editing ? null : dayRows;
  const reclaimed = useMemo(() => {
    const first = quiet ? reclaimRows(layout, "briefing") : {};
    if (fit === null) return first;
    const moved = { ...layout, items: layout.items.map(item => quiet && item.id === "briefing" ? { ...item, hidden: true } : { ...item, y: first[item.id] ?? item.y }) };
    return { ...first, ...reclaimRows(moved, "activity", fit) };
  }, [quiet, fit, layout]);
  const shown = shownItems(layout).filter(item => !(quiet && item.id === "briefing")), hidden = layout.items.filter(item => item.hidden);
  const date = useMemo(() => new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" }).format(new Date(today + "T12:00:00")), [today]);
  const offline = library.remote && !library.connected;
  // The day in a line beside the date: what is overdue, what is due today and what comes next by the clock.
  const openTasks = library.tasks.items.filter(task => !task.done), overdue = openTasks.filter(task => !!task.due && task.due < today).length;
  const dueToday = openTasks.filter(task => task.due === today), hour = new Date().toTimeString().slice(0, 5);
  const next = dueToday.filter(task => task.time >= hour).sort((a, b) => a.time.localeCompare(b.time))[0];
  const brief = [
    overdue > 0 && <b key="late" className="is-late">{overdue} overdue</b>,
    dueToday.length > 0 ? <span key="due">{dueToday.length} due today</span> : openTasks.length > 0 && !overdue && <span key="due">Nothing due today</span>,
    next && <span key="next" className="jv-trunc">next {next.time} {next.title.replace(/\*\*|__|`/g, "")}</span>,
  ].filter(Boolean);

  return <HomeRefresh.Provider value={tick}>
    <div ref={page} className={"jv jv-home-page" + (editing ? " is-editing" : "") + (leaving ? " is-leaving" : "")}
      onClickCapture={event => {
        const picked = chartPickerFromTarget(event.target, live.current.draft ?? live.current.saved, !!live.current.draft);
        if (picked) trackedPicker.current = picked;
      }}
      onKeyDown={event => { if (event.key === "Escape" && editing) { event.preventDefault(); event.stopPropagation(); setAdding(false); setDraft(null); } }}>
      <header className="jv-pagehead">
        <h1><time dateTime={today}>{date}</time></h1>
        <Fresh state={offline ? "stale" : undefined}>{offline ? "Offline · read " + clock(read) : "Read " + clock(read)}</Fresh>
        {!editing && brief.length > 0 && <span className="jv-sub jv-today">{brief}</span>}
        {quiet && briefingStore && <BriefingQuiet store={briefingStore} />}
        <span className="jv-grow" />
        {editing ? <>
          <span className="jv-sub jv-hint">Drag to move · corner to resize</span>
          <div className="jv-seg" role="group" aria-label="Grid layout">{([2, 3, 4, "free"] as const).map(g =>
            <button type="button" key={g} aria-pressed={layout.grid === g} aria-label={g === "free" ? "Free placement" : g + " columns"} onClick={() => update(l => normalize({ ...l, grid: g }))}>{g === "free" ? "Free" : g + " col"}</button>)}</div>
          <button ref={add} type="button" className="jv-btn" aria-haspopup="menu" aria-expanded={adding} onClick={() => setAdding(!adding)}><Plus size={15} aria-hidden="true" />Add widget</button>
          <button type="button" className="jv-btn" onClick={() => { setAdding(false); setDraft(defaultLayout()); }}>Reset</button>
          <button type="button" className="jv-btn" onClick={() => { setAdding(false); setDraft(null); }}>Cancel</button>
          <button ref={saveButton} type="button" className="jv-btn jv-btn--primary" onClick={() => saveLayout(draft!)}><Check size={15} weight="bold" aria-hidden="true" />Save layout</button>
        </> : <><ThemeButton controller={appearance} onError={setSaveError} /><LayoutsMenu storageKey={storage + ".saved"} what="Home" current={saved} normalize={normalize} apply={layout => persist(normalize(layout))} /><button ref={editBtn} type="button" className="jv-btn" onClick={enterEdit}><PencilSimple size={15} aria-hidden="true" />Edit Home</button></>}
      </header>
      {saveError && <p className="jv-sub" role="alert">{saveError}</p>}
      {adding && add.current && <Menu anchor={add.current} label="Add a widget" width={230} onClose={() => setAdding(false)}>
        <div className="jv-menu-head">{hidden.length ? "Not on Home yet" : "Every widget is on Home"}</div>
        {hidden.map(item => <MenuRow key={item.id} icon={<SquaresFour size={16} aria-hidden="true" />} onSelect={() => { update(l => restoreWidget(l, item.id)); setAdding(false); }}>{titleOf(item)}</MenuRow>)}
      </Menu>}
      <div className="jv-home">
        {shown.length ? <div ref={grid} className={"jv-widgets jv-layout-grid" + (layout.grid === "free" ? " jv-widgets--free" : "")}>
          {shown.map(item => <section key={item.id} data-widget={item.id} aria-label={titleOf(item)}
            className={(item.id === "briefing" ? "jv-widget jv-briefing" : "jv-panel jv-widget") + (widgets[item.id].autoHeight ? " jv-widget--auto" : "") + (item.id === "activity" && fit !== null ? " jv-widget--fit" : "")}
            style={{ "--w": span(layout, item), "--rows": item.h, "--x": item.x, "--y": reclaimed[item.id] ?? item.y, ...(item.id === "activity" && fit !== null ? { "--fit": fit } : {}) } as React.CSSProperties}>
            <WidgetContext.Provider value={controls(item)}>{body(item)}</WidgetContext.Provider>
          </section>)}
        </div> : quiet ? null : <Empty icon={<SquaresFour size={24} aria-hidden="true" />} title="Home has no widgets"
          action={<button type="button" className="jv-btn jv-btn--sm" onClick={() => update(l => l, true)}><Plus size={14} aria-hidden="true" />Add widget</button>}>Add the ones you want to see when Jarvis opens.</Empty>}
      </div>
      {/* During a call the shell's composer stands under the page instead; Home's comes back, focused, when it ends. */}
      {!beside && !chat.state.voice && <ChatComposer chat={chat} full reduced={reduced} composer={input}
        onSend={() => { if (reduced) { navigate("chat"); return; } setLeaving(true); window.setTimeout(() => navigate("chat"), 220); }}
        onVoice={startVoice} />}
    </div>
  </HomeRefresh.Provider>;
}
