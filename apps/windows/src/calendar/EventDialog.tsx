import { ArrowsClockwise, Check, CopySimple, MapPin, X } from "@phosphor-icons/react";
import { DateInput, TimeInput } from "../design/DateInput";
import type { Draft } from "../chat/EventDraft";
import { fieldTime } from "../../shared/event-time.mjs";
import { addDays, daysBetween, length } from "../home/home-data.mjs";
import { changed, repeats } from "./calendar-layout.mjs";

type Props = {
  draft: Draft; initial: Draft | null; change: (draft: Draft) => void; busy: boolean; error: string;
  /** A queued save the server refused: the edit can be kept as a new event instead. */
  review: boolean; confirming: boolean;
  save: () => void; remove: () => void; discard: () => void; duplicate: () => void; keepAsNew: () => void;
};

/** The event editor: a dialog over the calendar with the fields a save can write (title, time, all day, place and,
 *  for an event that does not repeat yet, a repeat rule). */
export function EventDialog({ draft, initial, change, busy, error, review, confirming, save, remove, discard, duplicate, keepAsNew }: Props) {
  const startDay = draft.start.slice(0, 10), endDay = draft.end.slice(0, 10);
  // An all-day event stores the day after its last day; the field shows the last day itself.
  const lastDay = draft.allDay ? addDays(endDay, -1) : endDay;
  const minutes = draft.allDay ? 0 : (Date.parse(draft.end) - Date.parse(draft.start)) / 60000;
  const days = draft.allDay ? daysBetween(startDay, lastDay).length : 0;
  const count = changed(draft, initial);
  const state = draft.fresh ? "Not saved yet" : count ? count + (count === 1 ? " change" : " changes") + " not saved" : initial ? "" : "Changes not saved";
  // A new start keeps the event's length, as moving it on the grid does.
  function setStart(start: string) {
    if (draft.allDay) return change({ ...draft, start, end: addDays(start, Math.max(1, days)) });
    const from = Date.parse(start);
    change({ ...draft, start, end: minutes > 0 && !Number.isNaN(from) ? fieldTime(new Date(from + minutes * 60000)) : draft.end });
  }
  function setAllDay(allDay: boolean) {
    change({ ...draft, allDay, start: allDay ? startDay : startDay + "T09:00", end: allDay ? addDays(endDay < startDay ? startDay : endDay, 1) : startDay + "T10:00" });
  }
  return <>
    <div className="jv-scrim" onClick={() => { if (!busy) discard(); }} />
    <form className="jv-float jv-evdialog" role="dialog" aria-modal="true" aria-labelledby="event-dialog-title" onSubmit={e => { e.preventDefault(); save(); }}
      onKeyDown={e => { if (e.key === "Escape" && !busy) { e.stopPropagation(); discard(); } }}>
      <header className="jv-panel__head">
        <h3 id="event-dialog-title">{draft.fresh ? "New event" : "Edit event"}</h3>
        {state && <span className="jv-fresh is-partial">{state}</span>}
        <span className="jv-grow" />
        {!draft.fresh && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Duplicate as a new event" data-tip="Duplicate" data-tip-side="bottom" disabled={busy} onClick={duplicate}><CopySimple size={16} aria-hidden="true" /></button>}
        <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Close without saving" data-tip="Close" data-tip-side="bottom" disabled={busy} onClick={discard}><X size={16} aria-hidden="true" /></button>
      </header>
      <fieldset className="jv-evform" disabled={busy}>
        <label htmlFor="event-title">Title</label>
        <span className="jv-field jv-evform__wide"><input id="event-title" autoFocus required maxLength={500} placeholder="Add a title" value={draft.subject} onChange={e => change({ ...draft, subject: e.target.value })} /></span>
        <label htmlFor="event-start">When</label>
        <div className="jv-row">
          <span className="jv-field"><DateInput id="event-start" required aria-label="Start date" value={startDay} onChange={day => { if (day) setStart(day + draft.start.slice(10)); }} /></span>
          {!draft.allDay && <span className="jv-field"><TimeInput required aria-label="Start time" value={draft.start.slice(11, 16)} onChange={time => { if (time) setStart(startDay + "T" + time); }} /></span>}
          <span className="jv-faint">to</span>
          <span className="jv-field"><DateInput required aria-label={draft.allDay ? "Last day" : "End date"} min={startDay} value={lastDay}
            onChange={day => { if (day) change({ ...draft, end: draft.allDay ? addDays(day, 1) : day + draft.end.slice(10) }); }} /></span>
          {!draft.allDay && <span className="jv-field"><TimeInput required aria-label="End time" value={draft.end.slice(11, 16)} onChange={time => { if (time) change({ ...draft, end: endDay + "T" + time }); }} /></span>}
          <span className="jv-faint jv-num">{draft.allDay ? (days > 0 ? days + (days === 1 ? " day" : " days") : "") : minutes > 0 ? length(minutes) : ""}</span>
          <span className="jv-evform__allday"><span className="jv-faint" id="event-all-day">All day</span>
            <button type="button" className="jv-toggle" role="switch" aria-checked={draft.allDay} aria-labelledby="event-all-day" onClick={() => setAllDay(!draft.allDay)} /></span>
        </div>
        <label htmlFor={draft.recurringEventId ? undefined : "event-repeat"}>Repeat</label>
        {draft.recurringEventId
          ? <p className="jv-evform__note"><ArrowsClockwise size={14} aria-hidden="true" />This is one event of a repeating series. Saving or deleting here changes this one only.</p>
          : <div className="jv-row"><select id="event-repeat" className="jv-select" value={draft.recurrence?.[0] ?? ""}
              onChange={e => change({ ...draft, recurrence: e.target.value ? [e.target.value] : undefined })}>
              {repeats.map(([rule, name]) => <option key={rule} value={rule}>{name}</option>)}
            </select></div>}
        {typeof draft.workMirror === "boolean" && (!draft.calendarId || draft.calendarId === "primary") && <>
          <label>Work</label>
          <span className="jv-evform__work"><button type="button" className="jv-toggle" role="switch" aria-checked={draft.workMirror} aria-labelledby="event-work"
            onClick={() => change({ ...draft, workMirror: !draft.workMirror })} /><span id="event-work">Add to work calendar</span></span>
        </>}
        <label htmlFor="event-place">Where</label>
        <span className="jv-field jv-evform__wide"><MapPin size={15} aria-hidden="true" /><input id="event-place" maxLength={500} placeholder="Add a place" value={draft.location ?? ""} onChange={e => change({ ...draft, location: e.target.value })} /></span>
        {error && <p className="jv-evform__error" role="alert">{error}</p>}
      </fieldset>
      <footer className="jv-evdialog__foot">
        {review && <button type="button" className="jv-btn jv-btn--ghost" disabled={busy} onClick={keepAsNew}>Keep my edit as a new event</button>}
        <span className="jv-grow" />
        {!draft.fresh && <button type="button" className="jv-btn jv-btn--ghost jv-btn--danger" disabled={busy} onClick={remove}>{confirming ? "Confirm delete" : "Delete"}</button>}
        <button type="button" className="jv-btn" disabled={busy} onClick={discard}>Discard</button>
        <button type="submit" className={"jv-btn jv-btn--primary" + (busy ? " is-busy" : "")} disabled={busy}><Check size={15} weight="bold" aria-hidden="true" />Save</button>
      </footer>
    </form>
  </>;
}
