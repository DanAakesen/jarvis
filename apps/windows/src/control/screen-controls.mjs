// The app's own controls that are on screen now, for Voice and Chat to point at beside the items pages offer themselves.
// Only controls whose result the app draws on screen are found, and only to change the view, never to change data:
// generic "select" controls — a tab (aria-selected), a menu or section that opens (aria-expanded) and a choice in a
// group registered as view-only with data-control="choice" (aria-pressed) — plus explicit component opt-in for
// reversible view-only toggles (data-control-toggle with aria-pressed or aria-expanded, offered as enable/disable on
// one key with checked) and reversible dialog triggers (data-control-activate with aria-controls naming the real
// dialog, offered as activate). Buttons that save, send, share, delete or tick, switches and checkboxes, and
// everything inside content (the conversation, results, the browser, other people's text), are never found. "open"
// stays with the records a page offers, so "open the second one" counts only those.
import { ControlRefusal } from "./workspace-control.mjs";

/**
 * @typedef {import("./workspace-control.mjs").ControlItem} ControlItem
 * @typedef {{tagName:string,id?:string,isConnected:boolean,disabled?:boolean,parentElement:any,textContent:string|null,
 *   getAttribute(name:string):string|null,hasAttribute(name:string):boolean,contains(other:any):boolean,click():void}} ScreenElement
 * @typedef {{candidates():ScreenElement[],modals():ScreenElement[],visible(element:ScreenElement):boolean,byId(id:string):ScreenElement|null}} ScreenEnv
 * @typedef {{key:string,label:string,kind:string,shown?:string,checked?:boolean,targetId?:string,target?:ScreenElement,desiredOpen?:boolean,element:ScreenElement}} ScreenControl
 */

/** What makes an element one of the generic select controls, and the attribute its result is drawn in. */
const kinds = /** @type {const} */ ([["tab", "aria-selected"], ["menu", "aria-expanded"], ["section", "aria-expanded"], ["choice", "aria-pressed"]]);
// One number per element for as long as it lives. A control drawn again as a new element under the same name is a new
// item: the screen gets a new revision, and a command chosen from the old one is refused.
const serials = new WeakMap();
let serial = 0;
const serialOf = (/** @type {object} */ element) => serials.get(element) ?? (serials.set(element, ++serial), serial);
const longest = 60, longestContext = 40;
const groupRoles = new Set(["group", "tablist", "radiogroup", "toolbar", "menu", "menubar", "dialog", "alertdialog", "region"]);
const groupTags = new Set(["NAV", "SECTION", "DIALOG", "FORM", "ASIDE"]);

const attr = (/** @type {ScreenElement} */ element, /** @type {string} */ name) => element.getAttribute(name);
/** Text with whitespace and control characters folded to single spaces. */
// eslint-disable-next-line no-control-regex
const plain = (/** @type {string|null|undefined} */ text) => String(text ?? "").replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim();
const isButton = (/** @type {ScreenElement} */ element) => {
  const role = attr(element, "role");
  return element.tagName.toUpperCase() === "BUTTON" && (!role || role === "button");
};
const isDialog = (/** @type {ScreenElement|null|undefined} */ element) => {
  if (!element) return false;
  const tag = element.tagName.toUpperCase(), role = attr(element, "role");
  return tag === "DIALOG" || role === "dialog" || role === "alertdialog";
};
const topModal = (/** @type {ScreenEnv} */ env) => env.modals().filter(env.visible).at(-1);

/** Content, not app chrome: text and buttons in it come from data, other people or the web, so nothing in it is found. */
function content(/** @type {ScreenElement} */ element) {
  const tag = element.tagName.toUpperCase(), editable = attr(element, "contenteditable");
  if (tag === "IFRAME" || tag === "WEBVIEW" || tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (editable !== null && editable !== "false") return true;
  return attr(element, "data-control") === "skip" || attr(element, "data-control-key") !== null || attr(element, "role") === "log"
    || attr(element, "data-result-id") !== null || attr(element, "aria-hidden") === "true" || element.hasAttribute("inert")
    || element.id === "chat-side-panel" || (attr(element, "class") ?? "").split(/\s+/).includes("browser-pane");
}

/** Whether a real dialog target is currently connected, open, visible, and not covered by a higher modal. */
function dialogShown(/** @type {ScreenEnv} */ env, /** @type {ScreenElement|null|undefined} */ target) {
  if (!target || !target.isConnected || !isDialog(target) || !env.visible(target)) return false;
  if (attr(target, "aria-hidden") === "true" || target.hasAttribute("hidden") || target.hasAttribute("inert")) return false;
  if (target.tagName.toUpperCase() === "DIALOG" && !target.hasAttribute("open")) return false;
  const top = topModal(env);
  return !top || top === target || top.contains(target);
}

/** Whether a controlled target lives inside content or an opt-out container. */
function targetInContent(/** @type {ScreenElement} */ target) {
  if (attr(target, "data-control") === "skip" || attr(target, "data-control-key") !== null) return true;
  for (let node = target.parentElement; node; node = node.parentElement) if (content(node)) return true;
  return false;
}

/**
 * Classifies one candidate element. Explicit opt-in attributes (data-control-toggle, data-control-activate) are
 * validated strictly and never fall through to generic select discovery if malformed or conflicting.
 */
function classify(/** @type {ScreenElement} */ element, /** @type {ScreenEnv} */ env) {
  const hasToggle = element.hasAttribute("data-control-toggle");
  const hasActivate = element.hasAttribute("data-control-activate");
  if (hasToggle && hasActivate) return undefined;
  if (hasToggle) {
    if (!isButton(element) || attr(element, "aria-haspopup") !== null) return undefined;
    const pressed = attr(element, "aria-pressed"), expanded = attr(element, "aria-expanded");
    if ((pressed !== null) === (expanded !== null)) return undefined;
    const shown = pressed !== null ? "aria-pressed" : "aria-expanded";
    const value = pressed ?? expanded;
    if (value !== "true" && value !== "false") return undefined;
    return { kind: "toggle", shown, checked: value === "true", nameAttr: "data-control-toggle" };
  }
  if (hasActivate) {
    if (!isButton(element)) return undefined;
    if (attr(element, "aria-pressed") !== null || attr(element, "aria-expanded") !== null
      || attr(element, "aria-checked") !== null || attr(element, "aria-selected") !== null) return undefined;
    const rawControls = attr(element, "aria-controls");
    const ids = rawControls ? rawControls.trim().split(/\s+/).filter(Boolean) : [];
    if (ids.length !== 1) return undefined;
    const targetId = ids[0], target = env.byId(targetId);
    if (!target || !target.isConnected || !isDialog(target) || targetInContent(target)) return undefined;
    const popup = attr(element, "aria-haspopup");
    const shown = dialogShown(env, target);
    if (popup === "dialog") {
      if (target.contains(element) || shown) return undefined;
      return { kind: "activate", targetId, target, desiredOpen: true, nameAttr: "data-control-activate" };
    }
    if (popup === null) {
      if (!target.contains(element) || !shown) return undefined;
      return { kind: "activate", targetId, target, desiredOpen: false, nameAttr: "data-control-activate" };
    }
    return undefined;
  }
  const role = attr(element, "role");
  if (role === "tab") return attr(element, "aria-selected") === "false" ? { kind: kinds[0][0], shown: kinds[0][1] } : undefined;
  if (!isButton(element)) return undefined;
  if (attr(element, "aria-expanded") === "false") {
    const k = ["menu", "true", "listbox"].includes(attr(element, "aria-haspopup") ?? "") ? kinds[1] : attr(element, "aria-haspopup") ? undefined : kinds[2];
    return k && { kind: k[0], shown: k[1] };
  }
  if (attr(element, "aria-pressed") === "false" && attr(element, "aria-haspopup") === null && attr(element, "aria-expanded") === null)
    return { kind: kinds[3][0], shown: kinds[3][1] };
  return undefined;
}

/** The name a person sees on the control: its own aria-label or the elements it names, else its own text. */
function nameOf(/** @type {ScreenElement} */ element, /** @type {ScreenEnv} */ env, /** @type {string|undefined} */ nameAttr) {
  if (nameAttr) {
    const raw = attr(element, nameAttr);
    if (raw !== null && raw !== "") {
      const explicit = plain(raw);
      return explicit && explicit.length <= longest ? explicit : "";
    }
  }
  const labelled = attr(element, "aria-labelledby");
  const text = plain(attr(element, "aria-label")) || (labelled ? plain(labelled.split(/\s+/).map(id => env.byId(id)?.textContent ?? "").join(" ")) : "") || plain(element.textContent);
  return text.length <= longest ? text : "";
}

/**
 * Walks from the control to the top once: refuses it inside content or a disabled group, requires a tablist for a tab
 * and a registered group for a choice, refuses explicit toggles/triggers inside choice groups, and names it by the
 * nearest labelled group around it.
 */
function placeOf(/** @type {ScreenElement} */ element, /** @type {string} */ kind) {
  let context = "", list = false, choice = false;
  for (let node = element; node; node = node.parentElement) {
    if (content(node)) return undefined;
    if (node !== element && (attr(node, "aria-disabled") === "true" || node.tagName.toUpperCase() === "FIELDSET" && node.hasAttribute("disabled"))) return undefined;
    if (node === element) continue;
    const role = attr(node, "role");
    if (role === "tablist") list = true;
    if (attr(node, "data-control") === "choice") choice = true;
    const label = plain(attr(node, "aria-label"));
    if (!context && label && label.length <= longestContext && (groupRoles.has(role ?? "") || groupTags.has(node.tagName.toUpperCase()))) context = label;
  }
  if (kind === "tab" && !list || kind === "choice" && !choice) return undefined;
  if ((kind === "toggle" || kind === "activate") && choice) return undefined;
  return { context };
}

/** Whether a modal overlay is open now: then nothing behind it can be reached, by hand or by command. */
export const overlayOpen = (/** @type {ScreenEnv} */ env) => env.modals().some(env.visible);

/**
 * The app controls on screen in the order drawn: visible, enabled, named and not inside content. While a modal overlay
 * is open, only the controls in the top one. A name two controls share is left out: neither can be told apart.
 * @param {ScreenEnv} env @returns {{modal:boolean,controls:ScreenControl[]}}
 */
export function findScreenControls(env) {
  const top = topModal(env);
  /** @type {ScreenControl[]} */
  const found = [];
  for (const element of env.candidates()) {
    const spec = classify(element, env);
    if (!spec || element.disabled || element.hasAttribute("disabled") || attr(element, "aria-disabled") === "true") continue;
    if (top && !top.contains(element)) continue;
    const place = placeOf(element, spec.kind), name = place && nameOf(element, env, spec.nameAttr);
    if (!place || !name || !env.visible(element)) continue;
    const label = place.context && place.context !== name ? place.context + " · " + name : name;
    found.push({
      key: "ui:" + spec.kind + ":" + label, label, kind: spec.kind,
      shown: spec.shown, checked: spec.checked,
      targetId: spec.targetId, target: spec.target, desiredOpen: spec.desiredOpen,
      element,
    });
  }
  const count = new Map();
  // Decision sees the label, not the DOM role. Two controls sharing one spoken name cannot be told apart.
  for (const { label } of found) count.set(label.toLowerCase(), (count.get(label.toLowerCase()) ?? 0) + 1);
  return { modal: !!top, controls: found.filter(control => count.get(control.label.toLowerCase()) === 1) };
}

/**
 * Items for the registry, each bound to the element it was found on. When it runs, that element must still be on
 * screen under the same name, the only one with it, enabled, and reachable, or the command is refused without a click.
 * Toggles observe their live state before acting so already-requested enable/disable succeeds without flipping state;
 * select and activate confirm against the live observed control or dialog state.
 * @param {ScreenEnv} env @returns {{modal:boolean,items:ControlItem[]}}
 */
export function screenControlItems(env) {
  const { modal, controls } = findScreenControls(env);
  /** @type {ControlItem[]} */
  const items = [];
  for (const control of controls) {
    const { key, label, kind, shown, checked, targetId, target, desiredOpen, element } = control;
    const itemKey = key + "#" + serialOf(element);
    if (kind === "toggle" && shown && typeof checked === "boolean") {
      for (const [action, desired] of /** @type {const} */ ([["enable", true], ["disable", false]])) {
        const desiredText = String(desired);
        let ready = false;
        items.push({
          key: itemKey, label, action, checked,
          run: () => {
            const live = element.isConnected && findScreenControls(env).controls.find(c => c.element === element && c.key === key && c.kind === "toggle" && c.shown === shown);
            if (!live) throw new ControlRefusal("That control is no longer on screen.");
            ready = true;
            if (live.checked !== desired) element.click();
          },
          check: () => ready && element.isConnected && attr(element, shown) === desiredText,
        });
      }
      continue;
    }
    if (kind === "activate" && targetId && target && typeof desiredOpen === "boolean") {
      let clicked = false;
      items.push({
        key: itemKey, label, action: "activate",
        run: () => {
          const live = element.isConnected && findScreenControls(env).controls.find(c => c.element === element && c.key === key && c.kind === "activate" && c.target === target && c.desiredOpen === desiredOpen);
          if (!live) throw new ControlRefusal("That control is no longer on screen, or its dialog is already in that state.");
          clicked = true;
          element.click();
        },
        check: () => {
          if (!clicked) return false;
          const liveTarget = env.byId(targetId);
          return desiredOpen
            ? element.isConnected && liveTarget === target && dialogShown(env, target)
            : !dialogShown(env, target) && !dialogShown(env, liveTarget);
        },
      });
      continue;
    }
    if (shown) {
      let clicked = false;
      items.push({
        key: itemKey, label, action: "select",
        run: () => {
          if (!element.isConnected || !findScreenControls(env).controls.some(c => c.element === element && c.key === key))
            throw new ControlRefusal("That control is no longer on screen, or already shows it.");
          clicked = true;
          element.click();
        },
        // The same element, still on screen, drawing what it shows; one that went away or was replaced confirms nothing.
        check: () => clicked && element.isConnected && attr(element, shown) === "true",
      });
    }
  }
  return { modal, items };
}

/** The live document as a ScreenEnv: buttons and tabs in it, its open modal overlays and what a person can see and reach. */
export function documentScreen(/** @type {Document} */ doc) {
  const view = doc.defaultView;
  return /** @type {ScreenEnv} */ ({
    candidates: () => /** @type {any} */ ([...doc.querySelectorAll('button[data-control-toggle], button[data-control-activate], button[aria-expanded="false"], button[aria-pressed="false"], [role="tab"][aria-selected="false"]')]),
    modals: () => /** @type {any} */ ([...doc.querySelectorAll('[aria-modal="true"], dialog[open]')].filter(element => element.getAttribute("aria-modal") === "true" || element.matches(":modal"))),
    byId: id => /** @type {any} */ (doc.getElementById(id)),
    visible: element => {
      const node = /** @type {HTMLElement} */ (/** @type {unknown} */ (element)), rect = node.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1 || !view) return false;
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      if (x < 0 || y < 0 || x >= view.innerWidth || y >= view.innerHeight) return false;
      if (view.getComputedStyle(node).visibility !== "visible") return false;
      // What a click at its middle would reach: nothing covering it, not scrolled or clipped out of its box.
      const hit = doc.elementFromPoint(x, y);
      return !!hit && node.contains(hit);
    },
  });
}
