import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "../design/tokens.css";
import "../design/components.css";
import "../design/polish.css";
import "./home.css";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Hash, MagicWand, PencilSimple, Plus, SquaresFour, Table } from "@phosphor-icons/react";
import { ChatComposer } from "../chat/ChatComposer";
import type { FactoryLocation } from "../chat/factory-navigation";
import type { HealthRoute, Period } from "../chat/health-data";
import type { PreviewChat } from "../chat/usePreviewChat";
import { Menu, MenuRow } from "../design/Menu";
import { LayoutsMenu } from "../design/LayoutsMenu";
import { chartTypes, type ChartType } from "../design/charts";
import { ThemeButton } from "./ThemeButton";
import type { AppearanceController } from "../ui/useAppearance";
import { clock, Empty, Fresh, WidgetContext, type WidgetControls } from "../design/Widget";
import { localDate, type Library, type Scope } from "../library/useLibrary";
import { ActivityWidget } from "./ActivityWidget";
import { CalendarWidget } from "./CalendarWidget";
import { adoptAuto, change, chartNames, columns, defaultLayout, move, normalize, resize, shift, shownItems, snap, span, titleOf, widgets } from "./home-layout.mjs";
import { NotesWidget, TasksWidget } from "./ListWidgets";
import { HomeRefresh } from "./useHomeRead";
import { FactoryWidget, UsageWidget } from "./WorkWidgets";

type Layout = ReturnType<typeof defaultLayout>;
type Item = Layout["items"][number];
type Props = {
  account: string | null; library: Library; chat: PreviewChat; reduced: boolean;
  records: { inspectNote: (id: string) => void; inspectTask: (id: string) => void; createRecord: (kind: "notes" | "tasks", date?: string, scope?: Scope) => void };
  navigate: (section: "chat" | "tasks" | "notes" | "usage" | "settings" | "calendar") => void;
  appearance: AppearanceController; openHealth: (route: HealthRoute) => void; openFactory: (location?: FactoryLocation) => void;
};
const storage = "jarvis.windows.home.v1";
// One grid row. home.css draws the same rows (--jv-rowh) as guide lines in edit mode.
const rowHeight = 72;
const chartIcon = (id: string): ReactNode => id === "auto" ? <MagicWand size={16} aria-hidden="true" /> : id === "numbers" ? <Hash size={16} aria-hidden="true" /> : id === "table" ? <Table size={16} aria-hidden="true" /> : chartTypes[id as ChartType].icon;
function stored(): Layout {
  try {
    const layout = normalize(JSON.parse(localStorage.getItem(storage) ?? "null"));
    // Once: a layout from before "Best for each" existed takes it.
    if (localStorage.getItem(storage + ".auto")) return layout;
    localStorage.setItem(storage + ".auto", "1");
    const next = adoptAuto(layout);
    localStorage.setItem(storage, JSON.stringify(next));
    return next;
  } catch { return defaultLayout(); }
}
let scrollMemory = 0;

export function HomeView({ account, appearance, library, chat, reduced, records, navigate, openHealth, openFactory }: Props) {
  const [saved, setSaved] = useState(stored), [draft, setDraft] = useState<Layout | null>(null);
  const [adding, setAdding] = useState(false), [leaving, setLeaving] = useState(false), [dragging, setDragging] = useState("");
  const [tick, setTick] = useState(0), [read, setRead] = useState(() => new Date());
  const [saveError, setSaveError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null), scroll = useRef<HTMLDivElement>(null), grid = useRef<HTMLDivElement>(null), add = useRef<HTMLButtonElement>(null);
  const today = localDate();
  const editing = !!draft, layout = draft ?? saved;
  const live = useRef({ saved, draft });
  live.current = { saved, draft };

  function persist(next: Layout) {
    setSaved(next);
    try { localStorage.setItem(storage, JSON.stringify(next)); setSaveError(""); } catch { setSaveError("Could not save the layout on this PC."); }
  }
  // Outside edit mode a widget's own setting is kept at once. In edit mode every change waits for Save layout.
  function update(next: (layout: Layout) => Layout, forceDraft = false) {
    const { saved, draft } = live.current;
    if (draft || forceDraft) { const value = next(draft ?? saved); live.current = { saved, draft: value }; setDraft(value); }
    else persist(next(saved));
  }

  useEffect(() => {
    const again = () => { if (!document.hidden) { setTick(n => n + 1); setRead(new Date()); } };
    const timer = window.setInterval(again, 60_000);
    window.addEventListener("focus", again);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", again); };
  }, []);
  // Typing anywhere on Home starts a message.
  useEffect(() => {
    const type = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.key.length !== 1 || event.isComposing) return;
      if (target?.closest("input, textarea, select, [contenteditable=true], [role=menu], [role=dialog]") || event.key === " " && target?.closest("button, a, summary")) return;
      input.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", type);
    return () => window.removeEventListener("keydown", type);
  }, []);
  useLayoutEffect(() => {
    const node = scroll.current;
    if (node) node.scrollTop = scrollMemory;
    return () => { scrollMemory = node?.scrollTop ?? 0; };
  }, []);

  function pointerSession(event: React.PointerEvent<HTMLElement>, onMove: (e: PointerEvent) => void, id: string) {
    if (event.button !== 0) return;
    event.preventDefault();
    setDragging(id);
    const end = () => { window.removeEventListener("pointermove", onMove); window.removeEventListener("pointerup", end); window.removeEventListener("pointercancel", end); setDragging(""); };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  }
  function cellSize() {
    const gap = parseFloat(getComputedStyle(grid.current!).columnGap) || 0;
    return { gap, column: (grid.current!.clientWidth - gap * (columns - 1)) / columns };
  }
  function controls(item: Item): WidgetControls {
    const spec = widgets[item.id];
    return {
      editing, title: titleOf(item), defaultTitle: spec.title, chart: item.chart, parts: item.parts, colours: item.colours, off: item.off, resizable: true,
      pieces: Object.entries(spec.pieces ?? {}).map(([id, name]) => ({ id, name, on: !item.off.includes(id) })),
      togglePiece: piece => update(l => { const off = l.items.find(i => i.id === item.id)!.off; return change(l, item.id, { off: off.includes(piece) ? off.filter(id => id !== piece) : [...off, piece] }); }),
      size: span(layout, item) + " × " + item.h, bare: !!spec.bare,
      charts: spec.charts.map(id => ({ id, name: chartNames[id as keyof typeof chartNames], icon: chartIcon(id) })),
      rename: title => update(l => change(l, item.id, { title })),
      // One chart of the widget gets its own type; a type for the whole widget replaces those.
      setChart: (chart, part) => update(l => change(l, item.id, part ? { parts: { ...l.items.find(i => i.id === item.id)!.parts, [part]: chart } } : { chart, parts: {} })),
      setColour: (part, slot) => update(l => change(l, item.id, { colours: { ...l.items.find(i => i.id === item.id)!.colours, [part]: slot } })),
      remove: () => update(l => change(l, item.id, { hidden: true }), true),
      edit: () => update(l => l, true),
      nudge: (dx, dy) => update(l => shift(l, item.id, dx, dy), true),
      grow: (w, h, corner) => update(l => { const now = l.items.find(i => i.id === item.id)!; return resize(l, item.id, corner, { w: now.w + w, h: now.h + h }); }, true),
      // Every step of a drag starts from the layout as it was when the drag began, so widgets that made room return
      // to their places when the dragged one moves on.
      grip: event => {
        const widget = event.currentTarget.closest<HTMLElement>("[data-widget]")!, box = widget.getBoundingClientRect();
        const base = live.current.draft ?? live.current.saved, from = { x: event.clientX - box.left, y: event.clientY - box.top };
        // A narrow window stacks the widgets, so there are no cells to aim at: the widget takes the place of the one under the pointer.
        const cells = base.grid === "free" && getComputedStyle(widget).gridColumnStart !== "auto";
        const { gap, column } = cellSize();
        pointerSession(event, e => {
          if (cells) {
            const area = grid.current!.getBoundingClientRect();
            const x = Math.max(1, Math.round((e.clientX - from.x - area.left) / (column + gap)) + 1), y = Math.max(1, Math.round((e.clientY - from.y - area.top) / (rowHeight + gap)) + 1);
            update(() => change(base, item.id, { x, y }), true);
            return;
          }
          const over = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>("[data-widget]")?.dataset.widget;
          if (!over || over === item.id) return;
          const target = base.items.find(i => i.id === over)!;
          update(l => base.grid === "free" ? change(base, item.id, { x: target.x, y: target.y }) : move(l, item.id, target.id), true);
        }, item.id);
      },
      corner: (event, corner) => {
        const box = event.currentTarget.closest<HTMLElement>("[data-widget]")!.getBoundingClientRect();
        const base = live.current.draft ?? live.current.saved, { gap, column } = cellSize();
        pointerSession(event, e => update(() => resize(base, item.id, corner,
          snap({ x: corner.endsWith("w") ? box.right - e.clientX : e.clientX - box.left, y: corner.startsWith("n") ? box.bottom - e.clientY : e.clientY - box.top, column, row: rowHeight, gap })), true), item.id);
      },
    };
  }
  function body(item: Item) {
    const set = (view: string) => update(l => change(l, item.id, { view }));
    switch (item.id) {
      case "activity": return <ActivityWidget account={account} today={today} period={item.view as Period} setPeriod={set} openHealth={openHealth} openTargets={() => navigate("settings")} />;
      case "calendar": return <CalendarWidget account={account} today={today} view={item.view as "agenda"} setView={set} tasks={library.tasks.items} openCalendar={() => navigate("calendar")} />;
      case "tasks": return <TasksWidget library={library} today={today} scope={item.view as Scope} setScope={set} inspect={records.inspectTask} create={() => records.createRecord("tasks", undefined, item.view as Scope)} />;
      case "notes": return <NotesWidget account={account} library={library} today={today} inspect={records.inspectNote} create={() => records.createRecord("notes")} openNotes={() => navigate("notes")} />;
      case "factory": return <FactoryWidget account={account} open={openFactory} />;
      case "usage": return <UsageWidget account={account} open={() => navigate("usage")} />;
    }
  }
  const shown = shownItems(layout), hidden = layout.items.filter(item => item.hidden);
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
    <div className={"jv jv-home-page" + (editing ? " is-editing" : "") + (leaving ? " is-leaving" : "") + (dragging ? " is-dragging" : "")}
      onKeyDown={event => { if (event.key === "Escape" && editing) { event.preventDefault(); event.stopPropagation(); setAdding(false); setDraft(null); } }}>
      <header className="jv-pagehead">
        <h1><time dateTime={today}>{date}</time></h1>
        <Fresh state={offline ? "stale" : undefined}>{offline ? "Offline · read " + clock(read) : "Read " + clock(read)}</Fresh>
        {!editing && brief.length > 0 && <span className="jv-sub jv-today">{brief}</span>}
        <span className="jv-grow" />
        {editing ? <>
          <span className="jv-sub jv-hint">Drag to move · corner to resize</span>
          <div className="jv-seg" role="group" aria-label="Grid layout">{([2, 3, 4, "free"] as const).map(g =>
            <button type="button" key={g} aria-pressed={layout.grid === g} aria-label={g === "free" ? "Free placement" : g + " columns"} onClick={() => update(l => normalize({ ...l, grid: g }))}>{g === "free" ? "Free" : g + " col"}</button>)}</div>
          <button ref={add} type="button" className="jv-btn" aria-haspopup="menu" aria-expanded={adding} onClick={() => setAdding(!adding)}><Plus size={15} aria-hidden="true" />Add widget</button>
          <button type="button" className="jv-btn" onClick={() => setDraft(defaultLayout())}>Reset</button>
          <button type="button" className="jv-btn" onClick={() => setDraft(null)}>Cancel</button>
          <button type="button" className="jv-btn jv-btn--primary" onClick={() => { persist(draft!); setDraft(null); }}><Check size={15} weight="bold" aria-hidden="true" />Save layout</button>
        </> : <><ThemeButton controller={appearance} onError={setSaveError} /><LayoutsMenu storageKey={storage + ".saved"} what="Home" current={saved} apply={layout => persist(normalize(layout))} /><button type="button" className="jv-btn" onClick={() => update(l => l, true)}><PencilSimple size={15} aria-hidden="true" />Edit Home</button></>}
      </header>
      {saveError && <p className="jv-sub" role="alert">{saveError}</p>}
      {adding && add.current && <Menu anchor={add.current} label="Add a widget" width={230} onClose={() => setAdding(false)}>
        <div className="jv-menu-head">{hidden.length ? "Not on Home yet" : "Every widget is on Home"}</div>
        {hidden.map(item => <MenuRow key={item.id} icon={<SquaresFour size={16} aria-hidden="true" />} onSelect={() => { update(l => change(l, item.id, { hidden: false })); setAdding(false); }}>{titleOf(item)}</MenuRow>)}
      </Menu>}
      <div className="jv-home" ref={scroll}>
        {shown.length ? <div className={"jv-widgets" + (layout.grid === "free" ? " jv-widgets--free" : "")} ref={grid}>
          {shown.map(item => <section key={item.id} data-widget={item.id} aria-label={titleOf(item)}
            className={"jv-panel jv-widget" + (dragging === item.id ? " is-moving" : "") + (widgets[item.id].autoHeight ? " jv-widget--auto" : "")}
            style={{ "--w": span(layout, item), "--rows": item.h, "--x": item.x, "--y": item.y } as React.CSSProperties}>
            <WidgetContext.Provider value={controls(item)}>{body(item)}</WidgetContext.Provider>
          </section>)}
        </div> : <Empty icon={<SquaresFour size={24} aria-hidden="true" />} title="Home has no widgets"
          action={<button type="button" className="jv-btn jv-btn--sm" onClick={() => update(l => l, true)}><Plus size={14} aria-hidden="true" />Add widget</button>}>Add the ones you want to see when Jarvis opens.</Empty>}
      </div>
      <ChatComposer chat={chat} full reduced={reduced} composer={input}
        onSend={() => { if (reduced) { navigate("chat"); return; } setLeaving(true); window.setTimeout(() => navigate("chat"), 220); }}
        onVoice={() => { navigate("chat"); chat.dispatch({ type: "voice", active: true }); if (!chat.busy) chat.dispatch({ type: "capture", input: "voice" }); }}
        onOpenVoice={() => navigate("chat")} />
    </div>
  </HomeRefresh.Provider>;
}
