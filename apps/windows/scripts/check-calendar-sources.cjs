// Run with Electron after building Windows and backend. The hidden renderer and iCloud provider
// use the real request mapper and a shared in-memory CalDAV collection. No account or network.
const assert = require("node:assert/strict");
const { run } = require("./chat-harness.cjs");

const id = "icloud:1234567890abcdef";
const calendar = { id, name: "Family", url: new URL("https://calendar.invalid/family/"), readOnly: false };
const day = offset => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), 10));
};
const stamp = day(-7).toISOString().slice(0, 10).replaceAll("-", "");
const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Fixture//Calendar//EN", "BEGIN:VEVENT",
  "UID:family-weekly", "DTSTAMP:20260101T100000Z", "DTSTART:" + stamp + "T100000Z", "DTEND:" + stamp + "T110000Z",
  "RRULE:FREQ=WEEKLY;COUNT=4", "SUMMARY:Weekly", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
const files = new Map([["weekly", { file: "weekly", text: ics, etag: '"1"' }]]);
const fileOf = url => url.pathname.split("/").pop().slice(0, -4);
let revision = 1;

async function fixture() {
  const { ICloudCalendar } = await import("../../backend/dist/icloud/calendar.js");
  const { CalendarError } = await import("../../backend/dist/icloud/credentials.js");
  const { workspaceRequest } = await import("../electron/workspace-request.mjs");
  const client = {
    query: async () => [...files.values()],
    async get(url) {
      const current = files.get(fileOf(url));
      if (!current) throw new CalendarError(404, "Missing resource");
      return current;
    },
    async write(url, text, tag) {
      const file = fileOf(url);
      assert.equal(files.get(file)?.etag, tag);
      files.set(file, { file, text, etag: '"' + ++revision + '"' });
    },
  };
  const records = new Map();
  const claims = {
    readInternal: async key => records.get(key),
    async compareAndWriteInternal(key, expected, value) {
      if (records.get(key) !== expected) return { ok: false, current: records.get(key) };
      records.set(key, value);
      return { ok: true };
    },
  };
  function provider() {
    const cloud = new ICloudCalendar(undefined, "Europe/Copenhagen", () => new Date(), () => { throw Error("Unexpected network"); }, claims);
    cloud.session = async () => ({ calendars: [calendar], client });
    return cloud;
  }
  return { windows: provider(), phone: provider(), workspaceRequest };
}

const setup = fixture();
const reads = [], saves = [];
let selection = null, available = true, failed = false;
async function calendarRequest(op, input) {
  const { windows, workspaceRequest } = await setup;
  const { path, headers, body } = workspaceRequest(op, input);
  const { pathname, searchParams } = new URL(path, "https://fixture.invalid");
  if (op === "calendarSources") {
    assert.equal(path, "/calendar/calendars");
    const google = { id: "owner@example.test", primary: true, source: "google", name: "Personal", accessRole: "owner" };
    return { status: "ok", calendars: [google, ...available ? (await windows.list()).calendars : []] };
  }
  assert.equal(headers["X-Jarvis-iCloud-Series"], "1");
  if (op === "calendar") {
    const ids = searchParams.get("calendarIds")?.split(",") ?? ["primary"];
    reads.push(ids);
    if (!ids.includes(id)) return { events: [] };
    if (failed) return { events: [], failedCalendarIds: [id] };
    return windows.range(id, { from: new Date(searchParams.get("from")), to: new Date(searchParams.get("to")), seriesCapable: true });
  }
  const event = decodeURIComponent(pathname.split("/").pop());
  if (op === "calendarEvent") return windows.detail(searchParams.get("calendarId"), event, undefined, true);
  assert.equal(body.calendarId, id);
  saves.push({ event, scope: body.scope, tag: headers["If-Match"] });
  await windows.write(body.calendarId, event, body, headers["If-Match"], body.scope === "following", true);
  return { ok: true };
}

run({ name: "calendar-sources", native: true, timeout: 60000, workspace(op, input) {
  if (["calendarSources", "calendar", "calendarEvent", "saveEvent"].includes(op)) return calendarRequest(op, input);
  if (input?.key === "calendar-visibility") {
    assert.equal(input.owner, "Fixture");
    if (op === "saveLocal") selection = input.value;
    return selection;
  }
}}, async h => {
  const js = code => h.wc.executeJavaScript(code);
  const wait = (code, label) => h.until(() => js(code), label);
  const toggle = n => h.p("tap", ".jv-calsources label:nth-child(" + n + ") input");
  const visible = title => wait('[...document.querySelectorAll(".calendar-agenda .jv-dayrow b")].some(b=>b.textContent===' + JSON.stringify(title) + ')', title);
  const { phone } = await setup;
  const reread = async () => (await phone.range(id, { from: day(-9), to: day(17), seriesCapable: true })).events;
  async function edit(scope, title, expected) {
    const occurrence = (await reread())[1];
    await h.p("tap", ".calendar-agenda .jv-dayrow");
    await h.press("Edit event");
    await h.press(scope);
    await wait('document.querySelector("#event-title:enabled") && document.querySelector(".jv-evform__scope [aria-pressed=true]")?.textContent===' + JSON.stringify(scope), scope);
    await js('(()=>{const f=document.querySelector("#event-title");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(f,' + JSON.stringify(title) + ');f.dispatchEvent(new Event("input",{bubbles:true}));})()');
    await h.press("Save " + scope.toLowerCase());
    await visible(title);
    assert.deepEqual(saves.at(-1), { event: scope === "Entire series" ? occurrence.recurringEventId : occurrence.id,
      scope: scope === "This and following" ? "following" : undefined, tag: occurrence.etag });
    assert.deepEqual((await reread()).map(e => e.subject), expected);
    h.passed.push(scope + " saved, refreshed and read independently");
  }
  try {
    await h.press("Open Chat");
    await h.press("Expand to full app");
    await h.press("Calendar", ".jv-rail");
    await h.press("Calendars");
    await wait('document.querySelectorAll(".jv-calsources input:enabled").length===2', "authorized choices");
    assert.ok(reads.length && reads.every(ids => ids.join() === "primary"));
    await toggle(2);
    await visible("Weekly");
    await toggle(1);
    await visible("Weekly");
    assert.deepEqual(selection, [id]);
    await h.press("Tasks", ".jv-rail");
    await h.press("Calendar", ".jv-rail");
    await visible("Weekly");
    assert.deepEqual(reads.at(-1), [id]);
    if (!await js('document.querySelector(".jv-calsources input") !== null')) await h.press("Calendars");
    await edit("Entire series", "All", ["All", "All", "All", "All"]);
    await edit("This and following", "Later", ["All", "Later", "Later", "Later"]);
    await edit("This event", "Once", ["All", "Once", "Later", "Later"]);
    const event = (await reread())[1];
    await phone.write(id, event.id, { subject: "Phone edit", start: event.start, end: event.end, allDay: false }, event.etag, false, true);
    await h.press("Refresh calendars");
    await visible("Phone edit");
    assert.deepEqual((await reread()).map(e => e.subject), ["All", "Phone edit", "Later", "Later"]);
    h.passed.push("Another client's occurrence edit returns to the Windows list");
    failed = true;
    await h.press("Refresh calendars");
    await wait('document.body.innerText.includes("Incomplete calendar data")', "partial response");
    available = false;
    await h.press("Refresh calendars");
    await wait('document.body.innerText.includes("Some selected calendars are unavailable")', "missing source");
    assert.deepEqual(selection, [id]);
    assert.deepEqual(reads.at(-1), [id]);
    failed = false;
    available = true;
    await h.press("Refresh calendars");
    await visible("Phone edit");
    await toggle(2);
    await wait('document.body.innerText.includes("Choose a calendar")', "empty selection");
    assert.deepEqual(selection, []);
    assert.deepEqual(reads.at(-1), [id]);
    assert.equal(saves.length, 3);
    assert.equal(h.hidden().visibleWindows, 0);
    h.passed.push("Partial results, unavailable calendar, recovery and an empty selection keep the intended scope");
  } catch (error) {
    console.error(await js("document.body.innerText.slice(-1200) || document.body.outerHTML.slice(0,500)"));
    throw error;
  }
});
