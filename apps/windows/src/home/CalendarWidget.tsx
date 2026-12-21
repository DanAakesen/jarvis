import { Columns } from "../design/Columns";
import { useCallback, useState } from "react";
import { CalendarBlank, CaretLeft, CaretRight } from "@phosphor-icons/react";
import { Empty, Failed, Fresh, Loading, Widget } from "../design/Widget";
import { previewCalendar, type CalendarEntry } from "../chat/calendar-data";
import type { Task } from "../library/useLibrary";
import { addDays, bookedMinutes, dayKey, daysBetween, length, onDay, placeInDay, weekStart } from "./home-data.mjs";
import { useHomeRead } from "./useHomeRead";

type View = "agenda" | "week" | "month";
type Agenda = { events: CalendarEntry[]; truncated?: boolean };
type Brief = { text: string; state: string; unavailableSources: string[] };
const first = 8, last = 20, hours = last - first;
const validAgenda = (value: Agenda) => Array.isArray(value?.events);
const validBrief = (value: Brief) => typeof value?.text === "string";
const sampleAgenda = (): Agenda => ({ events: previewCalendar() });
const sampleBrief = (): Brief => ({ text: "Review the release notes before the walkthrough. The moving van is due to be booked by 16:00.", state: "generated", unavailableSources: [] });
const noon = (day: string) => new Date(day + "T12:00:00");
const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const dayName = (day: string) => noon(day).toLocaleDateString(undefined, { weekday: "short", day: "numeric" });
const byStart = (a: CalendarEntry, b: CalendarEntry) => a.start.localeCompare(b.start);
const minutes = (event: CalendarEntry) => (Date.parse(event.end) - Date.parse(event.start)) / 60000;

export function CalendarWidget({ account, today, view, setView, tasks, openCalendar }: {
  account: string | null; today: string; view: View; setView: (view: View) => void; tasks: Task[]; openCalendar: () => void;
}) {
  const [offset, setOffset] = useState(0), [whole, setWhole] = useState(false);
  const anchor = new Date(noon(today));
  if (view === "month") anchor.setMonth(anchor.getMonth() + offset, 1);
  const month = dayKey(anchor).slice(0, 7);
  const from = view === "agenda" ? today : view === "week" ? addDays(weekStart(today), offset * 7) : weekStart(month + "-01");
  const to = addDays(from, view === "agenda" ? 7 : view === "week" ? 6 : 41);
  const read = useHomeRead<Agenda>(account, "calendar", { from: new Date(from + "T00:00:00").toISOString(), to: new Date(addDays(to, 1) + "T00:00:00").toISOString() }, sampleAgenda, validAgenda);
  const brief = useHomeRead<Brief>(account, "homeBrief", {}, sampleBrief, validBrief);
  const events = (read.data?.events ?? []).slice().sort(byStart);
  const on = useCallback((day: string) => events.filter(event => onDay(event, day)), [events]);
  const now = new Date(), nowHours = now.getHours() + now.getMinutes() / 60;
  const todays = on(today);
  const change = (next: View) => { setOffset(0); setView(next); };
  const open = { onClick: openCalendar, title: "Open in Calendar" };

  function agenda() {
    const timed = tasks.filter(task => !task.done && task.due === today && /^\d\d:\d\d/.test(task.time));
    const coming = daysBetween(addDays(today, 1), to).filter(day => on(day).length).slice(0, 3);
    const upcoming = todays.filter(event => event.allDay || new Date(event.end) > now);
    const row = (event: CalendarEntry) => <tr key={event.id + event.start} {...open}>
      <td className="jv-mono">{event.allDay ? "All day" : time(event.start)}</td><td className="is-main">{event.subject}</td>
      <td className="is-dim jv-cell-where">{event.location ?? ""}</td><td className="is-num is-dim">{event.allDay ? "" : length(minutes(event))}</td></tr>;
    return <div className="jv-pane">
      <div className="jv-agenda-top">
        {brief.data?.text ? <div><p id="home-brief" className={"body-sm jv-brief" + (whole ? " is-open" : "")}>{brief.data.text}</p>
            {brief.data.text.length > 200 && <button type="button" className="jv-link jv-sub" aria-controls="home-brief" aria-expanded={whole} onClick={() => setWhole(!whole)}>{whole ? "Show less" : "Read full brief"}</button>}</div>
          : brief.loading && !brief.error ? <Loading shape="text" rows={3} bare />
          : <p className="body-sm jv-muted">{brief.error ? "Today's brief is unavailable." : brief.loading ? null : "No brief for today yet."}</p>}
        <div><div className="jv-day" style={{ "--hours": hours, "--lanes": timed.length ? 2 : 1 } as React.CSSProperties} role="img"
          aria-label={"Today from " + first + " to " + last + ": " + (todays.filter(e => !e.allDay).map(e => time(e.start) + " " + e.subject).join(", ") || "no timed events")}>
          {todays.map(event => { const slot = placeInDay(event, today, first, last); return slot && <div key={event.id} className={"jv-day__event" + (new Date(event.end) <= now ? " is-past" : "")}
            style={{ "--from": slot.from / hours * 100, "--len": slot.length / hours * 100 } as React.CSSProperties}><span>{event.subject}</span></div>; })}
          {timed.map(task => { const start = Number(task.time.slice(0, 2)) + Number(task.time.slice(3, 5)) / 60; return start >= first && start < last && <div key={task.id} className="jv-day__event is-task"
            style={{ "--lane": 1, "--from": (start - first) / hours * 100, "--len": .5 / hours * 100 } as React.CSSProperties}><span>{task.title}</span></div>; })}
          {nowHours >= first && nowHours <= last && <div className="jv-day__now" style={{ "--at": (nowHours - first) / hours * 100 } as React.CSSProperties} />}
        </div>
        <div className="jv-day__hours" aria-hidden="true">{Array.from({ length: hours / 2 + 1 }, (_, i) => <span key={i}>{String(first + i * 2).padStart(2, "0")}</span>)}</div></div>
      </div>
      <div className="jv-scroll jv-ruled">{!upcoming.length && !coming.length ? <Empty icon={<CalendarBlank size={24} aria-hidden="true" />} title={todays.length ? "Nothing more today" : "No events today"}>The next seven days are clear.</Empty>
        : <Columns id="calendarwidget.1"><table className="jv-table"><thead><tr><th>Time</th><th>Event</th><th>Where</th><th className="is-num">Length</th></tr></thead><tbody>
          {upcoming.map(row)}
          {!upcoming.length && <tr><td colSpan={4} className="is-dim">{todays.length ? "Nothing more today" : "No events today"}</td></tr>}
          {coming.flatMap(day => { const list = on(day), booked = list.reduce((sum, e) => sum + bookedMinutes(e, day), 0);
            return [<tr className="jv-table__group" key={day}><td colSpan={4}>{day === addDays(today, 1) ? "Tomorrow · " : ""}{dayName(day)}<span>{list.length} {list.length === 1 ? "event" : "events"}{booked ? " · " + length(booked) : ""}</span></td></tr>, ...list.map(row)]; })}
        </tbody></table></Columns>}</div>
    </div>;
  }
  function week() {
    const days = daysBetween(from, to);
    return <div className="jv-pane"><div className="jv-week" role="img" aria-label={"Week of " + dayName(from) + ", " + first + " to " + last}>
      <i /> {days.map(day => <b key={day} className={day === today ? "is-today" : ""}>{dayName(day)}</b>)}
      <div className="jv-week__hours">{Array.from({ length: hours / 2 + 1 }, (_, i) => <span key={i} style={{ "--s": i * 2 } as React.CSSProperties}>{String(first + i * 2).padStart(2, "0")}</span>)}</div>
      {days.map(day => <div className="jv-week__day" key={day}>
        {on(day).map(event => { const slot = placeInDay(event, day, first, last); return slot && <span key={event.id} title={time(event.start) + " " + event.subject} className={new Date(event.end) <= now ? "is-past" : ""}
          style={{ "--s": slot.from, "--d": slot.length } as React.CSSProperties}>{event.subject}</span>; })}
        {day === today && nowHours >= first && nowHours <= last && <u style={{ "--s": nowHours - first } as React.CSSProperties} />}
      </div>)}
    </div></div>;
  }
  function monthView() {
    const grid = daysBetween(from, to).filter((_, i, all) => all[i - i % 7].slice(0, 7) <= month && all[i - i % 7 + 6].slice(0, 7) >= month);
    const listed = grid.filter(day => day.slice(0, 7) === month && (offset || day > today) && on(day).length).slice(0, 6);
    return <div className="jv-pane">
      <div className="jv-month-top"><div className="jv-sub jv-month-name">{anchor.toLocaleDateString(undefined, { month: "long", year: "numeric" })}</div>
        <div className="jv-month" role="img" aria-label={"Events per day; the bar under each date grows with the number of events"}>
          {grid.slice(0, 7).map(day => <b key={day}>{noon(day).toLocaleDateString(undefined, { weekday: "short" })}</b>)}
          {grid.map(day => <span key={day} className={day === today ? "is-today" : day.slice(0, 7) !== month ? "is-out" : ""} title={on(day).length + " events"}>{Number(day.slice(8))}<i style={{ "--n": Math.min(6, on(day).length) } as React.CSSProperties} /></span>)}
        </div></div>
      <div className="jv-scroll jv-ruled">{listed.length ? <Columns id="calendarwidget.2"><table className="jv-table"><thead><tr><th>Day</th><th>First event</th><th className="is-num">Events</th><th className="is-num">Booked</th></tr></thead><tbody>
        {listed.map(day => { const list = on(day), booked = list.reduce((sum, e) => sum + bookedMinutes(e, day), 0); return <tr key={day} {...open}><td>{dayName(day)}</td>
          <td className="is-main"><span className="is-dim jv-mono">{list[0].allDay ? "All day" : time(list[0].start)}</span> {list[0].subject}</td><td className="is-num">{list.length}</td><td className="is-num is-dim">{booked ? length(booked) : "–"}</td></tr>; })}
      </tbody></table></Columns> : <p className="jv-note-line">{offset ? "No events this month." : "No more events this month."}</p>}</div>
    </div>;
  }
  const stepLabel = view === "month" ? "month" : "week";
  return <Widget flush busy={read.loading && !!read.data} sub={read.data ? todays.length + (todays.length === 1 ? " event today" : " events today") : undefined}
    fresh={read.error && read.data ? <Fresh state="stale">Not updated</Fresh> : read.data?.truncated ? <Fresh state="partial">Some events omitted</Fresh> : undefined}
    controls={<>
      <div className="jv-seg" role="group" aria-label="Calendar view" data-control="choice">{(["agenda", "week", "month"] as const).map(v =>
        <button type="button" key={v} aria-pressed={v === view} onClick={() => change(v)}>{v[0].toUpperCase() + v.slice(1)}</button>)}</div>
      {view !== "agenda" && <><button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Previous " + stepLabel} onClick={() => setOffset(offset - 1)}><CaretLeft size={14} aria-hidden="true" /></button>
        <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Next " + stepLabel} onClick={() => setOffset(offset + 1)}><CaretRight size={14} aria-hidden="true" /></button></>}
    </>}>
    {read.error && !read.data ? <Failed what="the calendar" error={read.error} retry={read.refresh} /> : !read.data ? <Loading rows={4} /> : view === "agenda" ? agenda() : view === "week" ? week() : monthView()}
  </Widget>;
}
