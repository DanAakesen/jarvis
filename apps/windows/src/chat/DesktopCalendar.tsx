import { notify } from "../design/Feedback";
import { usePageState, usePageTopic } from "../design/PageMemory";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type MouseEvent, type PointerEvent } from "react";
import { ArrowsClockwise, CalendarBlank, CaretLeft, CaretRight, CheckCircle, Clock, MagnifyingGlass, MagnifyingGlassMinus, MagnifyingGlassPlus, MapPin, PencilSimple, Plus, WarningCircle, X } from "@phosphor-icons/react";
import type { Library } from "../library/useLibrary";
import { previewCalendar, replacePreviewCalendar, type CalendarEntry as Entry } from "./calendar-data";
import { online } from "../ui/connectivity";
import { eventPayload, useEventDraft } from "./EventDraft";
import { dayKey, fieldTime } from "../../shared/event-time.mjs";
import { addDays, bookedMinutes, daysBetween, length, onDay, placeInDay, weekStart } from "../home/home-data.mjs";
import { Empty, Failed, Loading } from "../design/Widget";
import { EventDialog } from "../calendar/EventDialog";
import { isoWeek, lanes, moved } from "../calendar/calendar-layout.mjs";
import "../design/calendar.css";

type Period = "Day" | "Week" | "Month" | "Agenda";
type Read = { key: string; events: Entry[]; loading: boolean; error: string; truncated: boolean };
const periods: Period[] = ["Day", "Week", "Month", "Agenda"];
// The height of one hour in the day and week grids, in pixels. The smallest shows the whole day without scrolling on most windows.
const zooms = [20, 28, 36, 48, 64], zoomKey = "jarvis.windows.calendar.hour";
function savedZoom() { try { const hour = Number(localStorage.getItem(zoomKey)); return zooms.includes(hour) ? hour : 48; } catch { return 48; } }
/** The agenda lists six weeks, the longest period one calendar read may cover. */
const agendaDays = 42;
const at = (day: string) => new Date(day + "T00:00:00");
const fmt = (day: string, options: Intl.DateTimeFormatOptions) => at(day).toLocaleDateString(undefined, options);
const full = (day: string) => fmt(day, { dateStyle: "full" });
const clock = (value: string | Date) => new Date(value).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const vars = (values: Record<string, string | number>) => values as CSSProperties;
const newId = () => crypto.randomUUID().replaceAll("-", "");
const byStart = (a: Entry, b: Entry) => Number(b.allDay) - Number(a.allDay) || a.start.localeCompare(b.start) || a.id.localeCompare(b.id);
const minutesOf = (event: Entry) => (Date.parse(event.end) - Date.parse(event.start)) / 60000;
const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" }).formatToParts(new Date()).find(part => part.type === "timeZoneName")?.value ?? "";

function span(period: Period, selected: string) {
  if (period === "Day") return [selected];
  if (period === "Week") return daysBetween(weekStart(selected), addDays(weekStart(selected), 6));
  if (period === "Agenda") return daysBetween(selected, addDays(selected, agendaDays - 1));
  const month = at(selected), last = dayKey(new Date(month.getFullYear(), month.getMonth() + 1, 0));
  return daysBetween(weekStart(selected.slice(0, 7) + "-01"), addDays(weekStart(last), 6));
}
/** When an event is, in words: the day or days, and the times of a timed one. */
function when(event: Entry) {
  const day = { weekday: "short", day: "numeric", month: "long" } as const;
  const first = event.allDay ? event.start.slice(0, 10) : dayKey(new Date(event.start));
  const last = event.allDay ? addDays(event.end.slice(0, 10), -1) : dayKey(new Date(event.end));
  if (event.allDay) return first === last ? fmt(first, day) + " · all day" : fmt(first, day) + " – " + fmt(last, day);
  return fmt(first, day) + " · " + clock(event.start) + " – " + (first === last ? "" : fmt(last, day) + " ") + clock(event.end);
}

/** Whether the server knows the work calendar choice: it has sent it on an event. Until then a new event offers no switch,
 *  so a server that does not know the field is never sent it. */
const mirrorSeen = "jarvis.windows.work-mirror.seen.v1";
function serverKnowsMirror() { try { return localStorage.getItem(mirrorSeen) === "1"; } catch { return false; } }

/** The events of one period. A reload of the same period keeps what is shown until the new answer arrives. */
function useEvents(account: string | null, from: string, to: string, version: number): Read {
  const api = window.jarvisWindow, key = (account ?? "") + from + to;
  const [state, setState] = useState<Read>(() => ({ key, events: api ? [] : previewCalendar(), loading: !!api && !!account, error: "", truncated: false }));
  useEffect(() => {
    if (!api) { setState({ key, events: previewCalendar(), loading: false, error: "", truncated: false }); return; }
    if (!account) { setState({ key, events: [], loading: false, error: "Sign in to load your calendar.", truncated: false }); return; }
    let active = true;
    setState(previous => ({ key, events: previous.key === key ? previous.events : [], loading: true, error: "", truncated: previous.key === key && previous.truncated }));
    api.workspace<{ events: Entry[]; truncated?: boolean }>("calendar", { from: at(from).toISOString(), to: at(to).toISOString() }).then(data => {
      if (!Array.isArray(data?.events)) throw new Error("Jarvis returned an incomplete calendar. Refresh to try again.");
      if (data.events.some(e => typeof e.workMirror === "boolean")) try { localStorage.setItem(mirrorSeen, "1"); } catch { /* Asked again next read. */ }
      if (active) setState({ key, events: data.events, loading: false, error: "", truncated: !!data.truncated });
    }).catch(e => { if (active) setState({ key, events: [], loading: false, error: e instanceof Error ? e.message : "Could not load the calendar.", truncated: false }); });
    return () => { active = false; };
  }, [api, account, key, from, to, version]);
  return state.key === key ? state : { key, events: [], loading: true, error: "", truncated: false };
}

/** Creating, editing and deleting one event: the draft, its save with the event's ETag, the offline queue and the dialog. */
export function useEventEditor(account: string | null, selected: string) {
  const api = window.jarvisWindow;
  const { draft, initial, begin, setDraft, busy, setBusy, error, setError, revision, snapshot, accepted, pending, syncingId, enqueue, update } = useEventDraft();
  const [confirmDelete, setConfirmDelete] = useState(false), [quiet, setQuiet] = useState(false);
  // A work calendar is set up when Settings has its address; the address itself is never shown here.
  const workCalendar = useRef(false);
  useEffect(() => {
    workCalendar.current = false;
    if (!api || !account) return;
    let active = true;
    api.workspace<{ settings?: { calendar?: { workMirrorEmail?: unknown } } }>("settings", {}).then(data => {
      const address = data?.settings?.calendar?.workMirrorEmail;
      if (active) workCalendar.current = typeof address === "string" && address.trim() !== "";
    }).catch(() => undefined);
    return () => { active = false; };
  }, [api, account]);
  const [refused, setRefused] = useState<{ subject: string; message: string } | null>(null);
  /** A change made on the calendar itself, a move or a new length: saved at once, without the dialog. When the save is
   *  refused the event stays where it was and the page says why. */
  function saveNow(next: Parameters<typeof begin>[0]) { setError(""); setRefused(null); setConfirmDelete(false); setQuiet(true); begin(next, true); }
  useEffect(() => {
    if (!quiet) return;
    if (!draft) setQuiet(false);
    else if (error) { setRefused({ subject: draft.subject, message: error }); setError(""); setDraft(null); setQuiet(false); }
    else if (!busy) void commit();
  }, [quiet, draft, error, busy]);
  useEffect(() => { if (!refused) return; const timer = window.setTimeout(() => setRefused(null), 12000); return () => window.clearTimeout(timer); }, [refused]);
  const notice = refused && <p className="jv-calalert" role="alert"><WarningCircle size={16} aria-hidden="true" /><span><b>“{refused.subject}” was not changed.</b> {refused.message}</span>
    <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Dismiss" onClick={() => setRefused(null)}><X size={14} aria-hidden="true" /></button></p>;
  function create(slot?: { start: string; end: string; allDay?: boolean }) {
    setError(""); setConfirmDelete(false);
    begin({ id: newId(), subject: "", start: slot?.start ?? selected + "T09:00", end: slot?.end ?? selected + "T10:00", allDay: slot?.allDay ?? false, fresh: true,
      // A new event goes to the work calendar unless the owner turns it off, as the server does by itself.
      ...(workCalendar.current && serverKnowsMirror() ? { workMirror: true } : {}) });
  }
  function open(e: Entry) {
    setError(""); setConfirmDelete(false);
    begin({ ...e, original: e, start: e.allDay ? e.start.slice(0, 10) : fieldTime(new Date(e.start)), end: e.allDay ? e.end.slice(0, 10) : fieldTime(new Date(e.end)), fresh: false });
  }
  async function commit(remove = false) {
    if (!draft || snapshot().busy || snapshot().draft !== draft) return;
    setBusy(true); setError("");
    try {
      const payload = remove ? draft : eventPayload(draft);
      if (api) {
        if (!account) throw new Error("Sign in to save changes.");
        if (!remove && !online()) { await enqueue(draft); return; }
        if (remove) await api.workspace("deleteEvent", { id: draft.id, etag: draft.etag });
        else await api.workspace(draft.fresh ? "createEvent" : "saveEvent", { ...payload, id: draft.id, ...(draft.fresh ? {} : { etag: draft.etag }) });
      } else {
        const { recurrence: _rule, ...fields } = payload as Entry;
        const place = (draft.location ?? "").trim();
        const next = [...previewCalendar().filter(e => e.id !== draft.id), ...(remove ? [] : [{ ...fields, id: draft.id, etag: '"preview"', ...(place ? { location: place } : {}) }])];
        replacePreviewCalendar(next);
      }
      setConfirmDelete(false); accepted();
      notify(remove ? "Event deleted" : draft.fresh ? "Event created" : "Event saved");
    } catch (e) {
      const message = e instanceof Error ? e.message : "Could not confirm the event.";
      if (!remove && account && message.includes("server could not confirm the change")) {
        try { await enqueue(draft); } catch { setError("Could not save this event on this PC."); }
      } else setError(message);
    } finally { setBusy(false); }
  }
  /** A copy under a new identity: it no longer belongs to the event, or the series, it was made from. */
  const copy = () => draft && { ...draft, id: newId(), fresh: true, etag: undefined, original: undefined, recurringEventId: undefined };

  const queue = pending.length > 0 && <section className="jv-panel jv-panel--plain calendar-pending" aria-label="Local calendar changes">
    <header className="jv-panel__head"><h3>Waiting to sync</h3><span className="jv-count">{pending.length}</span></header>
    <div className="jv-panel__body jv-panel__body--flush">
      {pending.map(({ draft: event, review }) => <button type="button" className="jv-dayrow" key={event.id} disabled={event.id === syncingId || !!draft}
        onClick={() => { begin(event, true); setError(review ?? ""); }}>
        <time><CalendarBlank size={15} aria-hidden="true" /></time>
        <span><b>{event.subject}</b><small>{event.id === syncingId ? "Syncing" : review ? "Review changes" : "Waiting to sync"}</small></span>
      </button>)}
    </div>
  </section>;
  const editor = draft && !quiet && <EventDialog draft={draft} initial={initial} change={setDraft} busy={busy} error={error} confirming={confirmDelete}
    review={pending.some(item => item.draft.id === draft.id && !!item.review)}
    save={() => void commit()} discard={() => { setError(""); setConfirmDelete(false); setDraft(null); }}
    remove={() => { if (confirmDelete) void commit(true); else setConfirmDelete(true); }}
    duplicate={() => { const next = copy(); if (next) { setConfirmDelete(false); begin(next, true); } }}
    keepAsNew={() => { const next = copy(); if (next) update({ draft: next, initial: null, pending: pending.filter(item => item.draft.id !== draft.id), error: "" }); }} />;
  return { draft, begin, saveNow, setConfirmDelete, busy, create, open, editor, queue, notice, revision };
}

/** Calendar: the personal calendar as day, week, month and agenda, with the day's tasks from Jarvis beside the events.
 *  Events are created, edited, moved and deleted here; tasks open in their own editor and are never written to the calendar. */
export function DesktopCalendar({ account, library, openTask, createTask }: { account: string | null; library: Library; openTask: (id: string) => void; createTask: (date: string) => void }) {
  const api = window.jarvisWindow;
  const [period, setPeriod] = usePageState<Period>("period", "Week"), [selected, setSelected] = usePageState("day", dayKey(new Date()));
  const [filter, setFilter] = usePageState("filter", ""), [picked, setPicked] = usePageState("event", ""), [revision, setRevision] = useState(0);
  const [now, setNow] = useState(() => new Date()), [dropDate, setDropDate] = useState("");
  const [month, setMonth] = useState(() => selected.slice(0, 7));
  const editor = useEventEditor(account, selected);
  const { draft, busy } = editor;
  const scroller = useRef<HTMLDivElement>(null);
  const dragged = useRef<{ item: Entry; from: string; grab: number } | null>(null);
  // While an event is dragged: which one, and on the hour grid the slot it would land in (in quarter hours from midnight).
  const [dragging, setDragging] = useState("");
  useEffect(() => { const timer = setInterval(() => setNow(new Date()), 30000); return () => clearInterval(timer); }, []);
  useEffect(() => { setMonth(selected.slice(0, 7)); }, [selected]);
  const [hour, setHour] = useState(savedZoom), keep = useRef<number | null>(null);
  function zoom(by: number) {
    const next = zooms[zooms.indexOf(hour) + by], box = scroller.current;
    if (!next) return;
    // The time in the middle of the view stays in the middle.
    if (box) keep.current = (box.scrollTop + box.clientHeight / 2) / box.scrollHeight;
    setHour(next);
    try { localStorage.setItem(zoomKey, String(next)); } catch { /* The choice then lasts for this visit only. */ }
  }
  useLayoutEffect(() => {
    const box = scroller.current;
    if (box && keep.current !== null) box.scrollTop = keep.current * box.scrollHeight - box.clientHeight / 2;
    keep.current = null;
  }, [hour]);
  // The hour grid opens at the start of the day's usual hours; the night is a scroll away.
  useLayoutEffect(() => {
    const grid = scroller.current?.querySelector<HTMLElement>(".jv-cal");
    if (grid && scroller.current) scroller.current.scrollTop = grid.offsetHeight / 24 * 6.7;
  }, [period]);

  const today = dayKey(now), nowHours = now.getHours() + now.getMinutes() / 60;
  const days = useMemo(() => span(period, selected), [period, selected]);
  const version = revision + editor.revision;
  const main = useEvents(account, days[0], addDays(days[days.length - 1], 1), version);
  const monthDays = useMemo(() => { const first = weekStart(month + "-01"); return daysBetween(first, addDays(first, 41)); }, [month]);
  const marks = useEvents(account, monthDays[0], addDays(monthDays[41], 1), version);
  const terms = filter.trim().toLocaleLowerCase();
  const match = (text: string) => text.toLocaleLowerCase().includes(terms);
  const visible = useMemo(() => main.events.filter(e => e.subject.toLocaleLowerCase().includes(terms)).sort(byStart), [main.events, terms]);
  const on = (day: string) => visible.filter(e => onDay(e, day));
  const tasksOn = (day: string) => library.tasks.items.filter(t => t.due === day && match(t.title));
  const pickedEvent = visible.find(e => e.id === picked);
  usePageTopic([period, selected, pickedEvent?.subject].filter(Boolean).join(" · "));
  const locked = !!api && !account;

  function move(direction: number) {
    const d = at(selected);
    setPicked("");
    if (period === "Month") setSelected(dayKey(new Date(d.getFullYear(), d.getMonth() + direction, 1)));
    else setSelected(addDays(selected, direction * (period === "Day" ? 1 : period === "Week" ? 7 : 28)));
  }
  function pick(event: Entry, day?: string) { setPicked(event.id); if (day) setSelected(day); }
  function edit(event: Entry) { setPicked(event.id); editor.open(event); }
  /** A new one-hour event where an empty part of a day column was double-clicked, on the half hour. Dragging marks any other length. */
  function createAt(day: string, e: MouseEvent<HTMLElement>) {
    if (e.target !== e.currentTarget || locked) return;
    const box = e.currentTarget.getBoundingClientRect(), d = at(day);
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, Math.max(0, Math.min(47, Math.floor((e.clientY - box.top) / box.height * 48))) * 30);
    setSelected(day);
    editor.create({ start: fieldTime(start), end: fieldTime(new Date(start.getTime() + 3600000)) });
  }
  // Holding and dragging over an empty part of a day column marks a time span, to the quarter hour; letting go opens a new event for it.
  const [marked, setMarked] = useState<{ day: string; a: number; b: number } | null>(null);
  const quarter = (e: PointerEvent<HTMLElement>) => { const box = e.currentTarget.getBoundingClientRect(); return Math.max(0, Math.min(96, Math.round((e.clientY - box.top) / box.height * 96))); };
  function spanProps(day: string) {
    return {
      onPointerDown: (e: PointerEvent<HTMLElement>) => {
        if (e.target !== e.currentTarget || e.button !== 0 || locked || draft) return;
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* Without capture the drag still works inside the column. */ }
        const a = Math.min(95, Math.floor(quarter(e) + .5 - 1e-9));
        setMarked({ day, a, b: a });
      },
      onPointerMove: (e: PointerEvent<HTMLElement>) => { if (marked?.day === day) { const b = quarter(e); if (b !== marked.b) setMarked({ ...marked, b }); } },
      onPointerUp: () => {
        if (marked?.day !== day) return;
        setMarked(null);
        const from = Math.min(marked.a, marked.b), to = Math.max(marked.a, marked.b);
        if (to === from) return;
        const d = at(day), stamp = (q: number) => fieldTime(new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, q * 15));
        setSelected(day);
        // An event cannot end on the next day here, so a span to midnight ends a minute before it.
        editor.create({ start: stamp(from), end: to === 96 ? day + "T23:59" : stamp(to) });
      },
      onPointerCancel: () => setMarked(null),
    };
  }
  // Dragging the top or bottom edge of an event changes its start or end, to the quarter hour. Letting go saves it at once, like a move.
  const [sizing, setSizing] = useState<{ id: string; day: string; a: number; b: number } | null>(null);
  const resized = useRef(0);
  const dateAt = at;
  function edgeProps(item: Entry, day: string, from: number, length: number, edge: "a" | "b") {
    const a = Math.round(from * 4), b = Math.round((from + length) * 4);
    return {
      className: "jv-ev__edge jv-ev__edge--" + edge, "aria-hidden": true,
      // The drag is followed on the window, so it keeps going when the pointer leaves the thin edge or the event is drawn again.
      onPointerDown: (e: PointerEvent<HTMLElement>) => {
        if (e.button !== 0 || locked || busy || draft) return;
        e.stopPropagation(); e.preventDefault();
        const column = e.currentTarget.closest<HTMLElement>(".jv-cal__day")!;
        let now = { id: item.id, day, a, b };
        setSizing(now);
        const move = (at: globalThis.PointerEvent) => {
          const box = column.getBoundingClientRect(), q = Math.max(0, Math.min(96, Math.round((at.clientY - box.top) / box.height * 96)));
          const next = edge === "a" ? { ...now, a: Math.min(q, now.b - 1) } : { ...now, b: Math.max(q, now.a + 1) };
          if (next.a !== now.a || next.b !== now.b) { now = next; setSizing(next); }
        };
        const end = (at: globalThis.PointerEvent) => {
          window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", end); window.removeEventListener("pointercancel", end);
          setSizing(null); resized.current = Date.now();
          if (at.type === "pointercancel" || now.a === a && now.b === b) return;
          const d = dateAt(day), stamp = (q: number) => q === 96 ? day + "T23:59" : fieldTime(new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, q * 15));
          setPicked(item.id); setSelected(day); editor.setConfirmDelete(false);
          editor.saveNow({ ...item, start: now.a === a ? fieldTime(new Date(item.start)) : stamp(now.a), end: now.b === b ? fieldTime(new Date(item.end)) : stamp(now.b), original: item, fresh: false });
        };
        window.addEventListener("pointermove", move); window.addEventListener("pointerup", end); window.addEventListener("pointercancel", end);
      },
      // Without this the event itself would start to move.
      onMouseDown: (e: MouseEvent<HTMLElement>) => e.preventDefault(),
      onDragStart: (e: DragEvent<HTMLElement>) => { e.preventDefault(); e.stopPropagation(); },
      onClick: (e: MouseEvent<HTMLElement>) => e.stopPropagation(),
      onDoubleClick: (e: MouseEvent<HTMLElement>) => e.stopPropagation(),
    };
  }
  const hhmm = (q: number) => String(Math.floor(q / 4) % 24).padStart(2, "0") + ":" + String(q % 4 * 15).padStart(2, "0");
  function dragProps(item: Entry, from: string) {
    return {
      draggable: !draft && !busy && !locked,
      onDragStart: (e: DragEvent<HTMLElement>) => {
        dragged.current = { item, from, grab: e.clientY - e.currentTarget.getBoundingClientRect().top };
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("application/x-jarvis-calendar", "event");
        // After the browser has taken its picture of the event, the event itself fades so the slot under it shows.
        window.setTimeout(() => { if (dragged.current) setDragging(item.id); }, 0);
      },
      onDragEnd: () => { dragged.current = null; setDropDate(""); setDragging(""); },
    };
  }
  /** A day that takes an event dragged by the browser: an all-day bar, or an event in the month. It keeps the time of day. */
  function dropProps(day: string) {
    return {
      "data-drop": day === dropDate || undefined,
      onDragOver: (e: DragEvent<HTMLElement>) => {
        if (!dragged.current) return;
        e.preventDefault(); e.dataTransfer.dropEffect = "move";
        if (dropDate !== day) setDropDate(day);
      },
      onDragLeave: (e: DragEvent<HTMLElement>) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropDate(""); },
      onDrop: (e: DragEvent<HTMLElement>) => { e.preventDefault(); proposeMove(day, null); },
    };
  }
  /** Holding a timed event on the hour grid and moving it: the event goes with the pointer, to the quarter hour and to
   *  any day shown, and its time line says where it would start and end. A dashed outline stays where it came from.
   *  Letting go saves it at once; Escape puts it back. The browser's own drag carries a still picture, so it is not used here. */
  const [moving, setMoving] = useState<{ id: string; from: string; day: string; a: number; len: number; timed: boolean } | null>(null);
  function moveProps(item: Entry, from: string, start: number, length: number) {
    return {
      onPointerDown: (e: PointerEvent<HTMLElement>) => {
        if (e.button !== 0 || locked || busy || draft || item.readOnly) return;
        const grid = e.currentTarget.closest<HTMLElement>(".jv-cal")!, scroll = scroller.current;
        const column = e.currentTarget.closest<HTMLElement>(".jv-cal__day")!, box = column.getBoundingClientRect();
        const len = Math.max(1, Math.round(length * 4)), grab = e.clientY - (box.top + start / 24 * box.height), x = e.clientX, y = e.clientY;
        let now: typeof moving = null;
        const place = (at: { clientX: number; clientY: number }) => {
          const hit = document.elementsFromPoint(at.clientX, at.clientY).find(el => el instanceof HTMLElement && el.dataset.day) as HTMLElement | undefined;
          if (!hit || !grid.parentElement?.contains(hit)) return now;
          const day = hit.dataset.day!, timed = hit.classList.contains("jv-cal__day"), col = hit.getBoundingClientRect();
          const a = timed ? Math.max(0, Math.min(96 - len, Math.round((at.clientY - grab - col.top) / col.height * 96))) : now?.a ?? Math.round(start * 4);
          return { id: item.id, from, day, a, len, timed };
        };
        const follow = (at: globalThis.PointerEvent) => {
          if (!now && Math.hypot(at.clientX - x, at.clientY - y) < 5) return;
          // Near the top or bottom of the grid it scrolls, so a later or earlier hour can be reached.
          if (scroll) { const s = scroll.getBoundingClientRect(); if (at.clientY > s.bottom - 36) scroll.scrollTop += 14; else if (at.clientY < s.top + 36) scroll.scrollTop -= 14; }
          const next = place(at);
          if (next && (next.day !== now?.day || next.a !== now?.a || next.timed !== now?.timed)) { now = next; setMoving(next); }
        };
        const stop = (at: Event) => {
          window.removeEventListener("pointermove", follow); window.removeEventListener("pointerup", stop); window.removeEventListener("pointercancel", stop); window.removeEventListener("keydown", key, true);
          const done = now; now = null; setMoving(null);
          if (!done) return;
          resized.current = Date.now();
          if (at.type !== "pointerup") return;
          const to = moved(item, from, done.day, done.timed ? done.a * 15 : null);
          if (to.start === fieldTime(new Date(item.start))) return;
          if (period !== "Agenda") setSelected(done.day);
          setPicked(item.id); editor.setConfirmDelete(false);
          editor.saveNow({ ...item, ...to, original: item, fresh: false });
        };
        const key = (k: KeyboardEvent) => { if (k.key === "Escape") { k.preventDefault(); stop(k); } };
        window.addEventListener("pointermove", follow); window.addEventListener("pointerup", stop); window.addEventListener("pointercancel", stop); window.addEventListener("keydown", key, true);
      },
      // The browser's own drag would start too.
      onDragStart: (e: DragEvent<HTMLElement>) => e.preventDefault(),
    };
  }
  /** A drop saves the event at its new time at once, like a drag of its edge. A refused save leaves the event where it was and says why above the calendar. */
  function proposeMove(to: string, minutes: number | null) {
    const drag = dragged.current;
    setDropDate(""); setDragging(""); dragged.current = null;
    if (!drag || draft) return;
    const { item, from } = drag, next = moved(item, from, to, minutes);
    if (next.start === (item.allDay ? item.start.slice(0, 10) : fieldTime(new Date(item.start)))) return;
    if (period !== "Agenda") setSelected(to);
    setPicked(item.id); editor.setConfirmDelete(false);
    editor.saveNow({ ...item, ...next, original: item, fresh: false });
  }

  const first = days[0], last = days[days.length - 1];
  const label = period === "Day" ? fmt(selected, { weekday: "long", day: "numeric", month: "long", year: "numeric" })
    : period === "Month" ? fmt(selected, { month: "long", year: "numeric" })
    : period === "Agenda" ? (selected === today ? "From today · " : "From ") + fmt(selected, { day: "numeric", month: "long", year: "numeric" })
    : fmt(first, first.slice(0, 7) === last.slice(0, 7) ? { day: "numeric" } : { day: "numeric", month: "short" }) + " – " + fmt(last, { day: "numeric", month: "long", year: "numeric" }) + " · week " + isoWeek(first);

  function eventClass(event: Entry, extra = "") {
    return "jv-ev" + extra + (!event.allDay && new Date(event.end) <= now ? " is-past" : "") + (event.id === picked ? " is-sel" : "");
  }
  function timeGrid() {
    const single = days.length === 1;
    const bars = visible.filter(e => e.allDay && days.some(day => onDay(e, day)));
    return <div className="jv-cal__scroll" ref={scroller}>
      <div className="jv-cal__top" style={vars({ "--n": days.length })}>
        <span className="jv-cal__tz">{zone}</span>
        {days.map(day => {
          const list = on(day), open = tasksOn(day).filter(t => !t.done).length, booked = list.reduce((sum, e) => sum + bookedMinutes(e, day), 0);
          return <button type="button" key={day} className={"jv-cal__dh calendar-day" + (day === today ? " is-today" : "")} aria-label={full(day)} aria-pressed={day === selected}
            title={single ? undefined : "Double-click to open the day"} onClick={() => setSelected(day)} onDoubleClick={() => { if (!single) setPeriod("Day"); }} data-day={day}
            {...dropProps(day)} data-drop={day === dropDate || (moving && !moving.timed && moving.day === day) || undefined}>
            <span>{fmt(day, { weekday: single ? "long" : "short" })}</span><b>{at(day).getDate()}</b>
            {single && <small>{list.length} {list.length === 1 ? "event" : "events"}{booked ? " · " + length(booked) + " booked" : ""}{open ? " · " + open + (open === 1 ? " task due" : " tasks due") : ""}</small>}
          </button>;
        })}
        <span className="jv-cal__adl">All day</span>
        <div className="jv-cal__ad">
          {bars.map(e => {
            const from = Math.max(0, days.indexOf(e.start.slice(0, 10))), to = days.filter(day => day < e.end.slice(0, 10)).length - 1;
            return <button type="button" key={e.id} className={"jv-adbar" + (e.id === picked ? " is-sel" : "") + (dragging === e.id ? " is-dragging" : "")} style={{ gridColumn: (from + 1) + " / " + (to + 2) }} title={e.subject + " · " + when(e)}
              {...dragProps(e, e.start.slice(0, 10))} onClick={() => pick(e)} onDoubleClick={() => edit(e)}><span>{e.subject}</span></button>;
          })}
          {days.map((day, i) => { const open = tasksOn(day).filter(t => !t.done).length;
            return open > 0 && <button type="button" key={day} className="jv-adbar is-task" style={{ gridColumn: i + 1 }} onClick={() => setSelected(day)}>
              <CheckCircle size={12} aria-hidden="true" /><span>{open} {open === 1 ? "task" : "tasks"} due</span></button>; })}
        </div>
      </div>
      <div className={"jv-cal calendar-grid" + (single ? " jv-cal--day" : "")} style={vars({ "--n": days.length })}>
        <div className="jv-cal__hours" aria-hidden="true">
          {Array.from({ length: 23 }, (_, i) => <span key={i} style={vars({ "--s": i + 1 })}>{String(i + 1).padStart(2, "0")}:00</span>)}
          {days.includes(today) && <em style={vars({ "--s": nowHours })}>{clock(now)}</em>}
        </div>
        {days.map(day => {
          const timed = on(day).flatMap(e => { const slot = placeInDay(e, day, 0, 24); return slot ? [{ e, slot }] : []; });
          const due = tasksOn(day).filter(t => !t.done && /^\d\d:\d\d/.test(t.time)).map(t => ({ t, from: Number(t.time.slice(0, 2)) + Number(t.time.slice(3, 5)) / 60 }));
          // A short entry is drawn taller than its length, so it takes that room when the columns are shared out.
          const place = lanes([...timed.map(({ e, slot }) => ({ id: e.id, from: slot.from, to: slot.from + Math.max(slot.length, .4) })), ...due.map(({ t, from }) => ({ id: "task:" + t.id, from, to: from + .5 }))]);
          const carried = moving?.timed && moving.day === day ? visible.find(e => e.id === moving.id) : undefined;
          return <div key={day} className={"jv-cal__day calendar-day" + (day === today ? " is-today" : "") + (moving ? " is-moving" : "")} role="group" aria-label={full(day)} data-day={day}
            {...dropProps(day)} {...spanProps(day)} onDoubleClick={e => createAt(day, e)}>
            {marked?.day === day && marked.a !== marked.b && <div className="jv-cal__new" aria-hidden="true" style={vars({ "--s": Math.min(marked.a, marked.b) / 4, "--d": Math.abs(marked.b - marked.a) / 4 })}>
              {hhmm(Math.min(marked.a, marked.b))} – {hhmm(Math.max(marked.a, marked.b))}</div>}
            {timed.map(({ e, slot }) => { const lane = place.get(e.id);
              // Only an event that starts and ends on this day shows both of its real edges here.
              const whole = dayKey(new Date(e.start)) === day && (dayKey(new Date(e.end)) === day || slot.from + slot.length >= 24) && !locked;
              const size = sizing?.id === e.id && sizing.day === day ? sizing : null;
              // The event being moved leaves its outline here, with the time it had.
              if (moving?.id === e.id) return <div key={e.id} className="jv-ev is-origin" aria-hidden="true" style={vars({ "--s": slot.from, "--d": slot.length, "--c": lane?.lane ?? 0, "--n": lane?.lanes ?? 1 })}>
                <small>{clock(e.start)} – {clock(e.end)}</small></div>;
              return <button type="button" key={e.id} className={eventClass(e, (slot.length <= .75 ? " is-short" : "") + (size ? " is-sizing" : ""))} title={e.subject + " · " + when(e)}
                style={vars({ "--s": size ? size.a / 4 : slot.from, "--d": size ? (size.b - size.a) / 4 : slot.length, "--c": lane?.lane ?? 0, "--n": lane?.lanes ?? 1 })}
                {...moveProps(e, day, slot.from, slot.length)} draggable={false} onClick={() => { if (Date.now() - resized.current > 300) pick(e, day); }} onDoubleClick={() => edit(e)}>
                {whole && <i {...edgeProps(e, day, slot.from, slot.length, "a")} />}
                <span>{e.subject}</span><small>{size ? hhmm(size.a) + " – " + hhmm(size.b) : clock(e.start) + " – " + clock(e.end)}{single && e.location ? " · " + e.location : ""}</small>
                {whole && <i {...edgeProps(e, day, slot.from, slot.length, "b")} />}</button>; })}
            {carried && moving && <div className="jv-ev is-moving" aria-hidden="true" style={vars({ "--s": moving.a / 4, "--d": moving.len / 4, "--c": 0, "--n": 1 })}>
              <span>{carried.subject}</span><small>{hhmm(moving.a)} – {hhmm(moving.a + moving.len)}</small></div>}
            {due.map(({ t, from }) => { const lane = place.get("task:" + t.id);
              return <button type="button" key={t.id} className="jv-ev is-tk is-short" title={"Task due " + t.time + ": " + t.title}
                style={vars({ "--s": from, "--d": .5, "--c": lane?.lane ?? 0, "--n": lane?.lanes ?? 1 })} onClick={() => openTask(t.id)}>
                <CheckCircle size={12} aria-hidden="true" /><span>{t.title}</span></button>; })}
            {day === today && <u style={vars({ "--s": nowHours })} />}
          </div>;
        })}
      </div>
    </div>;
  }
  function monthGrid() {
    const shownMonth = selected.slice(0, 7);
    return <div className="jv-mgrid calendar-grid" style={vars({ "--weeks": days.length / 7 })}>
      <i />{days.slice(0, 7).map(day => <b key={day}>{fmt(day, { weekday: "short" })}</b>)}
      {days.map((day, i) => {
        const list = on(day), open = tasksOn(day).filter(t => !t.done).length, shown = list.length > 3 ? list.slice(0, 2) : list;
        return <Fragment key={day}>
          {i % 7 === 0 && <span className="jv-mgrid__wk" title={"Week " + isoWeek(day)}>{isoWeek(day)}</span>}
          <div role="button" tabIndex={0} className={"jv-mcell calendar-day" + (day.slice(0, 7) === shownMonth ? "" : " is-out") + (day === today ? " is-today" : "")}
            aria-label={full(day)} aria-pressed={day === selected} onClick={() => setSelected(day)}
            onDoubleClick={() => { if (!locked) editor.create({ start: day + "T09:00", end: day + "T10:00" }); }}
            onKeyDown={e => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); setSelected(day); } }} {...dropProps(day)}>
            <em>{at(day).getDate()}{at(day).getDate() === 1 ? " " + fmt(day, { month: "short" }) : ""}</em>
            {shown.map(e => { const starts = e.start.slice(0, 10) === day, ends = addDays(e.end.slice(0, 10), -1) === day;
              return <button type="button" key={e.id} title={e.subject + " · " + when(e)}
                className={"jv-mev" + (e.allDay ? " is-bar" + (starts ? " is-s" : "") + (ends ? " is-e" : "") : "") + (e.id === picked ? " is-sel" : "") + (!e.allDay && new Date(e.end) <= now ? " is-past" : "")}
                {...dragProps(e, day)} onClick={event => { event.stopPropagation(); pick(e, day); }} onDoubleClick={event => { event.stopPropagation(); edit(e); }}>
                {e.allDay ? <span>{starts || i % 7 === 0 ? e.subject : "\u00a0"}</span> : <><i /><time>{clock(e.start)}</time><span>{e.subject}</span></>}
              </button>; })}
            {list.length > 3 && <small className="jv-mev is-more">{list.length - 2} more</small>}
            {open > 0 && <small className="jv-mev is-more"><CheckCircle size={11} aria-hidden="true" />{open} {open === 1 ? "task" : "tasks"}</small>}
          </div>
        </Fragment>;
      })}
    </div>;
  }
  function agenda() {
    const groups = days.map(day => ({ day, list: on(day), due: tasksOn(day).filter(t => !t.done) })).filter(group => group.list.length || group.due.length);
    if (main.loading && !main.events.length) return <Loading rows={5} />;
    if (!groups.length) return <Empty icon={<CalendarBlank size={24} aria-hidden="true" />} title={terms ? "No matches" : "Nothing scheduled"}>
      {terms ? "No event or task in these six weeks matches the search." : "The six weeks from " + fmt(selected, { day: "numeric", month: "long" }) + " are clear."}</Empty>;
    return <div className="jv-scroll jv-agenda">
      <div className="jv-agl jv-agl--head"><span>Time</span><span>Event</span><span>Where</span><span>Length</span></div>
      {groups.map(({ day, list, due }) => { const booked = list.reduce((sum, e) => sum + bookedMinutes(e, day), 0);
        return <Fragment key={day}>
          <div className="jv-aghead">{day === today ? "Today · " : day === addDays(today, 1) ? "Tomorrow · " : ""}{fmt(day, { weekday: "long", day: "numeric", month: "long" })}
            <span className="jv-count">{list.length + due.length}</span><span className="jv-grow" />{booked > 0 && <span>{length(booked)} booked</span>}</div>
          {list.map(e => <button type="button" key={e.id} className={"jv-agl" + (e.id === picked ? " is-sel" : "") + (!e.allDay && new Date(e.end) <= now ? " is-past" : "")}
            title="Double-click to edit" onClick={() => pick(e)} onDoubleClick={() => edit(e)}>
            <time>{e.allDay ? "All day" : clock(e.start) + " – " + clock(e.end)}</time><b><i className="jv-key" />{e.subject}</b><small>{e.location ?? ""}</small><small>{e.allDay ? "" : length(minutesOf(e))}</small>
          </button>)}
          {due.map(t => <button type="button" key={t.id} className="jv-agl is-tk" onClick={() => openTask(t.id)}>
            <time>{t.time ? "Due " + t.time : "Due"}</time><b><CheckCircle size={13} aria-hidden="true" />{t.title}</b><small /><small>Task</small>
          </button>)}
        </Fragment>; })}
    </div>;
  }
  function miniMonth() {
    const shift = (by: number) => { const d = at(month + "-01"); setMonth(dayKey(new Date(d.getFullYear(), d.getMonth() + by, 1)).slice(0, 7)); };
    const busyOn = (day: string) => marks.events.filter(e => onDay(e, day)).length;
    return <section className="jv-panel jv-mini" aria-label="Month">
      <header className="jv-panel__head"><h3>{fmt(month + "-01", { month: "long", year: "numeric" })}</h3><span className="jv-grow" />
        <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Previous month" onClick={() => shift(-1)}><CaretLeft size={14} aria-hidden="true" /></button>
        <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Next month" onClick={() => shift(1)}><CaretRight size={14} aria-hidden="true" /></button>
      </header>
      <div className="jv-mini__grid">
        {monthDays.slice(0, 7).map(day => <b key={day}>{fmt(day, { weekday: "narrow" })}</b>)}
        {monthDays.map(day => { const n = busyOn(day);
          return <button type="button" key={day} aria-label={full(day) + (n ? ", " + n + (n === 1 ? " event" : " events") : "")} aria-pressed={day === selected}
            className={(day.slice(0, 7) === month ? "" : "is-out") + (day === today ? " is-today" : "")} onClick={() => setSelected(day)} {...dropProps(day)}>
            {at(day).getDate()}{n > 0 && <i style={vars({ "--n": Math.min(n, 4) })} />}</button>; })}
      </div>
      {marks.error && <footer className="jv-panel__foot">Busy days could not be loaded.</footer>}
    </section>;
  }
  function eventPanel(event: Entry) {
    const current = !event.allDay && new Date(event.start) <= now && new Date(event.end) > now;
    return <section className="jv-panel jv-panel--plain jv-evpanel" aria-label="Selected event">
      <header className="jv-panel__head"><i className="jv-key" /><h3 className="jv-trunc" title={event.subject}>{event.subject}</h3><span className="jv-grow" />
        <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Edit event" disabled={locked} onClick={() => edit(event)}><PencilSimple size={15} aria-hidden="true" /></button>
        <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Close event" onClick={() => setPicked("")}><X size={15} aria-hidden="true" /></button>
      </header>
      <div className="jv-panel__body">
        {current && <p className="jv-accent">Now · ends in {length((new Date(event.end).getTime() - now.getTime()) / 60000)}</p>}
        <div className="jv-evrow"><Clock size={14} aria-hidden="true" /><span><b>{when(event)}</b>{!event.allDay && <small>{length(minutesOf(event))}</small>}</span></div>
        {event.recurringEventId && <div className="jv-evrow"><ArrowsClockwise size={14} aria-hidden="true" /><span><b>Repeats</b><small>One event of a repeating series</small></span></div>}
        {event.location && <div className="jv-evrow"><MapPin size={14} aria-hidden="true" /><span><b>{event.location}</b></span></div>}
      </div>
      <footer className="jv-panel__foot"><span className="jv-grow" /><button type="button" className="jv-btn jv-btn--sm" disabled={locked} onClick={() => edit(event)}>Edit</button></footer>
    </section>;
  }
  function dayPanel() {
    const scheduled = on(selected), due = tasksOn(selected), booked = scheduled.reduce((sum, e) => sum + bookedMinutes(e, selected), 0);
    const open = due.filter(t => !t.done).length;
    return <section className="jv-panel calendar-agenda" aria-label="Selected day">
      <header className="jv-panel__head"><h3>{fmt(selected, { weekday: "short", day: "numeric", month: "long" })}</h3>
        <span className="jv-sub">{scheduled.length} {scheduled.length === 1 ? "event" : "events"}{open ? " · " + open + (open === 1 ? " task" : " tasks") : ""}</span><span className="jv-grow" />
        <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="New event on this day" disabled={locked} onClick={() => editor.create()}><Plus size={15} aria-hidden="true" /></button>
      </header>
      <div className="jv-panel__body jv-panel__body--flush jv-scroll">
        {!scheduled.length && !due.length && !main.loading && !main.error && <Empty icon={<CalendarBlank size={24} aria-hidden="true" />} title="Nothing scheduled" />}
        {scheduled.map(e => <button type="button" key={e.id} className={"jv-dayrow" + (e.id === picked ? " is-sel" : "")} title="Double-click to edit" {...dragProps(e, selected)} onClick={() => pick(e)} onDoubleClick={() => edit(e)}>
          <time>{e.allDay ? "All day" : clock(e.start)}</time><span><b>{e.subject}</b><small>{[e.allDay ? "" : length(minutesOf(e)), e.location].filter(Boolean).join(" · ")}</small></span>
        </button>)}
        {due.length > 0 && <div className="jv-aghead">Tasks due<span className="jv-count">{due.length}</span></div>}
        {due.map(t => <button type="button" key={t.id} className="jv-dayrow" data-done={t.done || undefined} onClick={() => openTask(t.id)}>
          <time><CheckCircle size={15} weight={t.done ? "fill" : "regular"} aria-hidden="true" /></time><span><b>{t.title}</b><small>{t.done ? "Completed" : t.time ? "Due " + t.time : "Due"}</small></span>
        </button>)}
      </div>
      {booked > 0 && <footer className="jv-panel__foot">{length(booked)} booked</footer>}
    </section>;
  }

  return <div className="jv jv-page jv-calendar-page" style={vars({ "--hour": hour + "px" })}>
    <header className="jv-pagehead" inert={!!draft}>
      <h1>Calendar</h1>
      <div className="jv-row jv-calnav">
        <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Previous period" onClick={() => move(-1)}><CaretLeft size={15} aria-hidden="true" /></button>
        <strong>{label}</strong>
        <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Next period" onClick={() => move(1)}><CaretRight size={15} aria-hidden="true" /></button>
        <button type="button" className="jv-btn" onClick={() => setSelected(dayKey(new Date()))}>Today</button>
      </div>
      <span className="jv-grow" />
      {(period === "Day" || period === "Week") && <div className="jv-seg" role="group" aria-label="Zoom">
        <button type="button" aria-label="Zoom out: show more hours" title="Show more hours" disabled={hour === zooms[0]} onClick={() => zoom(-1)}><MagnifyingGlassMinus size={14} aria-hidden="true" /></button>
        <button type="button" aria-label="Zoom in: show fewer hours" title="Show fewer hours" disabled={hour === zooms.at(-1)} onClick={() => zoom(1)}><MagnifyingGlassPlus size={14} aria-hidden="true" /></button>
      </div>}
      <div className="jv-seg" role="group" aria-label="Calendar view">{periods.map(p => <button type="button" key={p} aria-pressed={p === period} onClick={() => setPeriod(p)}>{p}</button>)}</div>
      <label className="jv-field jv-calsearch"><MagnifyingGlass size={15} aria-hidden="true" />
        <input type="search" aria-label="Filter this calendar period" placeholder="Search this period" value={filter} onChange={e => setFilter(e.target.value)} /></label>
      <button type="button" className="jv-btn" aria-label="New task on selected date" disabled={locked} onClick={() => createTask(selected)}><Plus size={15} aria-hidden="true" />Task</button>
      <button type="button" className="jv-btn jv-btn--primary" aria-label="New event" disabled={!!draft || locked} onClick={() => editor.create()}><Plus size={15} weight="bold" aria-hidden="true" />Event</button>
    </header>
    {editor.notice}
    <div className="jv-calcols" inert={!!draft}>
      <section className={"jv-panel jv-calmain" + (main.loading ? " jv-refresh jv-refresh--top" : "")} aria-label={period + " view"} aria-busy={main.loading}>
        {main.error ? <Failed what="the calendar" error={main.error} retry={() => setRevision(n => n + 1)} />
          : period === "Month" ? monthGrid() : period === "Agenda" ? agenda() : timeGrid()}
        {main.truncated && <footer className="jv-panel__foot">Some events are outside the server’s result limit. Choose a shorter period.</footer>}
      </section>
      <aside className="jv-calside">{miniMonth()}{editor.queue}{pickedEvent && eventPanel(pickedEvent)}{dayPanel()}</aside>
    </div>
    {editor.editor}
  </div>;
}
