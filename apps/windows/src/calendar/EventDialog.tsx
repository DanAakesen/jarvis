import { ArrowsClockwise, Check, CopySimple, Lock, MapPin, WarningCircle, X } from "@phosphor-icons/react";
import { DateInput, TimeInput } from "../design/DateInput";
import { refreshLine } from "../design/Loading";
import type { Draft } from "../chat/EventDraft";
import { fieldTime } from "../../shared/event-time.mjs";
import { addDays, daysBetween, length } from "../home/home-data.mjs";
import { changed, repeats } from "./calendar-layout.mjs";
import {
  describeExistingRecurrence,
  EDIT_SCOPES,
  editRestriction,
  KEEP_CURRENT_REPEAT,
  recurrenceChanged,
  repeatCapability,
  repeatSelectValue,
  workMirrorEligibility,
  type EditScope,
} from "./recurring-edit.mjs";
import "./event-dialog.css";

type LoadStatus = "idle" | "loading" | "ready" | "error";

type Props = {
  draft: Draft; initial: Draft | null; change: (draft: Draft) => void; busy: boolean; error: string;
  /** A queued save the server refused: the edit can be kept as a new event instead. */
  review: boolean; confirming: boolean;
  /** True when the dialog opened an occurrence of a repeating series. */
  isRecurring?: boolean;
  scope?: EditScope;
  chooseScope?: (scope: EditScope) => void;
  detailStatus?: LoadStatus;
  detailError?: string;
  retryDetail?: () => void;
  seriesStatus?: LoadStatus;
  seriesError?: string;
  seriesStartLabel?: string;
  seriesSkippedSchedule?: boolean;
  retrySeries?: () => void;
  /** True after an unconfirmed recurring write so the owner refreshes before saving again (no ambiguous retry). */
  saveBlocked?: boolean;
  keepOriginal?: () => void;
  originalKept?: boolean;
  save: () => void; remove: () => void; discard: () => void; duplicate: () => void; keepAsNew: () => void;
};

/** The event editor: a dialog over the calendar with the fields a save can write (title, time, all day, place,
 *  repeat rule, work mirror and, for repeating events, explicit edit scope before saving). */
export function EventDialog({
  draft, initial, change, busy, error, review, confirming,
  isRecurring = false, scope = "this", chooseScope,
  detailStatus = "ready", detailError = "", retryDetail,
  seriesStatus = "idle", seriesError = "", seriesStartLabel = "", seriesSkippedSchedule = false, retrySeries,
  saveBlocked = false, keepOriginal, originalKept,
  save, remove, discard, duplicate, keepAsNew,
}: Props) {
  const startDay = draft.start.slice(0, 10), endDay = draft.end.slice(0, 10);
  // An all-day event stores the day after its last day; the field shows the last day itself.
  const lastDay = draft.allDay ? addDays(endDay, -1) : endDay;
  const minutes = draft.allDay ? 0 : (Date.parse(draft.end) - Date.parse(draft.start)) / 60000;
  const days = draft.allDay ? daysBetween(startDay, lastDay).length : 0;
  const restriction = editRestriction(draft);
  const retained = (!!restriction || scope === "following") && !!initial && changed(draft, initial) > 0;
  // The master only advertises "series"; the occurrence the dialog was opened on carries every offered scope.
  const offeredScopes = (draft.occurrenceAnchor ?? draft).editScopes;
  const canDelete = draft.canDelete !== false && draft.occurrenceAnchor?.canDelete !== false;
  const detailPending = isRecurring && detailStatus !== "ready";
  const seriesPending = isRecurring && scope === "series" && seriesStatus !== "ready";
  const fieldsLocked = busy || !!restriction || detailPending || seriesPending;
  const saveDisabled = fieldsLocked || saveBlocked;
  const deleteDisabled = busy || detailPending || saveBlocked;
  const count = restriction || detailPending || seriesPending ? 0 : changed(draft, initial);
  const state = restriction ? "Read-only"
    : detailPending ? (detailStatus === "loading" ? "Refreshing event" : "Event unavailable")
    : seriesPending ? (seriesStatus === "loading" ? "Refreshing series" : "Series unavailable")
    : draft.fresh ? "Not saved yet"
    : count ? count + (count === 1 ? " change" : " changes") + " not saved"
    : initial ? "" : "Changes not saved";
  const repeat = repeatCapability(draft, scope);
  const mirror = workMirrorEligibility(draft);
  const existingRecurrence = scope === "following" ? draft.seriesRecurrence : draft.original?.recurrence;
  const repeatValue = repeatSelectValue(draft.recurrence, existingRecurrence, draft.recurrenceEdited, scope);
  const showKeepCurrent = repeatValue === KEEP_CURRENT_REPEAT
    || (isRecurring && (scope === "following" || scope === "series") && existingRecurrence !== undefined && existingRecurrence.length > 0 && !repeats.some(([rule]) => existingRecurrence.length === 1 && rule === existingRecurrence[0]))
    || (isRecurring && scope === "following" && !existingRecurrence?.length);
  const activeScopeMeta = EDIT_SCOPES.find(item => item.id === scope) ?? EDIT_SCOPES[0];
  const saveLabel = isRecurring ? activeScopeMeta.saveLabel : "Save";
  const deleteLabel = isRecurring
    ? (confirming ? "Confirm delete this event" : "Delete this event")
    : (confirming ? "Confirm delete" : "Delete");

  // A new start keeps the event's length, as moving it on the grid does.
  function setStart(start: string) {
    if (draft.allDay) return change({ ...draft, start, end: addDays(start, Math.max(1, days)) });
    const from = Date.parse(start);
    change({ ...draft, start, end: minutes > 0 && !Number.isNaN(from) ? fieldTime(new Date(from + minutes * 60000)) : draft.end });
  }
  function setAllDay(allDay: boolean) {
    change({ ...draft, allDay, start: allDay ? startDay : startDay + "T09:00", end: allDay ? addDays(endDay < startDay ? startDay : endDay, 1) : startDay + "T10:00" });
  }
  function setRepeat(value: string) {
    if (value === KEEP_CURRENT_REPEAT) {
      change({ ...draft, recurrence: scope === "series" ? draft.original?.recurrence : undefined, recurrenceEdited: false });
      return;
    }
    const nextRules = value ? [value] : [];
    if (isRecurring && scope === "following") {
      if (draft.seriesRecurrence?.length && !recurrenceChanged(nextRules, draft.seriesRecurrence)) {
        change({ ...draft, recurrence: undefined, recurrenceEdited: false });
        return;
      }
      change({ ...draft, recurrence: nextRules, recurrenceEdited: true });
      return;
    }
    if (isRecurring && scope === "series") {
      if (!recurrenceChanged(nextRules, draft.original?.recurrence)) {
        change({ ...draft, recurrence: draft.original?.recurrence, recurrenceEdited: false });
        return;
      }
      change({ ...draft, recurrence: nextRules, recurrenceEdited: true });
      return;
    }
    if (!value) {
      const hadRule = Boolean(draft.original?.recurrence?.length);
      change({ ...draft, recurrence: hadRule ? [] : undefined, recurrenceEdited: hadRule });
      return;
    }
    change({ ...draft, recurrence: nextRules, recurrenceEdited: true });
  }
  const refreshing = (isRecurring && detailStatus === "loading") || (isRecurring && scope === "series" && seriesStatus === "loading");
  const scopeHint = detailStatus === "loading" && isRecurring
    ? "Reading the latest event details from the server."
    : detailStatus === "error" && isRecurring
      ? ""
      : scope === "this"
        ? "Changes only this occurrence."
        : scope === "following"
          ? "Splits the series here and updates this and later occurrences."
          : seriesStatus === "loading"
            ? "Reading the full series from the server."
            : seriesStatus === "ready"
              ? (seriesStartLabel
                  ? `Updates all occurrences from ${seriesStartLabel}. Existing repeat exceptions stay intact unless Repeat changes.`
                  : "Updates all occurrences in this series. Existing repeat exceptions stay intact unless Repeat changes.")
              : "";

  return <>
    <div className="jv-scrim" onClick={() => { if (!busy && !retained) discard(); }} />
    <form className="jv-float jv-evdialog" role="dialog" aria-modal="true" aria-labelledby="event-dialog-title"
      onSubmit={e => { e.preventDefault(); if (!saveDisabled) save(); }}
      onKeyDown={e => { if (e.key === "Escape" && !busy) { e.stopPropagation(); if (!retained) discard(); } }}>
      <header className={"jv-panel__head" + (refreshing ? refreshLine : "")}>
        <h3 id="event-dialog-title">{draft.fresh ? "New event" : "Edit event"}</h3>
        {state && <span className={"jv-fresh " + (restriction ? "is-stale" : "is-partial")}>{state}</span>}
        <span className="jv-grow" />
        {!draft.fresh && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Duplicate as a new event" data-tip="Duplicate" data-tip-side="bottom" disabled={busy} onClick={duplicate}><CopySimple size={16} aria-hidden="true" /></button>}
        {!retained && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Close without saving" data-tip="Close" data-tip-side="bottom" disabled={busy} onClick={discard}><X size={16} aria-hidden="true" /></button>}
      </header>
      <div className="jv-evform">
        {restriction && <p className="jv-evform__notice" role="status"><Lock size={14} aria-hidden="true" /><span>{restriction}
          {retained && " Your edits are still on this PC."}</span>
          {retained && retryDetail && scope !== "series" && <button type="button" className="jv-btn jv-btn--sm" disabled={busy || detailPending} onClick={retryDetail}>Reload event</button>}
        </p>}
        {isRecurring && !restriction && chooseScope && <>
          <label id="event-scope-label">Apply to</label>
          <div className="jv-evform__scope">
            <div className="jv-seg" role="group" aria-labelledby="event-scope-label" data-control="choice">
              {EDIT_SCOPES.filter(item => !offeredScopes || offeredScopes.includes(item.id)).map(item => <button type="button" key={item.id} aria-pressed={scope === item.id} disabled={busy || detailPending || saveBlocked}
                onClick={() => chooseScope(item.id)}>{item.label}</button>)}
            </div>
            {scopeHint && <p className="jv-evform__scope-hint" aria-live="polite"><ArrowsClockwise size={13} aria-hidden="true" /><span>{scopeHint}</span></p>}
            {scope === "series" && seriesStatus === "ready" && seriesSkippedSchedule && <p className="jv-evform__scope-hint">
              <span>Series dates stay anchored to the first occurrence. Adjust the series time below if needed.</span>
            </p>}
          </div>
        </>}
        {isRecurring && detailStatus === "error" && <div className="jv-evform__error" role="alert">
          <div className="jv-evform__notice-body">
            <WarningCircle size={14} aria-hidden="true" />
            <span>{detailError || "Could not load the latest event details."}</span>
            {retryDetail && <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={retryDetail}>Retry</button>}
          </div>
        </div>}
        {isRecurring && detailStatus === "ready" && scope === "series" && seriesStatus === "error" && <div className="jv-evform__error" role="alert">
          <div className="jv-evform__notice-body">
            <WarningCircle size={14} aria-hidden="true" />
            <span>{seriesError || "Could not load the repeating series."}</span>
            {retrySeries && <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={retrySeries}>Retry</button>}
          </div>
        </div>}
        <label htmlFor="event-title">Title</label>
        <span className="jv-field jv-evform__wide"><input id="event-title" autoFocus={!restriction} required maxLength={500} placeholder="Add a title" disabled={fieldsLocked} value={draft.subject} onChange={e => change({ ...draft, subject: e.target.value })} /></span>
        <label htmlFor="event-start">When</label>
        <div className="jv-row">
          <span className="jv-field"><DateInput id="event-start" required aria-label="Start date" disabled={fieldsLocked} value={startDay} onChange={day => { if (day) setStart(day + draft.start.slice(10)); }} /></span>
          {!draft.allDay && <span className="jv-field"><TimeInput required aria-label="Start time" disabled={fieldsLocked} value={draft.start.slice(11, 16)} onChange={time => { if (time) setStart(startDay + "T" + time); }} /></span>}
          <span className="jv-faint">to</span>
          <span className="jv-field"><DateInput required aria-label={draft.allDay ? "Last day" : "End date"} min={startDay} disabled={fieldsLocked} value={lastDay}
            onChange={day => { if (day) change({ ...draft, end: draft.allDay ? addDays(day, 1) : day + draft.end.slice(10) }); }} /></span>
          {!draft.allDay && <span className="jv-field"><TimeInput required aria-label="End time" disabled={fieldsLocked} value={draft.end.slice(11, 16)} onChange={time => { if (time) change({ ...draft, end: endDay + "T" + time }); }} /></span>}
          <span className="jv-faint jv-num">{draft.allDay ? (days > 0 ? days + (days === 1 ? " day" : " days") : "") : minutes > 0 ? length(minutes) : ""}</span>
          <span className="jv-evform__allday"><span className="jv-faint" id="event-all-day">All day</span>
            <button type="button" className="jv-toggle" role="switch" aria-checked={draft.allDay} aria-labelledby="event-all-day" disabled={fieldsLocked} onClick={() => setAllDay(!draft.allDay)} /></span>
        </div>
        <label htmlFor={repeat.editable ? "event-repeat" : undefined}>Repeat</label>
        {repeat.editable
          ? <div className="jv-row"><select id="event-repeat" className="jv-select" disabled={fieldsLocked} value={repeatValue}
              onChange={e => setRepeat(e.target.value)}>
              {showKeepCurrent && <option value={KEEP_CURRENT_REPEAT}>{describeExistingRecurrence(existingRecurrence)}</option>}
              {repeats.map(([rule, name]) => <option key={rule} value={rule}>{name}</option>)}
            </select></div>
          : <p className="jv-evform__note"><ArrowsClockwise size={14} aria-hidden="true" /><span>{repeat.note}</span></p>}
        {mirror.visible && <>
          <label>Work</label>
          <div className="jv-evform__work-wrap">
            <span className="jv-evform__work">
              <button type="button" className="jv-toggle" role="switch" aria-checked={mirror.checked} aria-labelledby="event-work"
                disabled={fieldsLocked || !mirror.canToggle}
                onClick={() => change({ ...draft, workMirror: !draft.workMirror })} />
              <span id="event-work">Add to work calendar</span>
            </span>
            {mirror.reason && <span className="jv-evform__work-note">{mirror.reason}</span>}
          </div>
        </>}
        <label htmlFor="event-place">Where</label>
        <span className="jv-field jv-evform__wide"><MapPin size={15} aria-hidden="true" /><input id="event-place" maxLength={500} placeholder="Add a place" disabled={fieldsLocked} value={draft.location ?? ""} onChange={e => change({ ...draft, location: e.target.value })} /></span>
        {keepOriginal && <div className="jv-evform__error" role="alert">
          <div className="jv-evform__notice-body">
            <span>Check this date and later dates in Apple Calendar. If only the original series remains, keep it and leave your edits unsaved.</span>
            <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={keepOriginal}>Keep original</button>
          </div>
        </div>}
        {originalKept && <p className="jv-evform__notice" role="status">Original kept. The split was not applied. Your edits are still unsaved.</p>}
        {error && <div className="jv-evform__error" role="alert">
          <div className="jv-evform__notice-body">
            <span>{error}</span>
            {isRecurring && scope === "series" && retrySeries && <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={retrySeries}>Reload series</button>}
            {isRecurring && scope !== "series" && retryDetail && <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={retryDetail}>Reload event</button>}
          </div>
        </div>}
      </div>
      <footer className="jv-evdialog__foot">
        {review && <button type="button" className="jv-btn jv-btn--ghost" disabled={busy} onClick={keepAsNew}>Keep my edit as a new event</button>}
        {isRecurring && !restriction && !canDelete && <span className="jv-evdialog__delnote">Delete repeating events in Apple Calendar.</span>}
        {isRecurring && !restriction && canDelete && (scope !== "this" || confirming) && <span className="jv-evdialog__delnote">Delete removes only this occurrence.</span>}
        <span className="jv-grow" />
        {!draft.fresh && !restriction && canDelete && <button type="button" className="jv-btn jv-btn--ghost jv-btn--danger" disabled={deleteDisabled}
          title={isRecurring ? "Deletes only this single occurrence" : undefined}
          onClick={remove}>{deleteLabel}</button>}
        <button type="button" className="jv-btn" disabled={busy} onClick={discard}>{restriction && !retained ? "Close" : "Discard"}</button>
        {!restriction && <button type="submit" className={"jv-btn jv-btn--primary" + (busy ? " is-busy" : "")} disabled={saveDisabled}><Check size={15} weight="bold" aria-hidden="true" />{saveLabel}</button>}
      </footer>
    </form>
  </>;
}
