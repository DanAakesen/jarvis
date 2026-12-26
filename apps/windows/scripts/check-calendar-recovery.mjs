// Offline recovery through the real React editor and local draft provider.
// Run from apps/windows with the repository's web (jsdom) and Windows dependencies.
import { calendarRecovery } from "../electron/calendar-recovery.mjs";
import { workspaceRequest } from "../electron/workspace-request.mjs";
import { JSDOM } from "jsdom";
import assert from "node:assert/strict";
import { build } from "vite";
import { setTimeout as sleep } from "node:timers/promises";

const entry = "calendar-probe.jsx";
const result = await build({ logLevel: "error", define: { "process.env.NODE_ENV": '"production"' }, plugins: [{
  name: "calendar-probe",
  resolveId(id) { if (id.endsWith(entry)) return process.cwd().replaceAll("\\", "/") + "/" + entry; },
  load(id) { if (id.endsWith("/" + entry)) return `
    import {createRoot} from "react-dom/client";
    import {EventDraft} from "./src/chat/EventDraft";
    import {useEventEditor} from "./src/chat/DesktopCalendar";
    function Editor() {return useEventEditor("Fixture","2026-04-06").editor;}
    export function mount() {
      const root = createRoot(document.querySelector("main"));
      root.render(<EventDraft owner="Fixture"><Editor/></EventDraft>);
      return () => root.unmount();
    }`; },
}], build: { write: false, sourcemap: false, lib: { entry, formats: ["iife"], name: "probe" } } });
const code = result[0].output.find(item => item.type === "chunk" && item.isEntry).code;
const event = { id: "icloud_1234567890abcdef_20260406T170000_swim", calendarId: "icloud:1234567890abcdef",
  source: "icloud", recurringEventId: "icloud_1234567890abcdef__swim", subject: "Weekly", location: "Hall",
  allDay: false, start: "2026-04-06T15:00:00Z", end: "2026-04-06T16:00:00Z", etag: '"v1"',
  editScopes: ["this","following","series"], canDelete: false };
const initial = { ...event, original: event, editScope: "this", fresh: false, start: "2026-04-06T17:00", end: "2026-04-06T18:00" };
const pending = { ...initial, subject: "Pending title", location: "Pool", editScope: "following", start: "2026-04-06T17:15" };
async function check(mode) {
  const { window } = new JSDOM("<main></main>", { runScripts: "outside-only", pretendToBeVisual: true, url: "https://fixture.invalid" });
  let local = { initial, draft: pending, pending: [] }, reads = 0;
  const writes = [];
  const recoveryMode = !["scope","reload"].includes(mode);
  const token = "b2".repeat(16);
  const uncertain = "The series may be partly changed. Check this and later dates in Apple Calendar before retrying the same edit.";
  let owner = { token: "synthetic" };
  const bridge = calendarRecovery(() => owner, async (_owner, method, path, body, headers) => {
    writes.push({ method, path, body, headers });
    if (method === "PATCH" && mode === "uncertain") {
      return Response.json({ code: "series_partly_changed", error: uncertain }, { status: 503 });
    }
    if (method === "PATCH") return Response.json({ code: "series_partly_changed", error: "Check Apple Calendar.",
      ...(mode === "legacy" ? {} : { keepOriginalToken: token }) }, { status: 503 });
    if (mode === "stale" || mode === "denied") throw Error(mode === "stale" ? "HTTP 409" : "HTTP 403");
    return Response.json({ resolution: "original_kept" });
  });
  window.jarvisWindow = { onConnectivity() {}, async workspace(op,input) {
    if (op === "loadLocal") return structuredClone(local);
    if (op === "saveLocal") { local = structuredClone(input.value); return; }
    if (op === "keepOriginalEvent") return bridge.keep(owner, input.offer);
    if (op === "saveEvent" && recoveryMode) return bridge.save(owner, workspaceRequest(op, input));
    if (op === "saveEvent") { writes.push(input); throw Error("Permission revoked"); }
    if (op === "calendarEvent") {
      if (input.id === event.recurringEventId) return { event: {
        ...event, id: input.id, recurringEventId: undefined, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=5"], editScopes: ["series"],
      } };
      if (recoveryMode) { reads++; return { event }; }
      if (++reads === 1) throw Error("Offline");
      return { event: { ...event, readOnly: reads === 2, editScopes: reads === 2 ? undefined : event.editScopes,
        etag: reads === 2 ? '"v2"' : '"v3"' } };
    }
    return {};
  }};
  const { mount } = window.eval(code + "\n;probe;");
  const field = () => window.document.querySelector("#event-title");
  const button = text => [...window.document.querySelectorAll("button")].find(b => b.textContent.trim() === text && !b.disabled);
  async function wait(fn) { for(let n=0;n<150;n++){ if(fn())return; await sleep(20); } throw Error(window.document.body.textContent); }
  let close = mount();
  try {
    await wait(() => button("Save this and following"));
    if (recoveryMode) {
      button("Save this and following").click();
      if (mode === "uncertain") {
        await wait(() => window.document.body.textContent.includes(uncertain));
        assert.ok(!button("Keep original"));
        assert.ok(button("Save this and following"));
        assert.equal(field().value, pending.subject);
      } else if (mode === "legacy") {
        await wait(() => button("Reload event"));
        assert.ok(!button("Keep original"));
      } else {
        await wait(() => button("Keep original"));
        assert.match(window.document.body.textContent, /Apple Calendar/);
        assert.equal(writes.length, 1);
        assert.ok(!JSON.stringify(local).includes(token));
        assert.ok(!window.document.body.textContent.includes(token));
        if (mode === "restart") {
          close();
          close = mount();
          await wait(() => button("Save this and following"));
        } else if (mode === "edit") {
          const title = field();
          Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(title, "Changed");
          title.dispatchEvent(new window.Event("input", { bubbles: true }));
          await wait(() => local.draft.subject === "Changed");
        } else {
          if (mode === "account") owner = { token: "other" };
          button("Keep original").click();
          if (mode === "keep") {
            await wait(() => reads === 1 && button("Discard") && window.document.body.textContent.includes("split was not applied"));
          } else await wait(() => button("Reload event"));
        }
        assert.ok(!button("Keep original"));
      }
      assert.equal(writes.length, ["keep","denied","stale"].includes(mode) ? 2 : 1);
      if (writes.length === 2) {
        const [patch, post] = writes;
        assert.equal(post.method, "POST");
        assert.equal(post.path, "/calendar/events/" + event.id + "/keep-original");
        assert.deepEqual(post.body, patch.body);
        assert.equal(post.body.scope, "following");
        assert.equal(post.body.calendarId, event.calendarId);
        assert.equal(post.headers["If-Match"], event.etag);
        assert.equal(post.headers["X-Jarvis-Recovery"], token);
        assert.equal(post.headers["X-Jarvis-iCloud-Series"], "1");
      }
      assert.equal(local.draft.subject, mode === "edit" ? "Changed" : pending.subject);
      assert.equal(local.draft.editScope, "following");
      assert.equal(local.draft.location, pending.location);
      assert.ok(!JSON.stringify(local).includes(token));
      console.log("passed", mode);
      return;
    }
    if (mode === "scope") {
      button("This event").click();
      await wait(() => button("Save this event"));
    } else {
      button("Save this and following").click();
      await wait(() => button("Reload event"));
      button("Reload event").click();
      await wait(() => button("Retry"));
      assert.equal(local.draft.subject, pending.subject);
      button("Retry").click();
      await wait(() => field()?.disabled && local?.draft?.readOnly);
      window.document.querySelector(".jv-scrim").click();
    }
    await sleep(50);
    assert.equal(field().value, pending.subject, mode);
    assert.equal(local.draft.subject, pending.subject);
    assert.equal(local.draft.location, pending.location);
    assert.equal(local.draft.start, pending.start);
    close();
    close = mount();
    await wait(() => field()?.value === pending.subject);
    assert.equal(writes.length, mode === "scope" ? 0 : 1);
    if (mode === "scope") {
      button("This and following").click();
      await wait(() => button("Save this and following"));
      assert.equal(field().value, pending.subject);
      button("Entire series").click();
      await wait(() => button("Save entire series"));
      assert.equal(local.draft.id, event.recurringEventId);
      assert.equal(local.draft.subject, pending.subject);
      close();
      close = mount();
      await wait(() => button("Save entire series"));
      button("This event").click();
      await wait(() => button("Save this event"));
      assert.equal(local.draft.id, event.id);
      assert.equal(local.draft.subject, pending.subject);
      assert.equal(local.draft.start, pending.start);
    } else {
      await wait(() => button("Reload event"));
      button("Reload event").click();
      await wait(() => button("Save this and following"));
      assert.equal(local.draft.etag, '"v3"');
      assert.equal(local.draft.subject, pending.subject);
      assert.equal(local.initial.subject, "Weekly");
      button("Save this and following").click();
      await wait(() => writes.length === 2 && button("Reload event") && button("Discard"));
      assert.equal(writes[1].etag, '"v3"');
      assert.equal(writes[1].id, event.id);
      assert.equal(writes[1].scope, "following");
      assert.equal(writes[1].subject, pending.subject);
      assert.equal(writes[1].location, pending.location);
    }
    button("Discard").click();
    await wait(() => !field() && !local);
    console.log("passed", mode);
  } finally { close(); window.close(); }
}
for (const mode of ["scope", "reload", "keep", "stale", "denied", "restart", "account", "edit", "legacy", "uncertain"]) {
  try { await check(mode); } catch (error) { console.error(error); process.exitCode = 1; }
}
