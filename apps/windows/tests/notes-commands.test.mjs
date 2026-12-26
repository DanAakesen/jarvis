import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ControlRefusal, controlLabel } from "../src/control/workspace-control.mjs";
import {
  GUIDED_NOTE_ERRORS,
  NOTE_COMMAND_ERRORS,
  appendNoteBody,
  buildNoteCommands,
  createGuidedNoteTracker,
  createNoteCommandTracker,
  documentNotesEnv,
  expectedSavePath,
  isNoteDraftDirty,
  replaceNoteBody,
  resolveGuidedNote,
  validateVaultNotePath,
} from "../src/control/note-commands.mjs";

const syntheticNote = (over = {}) => ({
  id: "Work/Sample.md",
  title: "Sample Plan",
  body: "First item\nSecond item",
  folder: "Work",
  sha: "sha-v1",
  parts: { head: "---\ntags: [sample]\n---\n" },
  ...over,
});

/** Mirrors the extended workspace-control registry (adds append/replace/save and noteCommands part). */
function createExtendedControl() {
  const validActions = new Set(["open", "select", "resume", "append", "replace", "save"]);
  const parts = new Map();
  let surface = "notes", account = "owner@example.test", seq = 0, fingerprint = "", refs = new Map();
  let published = { revision: "rev-0", surface: "notes", targets: [], recent: [] };

  function activeItems() {
    if (surface !== "notes") return [];
    const part = parts.get("noteCommands");
    if (!part || part.state?.modal) return [];
    return part.items.filter(item => validActions.has(item.action));
  }

  function update() {
    const items = activeItems();
    const next = JSON.stringify([account, surface, items.map(item => [item.key, controlLabel(item.label), item.action])]);
    if (next === fingerprint) return;
    fingerprint = next;
    seq += 1;
    refs = new Map();
    const targets = new Map();
    for (const item of items) {
      if (!refs.has(item.key)) refs.set(item.key, "ref-" + seq + "-" + (refs.size + 1));
      const ref = refs.get(item.key);
      const entry = targets.get(ref);
      if (entry) { if (!entry.actions.includes(item.action)) entry.actions.push(item.action); }
      else targets.set(ref, { ref, label: controlLabel(item.label), actions: [item.action] });
    }
    published = { revision: "rev-" + seq, surface, targets: [...targets.values()], recent: [] };
  }

  function state() {
    return {
      surface,
      screenPage: 0,
      parts: Object.fromEntries([...parts.entries()].map(([name, part]) => [name, part.state])),
    };
  }

  return {
    setSurface(next) { surface = next; update(); },
    setAccount(next) { account = next; update(); },
    publish(name, items, partState) { parts.set(name, { items, state: partState }); update(); },
    context() { return published; },
    state,
    execute(cmd) {
      if (cmd.revision !== published.revision) return { status: "refused", reason: "Stale revision." };
      const key = [...refs.entries()].find(([, ref]) => ref === cmd.ref)?.[0];
      const item = key && activeItems().find(entry => entry.key === key && entry.action === cmd.action);
      if (!item) return { status: "refused", reason: "Target not offered." };
      const before = state();
      try {
        item.run(cmd);
      } catch (error) {
        return {
          status: "refused",
          reason: error instanceof ControlRefusal && error.message ? error.message : "The action could not be started.",
        };
      }
      return {
        status: "started",
        check: () => item.check(state(), before),
      };
    },
  };
}

function makeHarness(initial = {}) {
  const control = createExtendedControl();
  const tracker = createNoteCommandTracker();
  const anchor = initial.anchor !== undefined ? initial.anchor : syntheticNote();
  const draft = initial.draft !== undefined ? initial.draft : (anchor ? { ...anchor } : null);
  const env = {
    surface: "notes",
    account: "owner@example.test",
    remote: true,
    connected: true,
    saving: false,
    modal: false,
    sheetVisible: true,
    anchor,
    draft,
    selectedId: draft?.id,
    hasEdit: false,
    queued: false,
    hasConflict: false,
    saveBlockedReason: "",
    expectedSavePath: expectedSavePath(draft, anchor),
    libraryRevision: 1,
    error: "",
    domBody: draft?.body ?? "",
    ...initial,
  };
  let committed = null;
  let live = { ...env, draftRev: 0 };
  const calls = { changes: [], saves: 0 };

  function publish() {
    control.setSurface(env.surface);
    control.setAccount(env.account);
    const snap = {
      ...env,
      expectedSavePath: env.expectedSavePath !== undefined ? env.expectedSavePath : expectedSavePath(env.draft, env.anchor),
    };
    const built = buildNoteCommands({
      snapshot: snap,
      tracker,
      getLive: () => live,
      getCommitted: () => committed,
      actions: {
        change: next => { calls.changes.push(next); },
        save: () => { calls.saves += 1; },
        domMatchesDraft: expectedBody => env.domBody === expectedBody,
      },
    });
    live = { ...snap, draftRev: built.state.draftRev };
    committed = built.committed;
    control.publish("noteCommands", built.items, built.state);
    return built;
  }

  publish();
  return { control, env, calls, publish, setLive: patch => { live = { ...live, ...patch }; } };
}

describe("note-commands text helpers", () => {
  it("appends with clean newline boundaries and rejects empty or control text", () => {
    assert.deepEqual(appendNoteBody("", "New line"), { ok: true, body: "New line" });
    assert.deepEqual(appendNoteBody("First", "Second"), { ok: true, body: "First\nSecond" });
    assert.deepEqual(appendNoteBody("First\n", "Second"), { ok: true, body: "First\nSecond" });
    assert.deepEqual(appendNoteBody("First\r\nSecond", "Third"), { ok: true, body: "First\r\nSecond\r\nThird" });
    assert.deepEqual(appendNoteBody("First", "\nSecond"), { ok: true, body: "First\nSecond" });
    assert.equal(appendNoteBody("First", "").ok, false);
    assert.equal(appendNoteBody("First", "   \n\t ").ok, false);
    assert.equal(appendNoteBody("First", "bad\u0000text").ok, false);
  });

  it("replaces an exact unique match literally and fails on empty, missing, ambiguous or overlapping matches", () => {
    assert.deepEqual(
      replaceNoteBody("Price: TBD\nNotes", "TBD", "$100 $& $1"),
      { ok: true, body: "Price: $100 $& $1\nNotes" },
    );
    assert.equal(replaceNoteBody("abc", "", "x").reason, NOTE_COMMAND_ERRORS.emptyMatch);
    assert.equal(replaceNoteBody("abc", "a", "").reason, NOTE_COMMAND_ERRORS.emptyReplacement);
    assert.equal(replaceNoteBody("abc", "missing", "x").reason, NOTE_COMMAND_ERRORS.missingMatch);
    assert.equal(replaceNoteBody("one two one", "one", "three").reason, NOTE_COMMAND_ERRORS.ambiguousMatch);
    assert.equal(replaceNoteBody("aaa", "aa", "b").reason, NOTE_COMMAND_ERRORS.ambiguousMatch);
    assert.equal(replaceNoteBody("abc", "abc", "abc").reason, NOTE_COMMAND_ERRORS.unchangedReplacement);
  });
});

describe("noteCommands offering, privacy and local revision token", () => {
  it("offers one shared-key entry only on Notes desktop without modal and excludes hidden data from key, label and state", () => {
    const h = makeHarness();
    const ctx = h.control.context();
    assert.equal(ctx.targets.length, 1);
    assert.deepEqual(ctx.targets[0].actions, ["append", "replace"]);

    const built = h.publish();
    assert.equal(built.items.length, 2);
    assert.equal(built.items[0].key, built.items[1].key);

    const serialized = JSON.stringify({
      keys: built.items.map(i => i.key),
      labels: built.items.map(i => i.label),
      state: built.state,
    });
    for (const secret of ["First item", "Second item", "Work/Sample.md", "sha-v1", "owner@example.test", "tags: [sample]"]) {
      assert.equal(serialized.includes(secret), false, `must not expose ${secret}`);
    }

    // Manual typing advances local draftRev and rotates control revision + ref.
    const rev1 = ctx.revision;
    const ref1 = ctx.targets[0].ref;
    h.env.draft = { ...h.env.draft, body: h.env.draft.body + "\nManual edit" };
    h.env.hasEdit = true;
    h.env.domBody = h.env.draft.body;
    h.publish();
    const ctx2 = h.control.context();
    assert.notEqual(ctx2.revision, rev1);
    assert.notEqual(ctx2.targets[0].ref, ref1);
    assert.deepEqual(ctx2.targets[0].actions, ["append", "replace", "save"]);

    // Off Notes desktop, modal open, hidden sheet, new unsaved draft, missing sha, or conflict offers nothing.
    for (const patch of [
      { surface: "home" },
      { surface: "widget" },
      { modal: true },
      { sheetVisible: false },
      { anchor: null },
      { anchor: { ...h.env.anchor, sha: "" } },
      { account: null },
      { saving: true },
      { hasConflict: true },
    ]) {
      const alt = makeHarness(patch);
      assert.equal(alt.control.context().targets.length, 0);
    }

    // Dirty draft without remote/online/title/valid lifts offers append+replace but not save.
    for (const patch of [
      { remote: false },
      { connected: false },
      { draft: { ...h.env.draft, title: "   " } },
      { saveBlockedReason: NOTE_COMMAND_ERRORS.saveBlocked },
    ]) {
      const alt = makeHarness({
        draft: { ...syntheticNote(), body: "Changed body" },
        hasEdit: true,
        ...patch,
      });
      assert.deepEqual(alt.control.context().targets[0].actions, ["append", "replace"]);
    }
  });
});

describe("noteCommands append and replace execution and verification", () => {
  it("appends through native draft change and only confirms once the matching draft commits", () => {
    const h = makeHarness();
    const ctx = h.control.context();
    const started = h.control.execute({
      revision: ctx.revision,
      ref: ctx.targets[0].ref,
      action: "append",
      text: "Third item",
    });
    assert.equal(started.status, "started");
    assert.equal(h.calls.changes.length, 1);
    assert.equal(h.calls.changes[0].body, "First item\nSecond item\nThird item");

    // Must not pass optimistically before React commits the draft change.
    assert.equal(started.check(), false);

    // Committing the exact matching draft confirms.
    h.env.draft = h.calls.changes[0];
    h.env.hasEdit = true;
    h.env.domBody = h.env.draft.body;
    h.publish();
    assert.equal(started.check(), true);
  });

  it("replaces once and fails immediately when a concurrent edit produces a different draft", () => {
    const h = makeHarness();
    const ctx = h.control.context();
    const started = h.control.execute({
      revision: ctx.revision,
      ref: ctx.targets[0].ref,
      action: "replace",
      match: "Second item",
      text: "Updated second item",
    });
    assert.equal(started.status, "started");
    assert.equal(h.calls.changes[0].body, "First item\nUpdated second item");

    // Concurrent manual typing overwrote the body with something else.
    h.env.draft = { ...h.env.draft, body: "First item\nDifferent manual text" };
    h.env.hasEdit = true;
    h.env.domBody = h.env.draft.body;
    h.publish();
    assert.equal(started.check(), NOTE_COMMAND_ERRORS.editInterrupted);
  });

  it("refuses stale draft or empty/ambiguous/missing replace without calling native change", () => {
    const h = makeHarness({ draft: syntheticNote({ body: "repeat\nrepeat" }), anchor: syntheticNote({ body: "repeat\nrepeat" }) });
    const ctx = h.control.context();

    const ambig = h.control.execute({
      revision: ctx.revision,
      ref: ctx.targets[0].ref,
      action: "replace",
      match: "repeat",
      text: "once",
    });
    assert.equal(ambig.status, "refused");
    assert.equal(ambig.reason, NOTE_COMMAND_ERRORS.ambiguousMatch);
    assert.equal(h.calls.changes.length, 0);

    // Simulate live race: modal opened between offer and run.
    h.setLive({ modal: true });
    const blocked = h.control.execute({
      revision: ctx.revision,
      ref: ctx.targets[0].ref,
      action: "append",
      text: "Extra",
    });
    assert.equal(blocked.status, "refused");
    assert.equal(blocked.reason, NOTE_COMMAND_ERRORS.modalOpen);
    assert.equal(h.calls.changes.length, 0);
  });
});

describe("noteCommands explicit save and native receipt verification", () => {
  it("verifies real native save receipt (reopened clean note with new sha and bumped revision) and rejects optimistic state", () => {
    const dirtyDraft = syntheticNote({ body: "First item\nSecond item\nSaved addition" });
    const h = makeHarness({ draft: dirtyDraft, hasEdit: true, domBody: dirtyDraft.body });
    const ctx = h.control.context();
    assert.deepEqual(ctx.targets[0].actions, ["append", "replace", "save"]);

    const started = h.control.execute({
      revision: ctx.revision,
      ref: ctx.targets[0].ref,
      action: "save",
    });
    assert.equal(started.status, "started");
    assert.equal(h.calls.saves, 1);

    // Not confirmed before saving starts or while saving is in flight (even during transient close).
    assert.equal(started.check(), false);
    h.env.saving = true;
    h.env.anchor = null;
    h.env.draft = null;
    h.publish();
    assert.equal(started.check(), false);

    // Optimistic clear without a new server sha must NOT confirm.
    const fakeClean = { ...dirtyDraft, sha: "sha-v1" };
    h.env.saving = false;
    h.env.libraryRevision = 2;
    h.env.hasEdit = false;
    h.env.anchor = fakeClean;
    h.env.draft = { ...fakeClean };
    h.publish();
    assert.equal(started.check(), NOTE_COMMAND_ERRORS.saveIncomplete);

    // Real native save receipt: new sha from server reopen + clean draft + bumped libraryRevision.
    const h2 = makeHarness({ draft: dirtyDraft, hasEdit: true, domBody: dirtyDraft.body });
    const ctx2 = h2.control.context();
    const run2 = h2.control.execute({ revision: ctx2.revision, ref: ctx2.targets[0].ref, action: "save" });
    h2.env.saving = true;
    h2.publish();
    assert.equal(run2.check(), false);

    const savedNote = { ...dirtyDraft, sha: "sha-v2" };
    h2.env.saving = false;
    h2.env.libraryRevision = 2;
    h2.env.hasEdit = false;
    h2.env.anchor = savedNote;
    h2.env.draft = { ...savedNote };
    h2.publish();
    assert.equal(run2.check(), true);
  });

  it("confirms pure folder move save when destination path matches receipt even if blob sha is unchanged", () => {
    const movedDraft = syntheticNote({ folder: "Personal" });
    const h = makeHarness({ draft: movedDraft, hasEdit: true, domBody: movedDraft.body });
    const ctx = h.control.context();
    const started = h.control.execute({ revision: ctx.revision, ref: ctx.targets[0].ref, action: "save" });
    h.env.saving = true;
    h.publish();

    const reopened = { ...movedDraft, id: "Personal/Sample.md", sha: "sha-v1" };
    h.env.saving = false;
    h.env.libraryRevision = 2;
    h.env.hasEdit = false;
    h.env.anchor = reopened;
    h.env.draft = { ...reopened };
    h.env.selectedId = reopened.id;
    h.publish();
    assert.equal(started.check(), true);
  });

  it("fails save immediately on conflict, offline queue, repeated error, account switch or note discard", () => {
    const makeSaveRun = () => {
      const dirtyDraft = syntheticNote({ body: "Changed" });
      const h = makeHarness({ draft: dirtyDraft, hasEdit: true, domBody: dirtyDraft.body });
      const ctx = h.control.context();
      const started = h.control.execute({ revision: ctx.revision, ref: ctx.targets[0].ref, action: "save" });
      h.env.saving = true;
      h.publish();
      return { h, started };
    };

    // 1. Conflict
    {
      const { h, started } = makeSaveRun();
      h.env.saving = false;
      h.env.hasConflict = true;
      h.publish();
      assert.equal(started.check(), NOTE_COMMAND_ERRORS.conflict);
    }

    // 2. Queued offline (not a server receipt)
    {
      const { h, started } = makeSaveRun();
      h.env.saving = false;
      h.env.connected = false;
      h.env.queued = true;
      h.publish();
      assert.equal(started.check(), NOTE_COMMAND_ERRORS.saveQueuedOffline);
    }

    // 3. Server error (including after an earlier identical error was cleared)
    {
      const dirtyDraft = syntheticNote({ body: "Changed" });
      const h = makeHarness({ draft: dirtyDraft, hasEdit: true, error: "Could not save" });
      const ctx = h.control.context();
      const started = h.control.execute({ revision: ctx.revision, ref: ctx.targets[0].ref, action: "save" });
      h.env.saving = true;
      h.env.error = "";
      h.publish();
      h.env.saving = false;
      h.env.error = "Could not save";
      h.publish();
      assert.equal(started.check(), NOTE_COMMAND_ERRORS.saveFailed);
    }

    // 4. Account switch mid-save
    {
      const { h, started } = makeSaveRun();
      h.env.account = "other@example.test";
      h.publish();
      assert.equal(started.check(), NOTE_COMMAND_ERRORS.accountChanged);
    }

    // 5. Note discarded/closed
    {
      const { h, started } = makeSaveRun();
      h.env.saving = false;
      h.env.libraryRevision = 2;
      h.env.hasEdit = false;
      h.env.anchor = null;
      h.env.draft = null;
      h.publish();
      assert.equal(started.check(), NOTE_COMMAND_ERRORS.saveNoteClosed);
    }
  });
});

describe("useGuidedNote pure path validation and resolver", () => {
  it("validates exact vault-relative .md paths and rejects unsafe or malformed paths", () => {
    assert.equal(validateVaultNotePath("Work/Sample.md"), "Work/Sample.md");
    assert.equal(validateVaultNotePath("Personal/Ærø plan.md"), "Personal/Ærø plan.md");
    assert.equal(validateVaultNotePath("Top.md"), "Top.md");

    for (const bad of [
      undefined, "", "   ", "Work/Sample", ".md", "Work/.md", "/Work/Sample.md", "Work/Sample.md/",
      "Work//Sample.md", "../Sample.md", "Work/../Sample.md", "./Sample.md", "Work\\Sample.md",
      "C:/Work/Sample.md", "file:///Sample.md", ".obsidian/app.md", "Work/.hidden.md",
      "Work/Sample.md?a=1", "Work/Sample.md#top", " Work/Sample.md", "Work/Sample\n.md",
      "Work/%2e%2e/Sample.md", "e\u0301.md", "x".repeat(178)+".md",
    ]) {
      assert.equal(validateVaultNotePath(bad), null, `expected invalid: ${String(bad)}`);
    }
  });

  function guidedSnap(over = {}) {
    return {
      surface: "notes",
      notesPageMounted: true,
      account: "owner@example.test",
      remote: true,
      loading: false,
      saving: false,
      modal: false,
      anchor: null,
      draft: null,
      items: [{ id: "Work/Sample.md" }, { id: "Personal/Other.md" }],
      activeDirty: false,
      targetEditAnchorNull: false,
      targetEditConflict: false,
      noteConflictId: null,
      errorTick: 0,
      ...over,
    };
  }

  it("opens once per request object identity, waits while pending, returns rendered element, and re-runs for a new request object", () => {
    const tracker = createGuidedNoteTracker();
    const opened = [];
    const sheetEl = { id: "sheet-1" };
    const req1 = { topic: "note", notePath: "Work/Sample.md" };

    // Pending while Notes page not mounted yet -> does not open prematurely.
    assert.equal(resolveGuidedNote({
      request: req1,
      snapshot: guidedSnap({ notesPageMounted: false }),
      tracker,
      actions: { open: p => opened.push(p), findRenderedNote: () => ({ count: 0, element: null }) },
    }), null);
    assert.deepEqual(opened, []);

    // First poll on Notes opens once via exact path and returns null while fetching.
    assert.equal(resolveGuidedNote({
      request: req1,
      snapshot: guidedSnap(),
      tracker,
      actions: { open: p => opened.push(p), findRenderedNote: () => ({ count: 0, element: null }) },
    }), null);
    assert.deepEqual(opened, ["Work/Sample.md"]);

    // Repeated 80ms polls with same request object never call open again.
    assert.equal(resolveGuidedNote({
      request: req1,
      snapshot: guidedSnap(),
      tracker,
      actions: { open: p => opened.push(p), findRenderedNote: () => ({ count: 0, element: null }) },
    }), null);
    assert.deepEqual(opened, ["Work/Sample.md"]);

    // Once exact note is open and rendered, returns the actual rendered element across scroll + highlight polls.
    const openNote = syntheticNote();
    const openSnap = guidedSnap({ anchor: openNote, draft: { ...openNote } });
    assert.equal(resolveGuidedNote({
      request: req1,
      snapshot: openSnap,
      tracker,
      actions: { open: p => opened.push(p), findRenderedNote: () => ({ count: 1, element: sheetEl }) },
    }), sheetEl);
    assert.equal(resolveGuidedNote({
      request: req1,
      snapshot: openSnap,
      tracker,
      actions: { open: p => opened.push(p), findRenderedNote: () => ({ count: 1, element: sheetEl }) },
    }), sheetEl);
    assert.deepEqual(opened, ["Work/Sample.md"]);

    // A brand-new request object with the same notePath starts fresh (opens once when closed).
    const req2 = { topic: "note", notePath: "Work/Sample.md" };
    assert.equal(resolveGuidedNote({
      request: req2,
      snapshot: guidedSnap(),
      tracker,
      actions: { open: p => opened.push(p), findRenderedNote: () => ({ count: 0, element: null }) },
    }), null);
    assert.deepEqual(opened, ["Work/Sample.md", "Work/Sample.md"]);
  });

  it("prevents hidden draft loss, ambiguous matches, non-exact casing and open/account failures", () => {
    const run = (request, snapshot, rendered = { count: 1, element: { id: "el" } }) => {
      const tracker = createGuidedNoteTracker();
      const opened = [];
      const result = resolveGuidedNote({
        request,
        snapshot,
        tracker,
        actions: { open: p => opened.push(p), findRenderedNote: () => rendered },
      });
      return { result, opened };
    };

    // Unsaved new note draft open -> refuses without opening.
    assert.throws(
      () => run({ notePath: "Work/Sample.md" }, guidedSnap({ anchor: null, draft: syntheticNote({ id: "new-1" }) })),
      { message: GUIDED_NOTE_ERRORS.dirtyDraft },
    );

    // Dirty existing edit on another note -> refuses without opening.
    const other = syntheticNote({ id: "Personal/Other.md" });
    assert.throws(
      () => run({ notePath: "Work/Sample.md" }, guidedSnap({ anchor: other, draft: { ...other, body: "edited" }, activeDirty: true })),
      { message: GUIDED_NOTE_ERRORS.dirtyDraft },
    );

    // Duplicate exact item -> ambiguous.
    assert.throws(
      () => run({ notePath: "Work/Sample.md" }, guidedSnap({ items: [{ id: "Work/Sample.md" }, { id: "Work/Sample.md" }] })),
      { message: GUIDED_NOTE_ERRORS.ambiguousNote },
    );

    // Wrong casing never fuzzy-matches.
    assert.throws(
      () => run({ notePath: "work/sample.md" }, guidedSnap()),
      { message: GUIDED_NOTE_ERRORS.notFound },
    );

    // Multiple rendered note sheets in DOM -> ambiguous view.
    const openNote = syntheticNote();
    assert.throws(
      () => run({ notePath: "Work/Sample.md" }, guidedSnap({ anchor: openNote, draft: { ...openNote } }), { count: 2, element: null }),
      { message: GUIDED_NOTE_ERRORS.ambiguousView },
    );

    // Open error on subsequent poll throws fixed openFailed reason.
    const tracker = createGuidedNoteTracker();
    const req = { notePath: "Work/Missing.md" };
    assert.equal(resolveGuidedNote({
      request: req,
      snapshot: guidedSnap(),
      tracker,
      actions: { open: () => {}, findRenderedNote: () => ({ count: 0, element: null }) },
    }), null);
    assert.throws(
      () => resolveGuidedNote({
        request: req,
        snapshot: guidedSnap({ errorTick: 1 }),
        tracker,
        actions: { open: () => {}, findRenderedNote: () => ({ count: 0, element: null }) },
      }),
      { message: GUIDED_NOTE_ERRORS.openFailed },
    );

    // Account change mid-open throws fixed accountChanged reason.
    const tracker2 = createGuidedNoteTracker();
    const req2 = { notePath: "Work/Sample.md" };
    resolveGuidedNote({
      request: req2,
      snapshot: guidedSnap(),
      tracker: tracker2,
      actions: { open: () => {}, findRenderedNote: () => ({ count: 0, element: null }) },
    });
    assert.throws(
      () => resolveGuidedNote({
        request: req2,
        snapshot: guidedSnap({ account: "other@example.test" }),
        tracker: tracker2,
        actions: { open: () => {}, findRenderedNote: () => ({ count: 0, element: null }) },
      }),
      { message: GUIDED_NOTE_ERRORS.accountChanged },
    );
  });

  it("checks DOM visibility and aria-label match strictly inside .jv-notes-page", () => {
    const makeSheet = ({ label = "Sample Plan", inert = false, value = "Hello", connected = true, rect = { left: 10, top: 10, right: 300, bottom: 400, width: 290, height: 390 } } = {}) => {
      const editor = { noteMarkdown: value };
      const sheet = {
        isConnected: connected,
        parentElement: null,
        getAttribute: name => (name === "aria-label" ? label : null),
        hasAttribute: name => (name === "inert" ? inert : false),
        getBoundingClientRect: () => rect,
        contains: node => node === sheet || node === editor,
        querySelector: sel => (sel === ".jv-note-editor" ? editor : null),
      };
      return sheet;
    };

    const sheet = makeSheet();
    const doc = {
      defaultView: {
        innerWidth: 1200,
        innerHeight: 800,
        getComputedStyle: () => ({ visibility: "visible", display: "block" }),
      },
      querySelector: sel => (sel === ".jv-notes-page" ? {} : null),
      querySelectorAll: sel => (sel === ".jv-notes-page form.jv-note-sheet" ? [sheet] : []),
      elementFromPoint: () => sheet,
    };

    const env = documentNotesEnv(doc);
    assert.equal(env.isNotesPageMounted(), true);
    assert.equal(env.isNoteSheetVisible(), true);
    assert.equal(env.domMatchesDraft("Hello"), true);
    assert.equal(env.domMatchesDraft("Other"), false);
    assert.deepEqual(env.findRenderedNoteSheet(syntheticNote()), { count: 1, element: sheet });
    assert.deepEqual(env.findRenderedNoteSheet(syntheticNote({ title: "Different" })), { count: 1, element: null });
    assert.equal(isNoteDraftDirty(syntheticNote({ body: "Edited" }), syntheticNote()), true);
    assert.equal(isNoteDraftDirty(syntheticNote(), syntheticNote()), false);
  });
});
