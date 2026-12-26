// Pure planning, provider-limit, master-read validation and payload helpers for recurring calendar event edits.
// Kept free of React/DOM imports so Node fixture tests can verify every contract deterministically.
import { eventFields, fieldTime } from "../../shared/event-time.mjs";
import { repeats } from "./calendar-layout.mjs";

/** @typedef {"this" | "following" | "series"} EditScope */

/** @type {readonly { id: EditScope; label: string; saveLabel: string }[]} */
export const EDIT_SCOPES = [
  { id: "this", label: "This event", saveLabel: "Save this event" },
  { id: "following", label: "This and following", saveLabel: "Save this and following" },
  { id: "series", label: "Entire series", saveLabel: "Save entire series" },
];

/** Sentinel select value meaning: keep the series's existing repeat rules and exceptions untouched. */
export const KEEP_CURRENT_REPEAT = "__keep_current__";

const ETAG_PATTERN = /^"[^"\r\n]{1,180}"$/;
const PRESET_RULES = new Set(repeats.map(([rule]) => rule).filter(Boolean));
const FREQ_LABELS = {
  DAILY: "Daily",
  WEEKLY: "Weekly",
  MONTHLY: "Monthly",
  YEARLY: "Yearly",
};

/** @param {string | undefined} calendarId */
export function isICloudCalendar(calendarId) {
  return typeof calendarId === "string" && calendarId.startsWith("icloud:");
}

/** @param {{ id?: string; calendarId?: string; source?: string } | null | undefined} event */
export function isICloudEvent(event) {
  if (!event) return false;
  return event.source === "icloud" || isICloudCalendar(event.calendarId) || (typeof event.id === "string" && event.id.startsWith("icloud_"));
}

/** @param {{ fresh?: boolean; recurringEventId?: string } | null | undefined} event */
export function isRepeatingOccurrence(event) {
  return Boolean(event && !event.fresh && typeof event.recurringEventId === "string" && event.recurringEventId.length > 0);
}

/** @param {{ fresh?: boolean; readOnly?: boolean; id?: string; calendarId?: string; source?: string; recurringEventId?: string; recurrence?: string[]; editScopes?: EditScope[] } | null | undefined} event */
export function editRestriction(event) {
  if (!event || event.fresh) return null;
  if (event.readOnly) return "This calendar is read-only. Change the event where it was made.";
  if (isICloudEvent(event) && !event.editScopes?.length
    && (isRepeatingOccurrence(event) || (Array.isArray(event.recurrence) && event.recurrence.length > 0))) {
    return "This repeating iCloud event is read-only in Jarvis. Change it in Apple Calendar.";
  }
  return null;
}

/** @param {string | undefined} calendarId */
export function isPrimaryCalendarId(calendarId) {
  return !calendarId || calendarId === "primary";
}

/** Include `calendarId` whenever available so `calendarEvent`, `saveEvent`, and `deleteEvent` stay bound to the event's calendar.
 * @param {string | undefined} calendarId */
export function calendarIdField(calendarId) {
  return typeof calendarId === "string" && calendarId.trim() !== "" ? { calendarId: calendarId.trim() } : {};
}

/** Whether a calendar entry can be dragged, resized, edited or deleted directly. */
export function isReadOnlyEvent(event) {
  return editRestriction(event) !== null;
}

/** @param {string | undefined} etag */
export function hasValidEtag(etag) {
  return typeof etag === "string" && ETAG_PATTERN.test(etag);
}

/** Whether an unconfirmed write or offline queue replay is safe to auto-retry.
 *  Recurring edits (`this`, `following`, `series`) require a live server confirmation against fresh ETags — especially
 *  `following`, whose split is non-idempotent and must never be replayed ambiguously.
 * @param {{ editScope?: EditScope; fresh?: boolean; recurringEventId?: string } | null | undefined} draft */
export function allowsDeferredRetry(draft) {
  if (!draft) return false;
  if (draft.editScope === "following" || draft.editScope === "series") return false;
  if (isRepeatingOccurrence(draft)) return false;
  return true;
}

/** Explicit owner message when the server could not confirm a recurring write — never auto-retried.
 * @param {EditScope} scope */
export function unconfirmedRecurringMessage(scope) {
  if (scope === "following") {
    return "The server could not confirm splitting this series. Reload the event or refresh the calendar to check whether the change landed before trying again.";
  }
  if (scope === "series") {
    return "The server could not confirm changes to this series. Reload the series to check its latest version before trying again.";
  }
  return "The server could not confirm this change. Reload the event to check its latest version before trying again.";
}

/** Parameters for a fresh selected-event detail read through `calendarEvent`.
 * @param {{ id?: string; calendarId?: string }} event */
export function detailReadRequest(event) {
  if (!event?.id) throw Error("Reload the event before changing it.");
  return {
    id: event.id,
    ...calendarIdField(event.calendarId),
  };
}

/** Parameters for a fresh master read through the existing `calendarEvent` workspace IPC operation.
 * @param {{ recurringEventId?: string; calendarId?: string }} occurrence */
export function masterReadRequest(occurrence) {
  if (!occurrence?.recurringEventId) throw Error("This event is not part of a repeating series.");
  return {
    id: occurrence.recurringEventId,
    ...calendarIdField(occurrence.calendarId),
  };
}

/** Validate a fresh `calendarEvent` response for either a selected occurrence/event or a series master.
 * @param {unknown} response
 * @param {{ expectedId: string; kind: "detail" | "master"; fallbackCalendarId?: string; fallbackRecurringEventId?: string; fallbackSource?: string; fallbackReadOnly?: boolean }} options */
function parseFreshCalendarEvent(response, options) {
  const label = options.kind === "master" ? "series" : "event";
  const raw = response && typeof response === "object" && "event" in response ? response.event : null;
  if (!raw || typeof raw !== "object") throw Error(`Could not load the ${label}. Refresh and try again.`);
  const event = /** @type {Record<string, unknown>} */ (raw);
  const id = typeof event.id === "string" ? event.id : "";
  if (!id || (options.expectedId && id !== options.expectedId)) {
    throw Error(`The server returned a different event than this ${label}. Refresh and try again.`);
  }
  const etag = typeof event.etag === "string" ? event.etag : "";
  if (!hasValidEtag(etag)) {
    throw Error(`This ${label} is missing a version tag and cannot be edited safely. Refresh and try again.`);
  }
  const start = typeof event.start === "string" ? event.start : "";
  const end = typeof event.end === "string" ? event.end : "";
  const allDay = event.allDay === true;
  if (!start || !end) throw Error(`This ${label} has an incomplete schedule and cannot be edited here.`);
  if (!allDay && (Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end)))) {
    throw Error(`This ${label} has an unreadable start or end time.`);
  }
  const recurrence = Array.isArray(event.recurrence)
    ? event.recurrence.filter(line => typeof line === "string")
    : undefined;
  const calendarId = typeof event.calendarId === "string" && event.calendarId ? event.calendarId : options.fallbackCalendarId;
  if (options.fallbackCalendarId && calendarId !== options.fallbackCalendarId) {
    throw Error("The event belongs to a different calendar. Refresh before editing.");
  }
  if (options.kind === "master" && (event.recurringEventId || !recurrence?.length)) {
    throw Error("The full repeating series is unavailable. Refresh before editing.");
  }
  if (options.fallbackRecurringEventId && event.recurringEventId !== options.fallbackRecurringEventId) {
    throw Error("The event's series has changed. Refresh before editing.");
  }
  const recurringEventId = options.kind === "detail"
    ? (typeof event.recurringEventId === "string" && event.recurringEventId ? event.recurringEventId : options.fallbackRecurringEventId)
    : undefined;
  const source = typeof event.source === "string" && event.source ? event.source : options.fallbackSource;
  if ((options.fallbackSource && source !== options.fallbackSource) ||
      (source && calendarId && (source === "icloud") !== isICloudCalendar(calendarId))) {
    throw Error("The event belongs to a different provider. Refresh before editing.");
  }
  const readOnly = event.readOnly === true || options.fallbackReadOnly === true;
  const transparency = event.transparency === "free" ? /** @type {"free"} */ ("free") : event.transparency === "busy" ? /** @type {"busy"} */ ("busy") : undefined;
  const editScopes = Array.isArray(event.editScopes)
    ? EDIT_SCOPES.map(item => item.id).filter(scope => /** @type {unknown[]} */ (event.editScopes).includes(scope))
    : [];
  const baseline = {
    id,
    subject: typeof event.subject === "string" ? event.subject : "",
    start,
    end,
    allDay,
    etag,
    ...(typeof event.location === "string" ? { location: event.location } : {}),
    ...(calendarId ? { calendarId } : {}),
    ...(recurringEventId ? { recurringEventId } : {}),
    ...(source ? { source } : {}),
    ...(readOnly ? { readOnly: true } : {}),
    ...(transparency ? { transparency } : {}),
    ...(typeof event.workMirror === "boolean" ? { workMirror: event.workMirror } : {}),
    ...(recurrence ? { recurrence } : {}),
    ...(editScopes.length ? { editScopes } : {}),
    ...(event.canDelete === false ? { canDelete: false } : {}),
  };
  const draft = {
    ...baseline,
    original: baseline,
    start: allDay ? start.slice(0, 10) : fieldTime(new Date(start)),
    end: allDay ? end.slice(0, 10) : fieldTime(new Date(end)),
    fresh: false,
    ...(options.kind === "master"
      ? { editScope: /** @type {EditScope} */ ("series"), recurrenceEdited: false }
      : recurringEventId
        ? { editScope: /** @type {EditScope} */ ("this"), recurrenceEdited: false }
        : {}),
  };
  const timeZone = response && typeof response === "object" && "timeZone" in response && typeof response.timeZone === "string"
    ? response.timeZone : undefined;
  return { baseline, draft, timeZone };
}

/** Validate a fresh `calendarEvent` response for the selected occurrence or standalone event.
 *  Always uses the server's fresh detail ETag and confirmed fields.
 * @param {unknown} response
 * @param {{ id: string; calendarId?: string; recurringEventId?: string; source?: string; readOnly?: boolean }} selected
 * @param {boolean} [retry] */
export function parseFreshDetail(response, selected, retry = false) {
  const event = response && typeof response === "object" && "event" in response ? response.event : null;
  const writable = retry && event && typeof event === "object" && "readOnly" in event && event.readOnly === false;
  return parseFreshCalendarEvent(response, {
    expectedId: selected.id,
    kind: "detail",
    fallbackCalendarId: selected.calendarId,
    fallbackRecurringEventId: selected.recurringEventId,
    fallbackSource: selected.source,
    fallbackReadOnly: writable ? false : selected.readOnly,
  });
}

/** Validate a fresh `calendarEvent` response for a series master and build its clean baseline + editable draft.
 *  Never falls back to an occurrence's ETag or date.
 * @param {unknown} response
 * @param {string} expectedMasterId
 * @param {string | undefined} [fallbackCalendarId] */
export function parseFreshMaster(response, expectedMasterId, fallbackCalendarId) {
  return parseFreshCalendarEvent(response, {
    expectedId: expectedMasterId,
    kind: "master",
    fallbackCalendarId,
  });
}

/** Carry only explicitly edited non-date fields (title, place, eligible workMirror) from an occurrence draft onto a
 *  freshly loaded series draft. Master anchor dates, repeat rules and exceptions are never overwritten or inferred.
 * @param {Record<string, any>} seriesDraft
 * @param {Record<string, any> | null | undefined} occurrenceDraft
 * @param {Record<string, any> | null | undefined} occurrenceInitial */
export function applyUnsavedNonDateEditsToSeries(seriesDraft, occurrenceDraft, occurrenceInitial) {
  if (!occurrenceDraft || !occurrenceInitial) return { draft: seriesDraft, skippedScheduleEdit: false };
  const next = { ...seriesDraft };
  if (occurrenceDraft.subject !== occurrenceInitial.subject) next.subject = occurrenceDraft.subject;
  if ((occurrenceDraft.location ?? "") !== (occurrenceInitial.location ?? "")) next.location = occurrenceDraft.location;
  if (
    typeof occurrenceDraft.workMirror === "boolean" &&
    occurrenceDraft.workMirror !== occurrenceInitial.workMirror &&
    workMirrorEligibility(seriesDraft).canToggle
  ) {
    next.workMirror = occurrenceDraft.workMirror;
  }
  const skippedScheduleEdit =
    occurrenceDraft.start !== occurrenceInitial.start ||
    occurrenceDraft.end !== occurrenceInitial.end ||
    occurrenceDraft.allDay !== occurrenceInitial.allDay;
  return { draft: next, skippedScheduleEdit };
}

/** Normalize a recurrence array for equality checks.
 * @param {readonly string[] | undefined} lines */
export function normalizeRecurrence(lines) {
  if (!Array.isArray(lines)) return [];
  return lines.filter(line => typeof line === "string" && line.length > 0);
}

/** @param {readonly string[] | undefined} next @param {readonly string[] | undefined} baseline */
export function recurrenceChanged(next, baseline) {
  const a = normalizeRecurrence(next);
  const b = normalizeRecurrence(baseline);
  if (a.length !== b.length) return true;
  return a.some((line, index) => line !== b[index]);
}

/** Select value for the Repeat dropdown. Preserves complex rules and exceptions via `KEEP_CURRENT_REPEAT`.
 * @param {readonly string[] | undefined} current
 * @param {readonly string[] | undefined} baseline
 * @param {boolean | undefined} recurrenceEdited
 * @param {EditScope} scope */
export function repeatSelectValue(current, baseline, recurrenceEdited, scope) {
  if (scope === "following" && !recurrenceEdited) {
    const base = normalizeRecurrence(baseline);
    if (base.length === 1 && PRESET_RULES.has(base[0])) return base[0];
    return KEEP_CURRENT_REPEAT;
  }
  const list = normalizeRecurrence(current);
  if (list.length === 0) return "";
  if (list.length === 1 && PRESET_RULES.has(list[0])) return list[0];
  return KEEP_CURRENT_REPEAT;
}

/** Short plain-English description of an existing non-preset repeat rule.
 * @param {readonly string[] | undefined} lines */
export function describeExistingRecurrence(lines) {
  const list = normalizeRecurrence(lines);
  if (list.length === 0) return "Keep current repeat rule";
  const rrule = list.find(line => line.startsWith("RRULE:"));
  const hasExceptions = list.some(line => line.startsWith("EXDATE") || line.startsWith("RDATE"));
  const freqMatch = rrule?.match(/FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)/);
  const freq = freqMatch ? FREQ_LABELS[/** @type {keyof typeof FREQ_LABELS} */ (freqMatch[1])] : "";
  if (freq && hasExceptions) return `Keep current rule (${freq}, with exceptions)`;
  if (freq) return `Keep current rule (${freq}, custom)`;
  if (hasExceptions) return "Keep current rule (with exceptions)";
  return "Keep current repeat rule";
}

/** Work-mirror visibility and toggle rules matching backend `calendar-edit-routes.ts` and iOS `JarvisWorkMirrorSwitch`.
 *  On existing events, the server only returns boolean `workMirror` for primary-calendar events (even when `calendarId`
 *  is the primary calendar's email address instead of literal `"primary"`).
 * @param {{ calendarId?: string; source?: string; id?: string; readOnly?: boolean; workMirror?: boolean; transparency?: string; fresh?: boolean; original?: { calendarId?: string } } | null | undefined} draft */
export function workMirrorEligibility(draft) {
  if (!draft || typeof draft.workMirror !== "boolean") {
    return { visible: false, canToggle: false, checked: false, reason: "" };
  }
  if (isICloudEvent(draft)) {
    return { visible: false, canToggle: false, checked: false, reason: "iCloud events cannot be mirrored to your work calendar." };
  }
  if (draft.fresh) {
    if (!isPrimaryCalendarId(draft.calendarId)) {
      return { visible: false, canToggle: false, checked: false, reason: "Only events on your primary calendar can be added to your work calendar." };
    }
  } else if (draft.original?.calendarId && draft.calendarId && draft.original.calendarId !== draft.calendarId) {
    return { visible: false, canToggle: false, checked: false, reason: "Only events on your primary calendar can be added to your work calendar." };
  }
  if (draft.transparency === "free") {
    return { visible: true, canToggle: false, checked: false, reason: "Free events are not added to your work calendar." };
  }
  if (draft.readOnly) {
    return { visible: true, canToggle: false, checked: draft.workMirror, reason: "This calendar is read-only." };
  }
  return { visible: true, canToggle: true, checked: draft.workMirror, reason: "" };
}

/** Whether the Repeat field can be edited for the given draft and scope.
 * @param {{ fresh?: boolean; recurringEventId?: string; calendarId?: string; source?: string; id?: string; readOnly?: boolean; editScopes?: EditScope[] }} draft
 * @param {EditScope} scope */
export function repeatCapability(draft, scope) {
  if (isReadOnlyEvent(draft)) return { editable: false, note: editRestriction(draft) ?? "" };
  if (isRepeatingOccurrence(draft) && scope === "this") {
    return { editable: false, note: "Repeat rules can only be changed for this and following or the entire series." };
  }
  if (isICloudEvent(draft) && (draft.fresh || !draft.editScopes?.length)) {
    return { editable: false, note: "Repeat rules are not supported for iCloud events." };
  }
  return { editable: true, note: "" };
}

/** Build the exact body sent to `createEvent` or `saveEvent` (without `id`/`etag`, matching `eventPayload`).
 *  Sends only changed optional fields (`location`, `workMirror`, `recurrence`), respects provider and work-mirror limits,
 *  and includes `scope: "following"` only for `following` edits on a recurring occurrence.
 * @param {Record<string, any>} draft */
export function buildSavePayload(draft) {
  const restriction = editRestriction(draft);
  if (restriction) throw Error(restriction);

  const scope = /** @type {EditScope} */ (draft.editScope ?? "this");
  const isOccurrence = isRepeatingOccurrence(draft);
  const fields = eventFields(draft);

  const calendar = !draft.fresh ? calendarIdField(draft.calendarId) : {};

  const location = (draft.location ?? "").trim();
  const beforeLocation = draft.fresh ? "" : (draft.original?.location ?? "").trim();
  const locationPatch = location !== beforeLocation ? { location } : {};

  // Work mirror: send only when eligible, boolean, and new or changed from the target's own baseline.
  const mirror = workMirrorEligibility(draft);
  const beforeMirror = draft.original?.workMirror;
  const mirrorChanged = draft.fresh ? mirror.canToggle : (mirror.canToggle && draft.workMirror !== beforeMirror);
  const workPatch = mirrorChanged ? { workMirror: draft.workMirror } : {};

  // Recurrence rules:
  // - Single occurrence ("this"): NEVER send recurrence (backend returns 400).
  // - "following": send ONLY when the user explicitly changed it; omit otherwise so backend keeps remaining RRULE/COUNT/UNTIL/EXDATEs.
  // - "series" (master PATCH): must target the fresh master (never an occurrence), and send recurrence ONLY when changed from master's original recurrence.
  // - Fresh or non-recurring standalone event: send when changed (or non-empty on fresh).
  if (scope === "series" && isOccurrence) {
    throw Error("Load the full series before saving changes to the entire series.");
  }

  let recurrencePatch = {};
  if (isOccurrence && scope === "this") {
    recurrencePatch = {};
  } else if (isOccurrence && scope === "following") {
    if (draft.recurrenceEdited) {
      const next = normalizeRecurrence(draft.recurrence);
      const hasKnownSeriesRule = Array.isArray(draft.seriesRecurrence);
      if (!hasKnownSeriesRule || recurrenceChanged(next, draft.seriesRecurrence)) {
        recurrencePatch = { recurrence: next };
      }
    }
  } else if (scope === "series") {
    if (draft.recurrenceEdited && recurrenceChanged(draft.recurrence, draft.original?.recurrence)) {
      recurrencePatch = { recurrence: normalizeRecurrence(draft.recurrence) };
    }
  } else {
    const next = normalizeRecurrence(draft.recurrence);
    if (isICloudEvent(draft) && next.length > 0) {
      throw Error("Repeat rules are not supported for iCloud events.");
    }
    if (draft.fresh) {
      if (next.length > 0) recurrencePatch = { recurrence: next };
    } else if (draft.recurrenceEdited) {
      if (recurrenceChanged(next, draft.original?.recurrence)) recurrencePatch = { recurrence: next };
    } else if (next.length > 0 && recurrenceChanged(next, draft.original?.recurrence)) {
      recurrencePatch = { recurrence: next };
    }
  }

  const scopePatch = isOccurrence && scope === "following" ? { scope: "following" } : {};

  return {
    ...fields,
    ...calendar,
    ...workPatch,
    ...locationPatch,
    ...recurrencePatch,
    ...scopePatch,
  };
}

/** Build the full IPC request (`op` + `input`) for saving a draft.
 * @param {Record<string, any>} draft */
export function buildSaveRequest(draft) {
  const payload = buildSavePayload(draft);
  if (draft.fresh) {
    return { op: "createEvent", input: { ...payload, id: draft.id } };
  }
  if (!hasValidEtag(draft.etag)) {
    throw Error("This event is missing a version tag and cannot be saved safely. Refresh and try again.");
  }
  return { op: "saveEvent", input: { ...payload, id: draft.id, etag: draft.etag } };
}

/** Build the full IPC request for deleting an event.
 *  Always targets the single occurrence — never sends `scope` and never targets a series master.
 * @param {{ id: string; etag?: string; calendarId?: string; source?: string; readOnly?: boolean; fresh?: boolean; recurringEventId?: string; recurrence?: string[]; editScopes?: EditScope[]; canDelete?: boolean }} occurrence */
export function buildDeleteRequest(occurrence) {
  if (!occurrence || occurrence.fresh) throw Error("Unsaved events cannot be deleted.");
  if (!occurrence.recurringEventId && occurrence.recurrence?.length) throw Error("Select an occurrence before deleting.");
  const restriction = editRestriction(occurrence);
  if (restriction) throw Error(restriction);
  if (occurrence.canDelete === false) throw Error("Delete repeating iCloud events in Apple Calendar.");
  if (!hasValidEtag(occurrence.etag)) {
    throw Error("This event is missing a version tag and cannot be deleted safely. Refresh and try again.");
  }
  return {
    op: "deleteEvent",
    input: {
      id: occurrence.id,
      etag: occurrence.etag,
      ...calendarIdField(occurrence.calendarId),
    },
  };
}
