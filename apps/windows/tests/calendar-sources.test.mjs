import assert from "node:assert/strict";
import test from "node:test";
import { calendarChoices, eventKey, rangeParams, savedSelection, selectedPage } from "../src/calendar/calendar-sources.ts";
import { PageReads } from "../src/ui/page-reads.ts";
import { parseFreshDetail, parseFreshMaster } from "../src/calendar/recurring-edit.mjs";
import { workspaceRequest } from "../electron/workspace-request.mjs";

const cloud = "icloud:1234567890abcdef", other = "other@example.test";
const options = calendarChoices({ status: "ok", calendars: [
  { id: "owner@example.test", primary: true, source: "google", name: "Home", accessRole: "owner" },
  { id: other, source: "google", name: "Family", accessRole: "reader", selected: true },
  { id: cloud, source: "icloud", name: "Family", accessRole: "writer", selected: true },
  { id: "other", source: "icloud", name: "Bad provider" },
] });
const google = { id: "same", source: "google", calendarId: "primary" };
const event = { id: "icloud_1234567890abcdef_20260329T080000Z_weekly", source: "icloud", calendarId: cloud,
  start: "2026-03-29T08:00:00Z", end: "2026-03-29T09:00:00Z", subject: "Family", etag: '"3"',
  recurringEventId: "icloud_1234567890abcdef__weekly", editScopes: ["this","following","series"], canDelete: false };

test("Windows starts on primary, irrespective of provider visibility, and keeps an explicit empty selection", () => {
  assert.deepEqual(workspaceRequest("calendarSources", {}), { method: "GET", path: "/calendar/calendars" });
  assert.deepEqual([...options.keys()], ["primary", other, cloud]);
  assert.deepEqual(savedSelection(null), ["primary"]);
  assert.deepEqual(savedSelection([]), []);
  assert.deepEqual(savedSelection([cloud, cloud]), [cloud]);
  assert.throws(() => savedSelection(["primary,other"]));
  assert.throws(() => savedSelection(Array.from({ length: 21 }, (_, i) => String(i))));
  assert.deepEqual(rangeParams("a", "b", "primary"), { from: "a", to: "b" });
  assert.equal(workspaceRequest("calendar", rangeParams("a","b","primary")).path, "/calendar/events?from=a&to=b");
  assert.deepEqual(selectedPage({ events: [{ id: "legacy" }] }, "primary", options).events, [{ id: "legacy" }]);
  assert.deepEqual([...calendarChoices({ status: "needs_consent", calendars: [options.get(cloud)] }).keys()], ["primary", cloud]);
});

test("same event IDs in different provider calendars stay distinct and source permissions survive the list", () => {
  const sibling = { ...google, calendarId: other };
  const ids = ["primary",other,cloud].join(",");
  assert.notEqual(eventKey(google), eventKey(sibling));
  assert.notEqual(eventKey(google), eventKey({ ...google, source: "icloud" }));
  assert.equal(eventKey(google), eventKey({ id: "same" }));
  const result = selectedPage({ events: [google, sibling, event] }, ids, options);
  assert.deepEqual(result.events, [google, { ...sibling, readOnly: true }, event]);
  assert.equal(result.warning, "");
  const fresh = parseFreshDetail({ event }, result.events[2]);
  assert.deepEqual(fresh.baseline.editScopes, event.editScopes);
  assert.equal(fresh.baseline.etag, event.etag);
  assert.throws(() => parseFreshDetail({ event: { ...event, source: "google" } }, event), /different provider/);
  const master = { ...event, id: event.recurringEventId, recurringEventId: undefined, recurrence: ["RRULE:FREQ=WEEKLY"] };
  assert.throws(() => parseFreshMaster({ event: { ...master, source: "google" } }, master.id, cloud), /different provider/);
});

test("partial and mismatched ranges keep usable results without substituting a calendar", () => {
  const ids = "primary," + cloud;
  const partial = selectedPage({ events: [google], failedCalendarIds: [cloud] }, ids, options);
  assert.match(partial.warning, /iCloud · Family/);
  assert.deepEqual(partial.events, [google]);
  const incomplete = selectedPage({ events: [event], incompleteCalendarIds: [cloud], truncated: true }, ids, options);
  assert.equal(incomplete.truncated, true);
  assert.match(incomplete.warning, /Incomplete/);
  assert.deepEqual(incomplete.events, [event]);
  const wrong = [{ ...event, source: "google" }, { ...event, id: "icloud_0000000000000000__weekly" },
    { ...google, calendarId: other }, { id: "ambiguous" }];
  assert.deepEqual(selectedPage({ events: wrong }, ids, options).events, []);
  assert.deepEqual(selectedPage({ events: [google, event] }, "", options).events, []);
});

test("a delayed range and cached snapshots are isolated by selection and owner", async () => {
  const reads = new PageReads("owner");
  const key = ids => reads.key("owner", "calendar", JSON.stringify(rangeParams("from", "to", ids)));
  const valid = value => Array.isArray(value.events);
  let resolve;
  const pending = reads.read(key("primary"), () => new Promise(done => { resolve = done; }), valid);
  const second = await reads.read(key(cloud), async () => ({ events: [event] }), valid);
  resolve({ events: [google] });
  await pending;
  assert.deepEqual(reads.peek(key("primary"), valid).events, [google]);
  assert.deepEqual(reads.peek(key(cloud), valid), second);
  assert.equal(reads.peek(key(cloud + ",primary"), valid), undefined);
  assert.equal(reads.key("another", "calendar", "{}"), "");
});
