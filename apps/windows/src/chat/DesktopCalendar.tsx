import { CalendarSources, useCalendarSources } from "../calendar/CalendarSources";
import { eventKey, rangeParams, selectedPage, sourceLabel, type CalendarPage } from "../calendar/calendar-sources";
import {PageReadContext} from "../ui/useWorkspaceRead";
import { notify } from "../design/Feedback";
import { usePageState, usePageTopic } from "../design/PageMemory";
import { Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type MouseEvent, type PointerEvent } from "react";
import { ArrowsClockwise, CalendarBlank, CaretLeft, CaretRight, CheckCircle, Clock, MagnifyingGlass, MagnifyingGlassMinus, MagnifyingGlassPlus, MapPin, PencilSimple, Plus, WarningCircle, X } from "@phosphor-icons/react";
import type { Library } from "../library/useLibrary";
import { previewCalendar, replacePreviewCalendar, type CalendarEntry as Entry } from "./calendar-data";
import { online } from "../ui/connectivity";
import { useEventDraft, type Draft } from "./EventDraft";
import { recordCalendarChange } from "./calendar-changes.mjs";
import { dayKey, fieldTime } from "../../shared/event-time.mjs";
import { addDays, bookedMinutes, daysBetween, length, onDay, placeInDay, weekStart } from "../home/home-data.mjs";
import { Empty, Failed, Loading } from "../design/Widget";
import { EventDialog } from "../calendar/EventDialog";
import { changed, isoWeek, lanes, moved } from "../calendar/calendar-layout.mjs";
import {
  allowsDeferredRetry,
  applyUnsavedNonDateEditsToSeries,
  buildDeleteRequest,
  buildSaveRequest,
  detailReadRequest,
  editRestriction,
  isReadOnlyEvent,
  isRepeatingOccurrence,
  masterReadRequest,
  parseFreshDetail,
  parseFreshMaster,
  unconfirmedRecurringMessage,
  type EditScope,
} from "../calendar/recurring-edit.mjs";
import {
  formatAvailabilityDuration,
  formatAvailabilityRange,
  placeAvailabilitySlot,
  type VerifiedCalendarAvailability,
} from "../calendar/calendar-availability.mjs";
import { useGuidedView } from "../control/useGuidedView";
import { resolveCalendarGuide } from "../control/guided-data-views.mjs";
import "../design/calendar.css";
import "../calendar/calendar-availability.css";

type Period = "Day" | "Week" | "Month" | "Agenda";
type Read = { key: string; page?: CalendarPage; loading: boolean; error: string };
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
function useEvents(account: string | null, from: string, to: string, version: number, sources: ReturnType<typeof useCalendarSources>) {
  const { ids, choices } = sources;
  const api = window.jarvisWindow, reads = useContext(PageReadContext);
  const params = rangeParams(at(from).toISOString(), at(to).toISOString(), ids ?? "");
  const slot = reads.key(account, "calendar", JSON.stringify(params));
  const key = JSON.stringify([account, from, to, ids]);
  const valid = (data: CalendarPage) => Array.isArray(data?.events);
  const [state, setState] = useState<Read>({ key, loading: true, error: "" });
  const lastVersion = useRef(version);
  useEffect(() => {
    const ready = { key, loading: false, error: "" };
    if (!api) { setState({ ...ready, page: { events: previewCalendar() } }); return; }
    if (!account) { setState({ ...ready, error: "Sign in to load your calendar." }); return; }
    if (!ids) { setState({ ...ready, loading: ids === null }); return; }
    let active = true;
    setState({ ...ready, loading: true, page: reads.peek(slot, valid) });
    const force = lastVersion.current !== version;
    lastVersion.current = version;
    void reads.read(slot, () => api.workspace<CalendarPage>("calendar", params), valid, force).then(page => {
      if (!valid(page)) throw new Error("Jarvis returned an incomplete calendar. Refresh to try again.");
      if (!active) return;
      if (page.events.some(e => typeof e.workMirror === "boolean")) try { localStorage.setItem(mirrorSeen, "1"); } catch { /* Asked again next read. */ }
      setState({ ...ready, page });
    }).catch(e => { if (active) setState({ ...ready, error: e instanceof Error ? e.message : "Could not load the calendar." }); });
    return () => { active = false; };
  }, [api, account, key, ids, version, reads, slot]);
  const page = state.key === key ? state.page : undefined;
  const result = useMemo(() => selectedPage(page ?? { events: [] }, ids ?? "", choices), [page, ids, choices]);
  return { ...result, loading: state.key !== key || state.loading, error: state.key === key ? state.error : "" };
}

type DetailState = {
  key: string;
  status: "idle" | "loading" | "ready" | "error";
  error: string;
};
const EMPTY_DETAIL: DetailState = { key: "", status: "ready", error: "" };

type SeriesState = {
  key: string;
  status: "idle" | "loading" | "ready" | "error";
  error: string;
  baseline?: Entry;
  draft?: Draft;
  initial?: Draft;
  touched: boolean;
  skippedScheduleEdit: boolean;
};
const EMPTY_SERIES: SeriesState = { key: "", status: "idle", error: "", touched: false, skippedScheduleEdit: false };
const seriesKeyOf = (e: { id: string; recurringEventId?: string; calendarId?: string }) =>
  `${eventKey(e)}\n${e.recurringEventId ?? ""}`;
const entryToDraft = (e: Entry, editScope?: EditScope): Draft => ({
  ...e,
  original: e,
  start: e.allDay ? e.start.slice(0, 10) : fieldTime(new Date(e.start)),
  end: e.allDay ? e.end.slice(0, 10) : fieldTime(new Date(e.end)),
  fresh: false,
  ...(editScope ? { editScope } : {}),
});

// Permissions, provider identity and version always come from the fresh read. Only
// the fields changed against this draft's own baseline survive a reload.
function reapplyEdits(fresh: Draft, current: Draft | null, base: Draft | null): Draft {
  if (!current || eventKey(current) !== eventKey(fresh)) return fresh;
  const prior = base ?? (current.original && entryToDraft(current.original));
  const draft = { ...fresh };
  if (current.subject !== prior?.subject) draft.subject = current.subject;
  if (current.location !== prior?.location) draft.location = current.location;
  if (current.workMirror !== prior?.workMirror && typeof fresh.workMirror === "boolean") draft.workMirror = current.workMirror;
  if (current.start !== prior?.start || current.end !== prior?.end || current.allDay !== prior?.allDay) {
    draft.start = current.start;
    draft.end = current.end;
    draft.allDay = current.allDay;
  }
  if (current.recurrenceEdited) {
    draft.recurrenceEdited = true;
    draft.recurrence = current.recurrence;
  }
  return draft;
}

function withOccurrenceEdits(master: Draft, draft?: Draft, initial?: Draft | null): Draft {
  if (!draft || !changed(draft, initial)) return { ...master, occurrenceEdits: undefined };
  const { subject, location, start, end, allDay, workMirror, recurrence, recurrenceEdited } = draft;
  return { ...master, occurrenceEdits: { subject, location, start, end, allDay, workMirror, recurrence, recurrenceEdited } };
}

/** Creating, editing and deleting one event (or a recurring series): the draft, fresh detail and master reads, its
 *  save with the target's ETag, the offline queue for standalone events, single-occurrence delete and the dialog. */
export function useEventEditor(account: string | null, selected: string) {
  const api = window.jarvisWindow;
  const { draft, initial, begin, setDraft, busy, setBusy, error, setError, revision, snapshot, accepted, pending, syncingId, enqueue, update } = useEventDraft();
  const [confirmDelete, setConfirmDelete] = useState(false), [quiet, setQuiet] = useState(false);
  const [scopeChoice, setScopeChoice] = useState<EditScope>("this");
  const [detail, setDetail] = useState<DetailState>(EMPTY_DETAIL);
  const [series, setSeries] = useState<SeriesState>(EMPTY_SERIES);
  const [ambiguousLock, setAmbiguousLock] = useState(false);
  const [recovery, setRecovery] = useState<{ draft: Draft; account: string; offer: string } | null>(null);
  const [originalKept, setOriginalKept] = useState(false);
  function clearRecovery() { setRecovery(null); setOriginalKept(false); }
  const occurrenceRef = useRef<{ key: string; draft: Draft; initial: Draft | null } | null>(null);
  const detailSeq = useRef(0);
  const masterSeq = useRef(0);
  // A work calendar is set up when Settings has its address; the address itself is never shown here.
  const workCalendar = useRef(false);
  useEffect(() => {
    detailSeq.current += 1;
    masterSeq.current += 1;
    occurrenceRef.current = null;
    setDetail(EMPTY_DETAIL);
    setSeries(EMPTY_SERIES);
    setScopeChoice("this");
    setAmbiguousLock(false);
    clearRecovery();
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
  const isRecurring = !!draft && (isRepeatingOccurrence(draft) || Boolean(draft.occurrenceAnchor?.recurringEventId));
  const activeScope: EditScope = isRecurring ? scopeChoice : "this";
  useEffect(() => {
    if (!draft) {
      detailSeq.current += 1;
      masterSeq.current += 1;
      occurrenceRef.current = null;
      setDetail(EMPTY_DETAIL);
      setSeries(EMPTY_SERIES);
      setScopeChoice("this");
      setAmbiguousLock(false);
      return;
    }
    if (draft.editScope && draft.editScope !== scopeChoice && (isRepeatingOccurrence(draft) || draft.occurrenceAnchor?.recurringEventId)) {
      setScopeChoice(draft.editScope);
    }
    if (isRepeatingOccurrence(draft) && draft.original) {
      const key = seriesKeyOf(draft);
      if (occurrenceRef.current?.key !== key) {
        occurrenceRef.current = { key, draft, initial: initial ?? entryToDraft(draft.original, "this") };
        setDetail({ key, status: "ready", error: "" });
      }
    }
    if (draft.editScope === "series" && draft.occurrenceAnchor?.recurringEventId) {
      const key = seriesKeyOf(draft.occurrenceAnchor);
      if (!occurrenceRef.current || occurrenceRef.current.key !== key) {
        const occDraft = entryToDraft(draft.occurrenceAnchor, "this");
        occurrenceRef.current = { key, draft: { ...occDraft, ...draft.occurrenceEdits }, initial: occDraft };
      }
      setDetail({ key, status: "ready", error: "" });
      setSeries(prev => prev.key === key && prev.status === "ready"
        ? prev
        : { key, status: "ready", error: "", baseline: draft.original, draft, initial: initial ?? draft, touched: true, skippedScheduleEdit: false });
    }
  }, [draft?.id, draft?.calendarId, draft?.source, draft?.editScope]);

  function resetRecurring() {
    clearRecovery();
    detailSeq.current += 1;
    masterSeq.current += 1;
    occurrenceRef.current = null;
    setDetail(EMPTY_DETAIL);
    setSeries(EMPTY_SERIES);
    setScopeChoice("this");
    setAmbiguousLock(false);
  }
  /** A change made on the calendar itself, a move or a new length: saved at once, without the dialog. When the save is
   *  refused the event stays where it was and the page says why. */
  function saveNow(next: Parameters<typeof begin>[0]) {
    setError(""); setRefused(null); setConfirmDelete(false); resetRecurring();
    const restriction = editRestriction(next);
    if (restriction) { setRefused({ subject: next.subject, message: restriction }); return; }
    setQuiet(true);
    begin(isRepeatingOccurrence(next) ? { ...next, editScope: "this" } : next, true);
  }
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
    setError(""); setConfirmDelete(false); resetRecurring();
    begin({ id: newId(), subject: "", start: slot?.start ?? selected + "T09:00", end: slot?.end ?? selected + "T10:00", allDay: slot?.allDay ?? false, fresh: true,
      // A new event goes to the work calendar unless the owner turns it off, as the server does by itself.
      ...(workCalendar.current && serverKnowsMirror() ? { workMirror: true } : {}) });
  }
  async function loadDetail(
    selectedEntry: Entry,
    options: { required: boolean; targetScope?: EditScope; retry?: boolean },
  ) {
    const key = seriesKeyOf(selectedEntry);
    const seq = ++detailSeq.current;
    if (!api) {
      setDetail({ key, status: "ready", error: "" });
      return;
    }
    if (!account) {
      if (options.required) setDetail({ key, status: "error", error: "Sign in to load the latest event details." });
      return;
    }
    if (!online()) {
      if (options.required) setDetail({ key, status: "error", error: "Connect to the internet to load the latest event details before editing." });
      return;
    }
    if (options.required) setDetail({ key, status: "loading", error: "" });
    try {
      const response = await api.workspace("calendarEvent", detailReadRequest(selectedEntry));
      if (detailSeq.current !== seq) return;
      const parsed = parseFreshDetail(response, selectedEntry, options.retry);
      if (options.required) {
        const scopeForDraft: EditScope = options.targetScope === "following" ? "following" : "this";
        const freshInitial: Draft = {
          ...parsed.draft,
          editScope: scopeForDraft,
          ...(scopeForDraft === "following" && series.key === key && series.baseline?.recurrence &&
            (parsed.baseline.source !== "icloud" || series.baseline.etag === parsed.baseline.etag)
            ? { seriesRecurrence: series.baseline.recurrence }
            : {}),
        };
        const state = snapshot();
        if (!state.draft || eventKey(state.draft) !== eventKey(selectedEntry)) return;
        const freshDraft = reapplyEdits(freshInitial, state.draft, state.initial);
        occurrenceRef.current = { key, draft: freshDraft, initial: freshInitial };
        if (state.draft.etag !== freshInitial.etag || editRestriction(freshInitial)) {
          masterSeq.current++;
          setSeries(EMPTY_SERIES);
        }
        setAmbiguousLock(false);
        setDetail({ key, status: "ready", error: "" });
        update({ draft: freshDraft, initial: freshInitial, error: "" });
      } else {
        const state = snapshot();
        if (!state.draft || eventKey(state.draft) !== eventKey(selectedEntry)) return;
        const untouched = !!state.initial && JSON.stringify(state.draft) === JSON.stringify(state.initial);
        const freshInitial: Draft = parsed.draft;
        const freshDraft: Draft = untouched
          ? freshInitial
          : {
              ...state.draft,
              etag: parsed.baseline.etag,
              original: parsed.baseline,
              calendarId: parsed.baseline.calendarId,
              readOnly: parsed.baseline.readOnly,
              source: parsed.baseline.source,
              transparency: parsed.baseline.transparency,
            };
        setDetail({ key, status: "ready", error: "" });
        update({ draft: freshDraft, initial: freshInitial });
      }
    } catch (e) {
      if (detailSeq.current !== seq) return;
      if (options.required) {
        setDetail({
          key,
          status: "error",
          error: e instanceof Error ? e.message : "Could not load the latest event details.",
        });
      }
    }
  }
  function open(e: Entry) {
    setError(""); setConfirmDelete(false); resetRecurring();
    const recurring = isRepeatingOccurrence(e);
    const next = entryToDraft(e, recurring ? "this" : undefined);
    if (recurring) occurrenceRef.current = { key: seriesKeyOf(e), draft: next, initial: next };
    begin(next);
    // Read-only events (such as a repeating iCloud event Jarvis can't edit) stay visibly read-only without needing a fresh write ETag.
    if (editRestriction(e)) return;
    if (recurring) {
      void loadDetail(e, { required: true, targetScope: "this" });
    } else if (api && account && online()) {
      void loadDetail(e, { required: false });
    }
  }
  async function loadMaster(
    occurrence: Entry,
    options: { applyToDialog: boolean; currentOccurrenceDraft?: Draft; currentOccurrenceInitial?: Draft | null },
  ) {
    const key = seriesKeyOf(occurrence);
    const seq = ++masterSeq.current;
    if (!api) {
      if (options.applyToDialog) setSeries({ key, status: "error", error: "Series editing requires a connected calendar server.", touched: false, skippedScheduleEdit: false });
      return;
    }
    if (!account) {
      if (options.applyToDialog) setSeries({ key, status: "error", error: "Sign in to load the full series.", touched: false, skippedScheduleEdit: false });
      return;
    }
    if (!online()) {
      if (options.applyToDialog) setSeries({ key, status: "error", error: "Connect to the internet to load the full series before editing.", touched: false, skippedScheduleEdit: false });
      return;
    }
    if (options.applyToDialog) setSeries({ key, status: "loading", error: "", touched: false, skippedScheduleEdit: false });
    try {
      const response = await api.workspace("calendarEvent", masterReadRequest(occurrence));
      if (masterSeq.current !== seq) return;
      const parsed = parseFreshMaster(response, occurrence.recurringEventId!, occurrence.calendarId);
      const restriction = editRestriction(parsed.baseline);
      if (restriction) throw new Error(restriction);
      const masterInitial: Draft = { ...parsed.draft, occurrenceAnchor: occurrence };
      if (options.applyToDialog) {
        const merged = applyUnsavedNonDateEditsToSeries(masterInitial, options.currentOccurrenceDraft, options.currentOccurrenceInitial);
        const state = snapshot();
        const reloading = state.draft?.editScope === "series";
        const seriesDraft = withOccurrenceEdits(
          reloading ? reapplyEdits(masterInitial, state.draft, state.initial) : merged.draft as Draft,
          options.currentOccurrenceDraft, options.currentOccurrenceInitial,
        );
        setSeries({ key, status: "ready", error: "", baseline: parsed.baseline, draft: seriesDraft, initial: masterInitial, touched: reloading, skippedScheduleEdit: merged.skippedScheduleEdit });
        update({ draft: seriesDraft, initial: masterInitial, error: "" });
      } else {
        setSeries({ key, status: "ready", error: "", baseline: parsed.baseline, draft: masterInitial, initial: masterInitial, touched: false, skippedScheduleEdit: false });
        const current = snapshot().draft;
        if (current && eventKey(current) === eventKey(occurrence) && current.editScope === "following" && !current.recurrenceEdited && parsed.baseline.recurrence &&
            (current.source !== "icloud" || current.etag === parsed.baseline.etag)) {
          const enriched: Draft = { ...current, seriesRecurrence: parsed.baseline.recurrence };
          if (occurrenceRef.current?.key === key) {
            occurrenceRef.current = {
              ...occurrenceRef.current,
              draft: enriched,
              initial: occurrenceRef.current.initial ? { ...occurrenceRef.current.initial, seriesRecurrence: parsed.baseline.recurrence } : null,
            };
          }
          const currentInitial = snapshot().initial;
          update({
            draft: enriched,
            initial: currentInitial && eventKey(currentInitial) === eventKey(occurrence) ? { ...currentInitial, seriesRecurrence: parsed.baseline.recurrence } : currentInitial,
          });
        }
      }
    } catch (e) {
      if (masterSeq.current !== seq) return;
      if (options.applyToDialog) {
        setSeries({ key, status: "error", error: e instanceof Error ? e.message : "Could not load the repeating series.", touched: false, skippedScheduleEdit: false });
      }
    }
  }
  function chooseScope(nextScope: EditScope) {
    const current = snapshot().draft;
    if (!current || busy || ambiguousLock || !isRecurring || nextScope === activeScope) return;
    setConfirmDelete(false); setError("");
    const occAnchor = occurrenceRef.current?.draft.original ?? current.occurrenceAnchor ?? current.original;
    const key = occAnchor ? seriesKeyOf(occAnchor) : "";
    if (activeScope === "series") {
      setSeries(prev => prev.status === "ready" ? { ...prev, draft: current } : prev);
      if (current.editScope === "series" && occurrenceRef.current) {
        const ref = occurrenceRef.current;
        const merged = applyUnsavedNonDateEditsToSeries(ref.draft, current, snapshot().initial);
        occurrenceRef.current = { ...ref, draft: merged.draft as Draft };
      }
    } else if (occurrenceRef.current) {
      occurrenceRef.current = { ...occurrenceRef.current, draft: current };
    }
    clearRecovery();
    setScopeChoice(nextScope);
    if (nextScope === "this") {
      if (series.status === "loading") masterSeq.current += 1;
      const base = occurrenceRef.current?.draft ?? (occAnchor ? entryToDraft(occAnchor, "this") : current);
      // The payload builder omits repeat changes for one date. Keep the pending
      // rule locally in case the owner switches back before saving.
      const nextDraft: Draft = { ...base, editScope: "this" };
      if (occurrenceRef.current) occurrenceRef.current = { ...occurrenceRef.current, draft: nextDraft };
      update({ draft: nextDraft, initial: occurrenceRef.current?.initial ?? null, error: "" });
      return;
    }
    if (nextScope === "following") {
      if (series.status === "loading") masterSeq.current += 1;
      const base = occurrenceRef.current?.draft ?? (occAnchor ? entryToDraft(occAnchor, "following") : current);
      const nextDraft: Draft = {
        ...base,
        editScope: "following",
        ...(series.key === key && series.baseline?.recurrence && (base.source !== "icloud" || base.etag === series.baseline.etag)
          ? { seriesRecurrence: series.baseline.recurrence } : {}),
      };
      if (occurrenceRef.current) occurrenceRef.current = { ...occurrenceRef.current, draft: nextDraft };
      update({ draft: nextDraft, initial: occurrenceRef.current?.initial ?? null, error: "" });
      if (occAnchor && (series.status === "idle" || series.key !== key) && api && account && online()) {
        void loadMaster(occAnchor, { applyToDialog: false });
      }
      return;
    }
    // Switching to "series": reuse an already-edited series draft from this dialog session, otherwise perform a fresh master read.
    if (series.status === "ready" && series.key === key && series.touched && series.draft) {
      const ref = occurrenceRef.current;
      const merged = applyUnsavedNonDateEditsToSeries(series.draft, ref?.draft, ref?.initial);
      update({ draft: withOccurrenceEdits(merged.draft as Draft, ref?.draft, ref?.initial), initial: series.initial ?? null, error: "" });
      return;
    }
    if (!occAnchor) {
      setSeries({ key, status: "error", error: "Could not locate this event's repeating series.", touched: false, skippedScheduleEdit: false });
      return;
    }
    void loadMaster(occAnchor, {
      applyToDialog: true,
      currentOccurrenceDraft: occurrenceRef.current?.draft,
      currentOccurrenceInitial: occurrenceRef.current?.initial,
    });
  }
  async function keepOriginal() {
    const current = snapshot();
    if (!api || !recovery || recovery.account !== account || recovery.draft !== current.draft ||
        current.busy || activeScope !== "following" || editRestriction(current.draft)) return;
    const target = recovery.draft.original;
    if (!target) return;
    setRecovery(null);
    setBusy(true);
    setError("");
    try {
      const result = await api.workspace<{ resolution?: string }>("keepOriginalEvent", { offer: recovery.offer });
      if (result?.resolution !== "original_kept") throw Error();
      if (snapshot().draft !== current.draft) return;
      setOriginalKept(true);
      await loadDetail(target, { required: true, retry: true, targetScope: "following" });
    } catch {
      setError("Could not confirm the original series. Check Apple Calendar before trying again.");
    } finally { setBusy(false); }
  }
  function retryDetail() {
    setRecovery(null);
    const current = snapshot().draft;
    if (!current || busy) return;
    const occAnchor = occurrenceRef.current?.draft.original ?? current.occurrenceAnchor ?? current.original;
    if (!occAnchor) return;
    setError(""); setConfirmDelete(false);
    void loadDetail(occAnchor, { required: true, retry: true, targetScope: current.editScope === "following" ? "following" : "this" });
  }
  function retrySeries() {
    const current = snapshot().draft;
    if (!current || busy) return;
    const occAnchor = occurrenceRef.current?.draft.original ?? current.occurrenceAnchor ?? current.original;
    if (!occAnchor) return;
    setError(""); setConfirmDelete(false); setAmbiguousLock(false);
    void loadMaster(occAnchor, {
      applyToDialog: true,
      currentOccurrenceDraft: occurrenceRef.current?.draft,
      currentOccurrenceInitial: occurrenceRef.current?.initial,
    });
  }
  function changeDraft(next: Draft) {
    clearRecovery();
    if (isRecurring) {
      if (activeScope === "series") {
        setSeries(prev => prev.status === "ready" ? { ...prev, draft: next, touched: true } : prev);
      } else if (occurrenceRef.current) {
        occurrenceRef.current = { ...occurrenceRef.current, draft: next };
      }
    }
    setDraft(next);
  }
  async function commit(remove = false) {
    if (!draft || snapshot().busy || snapshot().draft !== draft) return;
    if (!quiet && isRecurring && detail.status !== "ready") return;
    if (ambiguousLock) return;
    if (!remove && isRecurring && activeScope === "series" && series.status !== "ready") return;
    clearRecovery();
    setBusy(true); setError("");
    try {
      if (remove) {
        // Deletion is always scoped to the single clicked occurrence — never broadened to following or the series master.
        const deleteTarget = isRecurring ? (occurrenceRef.current?.draft ?? draft.occurrenceAnchor ?? draft) : draft;
        const req = buildDeleteRequest(deleteTarget);
        if (api) {
          if (!account) throw new Error("Sign in to save changes.");
          await api.workspace(req.op, req.input);
        } else {
          replacePreviewCalendar(previewCalendar().filter(e => e.id !== deleteTarget.id));
        }
        setConfirmDelete(false); resetRecurring(); accepted(); recordCalendarChange(deleteTarget);
        notify("Event deleted");
        return;
      }
      const req = buildSaveRequest(draft);
      if (api) {
        if (!account) throw new Error("Sign in to save changes.");
        if (!online()) {
          if (!allowsDeferredRetry(draft)) throw new Error("Connect to the internet to save changes to a repeating event.");
          await enqueue(draft);
          resetRecurring();
          return;
        }
        const result = await api.workspace<{ calendarRecovery?: string } | null>(req.op, req.input);
        if (result?.calendarRecovery) {
          if (snapshot().draft === draft && activeScope === "following" && draft.editScope === "following") {
            setRecovery({ draft, account, offer: result.calendarRecovery });
          }
          return;
        }
      } else {
        const { recurrence: _rule, scope: _scope, ...fields } = req.input as Entry & { scope?: string };
        const place = (draft.location ?? "").trim();
        const next = [...previewCalendar().filter(e => e.id !== draft.id), { ...fields, id: draft.id, etag: '"preview"', ...(place ? { location: place } : {}) }];
        replacePreviewCalendar(next);
      }
      setConfirmDelete(false); resetRecurring(); accepted(); recordCalendarChange(draft);
      notify(draft.fresh ? "Event created" : activeScope === "following" ? "This and following events saved" : activeScope === "series" ? "Entire series saved" : "Event saved");
    } catch (e) {
      // Errors from the isolated preload context can have a different Error prototype.
      const message = e && typeof e === "object" && "message" in e && typeof e.message === "string" && e.message
        ? e.message : "Could not confirm the event.";
      if (!remove && account && message.includes("server could not confirm the change")) {
        if (!allowsDeferredRetry(draft)) {
          // Recurring writes (especially scope: "following" splits) must never be auto-retried after an ambiguous network drop.
          setAmbiguousLock(true);
          setError(unconfirmedRecurringMessage(activeScope));
        } else {
          try { await enqueue(draft); resetRecurring(); } catch { setError("Could not save this event on this PC."); }
        }
      } else setError(message);
    } finally { setBusy(false); }
  }
  /** A copy under a new identity: it no longer belongs to the event, or the series, it was made from. */
  const copy = () => draft && {
    ...draft,
    id: newId(),
    fresh: true,
    etag: undefined,
    original: undefined,
    recurringEventId: undefined,
    editScope: undefined,
    recurrenceEdited: undefined,
    seriesRecurrence: undefined,
    occurrenceAnchor: undefined,
    occurrenceEdits: undefined,
    readOnly: undefined,
    recurrence: undefined,
    editScopes: undefined,
    canDelete: undefined,
  };
  const seriesStartLabel = series.status === "ready" && series.baseline ? when(series.baseline) : "";

  const queue = pending.length > 0 && <section className="jv-panel jv-panel--plain calendar-pending" aria-label="Local calendar changes">
    <header className="jv-panel__head"><h3>Waiting to sync</h3><span className="jv-count">{pending.length}</span></header>
    <div className="jv-panel__body jv-panel__body--flush">
      {pending.map(({ draft: event, review }) => <button type="button" className="jv-dayrow" key={eventKey(event)} disabled={eventKey(event) === syncingId || !!draft}
        onClick={() => { resetRecurring(); begin(event, true); setError(review ?? ""); }}>
        <time><CalendarBlank size={15} aria-hidden="true" /></time>
        <span><b>{event.subject}</b><small>{eventKey(event) === syncingId ? "Syncing" : review ? "Review changes" : "Waiting to sync"}</small></span>
      </button>)}
    </div>
  </section>;
  const editor = draft && !quiet && <EventDialog draft={draft} initial={initial} change={changeDraft} busy={busy} error={error} confirming={confirmDelete}
    review={pending.some(item => eventKey(item.draft) === eventKey(draft) && !!item.review)}
    isRecurring={isRecurring} scope={activeScope} chooseScope={chooseScope}
    detailStatus={detail.status} detailError={detail.error} retryDetail={retryDetail}
    seriesStatus={series.status} seriesError={series.error} seriesStartLabel={seriesStartLabel}
    seriesSkippedSchedule={series.skippedScheduleEdit} retrySeries={retrySeries}
    saveBlocked={ambiguousLock}
    originalKept={originalKept}
    keepOriginal={recovery?.draft === draft && recovery.account === account && activeScope === "following" && !editRestriction(draft)
      ? () => void keepOriginal() : undefined}
    save={() => void commit()} discard={() => { setError(""); setConfirmDelete(false); resetRecurring(); setDraft(null); }}
    remove={() => { if (confirmDelete) void commit(true); else setConfirmDelete(true); }}
    duplicate={() => { const next = copy(); if (next) { setConfirmDelete(false); resetRecurring(); begin(next, true); } }}
    keepAsNew={() => { const next = copy(); if (next) { resetRecurring(); update({ draft: next, initial: null, pending: pending.filter(item => eventKey(item.draft) !== eventKey(draft)), error: "" }); } }} />;
  return { draft, begin, saveNow, setConfirmDelete, busy, create, open, editor, queue, notice, revision };
}

/** Calendar: the personal calendar as day, week, month and agenda, with the day's tasks from Jarvis beside the events.
 *  Events are created, edited, moved and deleted here; tasks open in their own editor and are never written to the calendar. */
export function DesktopCalendar({ account, library, openTask, createTask, incoming, consumed }: { incoming?:Entry; consumed?:()=>void; account: string | null; library: Library; openTask: (id: string) => void; createTask: (date: string) => void }) {
  const api = window.jarvisWindow;
  const [period, setPeriod] = usePageState<Period>("period", "Week"), [selected, setSelected] = usePageState("day", dayKey(new Date()));
  const [filter, setFilter] = usePageState("filter", ""), [picked, setPicked] = usePageState("event", ""), [revision, setRevision] = useState(0);
  const [now, setNow] = useState(() => new Date()), [dropDate, setDropDate] = useState("");
  const [month, setMonth] = useState(() => selected.slice(0, 7));
  const editor = useEventEditor(account, selected);
  const { draft, busy } = editor;
  const scroller = useRef<HTMLDivElement>(null);
  const mainPanel = useRef<HTMLElement>(null);
  const agendaPanel = useRef<HTMLElement>(null);
  const availabilityPanel = useRef<HTMLDivElement>(null);
  const availabilityVersion = useRef(0);
  const [availability, setAvailability] = useState<VerifiedCalendarAvailability | null>(null);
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
  const sources = useCalendarSources(account);
  function refresh() { sources.refresh(); setRevision(n => n + 1); }
  function calendarName(event: Entry) {
    const source = sources.choices.get(event.calendarId ?? "primary");
    return source && sources.ids !== "primary" ? sourceLabel(source) : "";
  }
  const version = revision + editor.revision;
  const main = useEvents(account, days[0], addDays(days[days.length - 1], 1), version, sources);
  const monthDays = useMemo(() => { const first = weekStart(month + "-01"); return daysBetween(first, addDays(first, 41)); }, [month]);
  const marks = useEvents(account, monthDays[0], addDays(monthDays[41], 1), version, sources);
  const warning = sources.warning || main.warning || (sources.ids === "" ? "Choose a calendar to show events." : "");
  const terms = filter.trim().toLocaleLowerCase();
  const match = (text: string) => text.toLocaleLowerCase().includes(terms);
  const visible = useMemo(() => main.events.filter(e => e.subject.toLocaleLowerCase().includes(terms)).sort(byStart), [main.events, terms]);
  const on = (day: string) => visible.filter(e => onDay(e, day));
  const tasksOn = (day: string) => library.tasks.items.filter(t => t.due === day && match(t.title));
  const pickedEvent = visible.find(e => eventKey(e) === picked);
  usePageTopic([period, selected, pickedEvent?.subject].filter(Boolean).join(" · "));
  const locked = !!api && !account;
  const activeAvailability = availability && !locked && period === "Day" && selected === availability.day && filter === "" &&
    !warning && !main.error && !main.truncated && version === availabilityVersion.current && now.getTime() < availability.endMs
    ? availability : null;
  useEffect(() => { setAvailability(null); }, [account, sources.ids]);
  useEffect(() => { if (availability && !activeAvailability) setAvailability(null); }, [availability, activeAvailability]);
  // Bring the first verified free period into view on the Day grid when server availability arrives.
  useLayoutEffect(() => {
    if (!activeAvailability?.slots.length) return;
    const grid = scroller.current?.querySelector<HTMLElement>(".jv-cal");
    if (!grid || !scroller.current) return;
    const firstSlot = placeAvailabilitySlot(activeAvailability.slots[0], activeAvailability);
    scroller.current.scrollTop = Math.max(0, grid.offsetHeight / 24 * Math.max(0, firstSlot.from - 0.75));
  }, [activeAvailability?.key]);
  useGuidedView("calendar", request => resolveCalendarGuide(request, {
    locked,
    hasDraft: !!draft,
    period,
    selected,
    filter,
    picked,
    today: dayKey(new Date()),
    now: Date.now(),
    loading: main.loading,
    error: !!main.error || !!warning,
    truncated: main.truncated,
    availabilityKey: activeAvailability?.key ?? null,
    mainElement: mainPanel.current,
    agendaElement: agendaPanel.current,
    availabilityElement: availabilityPanel.current,
  }, {
    setPeriod,
    setSelected,
    clearFilter: () => setFilter(""),
    clearPicked: () => setPicked(""),
    setAvailability: next => { availabilityVersion.current = version; setAvailability(next); },
    clearAvailability: () => setAvailability(null),
  }));

  function move(direction: number) {
    const d = at(selected);
    setAvailability(null);
    setPicked("");
    if (period === "Month") setSelected(dayKey(new Date(d.getFullYear(), d.getMonth() + direction, 1)));
    else setSelected(addDays(selected, direction * (period === "Day" ? 1 : period === "Week" ? 7 : 28)));
  }
  function pick(event: Entry, day?: string) { setPicked(eventKey(event)); if (day) setSelected(day); }
  const openedLink=useRef<Entry|null>(null);
  useEffect(()=>{
    if(!incoming||openedLink.current===incoming)return;
    openedLink.current=incoming;
    consumed?.();
    if(draft||busy){notify("Finish the current event before opening another.");return;}
    setSelected(incoming.allDay?incoming.start.slice(0,10):dayKey(new Date(incoming.start)));
    setFilter("");
    edit(incoming);
  },[incoming]);
  function edit(event: Entry) { setPicked(eventKey(event)); editor.open(event); }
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
        if (e.button !== 0 || locked || busy || draft || isReadOnlyEvent(item)) return;
        e.stopPropagation(); e.preventDefault();
        const column = e.currentTarget.closest<HTMLElement>(".jv-cal__day")!;
        let now = { id: eventKey(item), day, a, b };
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
          setPicked(eventKey(item)); setSelected(day); editor.setConfirmDelete(false);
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
      draggable: !draft && !busy && !locked && !isReadOnlyEvent(item),
      onDragStart: (e: DragEvent<HTMLElement>) => {
        dragged.current = { item, from, grab: e.clientY - e.currentTarget.getBoundingClientRect().top };
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("application/x-jarvis-calendar", "event");
        // After the browser has taken its picture of the event, the event itself fades so the slot under it shows.
        window.setTimeout(() => { if (dragged.current) setDragging(eventKey(item)); }, 0);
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
        if (e.button !== 0 || locked || busy || draft || isReadOnlyEvent(item)) return;
        const grid = e.currentTarget.closest<HTMLElement>(".jv-cal")!, scroll = scroller.current;
        const column = e.currentTarget.closest<HTMLElement>(".jv-cal__day")!, box = column.getBoundingClientRect();
        const len = Math.max(1, Math.round(length * 4)), grab = e.clientY - (box.top + start / 24 * box.height), x = e.clientX, y = e.clientY;
        let now: typeof moving = null;
        const place = (at: { clientX: number; clientY: number }) => {
          const hit = document.elementsFromPoint(at.clientX, at.clientY).find(el => el instanceof HTMLElement && el.dataset.day) as HTMLElement | undefined;
          if (!hit || !grid.parentElement?.contains(hit)) return now;
          const day = hit.dataset.day!, timed = hit.classList.contains("jv-cal__day"), col = hit.getBoundingClientRect();
          const a = timed ? Math.max(0, Math.min(96 - len, Math.round((at.clientY - grab - col.top) / col.height * 96))) : now?.a ?? Math.round(start * 4);
          return { id: eventKey(item), from, day, a, len, timed };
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
          setPicked(eventKey(item)); editor.setConfirmDelete(false);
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
    setPicked(eventKey(item)); editor.setConfirmDelete(false);
    editor.saveNow({ ...item, ...next, original: item, fresh: false });
  }

  const first = days[0], last = days[days.length - 1];
  const label = period === "Day" ? fmt(selected, { weekday: "long", day: "numeric", month: "long", year: "numeric" })
    : period === "Month" ? fmt(selected, { month: "long", year: "numeric" })
    : period === "Agenda" ? (selected === today ? "From today · " : "From ") + fmt(selected, { day: "numeric", month: "long", year: "numeric" })
    : fmt(first, first.slice(0, 7) === last.slice(0, 7) ? { day: "numeric" } : { day: "numeric", month: "short" }) + " – " + fmt(last, { day: "numeric", month: "long", year: "numeric" }) + " · week " + isoWeek(first);

  function eventClass(event: Entry, extra = "") {
    return "jv-ev" + extra + (!event.allDay && new Date(event.end) <= now ? " is-past" : "") + (eventKey(event) === picked ? " is-sel" : "");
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
            return <button type="button" key={eventKey(e)} className={"jv-adbar" + (eventKey(e) === picked ? " is-sel" : "") + (dragging === eventKey(e) ? " is-dragging" : "")} style={{ gridColumn: (from + 1) + " / " + (to + 2) }} title={[e.subject, when(e), calendarName(e)].filter(Boolean).join(" · ")}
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
          const place = lanes([...timed.map(({ e, slot }) => ({ id: eventKey(e), from: slot.from, to: slot.from + Math.max(slot.length, .4) })), ...due.map(({ t, from }) => ({ id: "task:" + t.id, from, to: from + .5 }))]);
          const carried = moving?.timed && moving.day === day ? visible.find(e => eventKey(e) === moving.id) : undefined;
          return <div key={day} className={"jv-cal__day calendar-day" + (day === today ? " is-today" : "") + (moving ? " is-moving" : "")} role="group" aria-label={full(day)} data-day={day}
            {...dropProps(day)} {...spanProps(day)} onDoubleClick={e => createAt(day, e)}>
            {single && activeAvailability?.day === day && activeAvailability.slots.map(slot => {
              const placed = placeAvailabilitySlot(slot, activeAvailability);
              const range = formatAvailabilityRange(slot, activeAvailability);
              const duration = formatAvailabilityDuration(slot.durationMinutes);
              return <div key={"free:" + slot.start + "/" + slot.end} className={"jv-ev is-free" + (placed.length <= .6 ? " is-short" : "")}
                aria-hidden="true" data-free-slot={slot.start + "/" + slot.end}
                style={vars({ "--s": placed.from, "--d": placed.length, "--c": 0, "--n": 1 })}>
                <span>Free {range}</span><small>{duration}</small>
              </div>;
            })}
            {marked?.day === day && marked.a !== marked.b && <div className="jv-cal__new" aria-hidden="true" style={vars({ "--s": Math.min(marked.a, marked.b) / 4, "--d": Math.abs(marked.b - marked.a) / 4 })}>
              {hhmm(Math.min(marked.a, marked.b))} – {hhmm(Math.max(marked.a, marked.b))}</div>}
            {timed.map(({ e, slot }) => { const lane = place.get(eventKey(e));
              // Only an event that starts and ends on this day shows both of its real edges here.
              const whole = dayKey(new Date(e.start)) === day && (dayKey(new Date(e.end)) === day || slot.from + slot.length >= 24) && !locked;
              const size = sizing?.id === eventKey(e) && sizing.day === day ? sizing : null;
              // The event being moved leaves its outline here, with the time it had.
              if (moving?.id === eventKey(e)) return <div key={eventKey(e)} className="jv-ev is-origin" aria-hidden="true" style={vars({ "--s": slot.from, "--d": slot.length, "--c": lane?.lane ?? 0, "--n": lane?.lanes ?? 1 })}>
                <small>{clock(e.start)} – {clock(e.end)}</small></div>;
              return <button type="button" key={eventKey(e)} className={eventClass(e, (slot.length <= .75 ? " is-short" : "") + (size ? " is-sizing" : ""))} title={[e.subject, when(e), calendarName(e)].filter(Boolean).join(" · ")}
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
              return <button type="button" key={eventKey(e)} title={[e.subject, when(e), calendarName(e)].filter(Boolean).join(" · ")}
                className={"jv-mev" + (e.allDay ? " is-bar" + (starts ? " is-s" : "") + (ends ? " is-e" : "") : "") + (eventKey(e) === picked ? " is-sel" : "") + (!e.allDay && new Date(e.end) <= now ? " is-past" : "")}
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
    if (!groups.length && (warning || main.truncated)) return null;
    if (!groups.length) return <Empty icon={<CalendarBlank size={24} aria-hidden="true" />} title={terms ? "No matches" : "Nothing scheduled"}>
      {terms ? "No event or task in these six weeks matches the search." : "The six weeks from " + fmt(selected, { day: "numeric", month: "long" }) + " are clear."}</Empty>;
    return <div className="jv-scroll jv-agenda">
      <div className="jv-agl jv-agl--head"><span>Time</span><span>Event</span><span>Where</span><span>Length</span></div>
      {groups.map(({ day, list, due }) => { const booked = list.reduce((sum, e) => sum + bookedMinutes(e, day), 0);
        return <Fragment key={day}>
          <div className="jv-aghead">{day === today ? "Today · " : day === addDays(today, 1) ? "Tomorrow · " : ""}{fmt(day, { weekday: "long", day: "numeric", month: "long" })}
            <span className="jv-count">{list.length + due.length}</span><span className="jv-grow" />{booked > 0 && <span>{length(booked)} booked</span>}</div>
          {list.map(e => <button type="button" key={eventKey(e)} className={"jv-agl" + (eventKey(e) === picked ? " is-sel" : "") + (!e.allDay && new Date(e.end) <= now ? " is-past" : "")}
            title="Double-click to edit" onClick={() => pick(e)} onDoubleClick={() => edit(e)}>
            <time>{e.allDay ? "All day" : clock(e.start) + " – " + clock(e.end)}</time><b><i className="jv-key" />{e.subject}</b><small>{[calendarName(e), e.location].filter(Boolean).join(" · ")}</small><small>{e.allDay ? "" : length(minutesOf(e))}</small>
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
      {(marks.error || marks.warning || marks.truncated) && <footer className="jv-panel__foot">Busy days may be incomplete.</footer>}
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
        {calendarName(event) && <p>{calendarName(event)}</p>}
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
    return <section ref={agendaPanel} className="jv-panel calendar-agenda" aria-label="Selected day">
      <header className="jv-panel__head"><h3>{fmt(selected, { weekday: "short", day: "numeric", month: "long" })}</h3>
        <span className="jv-sub">{scheduled.length} {scheduled.length === 1 ? "event" : "events"}{open ? " · " + open + (open === 1 ? " task" : " tasks") : ""}</span><span className="jv-grow" />
        <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="New event on this day" disabled={locked} onClick={() => editor.create()}><Plus size={15} aria-hidden="true" /></button>
      </header>
      <div className="jv-panel__body jv-panel__body--flush jv-scroll">
        {!scheduled.length && !due.length && !main.loading && !main.error && !warning && !main.truncated && <Empty icon={<CalendarBlank size={24} aria-hidden="true" />} title="Nothing scheduled" />}
        {scheduled.map(e => <button type="button" key={eventKey(e)} className={"jv-dayrow" + (eventKey(e) === picked ? " is-sel" : "")} title="Double-click to edit" {...dragProps(e, selected)} onClick={() => pick(e)} onDoubleClick={() => edit(e)}>
          <time>{e.allDay ? "All day" : clock(e.start)}</time><span><b>{e.subject}</b><small>{[calendarName(e), e.allDay ? "" : length(minutesOf(e)), e.location].filter(Boolean).join(" · ")}</small></span>
        </button>)}
        {due.length > 0 && <div className="jv-aghead">Tasks due<span className="jv-count">{due.length}</span></div>}
        {due.map(t => <button type="button" key={t.id} className="jv-dayrow" data-done={t.done || undefined} onClick={() => openTask(t.id)}>
          <time><CheckCircle size={15} weight={t.done ? "fill" : "regular"} aria-hidden="true" /></time><span><b>{t.title}</b><small>{t.done ? "Completed" : t.time ? "Due " + t.time : "Due"}</small></span>
        </button>)}
      </div>
      {booked > 0 && <footer className="jv-panel__foot">{length(booked)} booked</footer>}
    </section>;
  }
  function availabilityBand(item: VerifiedCalendarAvailability) {
    const count = item.slots.length;
    const minimum = formatAvailabilityDuration(item.minimumMinutes);
    return <div ref={availabilityPanel} className="jv-calfree" role="region" aria-label="Verified free periods"
      data-availability-day={item.day} data-availability-state={count ? "slots" : "empty"}>
      <div className="jv-calfree__head">
        <h3>{count ? "Free periods" : "No free periods"}</h3>
        {count > 0 && <span className="jv-count">{count}</span>}
        <span className="jv-calfree__meta">Personal calendar · Minimum {minimum} · {item.timeZone}</span>
        <span className="jv-grow" />
        <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Clear free periods" onClick={() => setAvailability(null)}><X size={14} aria-hidden="true" /></button>
      </div>
      {count > 0 ? <div className="jv-calfree__list" role="list" aria-label="Verified free intervals">
        {item.slots.map(slot => {
          const range = formatAvailabilityRange(slot, item);
          const duration = formatAvailabilityDuration(slot.durationMinutes);
          return <button type="button" key={slot.start + "/" + slot.end} role="listitem" className="jv-calfree__slot"
            title={locked ? range + " · " + duration : "Click to jump to time · Double-click to create event"}
            onClick={() => {
              const placed = placeAvailabilitySlot(slot, item);
              const grid = scroller.current?.querySelector<HTMLElement>(".jv-cal");
              if (grid && scroller.current) scroller.current.scrollTop = Math.max(0, grid.offsetHeight / 24 * Math.max(0, placed.from - 0.75));
            }}
            onDoubleClick={() => {
              if (!locked && !draft) editor.create({ start: fieldTime(new Date(slot.startMs)), end: fieldTime(new Date(slot.endMs)) });
            }}>
            <time>{range}</time>
            <small>{duration}</small>
          </button>;
        })}
      </div> : <p className="jv-calfree__empty">
        No verified free period of at least {minimum} on {fmt(item.day, { weekday: "long", day: "numeric", month: "long" })} in your personal calendar.
      </p>}
    </div>;
  }

  return <div className="jv jv-page jv-calendar-page" style={vars({ "--hour": hour + "px" })}>
    <header className="jv-pagehead" inert={!!draft}>
      <h1>Calendar</h1>
      <div className="jv-row jv-calnav">
        <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Previous period" onClick={() => move(-1)}><CaretLeft size={15} aria-hidden="true" /></button>
        <strong>{label}</strong>
        <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Next period" onClick={() => move(1)}><CaretRight size={15} aria-hidden="true" /></button>
        <button type="button" className="jv-btn" onClick={() => { setAvailability(null); setSelected(dayKey(new Date())); }}>Today</button>
      </div>
      <span className="jv-grow" />
      {(period === "Day" || period === "Week") && <div className="jv-seg" role="group" aria-label="Zoom">
        <button type="button" aria-label="Zoom out: show more hours" title="Show more hours" disabled={hour === zooms[0]} onClick={() => zoom(-1)}><MagnifyingGlassMinus size={14} aria-hidden="true" /></button>
        <button type="button" aria-label="Zoom in: show fewer hours" title="Show fewer hours" disabled={hour === zooms.at(-1)} onClick={() => zoom(1)}><MagnifyingGlassPlus size={14} aria-hidden="true" /></button>
      </div>}
      <div className="jv-seg" role="group" aria-label="Calendar view" data-control="choice">{periods.map(p => <button type="button" key={p} aria-pressed={p === period} onClick={() => setPeriod(p)}>{p}</button>)}</div>
      <label className="jv-field jv-calsearch"><MagnifyingGlass size={15} aria-hidden="true" />
        <input type="search" aria-label="Filter this calendar period" placeholder="Search this period" value={filter} onChange={e => setFilter(e.target.value)} /></label>
      <button type="button" className="jv-btn" aria-label="New task on selected date" disabled={locked} onClick={() => createTask(selected)}><Plus size={15} aria-hidden="true" />Task</button>
      <button type="button" className="jv-btn jv-btn--primary" aria-label="New event" disabled={!!draft || locked} onClick={() => editor.create()}><Plus size={15} weight="bold" aria-hidden="true" />Event</button>
    </header>
    {editor.notice}
    <div className="jv-calcols" inert={!!draft}>
      <section ref={mainPanel} className={"jv-panel jv-calmain" + (main.loading ? " jv-refresh jv-refresh--top" : "")} aria-label={period + " view"} aria-busy={main.loading}>
        {!main.error && activeAvailability && availabilityBand(activeAvailability)}
        {main.error ? <Failed what="the calendar" error={main.error} retry={refresh} />
          : period === "Month" ? monthGrid() : period === "Agenda" ? agenda() : timeGrid()}
        {!main.error && warning && <footer role="status" className="jv-panel__foot">{warning}</footer>}
        {main.truncated && <footer className="jv-panel__foot">Some events are outside the server’s result limit. Choose a shorter period.</footer>}
      </section>
      <aside className="jv-calside">
        {miniMonth()}
        <CalendarSources sources={sources} retry={refresh} onChange={() => setPicked("")} />
        {editor.queue}{pickedEvent && eventPanel(pickedEvent)}{dayPanel()}
      </aside>
    </div>
    {editor.editor}
  </div>;
}
