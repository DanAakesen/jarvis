import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspaceControl } from "../src/control/workspace-control.mjs";
import { change, defaultLayout, hideWidget, normalize, resize, restoreWidget, shownItems, span, titleOf } from "../src/home/home-layout.mjs";
import {
  buildLayoutCommands,
  documentLayoutEnv,
  findRemovableWidgets,
  findRestorableWidgets,
  findVisibleEditableWidgets,
  findWidgetRemoveButton,
  growHomeWidget,
  hasOverlap,
  isLayoutElementRendered,
  isSupportedHomeLayout,
  LAYOUT_COMMANDS_PART,
  layoutRevisionSignature,
  layoutSignature,
  parseWidgetKey,
  removeHomeWidget,
  removeKey,
  reorderHomeWidget,
  restoreHomeWidget,
  restoreKey,
  rotateLayoutToken,
  saveKey,
  shrinkHomeWidget,
  verifyLayoutChange,
  widgetDisplayName,
  widgetKey,
} from "../src/home/layout-commands.mjs";

const immediate = { valid: () => true, wait: async () => {} };

function fakeElement(id, {
  connected = true,
  visible = true,
  rendered = true,
  editable = true,
  dataWidget = null,
} = {}) {
  return {
    id,
    isConnected: connected,
    _visible: visible,
    _rendered: rendered,
    _editable: editable,
    hasAttribute: name => name === "data-widget" && dataWidget !== null,
    getAttribute: name => (name === "data-widget" ? dataWidget : null),
    contains: other => (other === null ? false : other?.id === id),
  };
}

/**
 * In-memory harness mirroring `useLayoutCommands` + `useControlPart(control, "layoutCommands", items, state)`.
 */
function createHarness({
  saved = defaultLayout(),
  draft = defaultLayout(),
  editing = true,
  visibleWidgets = null,
  renderedWidgets = null,
  editableWidgets = null,
  removableWidgets = null,
  addVisible = true,
  editVisible = true,
  saveVisible = true,
  modalOpen = false,
  saveBehavior = null,
  revealBehavior = null,
  domSync = null,
  publishHomePart = false,
} = {}) {
  const control = createWorkspaceControl();
  control.setSurface("home");

  const state = {
    saved,
    draft: editing ? draft : null,
    editing,
    saveError: "",
    saveErrorTick: 0,
    saveCalls: 0,
    draftUpdates: 0,
    visibleWidgets: visibleWidgets ? new Set(visibleWidgets) : null,
    renderedWidgets: renderedWidgets ? new Set(renderedWidgets) : null,
    editableWidgets: editableWidgets ? new Set(editableWidgets) : null,
    removableWidgets: removableWidgets ? new Set(removableWidgets) : null,
    addVisible,
    editVisible,
    saveVisible,
    modalOpen,
    homePartEditing: editing,
    revealCalls: /** @type {string[]} */ ([]),
    domHiddenOverrides: new Set(),
    domStaleSections: new Set(),
    rev: { token: 0, signature: "" },
  };

  const env = {
    widgetSection: widgetId => {
      const active = state.editing && state.draft ? state.draft : state.saved;
      const shown = active?.items?.find(item => item.id === widgetId && !item.hidden);
      if ((!shown && !state.domStaleSections.has(widgetId)) || state.domHiddenOverrides.has(widgetId)) return null;
      const rendered = state.renderedWidgets ? state.renderedWidgets.has(widgetId) : true;
      const visible = rendered && (state.visibleWidgets ? state.visibleWidgets.has(widgetId) : true);
      const editable = state.editableWidgets ? state.editableWidgets.has(widgetId) : state.editing;
      return fakeElement(`section:${widgetId}`, { visible, rendered, editable, dataWidget: widgetId });
    },
    removeButton: (section, _title) => {
      if (!state.editing) return null;
      const widgetId = section?.getAttribute("data-widget");
      if (!widgetId || !section?.isConnected) return null;
      if (state.removableWidgets && !state.removableWidgets.has(widgetId)) return null;
      return fakeElement(`remove:${widgetId}`, {
        visible: Boolean(section._visible),
        rendered: Boolean(section._rendered),
      });
    },
    addWidgetButton: () => (state.editing ? fakeElement("add-widget", { visible: state.addVisible, rendered: state.addVisible }) : null),
    editButton: () => (!state.editing ? fakeElement("edit-home", { visible: state.editVisible, rendered: state.editVisible }) : null),
    saveButton: () => (state.editing ? fakeElement("save", { visible: state.saveVisible, rendered: state.saveVisible }) : null),
    modalOpen: () => state.modalOpen,
    visible: element => Boolean(element?.isConnected && element._visible),
    rendered: element => Boolean(element?.isConnected && element._rendered),
    editable: section => Boolean(section?.isConnected && section._editable),
    reveal: (element, fallback) => {
      const id = element?.id ?? fallback?.id ?? "";
      state.revealCalls.push(id);
      if (revealBehavior) return revealBehavior(element, fallback, state);
      const widgetId = id.replace(/^(?:remove|section):/, "");
      if (state.visibleWidgets && widgetId) state.visibleWidgets.add(widgetId);
      if (element) element._visible = true;
      if (fallback) fallback._visible = true;
      return true;
    },
  };

  let lastBuilt = null;

  function publish() {
    const inEdit = Boolean(state.editing && state.draft);
    const activeLayout = inEdit ? state.draft : state.saved;
    const ready = Boolean(activeLayout && isSupportedHomeLayout(activeLayout) && !env.modalOpen());
    const visibleIds = inEdit && ready ? findVisibleEditableWidgets(env, state.draft).map(entry => entry.item.id) : [];
    const removableIds = ready ? findRemovableWidgets(env, activeLayout, { editing: inEdit }).map(entry => entry.item.id) : [];
    const restorableIds = ready ? findRestorableWidgets(env, activeLayout, { editing: inEdit }).map(entry => entry.item.id) : [];
    const nextSig = layoutRevisionSignature(inEdit, activeLayout, visibleIds, { removableIds, restorableIds });
    state.rev = rotateLayoutToken(state.rev, nextSig);

    const built = buildLayoutCommands({
      env,
      saved: state.saved,
      draft: state.draft,
      editing: state.editing,
      saveError: state.saveError,
      saveErrorTick: state.saveErrorTick,
      token: state.rev.token,
      getLive: () => ({
        editing: state.editing,
        saved: state.saved,
        draft: state.draft,
        saveError: state.saveError,
        saveErrorTick: state.saveErrorTick,
        token: state.rev.token,
      }),
      setDraft: next => {
        state.draftUpdates += 1;
        const prevLayout = state.editing && state.draft ? state.draft : state.saved;
        domSync?.(prevLayout, next, state);
        state.draft = next;
        state.editing = true;
        state.homePartEditing = true;
        queueMicrotask(publish);
      },
      saveLayout: next => {
        state.saveCalls += 1;
        if (saveBehavior) return saveBehavior(next, state, publish);
        state.saved = next;
        state.draft = null;
        state.editing = false;
        state.homePartEditing = false;
        state.saveError = "";
        queueMicrotask(publish);
        return true;
      },
      onSaveFailed: () => {
        state.saveErrorTick += 1;
        queueMicrotask(publish);
      },
    });
    lastBuilt = built;
    if (publishHomePart) {
      control.publish("home", state.homePartEditing ? [] : [{
        key: "home:edit",
        label: "Edit Home",
        action: "select",
        run: () => {},
        check: () => true,
      }], { editing: state.homePartEditing });
    }
    control.publish(LAYOUT_COMMANDS_PART, built.items, built.state);
    return built;
  }

  publish();
  return { control, state, env, publish, getLastBuilt: () => lastBuilt };
}

function findTarget(control, prefix) {
  const ctx = control.context();
  const target = ctx.targets.find(entry => entry.label.startsWith(prefix));
  assert.ok(target, `expected target starting with ${prefix}, got: ${ctx.targets.map(e => e.label).join(", ")}`);
  return { revision: ctx.revision, target };
}

test("publishes one shared widget key per visible editable widget, distinct remove targets, and one explicit save target", () => {
  const h = createHarness({
    visibleWidgets: ["activity", "calendar", "tasks"],
    editableWidgets: ["activity", "calendar", "usage"],
  });

  const built = h.getLastBuilt();
  const keysByWidget = new Map();
  for (const item of built.items) {
    const parsed = parseWidgetKey(item.key);
    if (parsed) {
      const list = keysByWidget.get(parsed.widgetId) ?? [];
      list.push(item);
      keysByWidget.set(parsed.widgetId, list);
    }
  }

  // Only activity and calendar are BOTH visible and editable; usage is below-fold editable (no false visible row!);
  // tasks is visible but non-editable.
  assert.deepEqual([...keysByWidget.keys()], ["activity", "calendar"]);
  assert.deepEqual(built.visibleWidgetIds, ["activity", "calendar"]);
  assert.deepEqual(built.removableWidgetIds, ["activity", "calendar", "usage"]);
  for (const [id, group] of keysByWidget) {
    assert.equal(new Set(group.map(item => item.key)).size, 1, `all actions for ${id} share one key`);
    assert.equal(new Set(group.map(item => item.action)).size, group.length, `one ControlItem per action for ${id}`);
  }

  const ctx = h.control.context();
  assert.equal(ctx.targets.length, 6, "2 visible editable widgets + 3 distinct remove targets + 1 explicit save target");
  assert.deepEqual(ctx.targets[0].actions, ["grow", "shrink", "move-before", "move-after"]);
  assert.deepEqual(ctx.targets[1].actions, ["grow", "shrink", "move-before", "move-after"]);
  assert.equal(ctx.targets[2].label, "Remove Activity widget from Home layout draft");
  assert.deepEqual(ctx.targets[2].actions, ["activate"]);
  assert.equal(ctx.targets[3].label, "Remove Calendar widget from Home layout draft");
  assert.deepEqual(ctx.targets[3].actions, ["activate"]);
  assert.equal(ctx.targets[4].label, "Remove Usage widget from Home layout draft");
  assert.deepEqual(ctx.targets[4].actions, ["activate"]);
  assert.equal(ctx.targets[5].label, "Save Home layout");
  assert.deepEqual(ctx.targets[5].actions, ["save"]);
});

test("single visible editable widget omits move actions because there is no visible sibling", () => {
  const h = createHarness({ visibleWidgets: ["calendar"], editableWidgets: ["calendar"] });
  const { target } = findTarget(h.control, "Home widget · Calendar");
  assert.deepEqual(target.actions, ["grow", "shrink"]);
});

test("Free grid grow and shrink verify underlying draft changes without overlap and never auto-save", async () => {
  const h = createHarness();
  const initialSavedSig = layoutSignature(h.state.saved);

  // Grow flush-right Notes widget (starts at x=19, w=6, h=8 -> must grow leftward from 'sw' without overlap).
  const beforeNotes = h.state.draft.items.find(item => item.id === "notes");
  const { revision: r1, target: notes } = findTarget(h.control, "Home widget · Notes");
  const growErr = await h.control.execute({ revision: r1, ref: notes.ref, action: "grow" }, immediate);
  assert.equal(growErr, "");
  assert.equal(h.state.saveCalls, 0, "grow must never auto-save");
  assert.equal(h.state.editing, true);
  assert.equal(layoutSignature(h.state.saved), initialSavedSig);
  assert.equal(hasOverlap(h.state.draft), false);

  const afterGrowNotes = h.state.draft.items.find(item => item.id === "notes");
  assert.ok(afterGrowNotes.w > beforeNotes.w && afterGrowNotes.h > beforeNotes.h);
  assert.ok(afterGrowNotes.x + afterGrowNotes.w - 1 <= h.state.draft.columns);

  // Shrink Calendar widget.
  const beforeCal = h.state.draft.items.find(item => item.id === "calendar");
  const { revision: r2, target: cal } = findTarget(h.control, "Home widget · Calendar");
  assert.notEqual(r2, r1, "revision rotated after layout mutation");
  const shrinkErr = await h.control.execute({ revision: r2, ref: cal.ref, action: "shrink" }, immediate);
  assert.equal(shrinkErr, "");
  assert.equal(h.state.saveCalls, 0, "shrink must never auto-save");
  assert.equal(hasOverlap(h.state.draft), false);

  const afterShrinkCal = h.state.draft.items.find(item => item.id === "calendar");
  assert.ok(afterShrinkCal.w < beforeCal.w && afterShrinkCal.h < beforeCal.h);
});

test("equal-column grids (2, 3, 4) support grow, shrink, move-before, and move-after", async () => {
  for (const grid of /** @type {const} */ ([2, 3, 4])) {
    const base = normalize({ ...defaultLayout(), grid });
    const h = createHarness({ saved: base, draft: base });

    const calBefore = h.state.draft.items.find(item => item.id === "calendar");
    const { revision: r1, target: cal } = findTarget(h.control, "Home widget · Calendar");
    assert.equal(await h.control.execute({ revision: r1, ref: cal.ref, action: "grow" }, immediate), "");
    const calGrown = h.state.draft.items.find(item => item.id === "calendar");
    assert.equal(calGrown.h, calBefore.h + 2);
    assert.equal(span(h.state.draft, calGrown), 24 / grid);

    const { revision: r2, target: cal2 } = findTarget(h.control, "Home widget · Calendar");
    assert.equal(await h.control.execute({ revision: r2, ref: cal2.ref, action: "shrink" }, immediate), "");
    assert.equal(h.state.draft.items.find(item => item.id === "calendar").h, calBefore.h);

    // Move Usage before Calendar.
    const { revision: r3, target: usage } = findTarget(h.control, "Home widget · Usage");
    const { target: cal3 } = findTarget(h.control, "Home widget · Calendar");
    assert.equal(
      await h.control.execute({ revision: r3, ref: usage.ref, action: "move-before", relativeRef: cal3.ref }, immediate),
      "",
    );
    const orderAfterBefore = shownItems(h.state.draft).map(item => item.id);
    assert.equal(orderAfterBefore.indexOf("usage"), orderAfterBefore.indexOf("calendar") - 1);

    // Move Activity after Notes.
    const { revision: r4, target: activity } = findTarget(h.control, "Home widget · Activity");
    const { target: notes } = findTarget(h.control, "Home widget · Notes");
    assert.equal(
      await h.control.execute({ revision: r4, ref: activity.ref, action: "move-after", relativeRef: notes.ref }, immediate),
      "",
    );
    const orderAfterMove = shownItems(h.state.draft).map(item => item.id);
    assert.equal(orderAfterMove.indexOf("activity"), orderAfterMove.indexOf("notes") + 1);
    assert.equal(h.state.saveCalls, 0);
  }
});

test("reordering adjacent widgets preserves intentional gaps outside the pair", () => {
  const initial = change(defaultLayout(), "usage", {x: 4, y: 80});
  const moved = reorderHomeWidget(initial, "tasks", "calendar", "before");
  assert.equal(moved.ok,true);
  assert.deepEqual(moved.layout.items.find(i=>i.id==="usage"),initial.items.find(i=>i.id==="usage"));
  assert.equal(hasOverlap(moved.layout),false);
});

test("Free grid move-before and move-after reorder exact reading order with zero overlap even after prior manual placement", async () => {
  // Start with a layout whose item array order differs from visual reading order, plus a hidden widget.
  let layout = defaultLayout();
  layout = change(layout, "tasks", { hidden: true });
  layout = change(layout, "usage", { x: 1, y: 1 });
  const h = createHarness({ saved: layout, draft: layout });

  const { revision: r1, target: notes } = findTarget(h.control, "Home widget · Notes");
  const { target: calendar } = findTarget(h.control, "Home widget · Calendar");
  assert.equal(
    await h.control.execute({ revision: r1, ref: notes.ref, action: "move-before", relativeRef: calendar.ref }, immediate),
    "",
  );
  assert.equal(hasOverlap(h.state.draft), false);
  const order1 = shownItems(h.state.draft).map(item => item.id);
  assert.equal(order1.indexOf("notes"), order1.indexOf("calendar") - 1);
  assert.equal(h.state.draft.items.find(item => item.id === "tasks").hidden, true);

  const { revision: r2, target: activity } = findTarget(h.control, "Home widget · Activity");
  const { target: factory } = findTarget(h.control, "Home widget · Factory");
  assert.equal(
    await h.control.execute({ revision: r2, ref: activity.ref, action: "move-after", relativeRef: factory.ref }, immediate),
    "",
  );
  assert.equal(hasOverlap(h.state.draft), false);
  const order2 = shownItems(h.state.draft).map(item => item.id);
  assert.equal(order2.indexOf("activity"), order2.indexOf("factory") + 1);
});

test("reorder rejects save target as relativeRef, self, hidden/offscreen sibling, and already-in-place no-ops", async () => {
  const base = change(defaultLayout(), "tasks", { hidden: true });
  const h = createHarness({ saved: base, draft: base, visibleWidgets: ["activity", "calendar", "notes"] });

  const { revision, target: notes } = findTarget(h.control, "Home widget · Notes");
  const { target: save } = findTarget(h.control, "Save Home layout");
  const { target: activity } = findTarget(h.control, "Home widget · Activity");
  const { target: calendar } = findTarget(h.control, "Home widget · Calendar");

  // Passing the Save target as relativeRef must be refused even though it lives in layoutCommands.
  const saveAsRel = await h.control.execute(
    { revision, ref: notes.ref, action: "move-before", relativeRef: save.ref },
    immediate,
  );
  assert.notEqual(saveAsRel, "");
  assert.equal(h.state.draftUpdates, 0);

  // Self-move refused.
  const selfMove = await h.control.execute(
    { revision, ref: notes.ref, action: "move-after", relativeRef: notes.ref },
    immediate,
  );
  assert.notEqual(selfMove, "");

  // Activity is already immediately before Calendar -> no-op refused.
  const alreadyBefore = await h.control.execute(
    { revision, ref: activity.ref, action: "move-before", relativeRef: calendar.ref },
    immediate,
  );
  assert.match(alreadyBefore, /already before/i);
  assert.equal(h.state.draftUpdates, 0);

  // Direct handler invocation with a hidden or offscreen sibling key or cross-token key is refused.
  const moveBeforeItem = h.getLastBuilt().items.find(
    item => item.key === widgetKey("notes", h.state.rev.token) && item.action === "move-before",
  );
  assert.throws(() => moveBeforeItem.run({ relativeKey: widgetKey("tasks", h.state.rev.token) }), /no longer visible/i);
  assert.throws(() => moveBeforeItem.run({ relativeKey: widgetKey("factory", h.state.rev.token) }), /no longer visible/i);
  assert.throws(() => moveBeforeItem.run({ relativeKey: widgetKey("activity", h.state.rev.token + 9) }), /changed/i);
  assert.throws(() => moveBeforeItem.run({ relativeKey: saveKey(h.state.rev.token) }), /another visible Home widget/i);
});

test("stale revision guard rotates token on layout changes, stays stable on unrelated re-publishes, and rejects stale commands", async () => {
  const h = createHarness();
  const initialToken = h.state.rev.token;
  const { revision: r1, target: cal1 } = findTarget(h.control, "Home widget · Calendar");
  const staleGrowItem = h.getLastBuilt().items.find(
    item => item.key === widgetKey("calendar", initialToken) && item.action === "grow",
  );

  // Unrelated re-publish (e.g. 60s Home clock tick) must NOT rotate token or revision.
  h.publish();
  assert.equal(h.state.rev.token, initialToken);
  assert.equal(h.control.context().revision, r1);

  // Mutating the draft rotates the local token and invalidates prior revision & handler closure.
  assert.equal(await h.control.execute({ revision: r1, ref: cal1.ref, action: "grow" }, immediate), "");
  assert.equal(h.state.rev.token, initialToken + 1);
  assert.notEqual(h.control.context().revision, r1);

  const staleRegistry = await h.control.execute({ revision: r1, ref: cal1.ref, action: "grow" }, immediate);
  assert.match(staleRegistry, /changed/i);

  const updatesBefore = h.state.draftUpdates;
  assert.throws(() => staleGrowItem.run({}), /changed/i);
  assert.equal(h.state.draftUpdates, updatesBefore);
});

test("explicit save target observes real save success and reports save failure without auto-saving", async () => {
  // 1. Successful save after a draft edit.
  const h = createHarness();
  const { revision: r1, target: cal } = findTarget(h.control, "Home widget · Calendar");
  assert.equal(await h.control.execute({ revision: r1, ref: cal.ref, action: "grow" }, immediate), "");
  const expectedDraftSig = layoutSignature(h.state.draft);
  assert.notEqual(layoutSignature(h.state.saved), expectedDraftSig);

  const { revision: r2, target: save } = findTarget(h.control, "Save Home layout");
  assert.equal(await h.control.execute({ revision: r2, ref: save.ref, action: "save" }, immediate), "");
  assert.equal(h.state.saveCalls, 1);
  assert.equal(h.state.editing, false);
  assert.equal(layoutSignature(h.state.saved), expectedDraftSig);
  assert.equal(
    h.control.context().targets.some(t => t.label.startsWith("Home widget · ") || t.label === "Save Home layout"),
    false,
    "edit-only geometry and save commands clear after save exits edit mode",
  );

  // 2. Failed save (including repeated identical saveError) surfaces the error and stays in edit mode.
  const failing = createHarness({
    saveBehavior: (_next, st, republish) => {
      st.saveError = "Could not save the layout on this PC.";
      queueMicrotask(republish);
      return false;
    },
  });
  const { revision: f1, target: fSave1 } = findTarget(failing.control, "Save Home layout");
  const err1 = await failing.control.execute({ revision: f1, ref: fSave1.ref, action: "save" }, immediate);
  assert.equal(err1, "Could not save the layout on this PC.");
  assert.equal(failing.state.editing, true);

  // Second consecutive failure with identical error string must still report failure promptly.
  const { revision: f2, target: fSave2 } = findTarget(failing.control, "Save Home layout");
  const err2 = await failing.control.execute({ revision: f2, ref: fSave2.ref, action: "save" }, immediate);
  assert.equal(err2, "Could not save the layout on this PC.");

  // 3. Save that returns true but exits edit mode without actually updating `saved` is NOT treated as success.
  const editedDraft = growHomeWidget(defaultLayout(), "calendar");
  assert.equal(editedDraft.ok, true);
  const cancelledInstead = createHarness({
    saved: defaultLayout(),
    draft: editedDraft.layout,
    saveBehavior: (_next, st, republish) => {
      st.draft = null;
      st.editing = false;
      queueMicrotask(republish);
      return true;
    },
  });
  const { revision: c1, target: cSave } = findTarget(cancelledInstead.control, "Save Home layout");
  const cancelErr = await cancelledInstead.control.execute({ revision: c1, ref: cSave.ref, action: "save" }, immediate);
  assert.match(cancelErr, /not saved/i);
});

test("refuses unsupported layouts, overlapping Free layouts, modal state, and unavailable edit entry outside edit mode", () => {
  // Outside edit mode -> no geometry or save targets; only draft Add/Remove activate targets when Edit Home is available.
  const idle = createHarness({ editing: false });
  assert.equal(
    idle.control.context().targets.some(t => t.label.startsWith("Home widget · ") || t.label === "Save Home layout"),
    false,
  );
  assert.equal(idle.control.context().targets.every(t => t.actions.length === 1 && t.actions[0] === "activate"), true);
  assert.equal(idle.control.context().targets.length, 8);

  // Outside edit mode without a visible Edit Home button -> no targets at all.
  const idleNoEdit = createHarness({ editing: false, editVisible: false });
  assert.equal(idleNoEdit.control.context().targets.length, 0);

  // Modal open -> no targets (in or outside edit mode).
  const modal = createHarness({ modalOpen: true });
  assert.equal(modal.control.context().targets.length, 0);
  const idleModal = createHarness({ editing: false, modalOpen: true });
  assert.equal(idleModal.control.context().targets.length, 0);

  // Unsupported grid mode (must NOT be silently normalized into "free").
  const badGrid = { ...defaultLayout(), grid: /** @type {any} */ (5) };
  assert.equal(isSupportedHomeLayout(badGrid), false);
  assert.equal(growHomeWidget(badGrid, "calendar").ok, false);
  assert.equal(shrinkHomeWidget(badGrid, "calendar").ok, false);
  assert.equal(reorderHomeWidget(badGrid, "calendar", "tasks", "before").ok, false);
  const hBadGrid = createHarness({ saved: badGrid, draft: badGrid });
  assert.equal(hBadGrid.control.context().targets.length, 0);
  const idleBadGrid = createHarness({ editing: false, saved: badGrid, draft: null });
  assert.equal(idleBadGrid.control.context().targets.length, 0);

  // Wrong column count.
  const badCols = { ...defaultLayout(), columns: 12 };
  assert.equal(isSupportedHomeLayout(badCols), false);

  // Overlapping Free-grid boxes refused.
  const overlapping = {
    ...defaultLayout(),
    items: defaultLayout().items.map(item =>
      item.id === "tasks" ? { ...item, x: 1, y: 5, w: 10, h: 8 } : item,
    ),
  };
  assert.equal(hasOverlap(overlapping), true);
  assert.equal(isSupportedHomeLayout(overlapping), false);
  const hOverlap = createHarness({ saved: overlapping, draft: overlapping });
  assert.equal(hOverlap.control.context().targets.length, 0);

  // Widgets at max/min bounds omit impossible resize actions and refuse direct resize.
  let extreme = defaultLayout();
  extreme = resize(extreme, "activity", "se", { w: 24, h: 24 });
  extreme = resize(extreme, "notes", "se", { w: 6, h: 2 });
  assert.equal(growHomeWidget(extreme, "activity").ok, false);
  assert.equal(shrinkHomeWidget(extreme, "notes").ok, false);
  const hExtreme = createHarness({ saved: extreme, draft: extreme });
  assert.equal(findTarget(hExtreme.control, "Home widget · Activity").target.actions.includes("grow"), false);
  assert.equal(findTarget(hExtreme.control, "Home widget · Notes").target.actions.includes("shrink"), false);
  assert.equal(verifyLayoutChange(extreme, extreme, { action: "grow", widgetId: "activity" }), false);
});

test("documentLayoutEnv checks scroll clipping, below-fold rendered controls, elementFromPoint, edit handles, Add/Save buttons, reveal, and modals", () => {
  const makeNode = ({
    tagName = "DIV",
    attrs = {},
    rect = { left: 0, top: 0, right: 300, bottom: 200, width: 300, height: 200 },
    textContent = "",
    disabled = false,
    children = [],
    parent = null,
    style = { visibility: "visible", display: "block" },
    matches = () => false,
    onScrollIntoView = null,
  } = {}) => {
    const node = {
      tagName,
      isConnected: true,
      disabled,
      textContent,
      parentElement: parent,
      _style: style,
      _rect: rect,
      _children: children,
      getAttribute: name => (name in attrs ? attrs[name] : null),
      hasAttribute: name => name in attrs,
      getBoundingClientRect: () => node._rect,
      scrollIntoView: options => onScrollIntoView?.(options, node),
      matches,
      contains(other) {
        if (!other) return false;
        if (other === this) return true;
        return this._children.some(child => child.contains(other));
      },
      closest(selector) {
        for (let cur = this; cur; cur = cur.parentElement) {
          if (selector === ".jv-home" && (cur.getAttribute("class") ?? "").split(/\s+/).includes("jv-home")) return cur;
        }
        return null;
      },
      querySelector(selector) {
        return this.querySelectorAll(selector)[0] ?? null;
      },
      querySelectorAll(selector) {
        const out = [];
        const walk = list => {
          for (const child of list) {
            const cls = (child.getAttribute("class") ?? "").split(/\s+/);
            const matched =
              (selector === "[data-widget]" && child.hasAttribute("data-widget")) ||
              (selector === ".jv-pagehead" && cls.includes("jv-pagehead")) ||
              (selector === ".jv-panel-tools" && cls.includes("jv-panel-tools")) ||
              (selector === ".jv-widget__grip" && cls.includes("jv-widget__grip")) ||
              (selector === ".jv-widget__size" && cls.includes("jv-widget__size")) ||
              (selector === "button" && child.tagName === "BUTTON");
            if (matched) out.push(child);
            walk(child._children);
          }
        };
        walk(this._children);
        return out;
      },
    };
    for (const child of children) child.parentElement = node;
    return node;
  };

  const grip = makeNode({
    tagName: "BUTTON",
    attrs: { class: "jv-widget__grip", "aria-label": "Move Calendar" },
    rect: { left: 260, top: 88, right: 284, bottom: 112, width: 24, height: 24 },
  });
  const visibleRemoveBtn = makeNode({
    tagName: "BUTTON",
    attrs: { class: "jv-icon-btn jv-icon-btn--sm", "aria-label": "Remove Calendar from Home", "data-tip": "Remove" },
    rect: { left: 288, top: 88, right: 312, bottom: 112, width: 24, height: 24 },
  });
  const visibleTools = makeNode({
    attrs: { class: "jv-panel-tools" },
    rect: { left: 240, top: 84, right: 316, bottom: 116, width: 76, height: 32 },
    children: [grip, visibleRemoveBtn],
  });
  const corner = makeNode({ tagName: "BUTTON", attrs: { class: "jv-widget__size" } });
  const visibleSection = makeNode({
    tagName: "SECTION",
    attrs: { "data-widget": "calendar" },
    rect: { left: 20, top: 80, right: 320, bottom: 280, width: 300, height: 200 },
    children: [visibleTools, corner],
  });

  const scrollCalls = [];
  let offscreenRemoveBtn;
  let offscreenSection;
  const offscreenGrip = makeNode({
    tagName: "BUTTON",
    attrs: { class: "jv-widget__grip", "aria-label": "Move Usage" },
    rect: { left: 260, top: 610, right: 284, bottom: 634, width: 24, height: 24 },
  });
  offscreenRemoveBtn = makeNode({
    tagName: "BUTTON",
    attrs: { class: "jv-icon-btn jv-icon-btn--sm", "aria-label": "Remove Usage from Home", "data-tip": "Remove" },
    rect: { left: 288, top: 610, right: 312, bottom: 634, width: 24, height: 24 },
    onScrollIntoView: options => {
      scrollCalls.push(options);
      offscreenSection._rect = { left: 20, top: 200, right: 320, bottom: 400, width: 300, height: 200 };
      offscreenRemoveBtn._rect = { left: 288, top: 208, right: 312, bottom: 232, width: 24, height: 24 };
    },
  });
  const offscreenTools = makeNode({
    attrs: { class: "jv-panel-tools" },
    rect: { left: 240, top: 604, right: 316, bottom: 638, width: 76, height: 34 },
    children: [offscreenGrip, offscreenRemoveBtn],
  });
  offscreenSection = makeNode({
    tagName: "SECTION",
    attrs: { "data-widget": "usage" },
    rect: { left: 20, top: 580, right: 320, bottom: 780, width: 300, height: 200 },
    children: [
      offscreenTools,
      makeNode({ tagName: "BUTTON", attrs: { class: "jv-widget__size" } }),
    ],
  });
  const readOnlySection = makeNode({
    tagName: "SECTION",
    attrs: { "data-widget": "notes" },
    rect: { left: 340, top: 80, right: 640, bottom: 280, width: 300, height: 200 },
  });
  const scroller = makeNode({
    attrs: { class: "jv-home" },
    rect: { left: 0, top: 60, right: 1000, bottom: 600, width: 1000, height: 540 },
    children: [visibleSection, offscreenSection, readOnlySection],
  });
  const editHomeBtn = makeNode({
    tagName: "BUTTON",
    textContent: " Edit Home ",
    rect: { left: 540, top: 12, right: 660, bottom: 44, width: 120, height: 32 },
  });
  const addBtn = makeNode({
    tagName: "BUTTON",
    textContent: " Add widget ",
    rect: { left: 680, top: 12, right: 800, bottom: 44, width: 120, height: 32 },
  });
  const saveBtn = makeNode({
    tagName: "BUTTON",
    textContent: " Save layout ",
    rect: { left: 820, top: 12, right: 940, bottom: 44, width: 120, height: 32 },
  });
  const head = makeNode({
    attrs: { class: "jv-pagehead" },
    rect: { left: 0, top: 0, right: 1000, bottom: 60, width: 1000, height: 60 },
    children: [editHomeBtn, addBtn, saveBtn],
  });
  const root = makeNode({
    attrs: { class: "jv-page jv-home-page is-editing" },
    rect: { left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600 },
    children: [head, scroller],
  });

  let modalVisible = false;
  const modalNode = makeNode({
    attrs: { "aria-modal": "true" },
    rect: { left: 200, top: 100, right: 800, bottom: 500, width: 600, height: 400 },
  });

  const doc = /** @type {any} */ ({
    defaultView: {
      innerWidth: 1000,
      innerHeight: 600,
      getComputedStyle: el => el._style,
    },
    querySelectorAll: selector => (selector.includes("aria-modal") && modalVisible ? [modalNode] : []),
    elementFromPoint: (x, y) => {
      if (modalVisible) return modalNode;
      for (const candidate of [editHomeBtn, addBtn, saveBtn, visibleRemoveBtn, offscreenRemoveBtn, visibleSection, readOnlySection, offscreenSection]) {
        const r = candidate.getBoundingClientRect();
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return candidate;
      }
      return null;
    },
  });

  const env = documentLayoutEnv(doc, () => /** @type {any} */ (root));
  assert.equal(env.visible(visibleSection), true);
  assert.equal(env.rendered(visibleSection), true);
  assert.equal(env.editable(visibleSection), true);
  assert.equal(env.removeButton(visibleSection, "Calendar"), visibleRemoveBtn);
  assert.equal(env.visible(visibleRemoveBtn), true);

  assert.equal(env.visible(offscreenSection), false, "only 20px of 200px widget peeks into .jv-home viewport");
  assert.equal(env.rendered(offscreenSection), true, "below-fold widget is still rendered in DOM");
  assert.equal(env.editable(offscreenSection), true);
  assert.equal(findWidgetRemoveButton(offscreenSection, "Usage"), offscreenRemoveBtn);
  assert.equal(env.rendered(offscreenRemoveBtn), true);
  assert.equal(env.visible(offscreenRemoveBtn), false, "below-fold Remove button is offscreen before reveal");

  assert.equal(env.reveal(offscreenRemoveBtn, offscreenSection), true);
  assert.deepEqual(scrollCalls, [{ block: "center", inline: "nearest", behavior: "instant" }]);
  assert.equal(env.visible(offscreenRemoveBtn), true, "Remove button becomes visible after reveal");
  assert.equal(env.visible(offscreenSection), true);

  assert.equal(env.visible(readOnlySection), true);
  assert.equal(env.editable(readOnlySection), false, "missing LayoutHandles grip/corner");
  assert.equal(env.removeButton(readOnlySection, "Notes"), null);
  assert.equal(env.editButton(), editHomeBtn);
  assert.equal(env.visible(editHomeBtn), true);
  assert.equal(env.addWidgetButton(), addBtn);
  assert.equal(env.visible(addBtn), true);
  assert.equal(env.saveButton(), saveBtn);
  assert.equal(env.visible(saveBtn), true);
  assert.equal(isLayoutElementRendered(doc, /** @type {any} */ (root), /** @type {any} */ (addBtn)), true);
  assert.equal(env.modalOpen(), false);

  modalVisible = true;
  assert.equal(env.modalOpen(), true);
});

test("draft-only remove and restore for below-fold Usage widget reveals controls, preserves Cancel, and persists only on Save", async () => {
  const h = createHarness({
    visibleWidgets: ["activity", "calendar", "tasks", "notes"],
    domSync: (prev, next, st) => {
      // Simulate restoring a widget below the fold (outside current viewport until revealed).
      for (const item of next.items) {
        const was = prev?.items?.find(entry => entry.id === item.id);
        if (was?.hidden && !item.hidden && st.visibleWidgets) {
          st.visibleWidgets.delete(item.id);
        }
      }
    },
  });
  const initialSavedSig = layoutSignature(h.state.saved);

  // Below-fold Usage is NOT falsely reported as visible, yet its Remove target IS available.
  assert.equal(h.getLastBuilt().visibleWidgetIds.includes("usage"), false);
  assert.equal(
    h.control.context().targets.some(t => t.label.startsWith("Home widget · Usage")),
    false,
    "below-fold widget must not create a false visible geometry row",
  );

  const { revision: r1, target: removeUsage } = findTarget(h.control, "Remove Usage widget from Home layout draft");
  assert.deepEqual(removeUsage.actions, ["activate"]);

  // Activating Remove reveals the below-fold Remove button, hides Usage in draft only (no deletion, no save).
  assert.equal(await h.control.execute({ revision: r1, ref: removeUsage.ref, action: "activate" }, immediate), "");
  assert.deepEqual(h.state.revealCalls, ["remove:usage"]);
  assert.equal(h.state.saveCalls, 0);
  assert.equal(h.state.editing, true);
  assert.equal(layoutSignature(h.state.saved), initialSavedSig, "saved layout must remain untouched until explicit Save");
  assert.equal(h.state.draft.items.length, 8, "hideWidget must not delete the widget from draft");
  assert.equal(h.state.draft.items.find(item => item.id === "usage").hidden, true);
  assert.equal(h.env.widgetSection("usage"), null, "DOM section unmounted after draft remove");
  assert.equal(h.control.context().targets.some(t => t.label === "Remove Usage widget from Home layout draft"), false);

  // Restore target is now offered and reveals newly mounted below-fold Usage during verification.
  const { revision: r2, target: addUsage } = findTarget(h.control, "Add Usage widget to Home layout draft");
  assert.notEqual(r2, r1);
  assert.deepEqual(addUsage.actions, ["activate"]);
  assert.equal(await h.control.execute({ revision: r2, ref: addUsage.ref, action: "activate" }, immediate), "");
  assert.deepEqual(h.state.revealCalls, ["remove:usage", "section:usage"]);
  assert.equal(h.state.saveCalls, 0);
  assert.equal(layoutSignature(h.state.saved), initialSavedSig);
  assert.equal(h.state.draft.items.find(item => item.id === "usage").hidden, false);
  assert.equal(hasOverlap(h.state.draft), false);
  assert.ok(h.env.widgetSection("usage")?.isConnected);

  // Removing again and cancelling discards the draft without touching saved.
  const { revision: r3, target: removeAgain } = findTarget(h.control, "Remove Usage widget from Home layout draft");
  assert.equal(await h.control.execute({ revision: r3, ref: removeAgain.ref, action: "activate" }, immediate), "");
  assert.equal(h.state.draft.items.find(item => item.id === "usage").hidden, true);
  h.state.draft = null;
  h.state.editing = false;
  h.publish();
  assert.equal(h.state.saved.items.find(item => item.id === "usage").hidden, false, "Cancel preserves saved layout");
  assert.equal(
    h.control.context().targets.some(t => t.label.startsWith("Home widget · ") || t.label === "Save Home layout"),
    false,
    "edit-only geometry and save targets clear after Cancel",
  );
  findTarget(h.control, "Remove Usage widget from Home layout draft");

  // Re-entering edit mode, removing Usage, and explicitly saving persists hidden=true.
  h.state.draft = h.state.saved;
  h.state.editing = true;
  h.publish();
  const { revision: r4, target: removeForSave } = findTarget(h.control, "Remove Usage widget from Home layout draft");
  assert.equal(await h.control.execute({ revision: r4, ref: removeForSave.ref, action: "activate" }, immediate), "");
  const { revision: r5, target: save } = findTarget(h.control, "Save Home layout");
  assert.equal(await h.control.execute({ revision: r5, ref: save.ref, action: "save" }, immediate), "");
  assert.equal(h.state.saveCalls, 1);
  assert.equal(h.state.editing, false);
  assert.equal(h.state.saved.items.find(item => item.id === "usage").hidden, true);
});

test("remove and restore use title and kind labels, preserve widget settings, handle last widget, and work across grid modes", async () => {
  // Custom settings + colliding title ("Usage" on Tasks widget) stay distinct and intact across remove -> restore.
  let custom = defaultLayout();
  custom = change(custom, "usage", {
    title: "AI Spend",
    chart: "line",
    w: 12,
    h: 10,
    parts: { spend: "area" },
    colours: { spend: 3 },
  });
  custom = change(custom, "tasks", { title: "Usage" });
  const beforeUsage = custom.items.find(item => item.id === "usage");

  const h = createHarness({ saved: custom, draft: custom });
  assert.equal(widgetDisplayName(beforeUsage), "AI Spend (Usage)");
  assert.equal(widgetDisplayName(custom.items.find(item => item.id === "tasks")), "Usage (Tasks)");

  const { revision: r1, target: removeSpend } = findTarget(h.control, "Remove AI Spend (Usage) widget from Home layout draft");
  findTarget(h.control, "Remove Usage (Tasks) widget from Home layout draft");
  assert.equal(await h.control.execute({ revision: r1, ref: removeSpend.ref, action: "activate" }, immediate), "");

  const hiddenUsage = h.state.draft.items.find(item => item.id === "usage");
  assert.equal(hiddenUsage.hidden, true);
  assert.equal(hiddenUsage.title, "AI Spend");
  assert.equal(hiddenUsage.chart, "line");
  assert.equal(hiddenUsage.w, 12);
  assert.equal(hiddenUsage.h, 10);
  assert.deepEqual(hiddenUsage.parts, { spend: "area" });
  assert.deepEqual(hiddenUsage.colours, { spend: 3 });

  const { revision: r2, target: addSpend } = findTarget(h.control, "Add AI Spend (Usage) widget to Home layout draft");
  assert.equal(await h.control.execute({ revision: r2, ref: addSpend.ref, action: "activate" }, immediate), "");
  const restoredUsage = h.state.draft.items.find(item => item.id === "usage");
  assert.equal(restoredUsage.hidden, false);
  assert.equal(restoredUsage.title, "AI Spend");
  assert.equal(restoredUsage.chart, "line");
  assert.equal(restoredUsage.w, 12);
  assert.equal(restoredUsage.h, 10);
  assert.deepEqual(restoredUsage.parts, { spend: "area" });
  assert.deepEqual(restoredUsage.colours, { spend: 3 });
  assert.equal(hasOverlap(h.state.draft), false);

  // Removing the last remaining widget leaves restore targets + Save available, and restoring works.
  let oneLeft = defaultLayout();
  for (const id of ["briefing", "activity", "calendar", "tasks", "notes", "factory", "mail"]) {
    oneLeft = hideWidget(oneLeft, id);
  }
  const hLast = createHarness({ saved: oneLeft, draft: oneLeft });
  const { revision: rl1, target: removeLast } = findTarget(hLast.control, "Remove Usage widget from Home layout draft");
  assert.equal(await hLast.control.execute({ revision: rl1, ref: removeLast.ref, action: "activate" }, immediate), "");
  assert.equal(shownItems(hLast.state.draft).length, 0);
  assert.equal(hLast.getLastBuilt().removableWidgetIds.length, 0);
  assert.equal(hLast.getLastBuilt().restorableWidgetIds.length, 8);
  const { revision: rl2, target: restoreUsage } = findTarget(hLast.control, "Add Usage widget to Home layout draft");
  assert.equal(await hLast.control.execute({ revision: rl2, ref: restoreUsage.ref, action: "activate" }, immediate), "");
  assert.deepEqual(shownItems(hLast.state.draft).map(item => item.id), ["usage"]);

  // Equal-column grids (2, 3, 4) preserve other widgets' order across remove & restore via shared helpers.
  for (const grid of /** @type {const} */ ([2, 3, 4])) {
    const base = normalize({ ...defaultLayout(), grid });
    const removed = removeHomeWidget(base, "tasks");
    assert.equal(removed.ok, true);
    assert.deepEqual(
      shownItems(removed.layout).map(i => i.id),
      shownItems(base).map(i => i.id).filter(id => id !== "tasks"),
    );
    assert.equal(layoutSignature(removed.layout), layoutSignature(hideWidget(base, "tasks")));
    const restored = restoreHomeWidget(removed.layout, "tasks");
    assert.equal(restored.ok, true);
    assert.equal(layoutSignature(restored.layout), layoutSignature(restoreWidget(removed.layout, "tasks")));
    assert.equal(removeHomeWidget(removed.layout, "tasks").ok, false);
    assert.equal(restoreHomeWidget(base, "tasks").ok, false);
  }
});

test("remove and restore guard native control availability, reveal failure, DOM sync, duplicate execution, stale refs, and relativeRef", async () => {
  // Missing native Remove control omits that widget's Remove target; unavailable Add widget omits Restore targets.
  const base = hideWidget(defaultLayout(), "factory");
  const h = createHarness({
    saved: base,
    draft: base,
    removableWidgets: ["activity", "calendar"],
    addVisible: false,
  });
  assert.deepEqual(h.getLastBuilt().removableWidgetIds, ["activity", "calendar"]);
  assert.deepEqual(h.getLastBuilt().restorableWidgetIds, []);
  assert.equal(h.control.context().targets.some(t => t.label.includes("Remove Usage")), false);
  assert.equal(h.control.context().targets.some(t => t.label.includes("Add Factory")), false);

  // Enabling Add widget rotates the local token and publishes Restore Factory.
  const tokenBeforeAdd = h.state.rev.token;
  h.state.addVisible = true;
  h.publish();
  assert.equal(h.state.rev.token, tokenBeforeAdd + 1);
  assert.deepEqual(h.getLastBuilt().restorableWidgetIds, ["factory"]);
  assert.equal(parseWidgetKey(removeKey("activity", h.state.rev.token)), null);
  assert.equal(parseWidgetKey(restoreKey("factory", h.state.rev.token)), null);

  // Reorder refuses Remove and Restore targets as relativeRef.
  const { revision: rRel, target: cal } = findTarget(h.control, "Home widget · Calendar");
  const { target: remAct } = findTarget(h.control, "Remove Activity widget from Home layout draft");
  const { target: addFac } = findTarget(h.control, "Add Factory widget to Home layout draft");
  assert.notEqual(
    await h.control.execute({ revision: rRel, ref: cal.ref, action: "move-before", relativeRef: remAct.ref }, immediate),
    "",
  );
  assert.notEqual(
    await h.control.execute({ revision: rRel, ref: cal.ref, action: "move-before", relativeRef: addFac.ref }, immediate),
    "",
  );
  assert.equal(h.state.draftUpdates, 0);

  // Synchronous duplicate execution of the exact same remove closure refuses the second call.
  const removeActItem = h.getLastBuilt().items.find(item => item.key === removeKey("activity", h.state.rev.token));
  removeActItem.run({});
  assert.equal(h.state.draftUpdates, 1);
  assert.throws(() => removeActItem.run({}), /already executed/i);
  assert.equal(h.state.draftUpdates, 1);

  // Wait for queued microtask publish; prior revision is now stale and rejected.
  await Promise.resolve();
  const staleErr = await h.control.execute({ revision: rRel, ref: remAct.ref, action: "activate" }, immediate);
  assert.match(staleErr, /changed/i);

  // Below-fold Remove refuses without mutating draft when reveal cannot uncover the Remove button.
  const blocked = createHarness({
    visibleWidgets: ["activity", "calendar"],
    revealBehavior: () => false,
  });
  const { revision: rb, target: remUsageBlocked } = findTarget(blocked.control, "Remove Usage widget from Home layout draft");
  const blockedErr = await blocked.control.execute({ revision: rb, ref: remUsageBlocked.ref, action: "activate" }, immediate);
  assert.match(blockedErr, /reveal/i);
  assert.equal(blocked.state.draftUpdates, 0);
  assert.equal(blocked.state.draft.items.find(item => item.id === "usage").hidden, false);

  // DOM verification fails if a removed widget stays mounted in the DOM or a restored widget never mounts.
  const boundedClock = (ticks = 4) => {
    let remaining = ticks;
    return { valid: () => remaining-- > 0, wait: async () => {} };
  };
  const staleRemoveDom = createHarness({
    domSync: (_prev, _next, st) => { st.domStaleSections.add("usage"); },
  });
  const { revision: rs1, target: remStale } = findTarget(staleRemoveDom.control, "Remove Usage widget from Home layout draft");
  const staleRemoveErr = await staleRemoveDom.control.execute(
    { revision: rs1, ref: remStale.ref, action: "activate" },
    boundedClock(),
  );
  assert.notEqual(staleRemoveErr, "");

  const missingRestoreDom = createHarness({
    saved: hideWidget(defaultLayout(), "usage"),
    draft: hideWidget(defaultLayout(), "usage"),
    domSync: (_prev, _next, st) => { st.domHiddenOverrides.add("usage"); },
  });
  const { revision: rs2, target: addMissing } = findTarget(missingRestoreDom.control, "Add Usage widget to Home layout draft");
  const missingRestoreErr = await missingRestoreDom.control.execute(
    { revision: rs2, ref: addMissing.ref, action: "activate" },
    boundedClock(),
  );
  assert.notEqual(missingRestoreErr, "");
});

test("all Home widget remove and restore targets stay well within the 40-target workspace control cap", () => {
  const mixed = hideWidget(hideWidget(defaultLayout(), "factory"), "usage");
  const h = createHarness({ saved: mixed, draft: mixed });

  // Simulate rail (5), Home chart pickers (8), and Edit Home header screen controls (8) alongside layoutCommands.
  h.control.publish("rail", Array.from({ length: 5 }, (_, i) => ({
    key: `rail:${i}`, label: `Rail ${i}`, action: "navigate", run: () => {}, check: () => true,
  })));
  h.control.publish("home", Array.from({ length: 8 }, (_, i) => ({
    key: `home:chart:${i}`, label: `Chart picker ${i}`, action: "select", run: () => {}, check: () => true,
  })));
  h.control.publish("screen", Array.from({ length: 8 }, (_, i) => ({
    key: `screen:btn:${i}`, label: `Header control ${i}`, action: "select", run: () => {}, check: () => true,
  })));

  const ctx = h.control.context();
  assert.ok(ctx.targets.length <= 40, `expected <= 40 targets, got ${ctx.targets.length}`);
  assert.equal(ctx.targets.filter(t => t.label.startsWith("Remove ") && t.label.endsWith("from Home layout draft")).length, 6);
  assert.equal(ctx.targets.filter(t => t.label.startsWith("Add ") && t.label.endsWith("to Home layout draft")).length, 2);
  assert.ok(ctx.targets.some(t => t.label === "Save Home layout"));
  for (const id of ["activity", "calendar", "tasks", "notes", "factory", "usage"]) {
    const labelName = titleOf(mixed.items.find(item => item.id === id));
    assert.ok(
      ctx.targets.some(t => t.label === `Remove ${labelName} widget from Home layout draft`
        || t.label === `Add ${labelName} widget to Home layout draft`),
      `expected management target for ${id}`,
    );
  }
});

test("ordinary Home exposes draft Add/Remove activate targets that atomically enter Edit Home and stage one change without saving", async () => {
  // Start on ordinary Home (outside Edit Home) with Usage shown below the fold and Factory hidden with custom settings.
  let saved = change(defaultLayout(), "factory", { title: "Build Queue", chart: "table", w: 12, h: 10 });
  saved = hideWidget(saved, "factory");
  const initialSavedSig = layoutSignature(saved);

  const h = createHarness({
    saved,
    draft: null,
    editing: false,
    visibleWidgets: ["activity", "calendar", "tasks", "notes"],
    publishHomePart: true,
    domSync: (prev, next, st) => {
      for (const item of next.items) {
        const was = prev?.items?.find(entry => entry.id === item.id);
        if (was?.hidden && !item.hidden && st.visibleWidgets) {
          st.visibleWidgets.delete(item.id);
        }
      }
    },
  });

  // Ordinary Home offers Add/Remove activate targets (including below-fold Usage) with zero geometry/save targets and zero false visible rows.
  assert.equal(h.state.editing, false);
  assert.deepEqual(h.getLastBuilt().visibleWidgetIds, []);
  assert.equal(h.control.context().targets.some(t => t.label.startsWith("Home widget · ") || t.label === "Save Home layout"), false);
  findTarget(h.control, "Edit Home");
  const { revision: r1, target: removeUsage } = findTarget(h.control, "Remove Usage widget from Home layout draft");
  findTarget(h.control, "Add Build Queue (Factory) widget to Home layout draft");
  assert.deepEqual(removeUsage.actions, ["activate"]);

  // Executing Remove from ordinary Home atomically enters Edit Home and stages only Usage hidden, without saving.
  assert.equal(await h.control.execute({ revision: r1, ref: removeUsage.ref, action: "activate" }, immediate), "");
  assert.equal(h.state.editing, true);
  assert.equal(h.state.draftUpdates, 1);
  assert.equal(h.state.saveCalls, 0);
  assert.equal(layoutSignature(h.state.saved), initialSavedSig, "saved layout must remain untouched until explicit Save");
  assert.equal(h.state.draft.items.length, 8);
  assert.equal(h.state.draft.items.find(item => item.id === "usage").hidden, true);
  assert.equal(h.state.draft.items.find(item => item.id === "factory").hidden, true);
  assert.equal(hasOverlap(h.state.draft), false);
  assert.equal(h.env.widgetSection("usage"), null);
  // Existing edit-mode controls (geometry, restore, Save Home layout) are now active.
  findTarget(h.control, "Home widget · Activity");
  findTarget(h.control, "Add Usage widget to Home layout draft");
  findTarget(h.control, "Save Home layout");

  // Cancel returns to ordinary Home with saved layout untouched.
  h.state.draft = null;
  h.state.editing = false;
  h.state.homePartEditing = false;
  h.publish();
  assert.equal(layoutSignature(h.state.saved), initialSavedSig);
  assert.equal(h.state.saved.items.find(item => item.id === "usage").hidden, false);

  // Executing Add (restore) from ordinary Home atomically enters Edit Home, stages only Factory restored, preserves settings, reveals below-fold widget, and never saves.
  const { revision: r2, target: addFactory } = findTarget(h.control, "Add Build Queue (Factory) widget to Home layout draft");
  assert.deepEqual(addFactory.actions, ["activate"]);
  assert.equal(await h.control.execute({ revision: r2, ref: addFactory.ref, action: "activate" }, immediate), "");
  assert.equal(h.state.editing, true);
  assert.equal(h.state.saveCalls, 0);
  assert.equal(layoutSignature(h.state.saved), initialSavedSig);
  const restoredFactory = h.state.draft.items.find(item => item.id === "factory");
  assert.equal(restoredFactory.hidden, false);
  assert.equal(restoredFactory.title, "Build Queue");
  assert.equal(restoredFactory.chart, "table");
  assert.equal(restoredFactory.w, 12);
  assert.equal(restoredFactory.h, 10);
  assert.equal(h.state.draft.items.find(item => item.id === "usage").hidden, false);
  assert.equal(hasOverlap(h.state.draft), false);
  assert.deepEqual(h.state.revealCalls, ["section:factory"]);
  assert.ok(h.env.widgetSection("factory")?.isConnected);

  // Stale revision from ordinary Home is rejected once in Edit Home.
  assert.match(await h.control.execute({ revision: r2, ref: addFactory.ref, action: "activate" }, immediate), /changed/i);

  // Verification fails if Edit Home chrome does not render after invoking an ordinary-Home target.
  const boundedClock = (ticks = 4) => {
    let remaining = ticks;
    return { valid: () => remaining-- > 0, wait: async () => {} };
  };
  const noEditChrome = createHarness({ editing: false, saveVisible: false, addVisible: false });
  const { revision: r3, target: remNoChrome } = findTarget(noEditChrome.control, "Remove Usage widget from Home layout draft");
  const chromeErr = await noEditChrome.control.execute(
    { revision: r3, ref: remNoChrome.ref, action: "activate" },
    boundedClock(),
  );
  assert.notEqual(chromeErr, "");

  // Duplicate / race guard: invoking two idle commands from the same snapshot executes only the first.
  const race = createHarness({ editing: false });
  const idleItems = race.getLastBuilt().items;
  const remUsageItem = idleItems.find(item => item.key === removeKey("usage", race.state.rev.token));
  const remTasksItem = idleItems.find(item => item.key === removeKey("tasks", race.state.rev.token));
  remUsageItem.run({});
  assert.equal(race.state.draftUpdates, 1);
  assert.throws(() => remUsageItem.run({}), /already executed/i);
  assert.throws(() => remTasksItem.run({}), /changed/i);
  assert.equal(race.state.draftUpdates, 1);
  assert.equal(race.state.saveCalls, 0);
});
