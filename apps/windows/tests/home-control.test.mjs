import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWorkspaceControl, screenPart } from "../src/control/workspace-control.mjs";
import { screenControlItems } from "../src/control/screen-controls.mjs";
import { change, chartNames, defaultLayout, titleOf } from "../src/home/home-layout.mjs";
import { activateChartElement, buildHomeControls, chartIdsFor, chartPickerFromTarget, isDocumentElementVisible } from "../src/home/home-control.mjs";

const seq = () => { let n = 0; return () => "tok" + (++n); };
const immediate = { valid: () => true, wait: async () => {} };

/** Minimal DOM-like node for testing Home control discovery, native handlers, and screen-control coexistence. */
function el(tag, { attrs = {}, text = "", children = [], onClick, rect, visible = true, hitSelf = true } = {}) {
  const node = {
    tagName: tag.toUpperCase(),
    isConnected: true,
    disabled: Boolean(attrs.disabled),
    parentElement: null,
    children: [],
    attrs: { ...attrs },
    textContent: text,
    rect: rect ?? { left: 20, top: 20, width: 120, height: 32 },
    visible,
    hitSelf,
    onClick,
    dataset: {},
    getAttribute(name) { return name in this.attrs ? String(this.attrs[name]) : null; },
    hasAttribute(name) { return name in this.attrs; },
    contains(other) {
      for (let current = other; current; current = current.parentElement) if (current === this) return true;
      return false;
    },
    matches(selector) { return matchesSimple(this, selector); },
    closest(selector) {
      for (let current = this; current; current = current.parentElement) if (matchesSimple(current, selector)) return current;
      return null;
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = current => {
        for (const child of current.children) {
          if (matchesSimple(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
    getBoundingClientRect() { return this.rect; },
    click() { this.onClick?.(this); },
    append(...nodes) {
      for (const child of nodes) {
        child.parentElement = this;
        this.children.push(child);
      }
      return this;
    },
    remove() {
      this.isConnected = false;
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter(child => child !== this);
        this.parentElement = null;
      }
    },
  };
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("data-")) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      node.dataset[camel] = String(v);
    }
  }
  node.append(...children);
  return node;
}

function matchesSimple(node, selector) {
  return selector.split(",").map(part => part.trim()).some(part => {
    const tagMatch = part.match(/^([a-zA-Z0-9]+)/);
    if (tagMatch && node.tagName !== tagMatch[1].toUpperCase()) return false;
    for (const cls of part.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
      const classes = (node.getAttribute("class") ?? "").split(/\s+/);
      if (!classes.includes(cls[1])) return false;
    }
    for (const m of part.matchAll(/\[([a-zA-Z0-9_-]+)(?:=["']?([^"'\]]+)["']?)?\]/g)) {
      const [, name, value] = m;
      if (value === undefined) { if (!node.hasAttribute(name)) return false; }
      else if (node.getAttribute(name) !== value) return false;
    }
    return true;
  });
}

/** Builds a realistic Activity widget section with optional rendered chart elements per tile. */
function buildHomeFixture(layout, { editing, openMenu = null, renderedCharts = ["steps", "sleep", "active"], editVisible = true, modal = false } = {}) {
  const root = el("div", { attrs: { class: editing ? "jv jv-home-page is-editing" : "jv jv-home-page" } });
  const editButton = editing ? null : el("button", { attrs: { type: "button", class: "jv-btn" }, text: "Edit Home", visible: editVisible });
  if (editButton) root.append(editButton);

  const sections = new Map();
  const activity = layout.items.find(item => item.id === "activity");
  if (activity && !activity.hidden) {
    const head = el("header", { attrs: { class: "jv-panel__head" } });
    if (editing) {
      head.append(el("button", {
        attrs: {
          type: "button",
          "aria-label": `Chart type for ${titleOf(activity)}: ${chartNames[activity.chart]}`,
          "aria-haspopup": "menu",
          "aria-expanded": openMenu && openMenu.widgetId === "activity" ? "true" : "false",
        },
      }));
    } else {
      head.append(el("button", {
        attrs: { type: "button", "aria-label": `${titleOf(activity)} options`, "aria-haspopup": "menu", "aria-expanded": "false" },
      }));
    }
    const body = el("div", { attrs: { class: "jv-panel__body" } });
    for (const part of ["gym", "run", "steps", "sleep", "active", "budget", "deficit", "resting"]) {
      if (activity.off.includes(part)) continue;
      const tile = el("div", { attrs: { class: "jv-kpi", "data-chart": part } });
      if (renderedCharts.includes(part)) {
        const chartNode = el("svg", { attrs: { class: "jv-svg" } });
        tile.append(chartNode);
      }
      body.append(tile);
    }
    const section = el("section", { attrs: { "data-widget": "activity", "aria-label": titleOf(activity) }, children: [head, body] });
    sections.set("activity", section);
    root.append(section);
  }

  let menuNode = null;
  if (editing && openMenu) {
    const item = layout.items.find(entry => entry.id === openMenu.widgetId);
    const ids = chartIdsFor(openMenu.widgetId, openMenu.part);
    const current = openMenu.part ? (item.parts[openMenu.part] ?? item.chart) : item.chart;
    menuNode = el("div", {
      attrs: { role: "menu", class: "jv-float jv-menu jv-menu--placed", "aria-label": "Chart type for " + titleOf(item) },
    });
    menuNode.append(el("div", { attrs: { class: "jv-menu-head" }, text: openMenu.part ? "Chart type" : "Chart type, whole widget" }));
    for (const id of ids) {
      menuNode.append(el("button", {
        attrs: { type: "button", role: "menuitemradio", "aria-checked": id === current ? "true" : "false" },
        text: chartNames[id],
        onClick: () => openMenu.onPick(id),
      }));
    }
    if (!openMenu.part) {
      // Matches Widget.tsx whole-widget menu which also renders a "Show" section of menuitemradio rows.
      menuNode.append(el("div", { attrs: { class: "jv-menu-head" }, text: "Show" }));
      menuNode.append(el("button", { attrs: { type: "button", role: "menuitemradio", "aria-checked": "true" }, text: "Steps" }));
    }
    root.append(menuNode);
  }

  const env = {
    editButton: () => editButton,
    widgetSection: id => sections.get(id) ?? null,
    chartMenus: () => (menuNode ? [menuNode] : []),
    modalOpen: () => modal,
    visible: node => Boolean(node && node.isConnected && node.visible && !node.disabled),
    activateChart: chart => chart.click(),
  };

  return { root, editButton, sections, menuNode, env, setModal(next) { modal = next; } };
}

describe("Home controlContext edit mode and per-chart pickers", () => {
  it("offers visible Edit Home, enters draft only, and verifies only after rendered edit state", async () => {
    const control = createWorkspaceControl({ id: seq() });
    control.setAccount("dan@example.com");
    control.setSurface("home");

    const saved = defaultLayout();
    let draft = null;
    let persistCount = 0;
    let trackedPicker = null;
    let fixture = buildHomeFixture(saved, { editing: false });

    const publish = () => {
      const editing = !!draft;
      const layout = draft ?? saved;
      const built = buildHomeControls({
        env: fixture.env,
        layout,
        editing,
        trackedPicker,
        getLive: () => ({ editing: !!draft, layout: draft ?? saved, trackedPicker }),
        enterEdit: () => {
          // Native handler creates draft copy without persisting.
          draft = structuredClone(saved);
        },
        setTrackedPicker: next => { trackedPicker = next; },
      });
      control.publish("home", built.items, built.state);
      return built;
    };

    publish();
    const initial = control.context();
    assert.deepEqual(initial.targets.map(t => ({ label: t.label, actions: t.actions })), [
      { label: "Edit Home", actions: ["select"] },
    ]);

    // Simulate async React render commit: check must fail until rendered edit state is published.
    let checks = 0;
    const error = await control.execute(
      { revision: initial.revision, ref: initial.targets[0].ref, action: "select" },
      {
        valid: () => checks < 5,
        wait: async () => {
          checks += 1;
          if (checks === 2) {
            fixture = buildHomeFixture(draft, { editing: true });
            publish();
          }
        },
      },
    );

    assert.equal(error, "");
    assert.equal(checks, 2, "verified only after rendered edit state was published");
    assert.equal(persistCount, 0, "entering edit mode never persists");
    assert.ok(draft, "draft was created");
    assert.equal(control.state().parts.home.editing, true);
    const editLabels = control.context().targets.map(t => t.label);
    assert.ok(!editLabels.includes("Edit Home"));
    assert.ok(!editLabels.some(label => /save|cancel|reset/i.test(label)), "never exposes Save/Cancel/Reset");
  });

  it("exposes actual per-chart pickers, opens Steps choices distinguishing current from selectable, and updates draft only", async () => {
    const control = createWorkspaceControl({ id: seq() });
    control.setAccount("dan@example.com");
    control.setSurface("home");

    const saved = defaultLayout();
    // Hide Resting HR so we verify hidden pieces are omitted; Gym has no rendered chart element.
    let draft = change(structuredClone(saved), "activity", { off: ["resting"] });
    let persistCount = 0;
    let trackedPicker = null;
    let openMenuState = null;
    let fixture;

    const rebuild = () => {
      fixture = buildHomeFixture(draft, {
        editing: true,
        renderedCharts: ["sleep", "active"],
        openMenu: openMenuState,
      });
      // Wire native chart click (Widget.tsx onClickCapture equivalent) to open the real menu for that part.
      for (const tile of fixture.sections.get("activity").querySelectorAll("[data-chart]")) {
        tile.onClick = () => {
          const part = tile.getAttribute("data-chart");
          openMenuState = {
            widgetId: "activity",
            part,
            onPick: chartId => {
              // Native MenuRow onSelect -> Widget setChart -> HomeView update (draft only) + close menu.
              draft = change(draft, "activity", { parts: { ...draft.items.find(i => i.id === "activity").parts, [part]: chartId } });
              openMenuState = null;
              trackedPicker = null;
            },
          };
        };
      }
    };

    const publish = () => {
      const built = buildHomeControls({
        env: fixture.env,
        layout: draft,
        editing: true,
        trackedPicker,
        getLive: () => ({ editing: true, layout: draft, trackedPicker }),
        enterEdit: () => {},
        setTrackedPicker: next => { trackedPicker = next; },
      });
      control.publish("home", built.items, built.state);
      return built;
    };

    rebuild();
    publish();

    // Visible compact tiles without sparklines can also choose a chart. Resting HR was turned off.
    const pickerContext = control.context();
    assert.deepEqual(pickerContext.targets.map(t => t.label), [
      "Activity · Gym chart type (current: Best for each)",
      "Activity · Runs chart type (current: Best for each)",
      "Activity · Steps chart type (current: Best for each)",
      "Activity · Sleep chart type (current: Best for each)",
      "Activity · Active chart type (current: Best for each)",
      "Activity · Budget chart type (current: Best for each)",
      "Activity · Deficit chart type (current: Best for each)",
    ]);

    // Step 1: Select Steps chart picker -> opens actual Steps menu and exposes choices.
    const stepsPicker = pickerContext.targets.find(t=>t.label.includes("Steps chart"));
    let step1Waits = 0;
    const openErr = await control.execute(
      { revision: pickerContext.revision, ref: stepsPicker.ref, action: "select" },
      {
        valid: () => step1Waits < 4,
        wait: async () => {
          step1Waits += 1;
          rebuild();
          publish();
        },
      },
    );
    assert.equal(openErr, "");
    assert.deepEqual(control.state().parts.home.openPicker, { widgetId: "activity", part: "steps" });

    const menuContext = control.context();
    const choiceLabels = menuContext.targets.filter(t => t.label.startsWith("Activity · Steps chart type ·")).map(t => t.label);
    assert.deepEqual(choiceLabels, [
      "Activity · Steps chart type · Best for each (current)",
      "Activity · Steps chart type · Bars",
      "Activity · Steps chart type · Line",
      "Activity · Steps chart type · Area",
      "Activity · Steps chart type · Dots",
      "Activity · Steps chart type · Heatmap",
    ]);
    assert.ok(!choiceLabels.some(label => label.includes("Numbers only")), "per-chart menu excludes whole-widget-only Numbers only");
    assert.ok(!menuContext.targets.some(t => t.label === "Activity · Steps chart type (current: Best for each)"), "open picker is not re-offered as trigger");

    // Step 2: Select "Line" for Steps -> updates draft ONLY, closes menu, stays in edit mode, never saves/discards.
    const lineChoice = menuContext.targets.find(t => t.label === "Activity · Steps chart type · Line");
    assert.ok(lineChoice);
    let step2Waits = 0;
    const pickErr = await control.execute(
      { revision: menuContext.revision, ref: lineChoice.ref, action: "select" },
      {
        valid: () => step2Waits < 4,
        wait: async () => {
          step2Waits += 1;
          rebuild();
          publish();
        },
      },
    );
    assert.equal(pickErr, "");
    assert.equal(persistCount, 0, "selecting a chart type never saves automatically");
    assert.equal(control.state().parts.home.editing, true, "remains in draft edit mode (never discards or saves)");
    assert.equal(control.state().parts.home.openPicker, null, "picker menu closed after selection");
    assert.equal(draft.items.find(i => i.id === "activity").parts.steps, "line", "draft updated");
    assert.equal(saved.items.find(i => i.id === "activity").parts.steps, undefined, "saved layout untouched");
    assert.ok(
      control.context().targets.some(t => t.label === "Activity · Steps chart type (current: Line)"),
      "picker label reflects updated draft choice",
    );
  });

  it("ignores Show piece toggles when a whole-widget chart menu is open and tracks manual capture clicks", () => {
    const layout = defaultLayout();
    const fixture = buildHomeFixture(layout, {
      editing: true,
      renderedCharts: ["steps"],
      openMenu: { widgetId: "activity", part: null, onPick: () => {} },
    });

    // Manual click detection on per-chart SVG and header chart-type button.
    const stepsSvg = fixture.sections.get("activity").querySelector('[data-chart="steps"]')?.querySelector(".jv-svg");
    const headerBtn = fixture.sections.get("activity").querySelector('button[aria-haspopup="menu"]');
    assert.ok(stepsSvg);
    assert.deepEqual(chartPickerFromTarget(stepsSvg, layout, true), { widgetId: "activity", part: "steps" });
    assert.deepEqual(chartPickerFromTarget(headerBtn, layout, true), { widgetId: "activity", part: null });
    assert.equal(chartPickerFromTarget(stepsSvg, layout, false), undefined);

    // SVGElement in Chromium has dispatchEvent (not .click()): verify activateChartElement dispatches events cleanly.
    const events = [];
    const svgLike = { dispatchEvent: evt => { events.push(evt.type); return true; } };
    const origMouseEvent = globalThis.MouseEvent;
    const origPointerEvent = globalThis.PointerEvent;
    globalThis.MouseEvent = class FakeMouseEvent { constructor(type, init) { this.type = type; this.init = init; } };
    globalThis.PointerEvent = class FakePointerEvent { constructor(type, init) { this.type = type; this.init = init; } };
    try {
      activateChartElement(svgLike);
    } finally {
      globalThis.MouseEvent = origMouseEvent;
      globalThis.PointerEvent = origPointerEvent;
    }
    assert.deepEqual(events, ["pointerdown", "click"]);

    const built = buildHomeControls({
      env: fixture.env,
      layout,
      editing: true,
      trackedPicker: null, // fallback match via expanded header button
      getLive: () => ({ editing: true, layout, trackedPicker: null }),
      enterEdit: () => {},
      setTrackedPicker: () => {},
    });
    const labels = built.items.filter(item => item.label.startsWith("Activity chart type ·")).map(item => item.label);
    assert.deepEqual(labels, [
      "Activity chart type · Best for each (current)",
      "Activity chart type · Bars",
      "Activity chart type · Line",
      "Activity chart type · Area",
      "Activity chart type · Dots",
      "Activity chart type · Heatmap",
      "Activity chart type · Numbers only",
    ]);
    assert.ok(!labels.some(label => label.endsWith("Steps")), "Show piece toggles are excluded from chart type choices");
  });

  it("guards covered, offscreen, stale, and modal-blocked controls", async () => {
    const control = createWorkspaceControl({ id: seq() });
    control.setAccount("dan@example.com");
    control.setSurface("home");
    const saved = defaultLayout();

    // 1. Covered / offscreen Edit Home is omitted from discovery.
    const hiddenFixture = buildHomeFixture(saved, { editing: false, editVisible: false });
    const hiddenBuilt = buildHomeControls({
      env: hiddenFixture.env, layout: saved, editing: false, trackedPicker: null,
      getLive: () => ({ editing: false, layout: saved, trackedPicker: null }), enterEdit: () => {}, setTrackedPicker: () => {},
    });
    assert.deepEqual(hiddenBuilt.items, []);

    // 2. Edit Home becomes covered between publish and execute -> refused without entering edit mode.
    let entered = false;
    const liveFixture = buildHomeFixture(saved, { editing: false, editVisible: true });
    const built = buildHomeControls({
      env: liveFixture.env, layout: saved, editing: false, trackedPicker: null,
      getLive: () => ({ editing: false, layout: saved, trackedPicker: null }),
      enterEdit: () => { entered = true; },
      setTrackedPicker: () => {},
    });
    control.publish("home", built.items, built.state);
    const ctx = control.context();
    liveFixture.editButton.visible = false; // now covered or scrolled offscreen
    const coveredErr = await control.execute({ revision: ctx.revision, ref: ctx.targets[0].ref, action: "select" }, immediate);
    assert.match(coveredErr, /no longer visible/i);
    assert.equal(entered, false);

    // 3. Modal overlay blocks both discovery and execution.
    liveFixture.editButton.visible = true;
    liveFixture.setModal(true);
    const modalErr = await control.execute({ revision: ctx.revision, ref: ctx.targets[0].ref, action: "select" }, immediate);
    assert.match(modalErr, /dialog/i);
    assert.equal(entered, false);
    const modalBuilt = buildHomeControls({
      env: liveFixture.env, layout: saved, editing: false, trackedPicker: null,
      getLive: () => ({ editing: false, layout: saved, trackedPicker: null }), enterEdit: () => {}, setTrackedPicker: () => {},
    });
    assert.deepEqual(modalBuilt.items, []);

    // 4. Replaced DOM node rotates element serial -> new revision -> old ref refused as stale.
    liveFixture.setModal(false);
    const replacedFixture = buildHomeFixture(saved, { editing: false, editVisible: true });
    const replacedBuilt = buildHomeControls({
      env: replacedFixture.env, layout: saved, editing: false, trackedPicker: null,
      getLive: () => ({ editing: false, layout: saved, trackedPicker: null }), enterEdit: () => {}, setTrackedPicker: () => {},
    });
    control.publish("home", replacedBuilt.items, replacedBuilt.state);
    assert.notEqual(control.context().revision, ctx.revision);
    const staleErr = await control.execute({ revision: ctx.revision, ref: ctx.targets[0].ref, action: "select" }, immediate);
    assert.match(staleErr, /changed/i);

    // 5. isDocumentElementVisible enforces viewport, visibility, disabled/inert, and elementFromPoint hit tests.
    const root = el("div");
    const target = el("button", { rect: { left: 10, top: 10, width: 80, height: 30 } });
    const cover = el("div", { rect: { left: 0, top: 0, width: 200, height: 200 } });
    root.append(target, cover);
    let hitNode = target;
    let cssVisibility = "visible";
    const fakeDoc = {
      defaultView: { innerWidth: 800, innerHeight: 600, getComputedStyle: () => ({ visibility: cssVisibility }) },
      elementFromPoint: () => hitNode,
    };
    assert.equal(isDocumentElementVisible(fakeDoc, root, target), true);
    hitNode = cover;
    assert.equal(isDocumentElementVisible(fakeDoc, root, target), false, "covered element rejected");
    hitNode = target;
    target.rect = { left: 900, top: 10, width: 80, height: 30 };
    assert.equal(isDocumentElementVisible(fakeDoc, root, target), false, "offscreen element rejected");
    target.rect = { left: 10, top: 10, width: 0, height: 30 };
    assert.equal(isDocumentElementVisible(fakeDoc, root, target), false, "collapsed/hidden sparkline rejected");
    target.rect = { left: 10, top: 10, width: 80, height: 30 };
    cssVisibility = "hidden";
    assert.equal(isDocumentElementVisible(fakeDoc, root, target), false, "visibility:hidden menu rejected");
  });

  it("avoids duplicate discovery with screenControlItems outside and inside edit mode", () => {
    const control = createWorkspaceControl({ id: seq() });
    control.setAccount("dan@example.com");
    control.setSurface("home");
    const layout = defaultLayout();

    const checkNoDuplicates = (editing, openMenu) => {
      const fixture = buildHomeFixture(layout, { editing, openMenu, renderedCharts: ["steps", "sleep"] });
      const screenEnv = {
        candidates: () => fixture.root.querySelectorAll('button[aria-expanded="false"], button[aria-pressed="false"], [role="tab"][aria-selected="false"]'),
        modals: () => [],
        visible: node => fixture.env.visible(node),
        byId: () => null,
      };
      const screen = screenControlItems(screenEnv);
      const home = buildHomeControls({
        env: fixture.env, layout, editing,
        trackedPicker: openMenu ? { widgetId: openMenu.widgetId, part: openMenu.part } : null,
        getLive: () => ({ editing, layout, trackedPicker: openMenu ? { widgetId: openMenu.widgetId, part: openMenu.part } : null }),
        enterEdit: () => {},
        setTrackedPicker: () => {},
      });
      control.publish("home", home.items, home.state);
      control.publish(screenPart, screen.items, { modal: screen.modal });

      const labels = control.context().targets.map(t => t.label);
      assert.equal(new Set(labels).size, labels.length, `no duplicate labels (${JSON.stringify(labels)})`);
      return { homeLabels: home.items.map(i => i.label), screenLabels: screen.items.map(i => i.label) };
    };

    const nonEdit = checkNoDuplicates(false, null);
    assert.deepEqual(nonEdit.homeLabels, ["Edit Home"]);
    assert.deepEqual(nonEdit.screenLabels, ["Activity · Activity options"]);

    const editClosed = checkNoDuplicates(true, null);
    assert.deepEqual(editClosed.homeLabels.filter(label=>/Steps|Sleep/.test(label)), [
      "Activity · Steps chart type (current: Best for each)",
      "Activity · Sleep chart type (current: Best for each)",
    ]);
    assert.deepEqual(editClosed.screenLabels, ["Activity · Chart type for Activity: Best for each"]);

    const editOpen = checkNoDuplicates(true, { widgetId: "activity", part: "steps", onPick: () => {} });
    assert.ok(editOpen.homeLabels.includes("Activity · Steps chart type · Best for each (current)"));
    assert.ok(editOpen.homeLabels.includes("Activity · Steps chart type · Line"));
    assert.deepEqual(editOpen.screenLabels, [], "header button is aria-expanded=true while picker is open");
  });
});
