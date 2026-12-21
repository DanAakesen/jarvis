// Home screen control targets for Voice and Chat via controlContext (action: "select").
// Offers Edit Home (enters draft only) outside edit mode, and in edit mode exposes visible
// per-chart pickers (e.g. Steps within Activity) plus the actual rendered choices of an open
// chart-type menu, distinguishing the current choice from selectable ones without ever saving
// or discarding the draft automatically.
import { ControlRefusal } from "../control/workspace-control.mjs";
import { chartNames, shownItems, titleOf, widgets } from "./home-layout.mjs";

/**
 * @typedef {import("../control/workspace-control.mjs").ControlItem} ControlItem
 * @typedef {{ widgetId: string, part: string | null }} OpenChartPicker
 * @typedef {{
 *   isConnected: boolean,
 *   tagName?: string,
 *   disabled?: boolean,
 *   textContent: string | null,
 *   parentElement?: any,
 *   children?: ArrayLike<any>,
 *   dataset?: Record<string, string | undefined>,
 *   getAttribute(name: string): string | null,
 *   hasAttribute(name: string): boolean,
 *   contains(other: any): boolean,
 *   closest?(selector: string): any,
 *   matches?(selector: string): boolean,
 *   querySelector?(selector: string): any,
 *   querySelectorAll?(selector: string): ArrayLike<any>,
 *   click?(): void,
 *   dispatchEvent?(event: any): boolean,
 * }} HomeElement
 * @typedef {{
 *   editButton(): HomeElement | null,
 *   widgetSection(widgetId: string): HomeElement | null,
 *   chartMenus(): HomeElement[],
 *   modalOpen(): boolean,
 *   visible(element: HomeElement): boolean,
 *   activateChart?(element: HomeElement): void,
 * }} HomeControlEnv
 * @typedef {{
 *   editing: boolean,
 *   openPicker: OpenChartPicker | null,
 *   charts: Record<string, { chart: string, parts: Record<string, string> }>,
 * }} HomeControlState
 */

/** Exact clickable chart selector handled by Widget.tsx in edit mode. */
export const CHART_SELECTOR = ".jv-svg, .jv-chart, .jv-split, .jv-heat";

// Stable per-element serial so a replaced DOM node produces a new control key and rotates revision/refs.
const serials = new WeakMap();
let serial = 0;
const serialOf = (/** @type {object} */ element) => serials.get(element) ?? (serials.set(element, ++serial), serial);

// eslint-disable-next-line no-control-regex
const plain = (/** @type {string | null | undefined} */ text) => String(text ?? "").replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim();

const attr = (/** @type {HomeElement} */ element, /** @type {string} */ name) => element.getAttribute(name);

const hasClass = (/** @type {HomeElement} */ element, /** @type {string} */ name) =>
  (attr(element, "class") ?? "").split(/\s+/).includes(name);

/** Chart type ids offered by Widget.tsx for a widget or one of its per-chart parts. */
export function chartIdsFor(/** @type {string} */ widgetId, /** @type {string | null | undefined} */ part) {
  const spec = /** @type {Record<string, any>} */ (widgets)[widgetId];
  if (!spec?.charts?.length) return [];
  // Matches Widget.tsx: a single chart can be drawn another way, not replaced by numbers or a table.
  return spec.charts.filter((/** @type {string} */ id) => !part || (id !== "numbers" && id !== "table"));
}

/** Human-readable name for a chart type id. */
export const chartTitle = (/** @type {string} */ id) => /** @type {Record<string, string>} */ (chartNames)[id] ?? id;

/** Human-readable name for a per-chart tile (e.g. "steps" -> "Steps"). */
export function pieceTitle(/** @type {string} */ widgetId, /** @type {string} */ part) {
  return /** @type {Record<string, any>} */ (widgets)[widgetId]?.pieces?.[part] ?? part;
}

/** Effective chart type for a widget or one of its per-chart tiles. */
export function effectiveChart(/** @type {{ chart: string, parts?: Record<string, string> }} */ item, /** @type {string | null | undefined} */ part) {
  return part ? (item.parts?.[part] ?? item.chart) : item.chart;
}

/** Compact chart state snapshot published in control state for post-render verification. */
export function homeChartSummary(/** @type {any} */ layout) {
  /** @type {Record<string, { chart: string, parts: Record<string, string> }>} */
  const out = {};
  for (const item of shownItems(layout)) {
    if (!/** @type {Record<string, any>} */ (widgets)[item.id]?.charts?.length) continue;
    out[item.id] = { chart: item.chart, parts: { ...(item.parts ?? {}) } };
  }
  return out;
}

/**
 * Fires a native click on a chart element (SVGElement has no .click() method in Chromium, so
 * MouseEvent dispatch is required to reach Widget.tsx's onClickCapture; a preceding pointerdown
 * closes any other open floating Menu just like a manual click).
 */
export function activateChartElement(/** @type {HomeElement} */ element) {
  if (typeof element.dispatchEvent === "function" && typeof MouseEvent === "function") {
    if (typeof PointerEvent === "function") {
      element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    }
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    return;
  }
  if (typeof element.click === "function") element.click();
}

/**
 * Identifies which Home chart picker a capture-phase click is targeting so HomeView can track the
 * active per-chart (or whole-widget) picker without modifying shared Widget.tsx.
 * @param {any} target @param {any} layout @param {boolean} editing @returns {OpenChartPicker | undefined}
 */
export function chartPickerFromTarget(target, layout, editing) {
  if (!editing || !target || typeof target.closest !== "function") return undefined;
  const section = target.closest("[data-widget]");
  const widgetId = section?.getAttribute?.("data-widget") ?? section?.dataset?.widget;
  if (!widgetId) return undefined;
  const item = shownItems(layout).find((/** @type {any} */ entry) => entry.id === widgetId);
  if (!item || !/** @type {Record<string, any>} */ (widgets)[item.id]?.charts?.length) return undefined;

  const chart = target.closest(CHART_SELECTOR) ?? target.closest(".jv-kpi[data-chart]");
  if (chart && section.contains(chart)) {
    const partNode = chart.closest("[data-chart]");
    const part = partNode && section.contains(partNode)
      ? (partNode.getAttribute?.("data-chart") ?? partNode.dataset?.chart ?? null)
      : null;
    if (part && item.off.includes(part)) return undefined;
    return { widgetId: item.id, part: part || null };
  }

  const button = target.closest('button[aria-haspopup="menu"]');
  if (button && section.contains(button)) {
    const prefix = "Chart type for " + titleOf(item) + ":";
    if (plain(button.getAttribute?.("aria-label")).startsWith(prefix)) return { widgetId: item.id, part: null };
  }
  return undefined;
}

/** Whether an element is onscreen, enabled, not inside a hidden/inert/disabled ancestor, and uncovered. */
export function isDocumentElementVisible(/** @type {Document} */ doc, /** @type {HTMLElement | null} */ root, /** @type {HomeElement} */ element) {
  const node = /** @type {HTMLElement} */ (/** @type {unknown} */ (element));
  const view = doc.defaultView;
  if (!node || !node.isConnected || !view) return false;
  if (root && !root.contains(node)) return false;
  if ((/** @type {any} */ (node)).disabled || node.hasAttribute("disabled") || node.getAttribute("aria-disabled") === "true") return false;
  for (let current = /** @type {HTMLElement | null} */ (node); current; current = current.parentElement) {
    if (current.getAttribute("aria-hidden") === "true" || current.hasAttribute("hidden") || current.hasAttribute("inert")) return false;
    if (current !== node && (current.getAttribute("aria-disabled") === "true"
      || (current.tagName.toUpperCase() === "FIELDSET" && current.hasAttribute("disabled")))) return false;
  }
  const rect = node.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return false;
  const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
  if (x < 0 || y < 0 || x >= view.innerWidth || y >= view.innerHeight) return false;
  if (view.getComputedStyle(node).visibility !== "visible") return false;
  const hit = doc.elementFromPoint(x, y);
  return !!hit && node.contains(hit);
}

/** Live DOM environment for Home control discovery and execution guards. */
export function documentHomeEnv(/** @type {Document} */ doc, /** @type {() => HTMLElement | null} */ getRoot, /** @type {() => HTMLButtonElement | null} */ getEditButton) {
  const isModalVisible = (/** @type {Element} */ modal) =>
    isDocumentElementVisible(doc, null, /** @type {any} */ (modal));
  return /** @type {HomeControlEnv} */ ({
    editButton: () => /** @type {any} */ (getEditButton()),
    widgetSection: widgetId => {
      const root = getRoot();
      if (!root) return null;
      return /** @type {any} */ (Array.from(root.querySelectorAll("[data-widget]"))
        .find(node => node.getAttribute("data-widget") === widgetId) ?? null);
    },
    chartMenus: () => {
      const root = getRoot();
      if (!root) return [];
      return /** @type {any} */ (Array.from(root.querySelectorAll('[role="menu"]'))
        .filter(menu => plain(menu.getAttribute("aria-label")).startsWith("Chart type for ")));
    },
    modalOpen: () => Array.from(doc.querySelectorAll('[aria-modal="true"], dialog[open]'))
      .filter(element => element.getAttribute("aria-modal") === "true" || (typeof element.matches === "function" && element.matches(":modal")))
      .some(isModalVisible),
    visible: element => isDocumentElementVisible(doc, getRoot(), element),
    activateChart: activateChartElement,
  });
}

/**
 * Inspects rendered [role="menu"] elements inside Home to find an open, visible chart-type menu
 * and its actual rendered chart-type MenuRow buttons (stopping before any subsequent menu section
 * such as "Show").
 */
function findOpenChartMenu(/** @type {HomeControlEnv} */ env, /** @type {any} */ layout, /** @type {OpenChartPicker | null} */ tracked) {
  const shown = shownItems(layout);
  for (const menu of env.chartMenus()) {
    if (!menu.isConnected || !env.visible(menu)) continue;
    const label = plain(attr(menu, "aria-label"));
    if (!label.startsWith("Chart type for ")) continue;
    const children = Array.from(menu.children ?? []);
    const firstHeadIndex = children.findIndex(node => hasClass(node, "jv-menu-head"));
    if (firstHeadIndex === -1) continue;
    const heading = plain(children[firstHeadIndex].textContent);
    const isPerChart = heading === "Chart type";
    const isWholeWidget = heading === "Chart type, whole widget";
    if (!isPerChart && !isWholeWidget) continue;

    let item = null;
    /** @type {string | null} */
    let part = null;
    if (isPerChart) {
      if (!tracked?.part) continue;
      const candidate = shown.find((/** @type {any} */ entry) => entry.id === tracked.widgetId);
      if (!candidate || candidate.off.includes(tracked.part)) continue;
      if ("Chart type for " + titleOf(candidate) !== label) continue;
      item = candidate;
      part = tracked.part;
    } else {
      const trackedMatch = tracked && !tracked.part
        ? shown.find((/** @type {any} */ entry) => entry.id === tracked.widgetId && "Chart type for " + titleOf(entry) === label)
        : null;
      if (trackedMatch) {
        item = trackedMatch;
      } else {
        // Fallback if opened via keyboard without a tracked click: match the unique widget whose
        // header chart-type button is expanded and carries the matching title.
        const matches = shown.filter((/** @type {any} */ entry) => {
          if ("Chart type for " + titleOf(entry) !== label || !chartIdsFor(entry.id, null).length) return false;
          const section = env.widgetSection(entry.id);
          const expanded = section?.querySelector?.('button[aria-haspopup="menu"][aria-expanded="true"]');
          return !!expanded && plain(attr(expanded, "aria-label")).startsWith(label + ":");
        });
        if (matches.length !== 1) continue;
        item = matches[0];
      }
      part = null;
    }

    const expectedIds = chartIdsFor(item.id, part);
    if (!expectedIds.length) continue;

    /** @type {HomeElement[]} */
    const rows = [];
    for (let i = firstHeadIndex + 1; i < children.length; i += 1) {
      const child = children[i];
      if (hasClass(child, "jv-menu-head")) break;
      if (attr(child, "role") === "menuitemradio") rows.push(child);
    }
    if (rows.length !== expectedIds.length) continue;

    /** @type {Array<{ id: string, name: string, current: boolean, row: HomeElement }>} */
    const choices = [];
    let matched = true;
    for (let i = 0; i < expectedIds.length; i += 1) {
      const id = expectedIds[i];
      const name = chartTitle(id);
      const row = rows[i];
      if (plain(row.textContent) !== name) { matched = false; break; }
      if (!row.isConnected || !env.visible(row)) continue;
      choices.push({ id, name, current: attr(row, "aria-checked") === "true", row });
    }
    if (!matched || !choices.length) continue;
    return { menu, item, part, choices };
  }
  return null;
}

/** Finds all currently visible, clickable per-chart elements inside rendered Home widgets. */
function findVisiblePerChartPickers(/** @type {HomeControlEnv} */ env, /** @type {any} */ layout) {
  /** @type {Array<{ item: any, part: string, chart: HomeElement }>} */
  const found = [];
  for (const item of shownItems(layout)) {
    if (!chartIdsFor(item.id, "part").length) continue;
    const section = env.widgetSection(item.id);
    if (!section || !section.isConnected) continue;
    const body = section.querySelector?.(".jv-panel__body") ?? section;
    const tiles = Array.from(body.querySelectorAll?.("[data-chart]") ?? []);
    const seen = new Set();
    for (const tile of tiles) {
      const part = attr(tile, "data-chart");
      if (!part || seen.has(part) || item.off.includes(part)) continue;
      if (!chartIdsFor(item.id, part).length) continue;
      const chart = tile.matches?.(".jv-kpi[data-chart]") ? tile : tile.querySelector?.(CHART_SELECTOR) ?? null;
      if (!chart || !chart.isConnected || !env.visible(chart)) continue;
      seen.add(part);
      found.push({ item, part, chart });
    }
  }
  return found;
}

/**
 * Builds the Home control items and post-render verification state for `useControlPart(control, "home", ...)`.
 * @param {{
 *   env: HomeControlEnv,
 *   layout: any,
 *   editing: boolean,
 *   trackedPicker: OpenChartPicker | null,
 *   getLive: () => { editing: boolean, layout: any, trackedPicker: OpenChartPicker | null },
 *   enterEdit: () => void,
 *   setTrackedPicker: (picker: OpenChartPicker | null) => void,
 * }} options
 * @returns {{ items: ControlItem[], state: HomeControlState, fingerprint: string }}
 */
export function buildHomeControls({ env, layout, editing, trackedPicker, getLive, enterEdit, setTrackedPicker }) {
  const charts = homeChartSummary(layout);
  if (env.modalOpen()) {
    const state = { editing, openPicker: null, charts };
    return { items: [], state, fingerprint: JSON.stringify([state, []]) };
  }

  /** @type {ControlItem[]} */
  const items = [];
  /** @type {OpenChartPicker | null} */
  let openPicker = null;

  if (!editing) {
    const button = env.editButton();
    if (button && button.isConnected && env.visible(button)) {
      items.push({
        key: "home:edit#" + serialOf(button),
        label: "Edit Home",
        action: "select",
        run: () => {
          const live = getLive();
          if (live.editing) throw new ControlRefusal("Home is already in edit mode.");
          if (env.modalOpen()) throw new ControlRefusal("Close the dialog over Home before editing Home.");
          if (!button.isConnected || !env.visible(button)) throw new ControlRefusal("Edit Home is no longer visible on screen.");
          enterEdit();
        },
        check: state => state.surface === "home" && state.parts.home?.editing === true,
      });
    }
  } else {
    const open = findOpenChartMenu(env, layout, trackedPicker);
    if (open) {
      openPicker = { widgetId: open.item.id, part: open.part };
      const scope = open.part
        ? titleOf(open.item) + " · " + pieceTitle(open.item.id, open.part) + " chart type"
        : titleOf(open.item) + " chart type";
      for (const choice of open.choices) {
        const widgetId = open.item.id;
        const part = open.part;
        const row = choice.row;
        const menu = open.menu;
        items.push({
          key: "home:chart-choice:" + widgetId + ":" + (part ?? "widget") + ":" + choice.id + "#" + serialOf(row),
          label: scope + " · " + choice.name + (choice.current ? " (current)" : ""),
          action: "select",
          run: () => {
            const live = getLive();
            if (!live.editing) throw new ControlRefusal("Home is no longer in edit mode.");
            if (env.modalOpen()) throw new ControlRefusal("Close the dialog over Home before choosing a chart type.");
            if (!menu.isConnected || !env.visible(menu) || !row.isConnected || !env.visible(row)) {
              throw new ControlRefusal("That chart type option is no longer visible on screen.");
            }
            const currentOpen = findOpenChartMenu(env, live.layout, live.trackedPicker);
            if (!currentOpen || currentOpen.menu !== menu || currentOpen.item.id !== widgetId || currentOpen.part !== part) {
              throw new ControlRefusal("The chart type menu changed before this choice was applied.");
            }
            row.click?.();
          },
          check: state => {
            const home = state.parts.home;
            if (state.surface !== "home" || home?.editing !== true || home?.openPicker) return false;
            const entry = home?.charts?.[widgetId];
            if (!entry) return false;
            return effectiveChart(entry, part) === choice.id;
          },
        });
      }
    }

    const activate = env.activateChart ?? activateChartElement;
    for (const { item, part, chart } of findVisiblePerChartPickers(env, layout)) {
      // Do not re-offer a picker trigger while that exact picker's choices are already open.
      if (openPicker && openPicker.widgetId === item.id && openPicker.part === part) continue;
      const widgetId = item.id;
      const now = effectiveChart(item, part);
      const tileName = pieceTitle(widgetId, part);
      items.push({
        key: "home:chart-picker:" + widgetId + ":" + part + "#" + serialOf(chart),
        label: titleOf(item) + " · " + tileName + " chart type (current: " + chartTitle(now) + ")",
        action: "select",
        run: () => {
          const live = getLive();
          if (!live.editing) throw new ControlRefusal("Home is no longer in edit mode.");
          if (env.modalOpen()) throw new ControlRefusal("Close the dialog over Home before opening a chart type picker.");
          const liveItem = shownItems(live.layout).find((/** @type {any} */ entry) => entry.id === widgetId);
          if (!liveItem || liveItem.off.includes(part)) {
            throw new ControlRefusal(tileName + " is no longer shown on Home.");
          }
          if (!chart.isConnected || !env.visible(chart)) {
            throw new ControlRefusal(tileName + " chart is no longer visible on screen.");
          }
          setTrackedPicker({ widgetId, part });
          activate(chart);
        },
        check: state => {
          const home = state.parts.home;
          return state.surface === "home" && home?.editing === true
            && home?.openPicker?.widgetId === widgetId && home?.openPicker?.part === part;
        },
      });
    }
  }

  const state = { editing, openPicker, charts };
  const fingerprint = JSON.stringify([state, items.map(item => [item.key, item.label, item.action])]);
  return { items, state, fingerprint };
}
