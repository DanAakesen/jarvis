import { test } from "node:test";
import assert from "node:assert/strict";

process.env.TZ = "Europe/Copenhagen";

const {
  KEEP_CURRENT_REPEAT,
  allowsDeferredRetry,
  applyUnsavedNonDateEditsToSeries,
  buildDeleteRequest,
  buildSaveRequest,
  describeExistingRecurrence,
  detailReadRequest,
  editRestriction,
  isReadOnlyEvent,
  masterReadRequest,
  parseFreshDetail,
  parseFreshMaster,
  repeatCapability,
  repeatSelectValue,
  unconfirmedRecurringMessage,
  workMirrorEligibility,
} = await import("../src/calendar/recurring-edit.mjs");
const { workspaceRequest } = await import("../electron/workspace-request.mjs");
const { fieldTime } = await import("../shared/event-time.mjs");

const GOOGLE_OCCURRENCE = {
  id: "series_42_20260518T070000Z",
  recurringEventId: "series_42",
  subject: "Weekly review",
  start: "2026-05-18T07:00:00Z",
  end: "2026-05-18T08:00:00Z",
  allDay: false,
  location: "Room A",
  etag: '"occ-etag-18"',
  calendarId: "primary",
  workMirror: true,
  transparency: "busy",
};

const GOOGLE_MASTER_RESPONSE = {
  timeZone: "Europe/Copenhagen",
  event: {
    id: "series_42",
    subject: "Weekly review",
    start: "2026-04-06T07:00:00Z",
    end: "2026-04-06T08:00:00Z",
    allDay: false,
    location: "Room A",
    etag: '"master-etag-99"',
    calendarId: "primary",
    workMirror: true,
    transparency: "busy",
    recurrence: [
      "RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=12",
      "EXDATE;TZID=Europe/Copenhagen:20260511T090000",
    ],
  },
};

function draftFromEntry(entry, extra = {}) {
  return {
    ...entry,
    original: entry,
    start: entry.allDay ? entry.start.slice(0, 10) : fieldTime(new Date(entry.start)),
    end: entry.allDay ? entry.end.slice(0, 10) : fieldTime(new Date(entry.end)),
    fresh: false,
    ...extra,
  };
}

test("fresh selected-detail read requests calendarEvent with calendarId and replaces stale list ETag", () => {
  const listEntry = { ...GOOGLE_OCCURRENCE, etag: '"stale-list-etag"' };
  const readInput = detailReadRequest(listEntry);
  assert.deepEqual(readInput, { id: GOOGLE_OCCURRENCE.id, calendarId: "primary" });

  const readWire = workspaceRequest("calendarEvent", readInput);
  assert.equal(readWire.method, "GET");
  assert.equal(
    readWire.path,
    `/calendar/events/${encodeURIComponent(GOOGLE_OCCURRENCE.id)}?calendarId=primary`,
  );

  const detailResponse = {
    timeZone: "Europe/Copenhagen",
    event: {
      ...GOOGLE_OCCURRENCE,
      etag: '"fresh-detail-etag-21"',
      location: "Room B",
      workMirror: false,
      transparency: "busy",
    },
  };
  const parsed = parseFreshDetail(detailResponse, listEntry);
  assert.equal(parsed.baseline.etag, '"fresh-detail-etag-21"');
  assert.equal(parsed.draft.etag, '"fresh-detail-etag-21"');
  assert.equal(parsed.draft.location, "Room B");
  assert.equal(parsed.draft.workMirror, false);

  // Subsequent save uses the fresh detail ETag and forwards calendarId.
  const saveReq = buildSaveRequest({ ...parsed.draft, editScope: "this", subject: "Updated weekly" });
  assert.equal(saveReq.input.etag, '"fresh-detail-etag-21"');
  assert.equal(saveReq.input.calendarId, "primary");
  assert.equal("location" in saveReq.input, false);
  assert.equal("workMirror" in saveReq.input, false);

  const saveWire = workspaceRequest(saveReq.op, saveReq.input);
  assert.equal(saveWire.headers["If-Match"], '"fresh-detail-etag-21"');
  assert.equal(saveWire.body.calendarId, "primary");

  // Missing ETag or wrong ID fails closed.
  assert.throws(
    () => parseFreshDetail({ event: { ...GOOGLE_OCCURRENCE, etag: "" } }, listEntry),
    /version tag/,
  );
  assert.throws(
    () => parseFreshDetail({ event: { ...GOOGLE_OCCURRENCE, id: "different_id" } }, listEntry),
    /different event/,
  );
});

test("this-event scope patches only the occurrence with its ETag, forwards calendarId, and omits scope and recurrence", () => {
  const draft = draftFromEntry(GOOGLE_OCCURRENCE, {
    editScope: "this",
    subject: "Weekly review (short)",
    recurrence: ["RRULE:FREQ=DAILY"],
    recurrenceEdited: true,
  });

  const req = buildSaveRequest(draft);
  assert.equal(req.op, "saveEvent");
  assert.equal(req.input.id, GOOGLE_OCCURRENCE.id);
  assert.equal(req.input.etag, '"occ-etag-18"');
  assert.equal(req.input.calendarId, "primary");
  assert.equal("scope" in req.input, false);
  assert.equal("recurrence" in req.input, false);
  assert.equal("location" in req.input, false);
  assert.equal("workMirror" in req.input, false);
  assert.equal(Date.parse(req.input.start), Date.parse(GOOGLE_OCCURRENCE.start));
  assert.equal(Date.parse(req.input.end), Date.parse(GOOGLE_OCCURRENCE.end));

  const wire = workspaceRequest(req.op, req.input);
  assert.equal(wire.method, "PATCH");
  assert.equal(wire.path, `/calendar/events/${encodeURIComponent(GOOGLE_OCCURRENCE.id)}`);
  assert.equal(wire.headers["If-Match"], '"occ-etag-18"');
  assert.equal(wire.body.calendarId, "primary");
  assert.equal("scope" in wire.body, false);
  assert.equal("recurrence" in wire.body, false);
});

test("this-and-following scope sends scope=following, preserves untouched recurrence, and sends explicit recurrence edits including clear", () => {
  const secondaryOccurrence = {
    ...GOOGLE_OCCURRENCE,
    calendarId: "family@group.calendar.google.com",
    workMirror: undefined,
  };

  // Untouched repeat: recurrence must be omitted so backend preserves remaining RRULE/COUNT/UNTIL/EXDATE.
  const untouched = draftFromEntry(secondaryOccurrence, {
    editScope: "following",
    location: "Studio B",
    recurrenceEdited: false,
  });
  const req1 = buildSaveRequest(untouched);
  assert.equal(req1.input.scope, "following");
  assert.equal(req1.input.calendarId, "family@group.calendar.google.com");
  assert.equal(req1.input.location, "Studio B");
  assert.equal("recurrence" in req1.input, false);

  const wire1 = workspaceRequest(req1.op, req1.input);
  assert.equal(wire1.method, "PATCH");
  assert.equal(wire1.headers["If-Match"], '"occ-etag-18"');
  assert.equal(wire1.body.scope, "following");
  assert.equal(wire1.body.calendarId, "family@group.calendar.google.com");
  assert.equal("recurrence" in wire1.body, false);

  // Explicit clear to "Does not repeat" on following scope sends recurrence: [].
  const cleared = draftFromEntry(secondaryOccurrence, {
    editScope: "following",
    recurrence: [],
    recurrenceEdited: true,
    seriesRecurrence: ["RRULE:FREQ=WEEKLY"],
  });
  const req2 = buildSaveRequest(cleared);
  assert.deepEqual(req2.input.recurrence, []);
  const wire2 = workspaceRequest(req2.op, req2.input);
  assert.deepEqual(wire2.body.recurrence, []);

  // Re-selecting the same rule as seriesRecurrence omits recurrence.
  const unchangedRule = draftFromEntry(secondaryOccurrence, {
    editScope: "following",
    recurrence: ["RRULE:FREQ=WEEKLY"],
    recurrenceEdited: true,
    seriesRecurrence: ["RRULE:FREQ=WEEKLY"],
  });
  const req3 = buildSaveRequest(unchangedRule);
  assert.equal("recurrence" in req3.input, false);
});

test("entire-series flow reads fresh master with calendarId, uses master ETag, preserves anchor dates and complex rules/exceptions, and sends changed fields only", () => {
  const secondaryOccurrence = {
    ...GOOGLE_OCCURRENCE,
    calendarId: "team@group.calendar.google.com",
    workMirror: undefined,
  };
  const readInput = masterReadRequest(secondaryOccurrence);
  assert.deepEqual(readInput, { id: "series_42", calendarId: "team@group.calendar.google.com" });

  const readWire = workspaceRequest("calendarEvent", readInput);
  assert.equal(readWire.method, "GET");
  assert.equal(
    readWire.path,
    "/calendar/events/series_42?calendarId=team%40group.calendar.google.com",
  );

  // Primary calendar forwards calendarId whenever available.
  assert.deepEqual(masterReadRequest(GOOGLE_OCCURRENCE), { id: "series_42", calendarId: "primary" });

  const parsed = parseFreshMaster(GOOGLE_MASTER_RESPONSE, "series_42", "primary");
  assert.equal(parsed.baseline.id, "series_42");
  assert.equal(parsed.baseline.etag, '"master-etag-99"');
  assert.equal(parsed.draft.editScope, "series");
  assert.equal(parsed.draft.start, "2026-04-06T09:00");
  assert.equal(
    repeatSelectValue(parsed.draft.recurrence, parsed.baseline.recurrence, false, "series"),
    KEEP_CURRENT_REPEAT,
  );
  assert.match(describeExistingRecurrence(parsed.baseline.recurrence), /Weekly.*exceptions/);

  // Carrying edits from an occurrence copies only changed non-date fields and never overwrites master anchor dates.
  const occInitial = draftFromEntry(GOOGLE_OCCURRENCE, { editScope: "this" });
  const occEdited = {
    ...occInitial,
    subject: "Weekly architecture review",
    start: "2026-05-18T11:00",
    end: "2026-05-18T12:00",
    workMirror: false,
  };
  const carried = applyUnsavedNonDateEditsToSeries(parsed.draft, occEdited, occInitial);
  assert.equal(carried.skippedScheduleEdit, true);
  assert.equal(carried.draft.subject, "Weekly architecture review");
  assert.equal(carried.draft.workMirror, false);
  assert.equal(carried.draft.start, "2026-04-06T09:00");
  assert.equal(carried.draft.end, "2026-04-06T10:00");

  // Saving the series targets master.id + master.etag, omits scope and recurrence (preserving BYDAY/COUNT/EXDATE),
  // and keeps the exact master anchor timestamps.
  const req = buildSaveRequest({ ...carried.draft, occurrenceAnchor: GOOGLE_OCCURRENCE });
  assert.equal(req.op, "saveEvent");
  assert.equal(req.input.id, "series_42");
  assert.equal(req.input.etag, '"master-etag-99"');
  assert.equal("scope" in req.input, false);
  assert.equal("recurrence" in req.input, false);
  assert.equal("location" in req.input, false);
  assert.equal(req.input.workMirror, false);
  assert.equal(Date.parse(req.input.start), Date.parse(GOOGLE_MASTER_RESPONSE.event.start));
  assert.equal(Date.parse(req.input.end), Date.parse(GOOGLE_MASTER_RESPONSE.event.end));

  const wire = workspaceRequest(req.op, req.input);
  assert.equal(wire.method, "PATCH");
  assert.equal(wire.path, "/calendar/events/series_42");
  assert.equal(wire.headers["If-Match"], '"master-etag-99"');
  assert.equal(wire.body.calendarId, "primary");
  assert.equal("recurrence" in wire.body, false);
  assert.equal(wire.body.workMirror, false);

  // Explicit repeat removal on master sends recurrence: [].
  const clearedSeries = buildSaveRequest({
    ...parsed.draft,
    recurrence: [],
    recurrenceEdited: true,
    occurrenceAnchor: GOOGLE_OCCURRENCE,
  });
  assert.deepEqual(clearedSeries.input.recurrence, []);
});

test("fresh master validation fails closed on missing ETag, mismatched ID, or stale occurrence target", () => {
  assert.throws(
    () => parseFreshMaster({ event: { ...GOOGLE_MASTER_RESPONSE.event, etag: "" } }, "series_42"),
    /version tag/,
  );
  assert.throws(
    () => parseFreshMaster({ event: { ...GOOGLE_MASTER_RESPONSE.event, id: "other_series" } }, "series_42"),
    /different event/,
  );
  assert.throws(
    () => parseFreshMaster({ event: { ...GOOGLE_MASTER_RESPONSE.event, start: "not-a-date" } }, "series_42"),
    /unreadable/,
  );

  // Fail closed if editScope="series" is ever invoked directly on an occurrence draft without a loaded master.
  const staleOccurrenceDraft = draftFromEntry(GOOGLE_OCCURRENCE, { editScope: "series" });
  assert.throws(() => buildSaveRequest(staleOccurrenceDraft), /full series/i);
});

test("single-occurrence delete stays scoped to the clicked occurrence and never targets the master or broadens deletion", () => {
  const secondaryOccurrence = {
    ...GOOGLE_OCCURRENCE,
    calendarId: "team@group.calendar.google.com",
  };
  const req = buildDeleteRequest(secondaryOccurrence);
  assert.deepEqual(req, {
    op: "deleteEvent",
    input: {
      id: secondaryOccurrence.id,
      etag: '"occ-etag-18"',
      calendarId: "team@group.calendar.google.com",
    },
  });
  assert.equal("scope" in req.input, false);

  const wire = workspaceRequest(req.op, req.input);
  assert.equal(wire.method, "DELETE");
  assert.equal(
    wire.path,
    `/calendar/events/${encodeURIComponent(secondaryOccurrence.id)}?calendarId=team%40group.calendar.google.com`,
  );
  assert.equal(wire.headers["If-Match"], '"occ-etag-18"');

  const primaryDelete = buildDeleteRequest(GOOGLE_OCCURRENCE);
  assert.equal(primaryDelete.input.calendarId, "primary");
  assert.equal(
    workspaceRequest(primaryDelete.op, primaryDelete.input).path,
    `/calendar/events/${encodeURIComponent(GOOGLE_OCCURRENCE.id)}?calendarId=primary`,
  );
});

const ICLOUD_OCCURRENCE = {
  id: "icloud_home_weekly_20261028T090000",
  recurringEventId: "icloud_home_weekly",
  source: "icloud",
  calendarId: "icloud:aaaaaaaaaaaaaaaa",
  readOnly: false,
  editScopes: ["this", "following", "series"],
  canDelete: false,
  subject: "Standup",
  start: "2026-10-28T08:00:00.000Z",
  end: "2026-10-28T08:30:00.000Z",
  allDay: false,
  etag: '"series-3"',
};

test("an editable repeating iCloud event saves one, this and following, or the entire series, and never deletes", () => {
  const list = workspaceRequest("calendar", { calendarIds: ICLOUD_OCCURRENCE.calendarId });
  assert.equal(list.headers["X-Jarvis-iCloud-Series"], "1");
  assert.equal(new URL(list.path, "https://example.invalid").searchParams.get("calendarIds"), ICLOUD_OCCURRENCE.calendarId);
  assert.equal(workspaceRequest("calendarEvent", ICLOUD_OCCURRENCE).headers["X-Jarvis-iCloud-Series"], "1");
  const detail = parseFreshDetail({ event: ICLOUD_OCCURRENCE }, ICLOUD_OCCURRENCE);
  assert.deepEqual(detail.baseline.editScopes, ["this", "following", "series"]);
  assert.equal(detail.baseline.canDelete, false);
  assert.equal(isReadOnlyEvent(detail.draft), false);
  assert.throws(() => buildDeleteRequest(detail.baseline), /Apple Calendar/);

  const one = buildSaveRequest({ ...detail.draft, subject: "Moved standup", editScope: "this" });
  const oneWire = workspaceRequest(one.op, one.input);
  assert.equal(oneWire.path, `/calendar/events/${ICLOUD_OCCURRENCE.id}`);
  assert.equal(oneWire.headers["If-Match"], '"series-3"');
  assert.equal(oneWire.body.calendarId, ICLOUD_OCCURRENCE.calendarId);
  assert.equal("scope" in oneWire.body, false);
  assert.equal("recurrence" in oneWire.body, false);
  assert.equal(repeatCapability(detail.draft, "this").editable, false);

  assert.equal(repeatCapability(detail.draft, "following").editable, true);
  const later = buildSaveRequest({
    ...detail.draft, editScope: "following", seriesRecurrence: ["RRULE:FREQ=WEEKLY"],
    recurrence: ["RRULE:FREQ=DAILY"], recurrenceEdited: true,
  });
  const laterWire = workspaceRequest(later.op, later.input);
  assert.equal(laterWire.headers["X-Jarvis-iCloud-Series"], "1");
  assert.equal(laterWire.body.scope, "following");
  assert.deepEqual(laterWire.body.recurrence, ["RRULE:FREQ=DAILY"]);

  const master = parseFreshMaster({
    event: {
      ...ICLOUD_OCCURRENCE, id: ICLOUD_OCCURRENCE.recurringEventId, recurringEventId: undefined,
      editScopes: ["series"], recurrence: ["RRULE:FREQ=WEEKLY"], etag: '"series-3"',
      start: "2026-10-21T07:00:00.000Z", end: "2026-10-21T07:30:00.000Z",
    },
  }, ICLOUD_OCCURRENCE.recurringEventId, ICLOUD_OCCURRENCE.calendarId);
  assert.equal(isReadOnlyEvent(master.baseline), false);
  assert.equal(repeatCapability(master.draft, "series").editable, true);
  const all = buildSaveRequest({ ...master.draft, subject: "Moved standup" });
  const allWire = workspaceRequest(all.op, all.input);
  assert.equal(allWire.path, `/calendar/events/${ICLOUD_OCCURRENCE.recurringEventId}`);
  assert.equal("scope" in allWire.body, false);
  assert.equal("recurrence" in allWire.body, false);
});

test("provider and work-mirror limits are enforced explicitly for iCloud, read-only, secondary, and free events", () => {
  const icloudRepeating = {
    id: "icloud_evt_1",
    recurringEventId: "icloud_master_1",
    source: "icloud",
    calendarId: "icloud:home",
    subject: "Trash pickup",
    start: "2026-05-18T07:00:00Z",
    end: "2026-05-18T07:30:00Z",
    allDay: false,
    etag: '"icloud-etag-1"',
  };
  assert.equal(isReadOnlyEvent(icloudRepeating), true);
  assert.match(editRestriction(icloudRepeating), /iCloud.*read-only/i);
  assert.throws(() => buildSaveRequest(draftFromEntry(icloudRepeating, { editScope: "this" })), /iCloud/i);
  assert.throws(() => buildDeleteRequest(icloudRepeating), /iCloud/i);

  const icloudSingle = {
    id: "icloud_evt_2",
    source: "icloud",
    calendarId: "icloud:home",
    subject: "Dentist",
    start: "2026-05-19T12:00:00Z",
    end: "2026-05-19T13:00:00Z",
    allDay: false,
    etag: '"icloud-etag-2"',
    workMirror: false,
  };
  assert.equal(isReadOnlyEvent(icloudSingle), false);
  assert.equal(repeatCapability(icloudSingle, "this", false).editable, false);
  assert.equal(workMirrorEligibility(icloudSingle).visible, false);

  const freeGoogleEvent = {
    ...GOOGLE_OCCURRENCE,
    transparency: "free",
    workMirror: false,
  };
  const freeMirror = workMirrorEligibility(freeGoogleEvent);
  assert.equal(freeMirror.visible, true);
  assert.equal(freeMirror.canToggle, false);
  assert.match(freeMirror.reason, /Free events/i);

  const primaryEmailMirror = workMirrorEligibility({
    ...GOOGLE_OCCURRENCE,
    calendarId: "dan@example.com",
    workMirror: true,
  });
  assert.equal(primaryEmailMirror.visible, true);
  assert.equal(primaryEmailMirror.canToggle, true);
  assert.equal(primaryEmailMirror.checked, true);

  const secondaryMirror = workMirrorEligibility({
    ...GOOGLE_OCCURRENCE,
    calendarId: "secondary@group.calendar.google.com",
    workMirror: undefined,
  });
  assert.equal(secondaryMirror.visible, false);
  assert.equal(secondaryMirror.canToggle, false);

  const readOnlyEvent = { ...GOOGLE_OCCURRENCE, readOnly: true };
  assert.equal(isReadOnlyEvent(readOnlyEvent), true);
  assert.match(editRestriction(readOnlyEvent), /read-only/i);
});

test("recurring edits never allow deferred or ambiguous retry while standalone events keep offline queueing", () => {
  assert.equal(allowsDeferredRetry({ ...GOOGLE_OCCURRENCE, editScope: "this" }), false);
  assert.equal(allowsDeferredRetry({ ...GOOGLE_OCCURRENCE, editScope: "following" }), false);
  assert.equal(allowsDeferredRetry({ ...GOOGLE_MASTER_RESPONSE.event, editScope: "series" }), false);
  assert.equal(allowsDeferredRetry({ ...GOOGLE_OCCURRENCE }), false);

  assert.equal(allowsDeferredRetry({ id: "single_1", subject: "Lunch", start: "2026-05-18T12:00", end: "2026-05-18T13:00", allDay: false, etag: '"e1"' }), true);
  assert.equal(allowsDeferredRetry({ id: "new_1", fresh: true, subject: "New", start: "2026-05-18T12:00", end: "2026-05-18T13:00", allDay: false }), true);

  assert.match(unconfirmedRecurringMessage("following"), /split/i);
  assert.match(unconfirmedRecurringMessage("following"), /Reload/i);
  assert.match(unconfirmedRecurringMessage("series"), /series/i);
  assert.match(unconfirmedRecurringMessage("this"), /Reload/i);
});

test("fresh detail cannot silently change the target calendar or series", () => {
  const occurrence = GOOGLE_OCCURRENCE;
  assert.throws(()=>parseFreshDetail({event:{...occurrence,calendarId:"other"}},occurrence),/different calendar/);
  assert.throws(()=>parseFreshDetail({event:{...occurrence,recurringEventId:"other"}},occurrence),/series has changed/);
  const master = GOOGLE_MASTER_RESPONSE.event;
  assert.throws(()=>parseFreshMaster({event:{...master,recurrence:[]}},master.id,"primary"),/series is unavailable/);
  assert.throws(()=>buildDeleteRequest(master),/Select an occurrence/);
});
