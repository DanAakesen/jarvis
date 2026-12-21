// Native Home layout edit-draft control commands for Voice and Chat via `layoutCommands`.
// Exposes grow, shrink, move-before, and move-after on one shared key per visible editable widget,
// draft-only remove and restore via `activate` on distinct labeled targets for all real Home widgets
// (including below-fold widgets when their native management controls are rendered), plus one explicit
// save target. Every draft mutation goes through `home-layout.mjs` helpers, verifies the requested
// structural change with zero overlap, rotates a local revision token on layout/availability changes,
// and never auto-saves.
import { ControlRefusal } from "../control/workspace-control.mjs";
import { columns, narrowest, shortest } from "../design/panel-layout.mjs";
import { hideWidget, move, normalize, resize, restoreWidget, shownItems, span, titleOf, widgets } from "./home-layout.mjs";

/**
 * @typedef {import("../control/workspace-control.mjs").ControlItem} ControlItem
 * @typedef {import("../control/workspace-control.mjs").ControlInput} ControlInput
 * @typedef {import("../control/workspace-control.mjs").ControlState} ControlState
 * @typedef {import("./home-layout.mjs").Layout} HomeLayout
 * @typedef {import("./home-layout.mjs").Item} HomeWidgetItem
 * @typedef {import("./home-layout.mjs").WidgetId} WidgetId
 * @typedef {{
 *   isConnected: boolean,
 *   tagName?: string,
 *   disabled?: boolean,
 *   textContent?: string | null,
 *   parentElement?: any,
 *   getAttribute(name: string): string | null,
 *   hasAttribute(name: string): boolean,
 *   contains(other: any): boolean,
 *   closest?(selector: string): any,
 *   querySelector?(selector: string): any,
 *   querySelectorAll?(selector: string): ArrayLike<any>,
 *   scrollIntoView?(options?: { block?: string, inline?: string, behavior?: string }): void,
 *   getBoundingClientRect?(): { left: number, top: number, right: number, bottom: number, width: number, height: number },
 * }} LayoutElement
 * @typedef {{
 *   widgetSection(widgetId: string): LayoutElement | null,
 *   saveButton(): LayoutElement | null,
 *   addWidgetButton?(): LayoutElement | null,
 *   editButton?(): LayoutElement | null,
 *   removeButton?(section: LayoutElement, title: string): LayoutElement | null,
 *   modalOpen(): boolean,
 *   visible(element: LayoutElement): boolean,
 *   rendered?(element: LayoutElement): boolean,
 *   editable(section: LayoutElement): boolean,
 *   reveal?(element: LayoutElement, fallback?: LayoutElement): boolean | void,
 * }} LayoutCommandEnv
 * @typedef {{ x: number, y: number, w: number, h: number, span: number }} WidgetBoxSummary
 * @typedef {{
 *   editing: boolean,
 *   supported: boolean,
 *   grid: HomeLayout["grid"] | null,
 *   token: number,
 *   draftSignature: string,
 *   savedSignature: string,
 *   order: WidgetId[],
 *   hidden: WidgetId[],
 *   boxes: Record<string, WidgetBoxSummary>,
 *   overlap: boolean,
 *   saveError: string,
 *   saveErrorTick: number,
 * }} LayoutCommandsState
 */

export const LAYOUT_COMMANDS_PART = "layoutCommands";
export const RESIZE_STEP = 2;
export const MAX_ROWS = 24;

const supportedGrids = new Set([2, 3, 4, "free"]);
const knownWidgetIds = new Set(Object.keys(widgets));
const widgetKeyPattern = /^layout:widget:([a-z]+)#(\d+)$/;

// eslint-disable-next-line no-control-regex
const plain = (/** @type {string | null | undefined} */ text) => String(text ?? "").replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim();

/** Shared control key for all geometry actions on one visible editable widget in one local revision. */
export const widgetKey = (/** @type {string} */ widgetId, /** @type {number} */ token) => `layout:widget:${widgetId}#${token}`;

/** Distinct control key for hiding one shown Home widget in the active edit draft. */
export const removeKey = (/** @type {string} */ widgetId, /** @type {number} */ token) => `layout:remove:${widgetId}#${token}`;

/** Distinct control key for restoring one hidden Home widget in the active edit draft. */
export const restoreKey = (/** @type {string} */ widgetId, /** @type {number} */ token) => `layout:restore:${widgetId}#${token}`;

/** Explicit control key for saving the active Home layout draft in one local revision. */
export const saveKey = (/** @type {number} */ token) => `layout:save#${token}`;

/**
 * Names a real Home widget by its current title and, whenever renamed, its underlying widget kind
 * so every remove/restore target stays distinct and unambiguous without phrase parsing.
 */
export function widgetDisplayName(/** @type {HomeWidgetItem} */ item) {
  const kind = widgets[item.id].title;
  const title = plain(titleOf(item)) || kind;
  return title.toLowerCase() !== kind.toLowerCase() ? `${title} (${kind})` : title;
}

/** Parses a `layoutCommands` widget key, returning null for save/non-widget/unknown keys. */
export function parseWidgetKey(/** @type {unknown} */ key) {
  if (typeof key !== "string") return null;
  const match = widgetKeyPattern.exec(key);
  if (!match) return null;
  const widgetId = /** @type {WidgetId} */ (match[1]);
  if (!knownWidgetIds.has(widgetId)) return null;
  return { widgetId, token: Number(match[2]) };
}

/** Whether two grid rectangles overlap (identical predicate to `panel-layout.mjs` `hit`). */
export function boxesOverlap(
  /** @type {{ x: number, y: number, w: number, h: number }} */ a,
  /** @type {{ x: number, y: number, w: number, h: number }} */ b,
) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** Whether any two visible widgets in a Free-grid layout overlap. Equal-column grids flow without coordinates. */
export function hasOverlap(/** @type {any} */ layout) {
  if (!layout || typeof layout !== "object" || layout.grid !== "free" || !Array.isArray(layout.items)) return false;
  const shown = layout.items.filter((/** @type {any} */ item) => item && item.hidden !== true);
  for (let i = 0; i < shown.length; i += 1) {
    for (let j = i + 1; j < shown.length; j += 1) {
      if (boxesOverlap(shown[i], shown[j])) return true;
    }
  }
  return false;
}

/**
 * Validates that a layout object is one of the actual Home layouts supported by `home-layout.mjs`
 * (24-column grid, mode 2 | 3 | 4 | "free", known unique widgets, in-bounds dimensions, and no overlap).
 * Unsupported or corrupted shapes are refused rather than silently coerced.
 */
export function isSupportedHomeLayout(/** @type {unknown} */ value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const layout = /** @type {any} */ (value);
  if (layout.columns !== columns || !supportedGrids.has(layout.grid) || !Array.isArray(layout.items)) return false;
  const seen = new Set();
  for (const item of layout.items) {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !knownWidgetIds.has(item.id) || seen.has(item.id)) {
      return false;
    }
    seen.add(item.id);
    if (typeof item.hidden !== "boolean") return false;
    if (!Number.isInteger(item.w) || item.w < narrowest || item.w > columns) return false;
    if (!Number.isInteger(item.h) || item.h < shortest || item.h > MAX_ROWS) return false;
    if (!item.hidden && layout.grid === "free") {
      if (!Number.isInteger(item.x) || item.x < 1 || item.x + item.w - 1 > columns) return false;
      if (!Number.isInteger(item.y) || item.y < 1 || item.y > 1999) return false;
    }
  }
  return !hasOverlap(layout);
}

/** Stable canonical signature of a Home layout including widget settings, for verifying draft/save state. */
export function layoutSignature(/** @type {any} */ layout) {
  if (!layout || typeof layout !== "object" || !Array.isArray(layout.items)) return "";
  return JSON.stringify([
    layout.columns,
    layout.grid,
    layout.items.map((/** @type {any} */ item) => [
      item.id,
      Boolean(item.hidden),
      item.x,
      item.y,
      item.w,
      item.h,
      item.title ?? "",
      item.chart ?? "",
      item.view ?? "",
      Array.isArray(item.off) ? item.off : [],
      item.parts && typeof item.parts === "object" ? Object.entries(item.parts).sort() : [],
      item.colours && typeof item.colours === "object" ? Object.entries(item.colours).sort() : [],
    ]),
  ]);
}

/**
 * Structural signature used to rotate the local revision token only when edit state, layout geometry/order,
 * visible editable widgets, or native remove/restore availability actually changes (never on unrelated
 * clock/data re-renders).
 */
export function layoutRevisionSignature(
  /** @type {boolean} */ editing,
  /** @type {any} */ layout,
  /** @type {string[]} */ visibleWidgetIds,
  /** @type {{ removableIds?: string[], restorableIds?: string[] }} */ availability = {},
) {
  if (!layout || typeof layout !== "object" || !Array.isArray(layout.items)) return "idle";
  return JSON.stringify([
    Boolean(editing),
    layout.columns,
    layout.grid,
    visibleWidgetIds,
    availability.removableIds ?? [],
    availability.restorableIds ?? [],
    layout.items.map((/** @type {any} */ item) => [
      item.id,
      Boolean(item.hidden),
      item.x,
      item.y,
      item.w,
      item.h,
      item.title ?? "",
    ]),
  ]);
}

/** Advances the monotonic local token whenever the layout revision signature changes. */
export function rotateLayoutToken(
  /** @type {{ token: number, signature: string }} */ current,
  /** @type {string} */ nextSignature,
) {
  if (current.signature === nextSignature) return current;
  return { token: current.token + 1, signature: nextSignature };
}

/** Compact geometry snapshot published in `layoutCommands` control state for post-render verification. */
export function draftGeometrySummary(/** @type {HomeLayout} */ layout) {
  const shown = shownItems(layout);
  /** @type {Record<string, WidgetBoxSummary>} */
  const boxes = {};
  for (const item of shown) {
    boxes[item.id] = { x: item.x, y: item.y, w: item.w, h: item.h, span: span(layout, item) };
  }
  return { order: shown.map(item => item.id), boxes };
}

const sameWidgetSettings = (/** @type {HomeWidgetItem} */ a, /** @type {HomeWidgetItem} */ b) =>
  a.w === b.w
  && a.h === b.h
  && (a.title ?? "") === (b.title ?? "")
  && (a.chart ?? "") === (b.chart ?? "")
  && (a.view ?? "") === (b.view ?? "")
  && JSON.stringify(a.off ?? []) === JSON.stringify(b.off ?? [])
  && JSON.stringify(Object.entries(a.parts ?? {}).sort()) === JSON.stringify(Object.entries(b.parts ?? {}).sort())
  && JSON.stringify(Object.entries(a.colours ?? {}).sort()) === JSON.stringify(Object.entries(b.colours ?? {}).sort());

/**
 * Verifies that `after` is a valid, non-overlapping Home layout reflecting the exact requested draft change
 * from `before`, without deleting widgets or altering unrelated widget visibility or settings.
 * @param {HomeLayout} before
 * @param {HomeLayout} after
 * @param {{ action: "grow"|"shrink"|"move-before"|"move-after"|"remove"|"restore", widgetId: WidgetId, relativeId?: WidgetId }} spec
 */
export function verifyLayoutChange(before, after, spec) {
  if (!isSupportedHomeLayout(before) || !isSupportedHomeLayout(after)) return false;
  if (hasOverlap(after)) return false;
  if (after.grid !== before.grid || after.columns !== before.columns) return false;
  if (after.items.length !== before.items.length) return false;

  const beforeMap = new Map(before.items.map(item => [item.id, item]));
  const afterMap = new Map(after.items.map(item => [item.id, item]));
  if (beforeMap.size !== afterMap.size) return false;

  const bTarget = beforeMap.get(spec.widgetId);
  const aTarget = afterMap.get(spec.widgetId);
  if (!bTarget || !aTarget) return false;

  if (spec.action === "remove" || spec.action === "restore") {
    for (const [id, bItem] of beforeMap) {
      const aItem = afterMap.get(id);
      if (!aItem || !sameWidgetSettings(aItem, bItem)) return false;
      if (id === spec.widgetId) {
        if (spec.action === "remove" && (bItem.hidden || !aItem.hidden)) return false;
        if (spec.action === "restore" && (!bItem.hidden || aItem.hidden)) return false;
      } else if (aItem.hidden !== bItem.hidden) {
        return false;
      }
    }
    if (before.grid !== "free") {
      const beforeOthers = shownItems(before).map(item => item.id).filter(id => id !== spec.widgetId);
      const afterOthers = shownItems(after).map(item => item.id).filter(id => id !== spec.widgetId);
      if (beforeOthers.length !== afterOthers.length || beforeOthers.some((id, index) => afterOthers[index] !== id)) {
        return false;
      }
    }
    return true;
  }

  for (const [id, bItem] of beforeMap) {
    const aItem = afterMap.get(id);
    if (!aItem || aItem.hidden !== bItem.hidden) return false;
  }
  if (bTarget.hidden || aTarget.hidden) return false;

  if (spec.action === "grow" || spec.action === "shrink") {
    for (const [id, bItem] of beforeMap) {
      if (id === spec.widgetId) continue;
      const aItem = /** @type {HomeWidgetItem} */ (afterMap.get(id));
      if (aItem.w !== bItem.w || aItem.h !== bItem.h) return false;
    }
    if (before.grid === "free") {
      return spec.action === "grow"
        ? aTarget.w >= bTarget.w && aTarget.h >= bTarget.h && (aTarget.w > bTarget.w || aTarget.h > bTarget.h)
        : aTarget.w <= bTarget.w && aTarget.h <= bTarget.h && (aTarget.w < bTarget.w || aTarget.h < bTarget.h);
    }
    const beforeOrder = shownItems(before).map(item => item.id);
    const afterOrder = shownItems(after).map(item => item.id);
    if (beforeOrder.length !== afterOrder.length || beforeOrder.some((id, index) => afterOrder[index] !== id)) {
      return false;
    }
    if (span(after, aTarget) !== span(before, bTarget)) return false;
    return spec.action === "grow" ? aTarget.h > bTarget.h : aTarget.h < bTarget.h;
  }

  if (!spec.relativeId || spec.relativeId === spec.widgetId) return false;
  const bRel = beforeMap.get(spec.relativeId);
  const aRel = afterMap.get(spec.relativeId);
  if (!bRel || !aRel || bRel.hidden || aRel.hidden) return false;

  for (const [id, bItem] of beforeMap) {
    const aItem = /** @type {HomeWidgetItem} */ (afterMap.get(id));
    if (aItem.w !== bItem.w || aItem.h !== bItem.h) return false;
  }

  const beforeOrder = shownItems(before).map(item => item.id);
  const afterOrder = shownItems(after).map(item => item.id);
  const beforeIdx = beforeOrder.indexOf(spec.widgetId);
  const beforeRelIdx = beforeOrder.indexOf(spec.relativeId);
  const afterIdx = afterOrder.indexOf(spec.widgetId);
  const afterRelIdx = afterOrder.indexOf(spec.relativeId);
  if (beforeIdx < 0 || beforeRelIdx < 0 || afterIdx < 0 || afterRelIdx < 0) return false;

  const expectedDelta = spec.action === "move-before" ? -1 : 1;
  if (beforeIdx - beforeRelIdx === expectedDelta) return false;
  if (afterIdx - afterRelIdx !== expectedDelta) return false;

  const beforeOthers = beforeOrder.filter(id => id !== spec.widgetId);
  const afterOthers = afterOrder.filter(id => id !== spec.widgetId);
  if (beforeOthers.length !== afterOthers.length || beforeOthers.some((id, index) => afterOthers[index] !== id)) {
    return false;
  }
  return beforeOrder.some((id, index) => afterOrder[index] !== id);
}

/**
 * Grows one visible widget using native `resize()` from `home-layout.mjs`.
 * In the Free grid, grows leftward from `"sw"` when flush against the right edge so width can still expand.
 * In equal-column grids (2, 3, 4), grows height up to `MAX_ROWS`.
 * @param {HomeLayout} layout @param {WidgetId} widgetId @param {number} [step]
 * @returns {{ ok: true, layout: HomeLayout } | { ok: false, reason: string }}
 */
export function growHomeWidget(layout, widgetId, step = RESIZE_STEP) {
  if (!isSupportedHomeLayout(layout)) {
    return { ok: false, reason: "This Home layout is not supported for layout commands." };
  }
  const item = layout.items.find(entry => entry.id === widgetId && !entry.hidden);
  if (!item) return { ok: false, reason: "That widget is not shown on Home." };

  /** @type {"se"|"sw"} */
  let corner = "se";
  if (layout.grid === "free") {
    const rightRoom = columns - (item.x + item.w - 1);
    const leftRoom = item.x - 1;
    if (rightRoom < step && leftRoom > rightRoom) corner = "sw";
  }

  const next = resize(layout, widgetId, corner, { w: item.w + step, h: item.h + step });
  if (!verifyLayoutChange(layout, next, { action: "grow", widgetId })) {
    return { ok: false, reason: `${titleOf(item)} is already at its largest size.` };
  }
  return { ok: true, layout: next };
}

/**
 * Shrinks one visible widget using native `resize()` from `home-layout.mjs`.
 * In the Free grid, shrinks width and/or height down to `narrowest` × `shortest`.
 * In equal-column grids (2, 3, 4), shrinks height down to `shortest`.
 * @param {HomeLayout} layout @param {WidgetId} widgetId @param {number} [step]
 * @returns {{ ok: true, layout: HomeLayout } | { ok: false, reason: string }}
 */
export function shrinkHomeWidget(layout, widgetId, step = RESIZE_STEP) {
  if (!isSupportedHomeLayout(layout)) {
    return { ok: false, reason: "This Home layout is not supported for layout commands." };
  }
  const item = layout.items.find(entry => entry.id === widgetId && !entry.hidden);
  if (!item) return { ok: false, reason: "That widget is not shown on Home." };

  const next = resize(layout, widgetId, "se", { w: item.w - step, h: item.h - step });
  if (!verifyLayoutChange(layout, next, { action: "shrink", widgetId })) {
    return { ok: false, reason: `${titleOf(item)} is already at its smallest size.` };
  }
  return { ok: true, layout: next };
}

/**
 * Reorders one visible widget immediately before or after a visible sibling using native `move()`
 * (and `normalize()` in Free grid so reading order matches the exact requested position with zero overlap).
 * @param {HomeLayout} layout @param {WidgetId} widgetId @param {WidgetId} relativeId @param {"before"|"after"} placement
 * @returns {{ ok: true, layout: HomeLayout } | { ok: false, reason: string }}
 */
export function reorderHomeWidget(layout, widgetId, relativeId, placement) {
  if (!isSupportedHomeLayout(layout)) {
    return { ok: false, reason: "This Home layout is not supported for layout commands." };
  }
  if (widgetId === relativeId) {
    return { ok: false, reason: "Choose a different visible widget to move relative to." };
  }
  const shown = shownItems(layout);
  const fromShown = shown.findIndex(item => item.id === widgetId);
  const relShown = shown.findIndex(item => item.id === relativeId);
  if (fromShown < 0) return { ok: false, reason: "That widget is not shown on Home." };
  if (relShown < 0) return { ok: false, reason: "The target sibling widget is not shown on Home." };

  const item = shown[fromShown];
  const sibling = shown[relShown];
  if (placement === "before" && fromShown === relShown - 1) {
    return { ok: false, reason: `${titleOf(item)} is already before ${titleOf(sibling)}.` };
  }
  if (placement === "after" && fromShown === relShown + 1) {
    return { ok: false, reason: `${titleOf(item)} is already after ${titleOf(sibling)}.` };
  }

  // Align item array order with current reading order in Free grid before applying native `move`.
  const base = layout.grid === "free"
    ? { ...layout, items: [...shown, ...layout.items.filter(entry => entry.hidden)] }
    : layout;
  const from = base.items.findIndex(entry => entry.id === widgetId);
  const rel = base.items.findIndex(entry => entry.id === relativeId);

  /** @type {WidgetId | undefined} */
  let anchorId;
  if (placement === "before") {
    anchorId = from > rel ? relativeId : base.items[rel - 1]?.id;
  } else {
    anchorId = from < rel ? relativeId : base.items[rel + 1]?.id;
  }
  if (!anchorId || anchorId === widgetId) {
    return { ok: false, reason: `${titleOf(item)} cannot be moved ${placement} ${titleOf(sibling)}.` };
  }

  const moved = move(base, widgetId, anchorId);
  // Keep the owner's empty space. Start each widget at the previous occupant's position
  // in reading order and move forward only as far as the preceding widgets require.
  const placed = /** @type {HomeWidgetItem[]} */ ([]);
  if (layout.grid === "free") {
    for (const entry of moved.items) {
      if (entry.hidden) continue;
      const slot = shown[placed.length], prev = placed.at(-1);
      let y = Math.max(slot.y, prev?.y ?? 1);
      const previousSlot = shown[placed.length-1];
      const gap = previousSlot && previousSlot.y===slot.y ? slot.x-previousSlot.x-previousSlot.w : 0;
      let x = prev && prev.y === y ? prev.x + prev.w + gap : slot.x;
      for (;;) {
        if (x + entry.w - 1 > columns) { x = 1; y++; }
        const collision = placed.find(p => x < p.x+p.w && p.x < x+entry.w && y < p.y+p.h);
        if (!collision) break;
        x = collision.x + collision.w;
      }
      placed.push({ ...entry, x, y });
    }
  }
  const next = layout.grid === "free"
    ? normalize({ ...moved, items: [...placed, ...moved.items.filter(entry=>entry.hidden)] })
    : normalize(moved);

  const action = placement === "before" ? "move-before" : "move-after";
  if (!verifyLayoutChange(layout, next, { action, widgetId, relativeId })) {
    return { ok: false, reason: `Could not move ${titleOf(item)} ${placement} ${titleOf(sibling)} without overlap.` };
  }
  return { ok: true, layout: next };
}

/**
 * Hides one shown Home widget in the edit draft using native `hideWidget()` from `home-layout.mjs`,
 * keeping the widget entry and all of its settings intact (no deletion, no persistence).
 * @param {HomeLayout} layout @param {WidgetId} widgetId
 * @returns {{ ok: true, layout: HomeLayout } | { ok: false, reason: string }}
 */
export function removeHomeWidget(layout, widgetId) {
  if (!isSupportedHomeLayout(layout)) {
    return { ok: false, reason: "This Home layout is not supported for layout commands." };
  }
  const item = layout.items.find(entry => entry.id === widgetId);
  if (!item) return { ok: false, reason: "That widget is not in this Home layout." };
  if (item.hidden) return { ok: false, reason: `${titleOf(item)} is already removed from the Home layout draft.` };
  const next = hideWidget(layout, widgetId);
  if (!verifyLayoutChange(layout, next, { action: "remove", widgetId })) {
    return { ok: false, reason: `Could not remove ${titleOf(item)} from the Home layout draft.` };
  }
  return { ok: true, layout: next };
}

/**
 * Restores one hidden Home widget in the edit draft using native `restoreWidget()` from `home-layout.mjs`,
 * keeping all of its saved settings intact without persisting until explicit save.
 * @param {HomeLayout} layout @param {WidgetId} widgetId
 * @returns {{ ok: true, layout: HomeLayout } | { ok: false, reason: string }}
 */
export function restoreHomeWidget(layout, widgetId) {
  if (!isSupportedHomeLayout(layout)) {
    return { ok: false, reason: "This Home layout is not supported for layout commands." };
  }
  const item = layout.items.find(entry => entry.id === widgetId);
  if (!item) return { ok: false, reason: "That widget is not in this Home layout." };
  if (!item.hidden) return { ok: false, reason: `${titleOf(item)} is already on the Home layout draft.` };
  const next = restoreWidget(layout, widgetId);
  if (!verifyLayoutChange(layout, next, { action: "restore", widgetId })) {
    return { ok: false, reason: `Could not add ${titleOf(item)} to the Home layout draft.` };
  }
  return { ok: true, layout: next };
}

/**
 * Whether a DOM element inside Home is mounted, enabled, not inside a hidden/inert/disabled ancestor,
 * and laid out with a non-zero box — even when currently scrolled below or above `.jv-home`'s viewport.
 */
export function isLayoutElementRendered(
  /** @type {Document} */ doc,
  /** @type {HTMLElement | null} */ root,
  /** @type {LayoutElement} */ element,
) {
  const node = /** @type {HTMLElement} */ (/** @type {unknown} */ (element));
  const view = doc.defaultView;
  if (!node || !node.isConnected || !view) return false;
  if (root && !root.contains(node)) return false;
  if ((/** @type {any} */ (node)).disabled || node.hasAttribute("disabled") || node.getAttribute("aria-disabled") === "true") {
    return false;
  }
  for (let current = /** @type {HTMLElement | null} */ (node); current; current = current.parentElement) {
    if (current.getAttribute("aria-hidden") === "true" || current.hasAttribute("hidden") || current.hasAttribute("inert")) {
      return false;
    }
    if (current !== node && (current.getAttribute("aria-disabled") === "true"
      || (current.tagName.toUpperCase() === "FIELDSET" && current.hasAttribute("disabled")))) {
      return false;
    }
    const currentStyle = view.getComputedStyle(current);
    if (current === node) {
      if (!currentStyle || currentStyle.visibility !== "visible" || currentStyle.display === "none") return false;
    } else if (currentStyle && currentStyle.display === "none") {
      return false;
    }
  }
  const rect = node.getBoundingClientRect();
  return rect.width >= 1 && rect.height >= 1;
}

/** Finds the native `LayoutHandles` Remove button inside a rendered Home widget section. */
export function findWidgetRemoveButton(/** @type {LayoutElement | null} */ section, /** @type {string} */ title) {
  if (!section || !section.isConnected) return null;
  const tools = section.querySelector?.(".jv-panel-tools");
  if (!tools || !tools.isConnected) return null;
  const expectedLabel = plain(`Remove ${title} from Home`);
  const buttons = Array.from(tools.querySelectorAll?.("button") ?? []);
  return buttons.find(button => {
    const classes = (button.getAttribute("class") ?? "").split(/\s+/);
    if (classes.includes("jv-widget__grip")) return false;
    const label = plain(button.getAttribute("aria-label"));
    return label === expectedLabel || button.getAttribute("data-tip") === "Remove";
  }) ?? null;
}

/** Whether a DOM element inside Home is onscreen, enabled, uncovered, and not inside a hidden/inert ancestor. */
export function isLayoutElementVisible(
  /** @type {Document} */ doc,
  /** @type {HTMLElement | null} */ root,
  /** @type {LayoutElement} */ element,
  { requireHalf = false } = {},
) {
  if (!isLayoutElementRendered(doc, root, element)) return false;
  const node = /** @type {HTMLElement} */ (/** @type {unknown} */ (element));
  const view = /** @type {Window} */ (doc.defaultView);
  const rect = node.getBoundingClientRect();

  let clipLeft = 0;
  let clipTop = 0;
  let clipRight = view.innerWidth;
  let clipBottom = view.innerHeight;
  const scroller = typeof node.closest === "function" ? node.closest(".jv-home") : null;
  if (scroller && scroller !== node) {
    const frame = scroller.getBoundingClientRect();
    if (frame.width < 1 || frame.height < 1) return false;
    clipLeft = Math.max(clipLeft, frame.left);
    clipTop = Math.max(clipTop, frame.top);
    clipRight = Math.min(clipRight, frame.right);
    clipBottom = Math.min(clipBottom, frame.bottom);
  }

  const visLeft = Math.max(rect.left, clipLeft);
  const visTop = Math.max(rect.top, clipTop);
  const visRight = Math.min(rect.right, clipRight);
  const visBottom = Math.min(rect.bottom, clipBottom);
  const visW = visRight - visLeft;
  const visH = visBottom - visTop;
  if (visW < 1 || visH < 1) return false;

  if (requireHalf) {
    const minW = Math.min(rect.width / 2, (clipRight - clipLeft) / 2);
    const minH = Math.min(rect.height / 2, (clipBottom - clipTop) / 2);
    if (visW < minW || visH < minH) return false;
  }

  const x = visLeft + visW / 2;
  const y = visTop + visH / 2;
  if (x < 0 || y < 0 || x >= view.innerWidth || y >= view.innerHeight) return false;
  const hit = doc.elementFromPoint(x, y);
  return !!hit && node.contains(hit);
}

/** Whether a rendered widget section has live, enabled Home edit handles (move grip + resize corner). */
export function isWidgetSectionEditable(/** @type {HTMLElement | null} */ root, /** @type {LayoutElement} */ section) {
  if (!section || !section.isConnected) return false;
  if (root && !(root.getAttribute("class") ?? "").split(/\s+/).includes("is-editing")) return false;
  const grip = section.querySelector?.(".jv-widget__grip");
  const corner = section.querySelector?.(".jv-widget__size");
  if (!grip || !grip.isConnected || !corner || !corner.isConnected) return false;
  if (grip.disabled || grip.hasAttribute("disabled") || grip.getAttribute("aria-disabled") === "true") return false;
  if (corner.disabled || corner.hasAttribute("disabled") || corner.getAttribute("aria-disabled") === "true") return false;
  return true;
}

/** Live DOM environment for Home layout command discovery and execution guards. */
export function documentLayoutEnv(
  /** @type {Document} */ doc,
  /** @type {() => HTMLElement | null} */ getRoot,
  /** @type {(() => HTMLButtonElement | null) | undefined} */ getSaveButton,
  /** @type {(() => HTMLButtonElement | null) | undefined} */ getAddButton,
  /** @type {(() => HTMLButtonElement | null) | undefined} */ getEditButton,
) {
  const isModalVisible = (/** @type {Element} */ modal) =>
    isLayoutElementVisible(doc, null, /** @type {any} */ (modal));

  return /** @type {LayoutCommandEnv} */ ({
    widgetSection: widgetId => {
      const root = getRoot();
      if (!root) return null;
      return /** @type {any} */ (Array.from(root.querySelectorAll("[data-widget]"))
        .find(node => node.getAttribute("data-widget") === widgetId) ?? null);
    },
    saveButton: () => {
      const explicit = getSaveButton?.();
      if (explicit) return /** @type {any} */ (explicit);
      const root = getRoot();
      if (!root) return null;
      const head = root.querySelector(".jv-pagehead") ?? root;
      return /** @type {any} */ (Array.from(head.querySelectorAll("button"))
        .find(button => plain(button.textContent) === "Save layout") ?? null);
    },
    addWidgetButton: () => {
      const explicit = getAddButton?.();
      if (explicit) return /** @type {any} */ (explicit);
      const root = getRoot();
      if (!root) return null;
      const head = root.querySelector(".jv-pagehead") ?? root;
      return /** @type {any} */ (Array.from(head.querySelectorAll("button"))
        .find(button => plain(button.textContent) === "Add widget") ?? null);
    },
    editButton: () => {
      const explicit = getEditButton?.();
      if (explicit) return /** @type {any} */ (explicit);
      const root = getRoot();
      if (!root) return null;
      const head = root.querySelector(".jv-pagehead") ?? root;
      return /** @type {any} */ (Array.from(head.querySelectorAll("button"))
        .find(button => plain(button.textContent) === "Edit Home") ?? null);
    },
    removeButton: (section, title) => findWidgetRemoveButton(section, title),
    modalOpen: () => Array.from(doc.querySelectorAll('[aria-modal="true"], dialog[open]'))
      .filter(element => element.getAttribute("aria-modal") === "true" || (typeof element.matches === "function" && element.matches(":modal")))
      .some(isModalVisible),
    visible: element => isLayoutElementVisible(doc, getRoot(), element, { requireHalf: element.hasAttribute("data-widget") }),
    rendered: element => isLayoutElementRendered(doc, getRoot(), element),
    editable: section => isWidgetSectionEditable(getRoot(), section),
    reveal: (element, fallback) => {
      const target = element?.isConnected ? element : fallback?.isConnected ? fallback : null;
      if (!target || typeof target.scrollIntoView !== "function") return false;
      target.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      return true;
    },
  });
}

/** Finds visible, editable widgets on Home in current reading order (strictly onscreen — never below-fold). */
export function findVisibleEditableWidgets(/** @type {LayoutCommandEnv} */ env, /** @type {HomeLayout} */ layout) {
  /** @type {Array<{ item: HomeWidgetItem, section: LayoutElement }>} */
  const found = [];
  for (const item of shownItems(layout)) {
    const section = env.widgetSection(item.id);
    if (!section || !section.isConnected || !env.visible(section) || !env.editable(section)) continue;
    found.push({ item, section });
  }
  return found;
}

/**
 * Finds all shown Home widgets (including below-fold widgets) that can be removed into the edit draft:
 * - In Edit Home (`editing: true`): real rendered section with live edit handles and native `LayoutHandles` Remove button.
 * - Outside Edit Home (`editing: false`): real rendered section when the native `Edit Home` button is visible.
 */
export function findRemovableWidgets(
  /** @type {LayoutCommandEnv} */ env,
  /** @type {HomeLayout} */ layout,
  { editing = true } = {},
) {
  /** @type {Array<{ item: HomeWidgetItem, section: LayoutElement, removeButton: LayoutElement | null }>} */
  const found = [];
  const isRendered = (/** @type {LayoutElement} */ el) => (env.rendered ? env.rendered(el) : env.visible(el));
  if (!editing) {
    const editBtn = env.editButton?.() ?? null;
    if (!editBtn || !editBtn.isConnected || !env.visible(editBtn)) return found;
    for (const item of shownItems(layout)) {
      const section = env.widgetSection(item.id);
      if (!section || !section.isConnected || !isRendered(section)) continue;
      found.push({ item, section, removeButton: null });
    }
    return found;
  }
  for (const item of shownItems(layout)) {
    const section = env.widgetSection(item.id);
    if (!section || !section.isConnected || !isRendered(section) || !env.editable(section)) continue;
    const removeButton = env.removeButton ? env.removeButton(section, titleOf(item)) : findWidgetRemoveButton(section, titleOf(item));
    if (!removeButton || !removeButton.isConnected || !isRendered(removeButton)) continue;
    found.push({ item, section, removeButton });
  }
  return found;
}

/**
 * Finds all real hidden Home widgets that can be restored into the edit draft:
 * - In Edit Home (`editing: true`): when the native `Add widget` control in `.jv-pagehead` is visible.
 * - Outside Edit Home (`editing: false`): when the native `Edit Home` control in `.jv-pagehead` is visible.
 */
export function findRestorableWidgets(
  /** @type {LayoutCommandEnv} */ env,
  /** @type {HomeLayout} */ layout,
  { editing = true } = {},
) {
  const hidden = layout.items.filter(item => item.hidden);
  if (!hidden.length) return [];
  const entryButton = editing ? (env.addWidgetButton?.() ?? null) : (env.editButton?.() ?? null);
  if (!entryButton || !entryButton.isConnected || !env.visible(entryButton)) return [];
  return hidden.map(item => ({ item, addButton: editing ? entryButton : null, editButton: editing ? null : entryButton }));
}

/**
 * Builds the `layoutCommands` control items and post-render verification state for
 * `useControlPart(control, "layoutCommands", items, state)`.
 *
 * @param {{
 *   env: LayoutCommandEnv,
 *   saved: HomeLayout,
 *   draft: HomeLayout | null,
 *   editing: boolean,
 *   saveError: string,
 *   saveErrorTick: number,
 *   token: number,
 *   getLive: () => {
 *     editing: boolean,
 *     saved: HomeLayout,
 *     draft: HomeLayout | null,
 *     saveError: string,
 *     saveErrorTick: number,
 *     token: number,
 *   },
 *   setDraft: (next: HomeLayout) => void,
 *   saveLayout: (next: HomeLayout) => boolean | Promise<boolean>,
 *   onSaveFailed?: () => void,
 * }} options
 * @returns {{
 *   items: ControlItem[],
 *   state: LayoutCommandsState,
 *   fingerprint: string,
 *   visibleWidgetIds: WidgetId[],
 *   removableWidgetIds: WidgetId[],
 *   restorableWidgetIds: WidgetId[],
 * }}
 */
export function buildLayoutCommands({
  env,
  saved,
  draft,
  editing,
  saveError,
  saveErrorTick,
  token,
  getLive,
  setDraft,
  saveLayout,
  onSaveFailed,
}) {
  const savedSignature = layoutSignature(saved);
  const inEdit = Boolean(editing && draft);
  const activeLayout = inEdit ? draft : saved;
  const supported = Boolean(activeLayout) && isSupportedHomeLayout(activeLayout);
  const overlap = Boolean(activeLayout) && hasOverlap(activeLayout);
  const draftSignature = inEdit && draft ? layoutSignature(draft) : "";
  const geom = inEdit && supported && draft ? draftGeometrySummary(draft) : { order: /** @type {WidgetId[]} */ ([]), boxes: {} };
  const hiddenIds = inEdit && supported && draft
    ? draft.items.filter(item => item.hidden).map(item => item.id)
    : /** @type {WidgetId[]} */ ([]);

  /** @type {LayoutCommandsState} */
  const state = {
    editing: inEdit,
    supported,
    grid: activeLayout?.grid ?? null,
    token,
    draftSignature,
    savedSignature,
    order: geom.order,
    hidden: hiddenIds,
    boxes: geom.boxes,
    overlap,
    saveError,
    saveErrorTick,
  };

  if (env.modalOpen() || !supported || !activeLayout) {
    return {
      items: [],
      state,
      fingerprint: JSON.stringify([state, []]),
      visibleWidgetIds: [],
      removableWidgetIds: [],
      restorableWidgetIds: [],
    };
  }

  const visibleEditable = inEdit && draft ? findVisibleEditableWidgets(env, draft) : [];
  const visibleWidgetIds = visibleEditable.map(entry => entry.item.id);
  const removable = findRemovableWidgets(env, activeLayout, { editing: inEdit });
  const removableWidgetIds = removable.map(entry => entry.item.id);
  const restorable = findRestorableWidgets(env, activeLayout, { editing: inEdit });
  const restorableWidgetIds = restorable.map(entry => entry.item.id);
  const isRendered = (/** @type {LayoutElement} */ el) => (env.rendered ? env.rendered(el) : env.visible(el));
  const findRemoveBtn = (/** @type {LayoutElement} */ section, /** @type {string} */ title) =>
    (env.removeButton ? env.removeButton(section, title) : findWidgetRemoveButton(section, title));
  const titleCounts = new Map();
  for (const { item } of visibleEditable) {
    const key = titleOf(item).toLowerCase();
    titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1);
  }

  const capturedToken = token;
  const capturedDraftSignature = draftSignature;
  const capturedSavedSignature = savedSignature;

  /** Live guard run before every draft or save action to reject stale revisions, overlays, or unsupported layouts. */
  const requireLiveEditDraft = () => {
    const live = getLive();
    if (!live.editing || !live.draft) throw new ControlRefusal("Home is not in edit mode.");
    if (env.modalOpen()) throw new ControlRefusal("Close the dialog over Home before changing the layout.");
    if (live.token !== capturedToken || layoutSignature(live.draft) !== capturedDraftSignature) {
      throw new ControlRefusal("The Home layout changed before this command arrived. Ask again.");
    }
    if (!isSupportedHomeLayout(live.draft)) {
      throw new ControlRefusal("This Home layout is not supported for layout commands.");
    }
    return live;
  };

  /** Live guard run before atomic idle-Home actions that validate `saved`, enter Edit Home, and stage one change. */
  const requireLiveIdleLayout = () => {
    const live = getLive();
    if (env.modalOpen()) throw new ControlRefusal("Close the dialog over Home before changing the layout.");
    if (live.token !== capturedToken || live.editing || live.draft) {
      throw new ControlRefusal("The Home layout changed before this command arrived. Ask again.");
    }
    if (!live.saved || !isSupportedHomeLayout(live.saved)) {
      throw new ControlRefusal("This Home layout is not supported for layout commands.");
    }
    if (layoutSignature(live.saved) !== capturedSavedSignature) {
      throw new ControlRefusal("The Home layout changed before this command arrived. Ask again.");
    }
    return live;
  };

  const isEditChromeRendered = () => {
    const liveSave = env.saveButton();
    const liveAdd = env.addWidgetButton?.() ?? null;
    return Boolean(liveSave && liveSave.isConnected && env.visible(liveSave)
      && liveAdd && liveAdd.isConnected && env.visible(liveAdd));
  };

  const requireVisibleEditableWidget = (/** @type {WidgetId} */ widgetId, /** @type {string} */ missingMessage) => {
    const section = env.widgetSection(widgetId);
    if (!section || !section.isConnected || !env.visible(section) || !env.editable(section)) {
      throw new ControlRefusal(missingMessage);
    }
    return section;
  };

  /** @type {ControlItem[]} */
  const items = [];

  if (inEdit && draft) for (const { item } of visibleEditable) {
    const widgetId = item.id;
    const key = widgetKey(widgetId, capturedToken);
    const displayName = titleOf(item);
    const disambiguated = (titleCounts.get(displayName.toLowerCase()) ?? 0) > 1 && displayName !== widgets[widgetId].title
      ? `${displayName} (${widgets[widgetId].title})`
      : displayName;
    const label = `Home widget · ${disambiguated} (${span(draft, item)} × ${item.h})`;

    if (growHomeWidget(draft, widgetId).ok) {
      let expectedSignature = "";
      /** @type {WidgetBoxSummary | null} */
      let expectedBox = null;
      items.push({
        key,
        label,
        action: "grow",
        run: () => {
          const live = requireLiveEditDraft();
          requireVisibleEditableWidget(widgetId, `${displayName} is no longer visible and editable on Home.`);
          const result = growHomeWidget(/** @type {HomeLayout} */ (live.draft), widgetId);
          if (!result.ok) throw new ControlRefusal(result.reason);
          expectedSignature = layoutSignature(result.layout);
          expectedBox = draftGeometrySummary(result.layout).boxes[widgetId] ?? null;
          setDraft(result.layout);
        },
        check: (nextState, beforeState) => {
          const part = nextState.parts[LAYOUT_COMMANDS_PART];
          const prev = beforeState.parts[LAYOUT_COMMANDS_PART];
          if (nextState.surface !== "home" || !part) return false;
          if (!part.editing) return "Home left edit mode before the widget was resized.";
          if (part.savedSignature !== prev?.savedSignature) return "Layout edit should stay in draft until explicitly saved.";
          if (!expectedSignature || !expectedBox) return false;
          if (part.draftSignature !== expectedSignature || part.overlap || !part.supported || part.token === prev?.token) return false;
          const actual = part.boxes?.[widgetId];
          const prior = prev?.boxes?.[widgetId];
          if (!actual || !prior) return false;
          if (actual.w !== expectedBox.w || actual.h !== expectedBox.h || actual.x !== expectedBox.x || actual.y !== expectedBox.y) {
            return false;
          }
          return part.grid === "free"
            ? actual.w >= prior.w && actual.h >= prior.h && (actual.w > prior.w || actual.h > prior.h)
            : actual.h > prior.h;
        },
      });
    }

    if (shrinkHomeWidget(draft, widgetId).ok) {
      let expectedSignature = "";
      /** @type {WidgetBoxSummary | null} */
      let expectedBox = null;
      items.push({
        key,
        label,
        action: "shrink",
        run: () => {
          const live = requireLiveEditDraft();
          requireVisibleEditableWidget(widgetId, `${displayName} is no longer visible and editable on Home.`);
          const result = shrinkHomeWidget(/** @type {HomeLayout} */ (live.draft), widgetId);
          if (!result.ok) throw new ControlRefusal(result.reason);
          expectedSignature = layoutSignature(result.layout);
          expectedBox = draftGeometrySummary(result.layout).boxes[widgetId] ?? null;
          setDraft(result.layout);
        },
        check: (nextState, beforeState) => {
          const part = nextState.parts[LAYOUT_COMMANDS_PART];
          const prev = beforeState.parts[LAYOUT_COMMANDS_PART];
          if (nextState.surface !== "home" || !part) return false;
          if (!part.editing) return "Home left edit mode before the widget was resized.";
          if (part.savedSignature !== prev?.savedSignature) return "Layout edit should stay in draft until explicitly saved.";
          if (!expectedSignature || !expectedBox) return false;
          if (part.draftSignature !== expectedSignature || part.overlap || !part.supported || part.token === prev?.token) return false;
          const actual = part.boxes?.[widgetId];
          const prior = prev?.boxes?.[widgetId];
          if (!actual || !prior) return false;
          if (actual.w !== expectedBox.w || actual.h !== expectedBox.h || actual.x !== expectedBox.x || actual.y !== expectedBox.y) {
            return false;
          }
          return part.grid === "free"
            ? actual.w <= prior.w && actual.h <= prior.h && (actual.w < prior.w || actual.h < prior.h)
            : actual.h < prior.h;
        },
      });
    }

    if (visibleEditable.length >= 2) {
      for (const [action, placement] of /** @type {const} */ ([["move-before", "before"], ["move-after", "after"]])) {
        let expectedSignature = "";
        /** @type {WidgetId | null} */
        let expectedRelativeId = null;
        items.push({
          key,
          label,
          action,
          run: (/** @type {ControlInput} */ cmd) => {
            const live = requireLiveEditDraft();
            requireVisibleEditableWidget(widgetId, `${displayName} is no longer visible and editable on Home.`);
            const parsed = parseWidgetKey(cmd?.relativeKey);
            if (!parsed) {
              throw new ControlRefusal("Choose another visible Home widget to move relative to.");
            }
            if (parsed.token !== capturedToken) {
              throw new ControlRefusal("The Home layout changed before this command arrived. Ask again.");
            }
            if (parsed.widgetId === widgetId) {
              throw new ControlRefusal("Choose a different visible widget to move relative to.");
            }
            requireVisibleEditableWidget(parsed.widgetId, "The target sibling widget is no longer visible on Home.");
            const result = reorderHomeWidget(/** @type {HomeLayout} */ (live.draft), widgetId, parsed.widgetId, placement);
            if (!result.ok) throw new ControlRefusal(result.reason);
            expectedSignature = layoutSignature(result.layout);
            expectedRelativeId = parsed.widgetId;
            setDraft(result.layout);
          },
          check: (nextState, beforeState) => {
            const part = nextState.parts[LAYOUT_COMMANDS_PART];
            const prev = beforeState.parts[LAYOUT_COMMANDS_PART];
            if (nextState.surface !== "home" || !part) return false;
            if (!part.editing) return "Home left edit mode before the widget was moved.";
            if (part.savedSignature !== prev?.savedSignature) return "Layout edit should stay in draft until explicitly saved.";
            if (!expectedSignature || !expectedRelativeId) return false;
            if (part.draftSignature !== expectedSignature || part.overlap || !part.supported || part.token === prev?.token) return false;
            const order = Array.isArray(part.order) ? part.order : [];
            const idx = order.indexOf(widgetId);
            const relIdx = order.indexOf(expectedRelativeId);
            if (idx < 0 || relIdx < 0) return false;
            return placement === "before" ? idx === relIdx - 1 : idx === relIdx + 1;
          },
        });
      }
    }
  }

  for (const { item } of removable) {
    const widgetId = item.id;
    const displayTitle = titleOf(item);
    const displayName = widgetDisplayName(item);
    let expectedSignature = "";
    let executed = false;
    items.push({
      key: removeKey(widgetId, capturedToken),
      label: `Remove ${displayName} widget from Home layout draft`,
      action: "activate",
      run: () => {
        if (executed) throw new ControlRefusal("This Home layout command was already executed.");
        /** @type {HomeLayout} */
        let sourceLayout;
        if (inEdit) {
          const live = requireLiveEditDraft();
          const section = env.widgetSection(widgetId);
          if (!section || !section.isConnected || !isRendered(section) || !env.editable(section)) {
            throw new ControlRefusal(`${displayTitle} is no longer editable on Home.`);
          }
          const removeBtn = findRemoveBtn(section, displayTitle);
          if (!removeBtn || !removeBtn.isConnected || !isRendered(removeBtn)) {
            throw new ControlRefusal(`The Remove control for ${displayTitle} is not available.`);
          }
          if (!env.visible(removeBtn)) {
            if (!env.reveal) {
              throw new ControlRefusal(`The Remove control for ${displayTitle} is not visible on Home.`);
            }
            env.reveal(removeBtn, section);
            if (!removeBtn.isConnected || !env.visible(removeBtn)) {
              throw new ControlRefusal(`Could not reveal the Remove control for ${displayTitle}.`);
            }
          }
          sourceLayout = /** @type {HomeLayout} */ (live.draft);
        } else {
          const live = requireLiveIdleLayout();
          const liveEditBtn = env.editButton?.() ?? null;
          if (!liveEditBtn || !liveEditBtn.isConnected || !env.visible(liveEditBtn)) {
            throw new ControlRefusal("Edit Home is no longer available.");
          }
          const section = env.widgetSection(widgetId);
          if (!section || !section.isConnected || !isRendered(section)) {
            throw new ControlRefusal(`${displayTitle} is no longer on Home.`);
          }
          sourceLayout = live.saved;
        }
        const result = removeHomeWidget(sourceLayout, widgetId);
        if (!result.ok) throw new ControlRefusal(result.reason);
        expectedSignature = layoutSignature(result.layout);
        executed = true;
        setDraft(result.layout);
      },
      check: (nextState, beforeState) => {
        const part = nextState.parts[LAYOUT_COMMANDS_PART];
        const prev = beforeState.parts[LAYOUT_COMMANDS_PART];
        if (nextState.surface !== "home" || !part) return false;
        if (!part.editing) return inEdit ? "Home left edit mode before the widget was removed." : false;
        if (nextState.parts.home && nextState.parts.home.editing !== true) return false;
        if (part.savedSignature !== prev?.savedSignature) return "Layout edit should stay in draft until explicitly saved.";
        if (!expectedSignature) return false;
        if (part.draftSignature !== expectedSignature || part.overlap || !part.supported || part.token === prev?.token) return false;
        const order = Array.isArray(part.order) ? part.order : [];
        const hidden = Array.isArray(part.hidden) ? part.hidden : [];
        if (order.includes(widgetId) || !hidden.includes(widgetId) || part.boxes?.[widgetId]) return false;
        const liveSection = env.widgetSection(widgetId);
        if (liveSection && liveSection.isConnected) return false;
        if (!inEdit) {
          if (!isEditChromeRendered()) return false;
          if (!order.every(id => {
            const s = env.widgetSection(id);
            return Boolean(s && s.isConnected && isRendered(s) && env.editable(s));
          })) return false;
        }
        return true;
      },
    });
  }

  for (const { item } of restorable) {
    const widgetId = item.id;
    const displayTitle = titleOf(item);
    const displayName = widgetDisplayName(item);
    let expectedSignature = "";
    /** @type {WidgetBoxSummary | null} */
    let expectedBox = null;
    let revealed = false;
    let executed = false;
    items.push({
      key: restoreKey(widgetId, capturedToken),
      label: `Add ${displayName} widget to Home layout draft`,
      action: "activate",
      run: () => {
        if (executed) throw new ControlRefusal("This Home layout command was already executed.");
        /** @type {HomeLayout} */
        let sourceLayout;
        if (inEdit) {
          const live = requireLiveEditDraft();
          const liveAddBtn = env.addWidgetButton?.() ?? null;
          if (!liveAddBtn || !liveAddBtn.isConnected || !env.visible(liveAddBtn)) {
            throw new ControlRefusal("Add widget is no longer available on Home.");
          }
          sourceLayout = /** @type {HomeLayout} */ (live.draft);
        } else {
          const live = requireLiveIdleLayout();
          const liveEditBtn = env.editButton?.() ?? null;
          if (!liveEditBtn || !liveEditBtn.isConnected || !env.visible(liveEditBtn)) {
            throw new ControlRefusal("Edit Home is no longer available.");
          }
          sourceLayout = live.saved;
        }
        const result = restoreHomeWidget(sourceLayout, widgetId);
        if (!result.ok) throw new ControlRefusal(result.reason);
        expectedSignature = layoutSignature(result.layout);
        expectedBox = draftGeometrySummary(result.layout).boxes[widgetId] ?? null;
        revealed = false;
        executed = true;
        setDraft(result.layout);
      },
      check: (nextState, beforeState) => {
        const part = nextState.parts[LAYOUT_COMMANDS_PART];
        const prev = beforeState.parts[LAYOUT_COMMANDS_PART];
        if (nextState.surface !== "home" || !part) return false;
        if (!part.editing) return inEdit ? "Home left edit mode before the widget was added." : false;
        if (nextState.parts.home && nextState.parts.home.editing !== true) return false;
        if (part.savedSignature !== prev?.savedSignature) return "Layout edit should stay in draft until explicitly saved.";
        if (!expectedSignature || !expectedBox) return false;
        if (part.draftSignature !== expectedSignature || part.overlap || !part.supported || part.token === prev?.token) return false;
        const order = Array.isArray(part.order) ? part.order : [];
        const hidden = Array.isArray(part.hidden) ? part.hidden : [];
        if (!order.includes(widgetId) || hidden.includes(widgetId)) return false;
        const actual = part.boxes?.[widgetId];
        if (!actual || actual.w !== expectedBox.w || actual.h !== expectedBox.h || actual.x !== expectedBox.x || actual.y !== expectedBox.y) {
          return false;
        }
        if (!inEdit && !isEditChromeRendered()) return false;
        const section = env.widgetSection(widgetId);
        if (!section || !section.isConnected || !isRendered(section) || !env.editable(section)) return false;
        const removeBtn = findRemoveBtn(section, displayTitle);
        if (!removeBtn || !removeBtn.isConnected || !isRendered(removeBtn)) return false;
        if (!env.visible(section)) {
          if (!revealed && env.reveal) {
            revealed = true;
            env.reveal(section, section);
          }
          if (!env.visible(section)) return false;
        }
        return true;
      },
    });
  }

  const saveBtn = inEdit ? env.saveButton() : null;
  if (saveBtn && saveBtn.isConnected && env.visible(saveBtn)) {
    let expectedSavedSignature = "";
    /** @type {"idle"|"pending"|"saved"|"failed"} */
    let outcome = "idle";
    let waitedForError = false;
    items.push({
      key: saveKey(capturedToken),
      label: "Save Home layout",
      action: "save",
      run: () => {
        const live = requireLiveEditDraft();
        const liveSaveBtn = env.saveButton();
        if (!liveSaveBtn || !liveSaveBtn.isConnected || !env.visible(liveSaveBtn)) {
          throw new ControlRefusal("Save layout is no longer visible on screen.");
        }
        const currentDraft = /** @type {HomeLayout} */ (live.draft);
        if (hasOverlap(currentDraft)) {
          throw new ControlRefusal("Cannot save a Home layout with overlapping widgets.");
        }
        expectedSavedSignature = layoutSignature(currentDraft);
        outcome = "pending";
        waitedForError = false;
        let result;
        try {
          result = saveLayout(currentDraft);
        } catch {
          outcome = "failed";
          onSaveFailed?.();
          throw new ControlRefusal("Could not save the layout on this PC.");
        }
        if (result && typeof (/** @type {any} */ (result)).then === "function") {
          Promise.resolve(result).then(
            ok => {
              if (ok === false) { outcome = "failed"; onSaveFailed?.(); }
              else outcome = "saved";
            },
            () => { outcome = "failed"; onSaveFailed?.(); },
          );
        } else if (result === false) {
          outcome = "failed";
          onSaveFailed?.();
        } else {
          outcome = "saved";
        }
      },
      check: (nextState, beforeState) => {
        const part = nextState.parts[LAYOUT_COMMANDS_PART];
        const prev = beforeState.parts[LAYOUT_COMMANDS_PART];
        if (nextState.surface !== "home" || !part) return false;
        const hasNewError = Boolean(part.saveError) && (
          part.saveError !== prev?.saveError || (part.saveErrorTick ?? 0) > (prev?.saveErrorTick ?? 0)
        );
        if (hasNewError) return part.saveError;
        if (outcome === "failed") {
          if (part.saveError) return part.saveError;
          if (!waitedForError) { waitedForError = true; return false; }
          return "Could not save the layout on this PC.";
        }
        if (!part.editing) {
          if (outcome === "saved" && part.savedSignature === expectedSavedSignature && !part.saveError) {
            return true;
          }
          return "The Home layout was not saved.";
        }
        return false;
      },
    });
  }

  const fingerprint = JSON.stringify([state, items.map(item => [item.key, item.label, item.action])]);
  return { items, state, fingerprint, visibleWidgetIds, removableWidgetIds, restorableWidgetIds };
}
