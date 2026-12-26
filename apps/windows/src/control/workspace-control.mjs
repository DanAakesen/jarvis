// What the owner can point at by voice or chat on Windows, and the one way to act on it.
// Pages publish their visible items with the existing handler for each action and a check of the
// state that action should produce. The registry hands the server short labels and opaque refs
// that are valid for one revision only; it never holds or sends note text.
import { workspaceNavigationPages } from "@jarvis/contracts";

/**
 * @typedef {"open"|"select"|"resume"|"activate"|"enable"|"disable"|"append"|"replace"|"save"|"grow"|"shrink"|"move-before"|"move-after"} ControlAction
 * @typedef {{ref:string,label:string,actions:ControlAction[],checked?:boolean}} ControlEntry
 * @typedef {{revision:string,surface:string,targets:ControlEntry[],recent:ControlEntry[]}} ControlContext
 * @typedef {{surface:string,parts:Record<string, any>,screenPage:number}} ControlState
 * @typedef {(state:ControlState, before:ControlState)=>boolean|string} ControlCheck
 * @typedef {{text?:string,match?:string,relativeKey?:string,relativeRef?:string}} ControlInput
 * @typedef {{key:string,label:string,action:ControlAction,checked?:boolean,run:(input:ControlInput)=>void,check:ControlCheck}} ControlItem
 */

export const controlActions = /** @type {const} */ (["open", "select", "resume", "activate", "enable", "disable", "append", "replace", "save", "grow", "shrink", "move-before", "move-after"]);
export const maxTargets = 40, maxRecent = 10;
const token = /^[A-Za-z0-9_-]{1,64}$/, surfaceName = /^[a-z][a-z0-9-]{0,39}$/;
const randomToken = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

/** Thrown by an item's handler when it found nothing safe to act on; its message is the refusal the server receives. */
export class ControlRefusal extends Error {}
/** The part the screen scan offers: app controls found on screen, after the page's own items and before the rail. */
export const screenPart = "screen";

/** A label of 1 to 120 characters without control characters. */
export function controlLabel(/** @type {string} */ text) {
  // eslint-disable-next-line no-control-regex
  const clean = String(text ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim() || "Untitled";
  return clean.length > 120 ? clean.slice(0, 119).trimEnd() + "…" : clean;
}

/** @param {{id?:()=>string}} [options] */
export function createWorkspaceControl({ id = randomToken } = {}) {
  let account = /** @type {string|null} */ (null), surface = "home";
  /** @type {Map<string,{items:ControlItem[],state:any}>} */
  const parts = new Map();
  let fingerprint = "", revision = id();
  /** @type {Map<string,string>} key → ref for this revision. */
  let refs = new Map();
  /** @type {ControlContext} */
  let published = { revision, surface, targets: [], recent: [] };
  const listeners = new Set();
  // Which window of the screen's controls is offered when they do not all fit; back to the first on a new surface.
  let screenPage = 0;
  /** Whether a modal overlay is open at this moment, asked when a command arrives: the scan may not have seen it yet. */
  let overlay = /** @type {(() => boolean)|null} */ (null);

  const state = () => /** @type {ControlState} */ ({ surface, screenPage, parts: Object.fromEntries([...parts].map(([name, part]) => [name, part.state])) });
  /** @param {number} page @param {number} pages @param {boolean} later @returns {ControlItem} */
  const turn = (page, pages, later) => ({
    key: later ? "screen:next" : "screen:previous", action: "select",
    label: (later ? "More controls on this screen" : "Earlier controls on this screen") + " · " + (page + 1) + " of " + pages,
    run: () => { screenPage = page; update(); }, check: next => next.screenPage === page,
  });
  // The page in view offers its items, then the controls found on screen (a window of them with Earlier and More when
  // they do not fit), then the desktop rail its destinations (never the page in view, never in the widget) in a slot
  // kept for them; the recent edits are offered from anywhere. While a modal overlay is open only its controls are
  // offered: nothing behind it can be reached by hand either.
  const lists = () => {
    const screen = parts.get(screenPart), found = screen?.items ?? [], modal = !!screen?.state?.modal;
    const rail = modal || surface === "widget" ? [] : [...(parts.get("rail")?.items ?? []).filter(item => item.key !== "rail:" + railSurface(surface)),
      ...(parts.get("back")?.items ?? [])].slice(0, maxTargets);
    const extra = surface === "home" ? parts.get("layoutCommands") : surface === "notes" ? parts.get("noteCommands") : undefined;
    // A widget can expose several actions on one ref. Never truncate a set of sibling actions.
    const candidates = modal ? [] : [...(extra?.items ?? []), ...(parts.get(surface)?.items ?? [])];
    const keys = new Set([...new Set(candidates.map(item=>item.key))].slice(0,maxTargets-rail.length));
    const own = candidates.filter(item=>keys.has(item.key)), room = maxTargets - rail.length - keys.size;
    const groups = [...new Set(found.map(item=>item.key))];
    const windowOf = (/** @type {number} */ start, /** @type {number} */ count) => {
      const visible = new Set(groups.slice(start,start+count));
      return found.filter(item=>visible.has(item.key));
    };
    let shown = windowOf(0,room);
    if (groups.length > room && room >= 3) {
      const size = room - 2, pages = Math.ceil(groups.length / size), page = Math.min(screenPage, pages - 1);
      shown = [...windowOf(page * size,size), ...(page > 0 ? [turn(page - 1, pages, false)] : []), ...(page < pages - 1 ? [turn(page + 1, pages, true)] : [])];
    }
    return { targets: [...own, ...shown, ...rail], recent: modal ? [] : (parts.get("recent")?.items ?? []).slice(0, maxRecent) };
  };

  function entries(/** @type {ControlItem[]} */ items) {
    /** @type {Map<string,ControlEntry>} */
    const out = new Map();
    for (const item of items) {
      const ref = /** @type {string} */ (refs.get(item.key));
      const entry = out.get(ref);
      if (entry) { if (!entry.actions.includes(item.action)) entry.actions.push(item.action); }
      else out.set(ref, { ref, label: controlLabel(item.label), actions: [item.action], ...(typeof item.checked==="boolean"?{checked:item.checked}:{}) });
    }
    return [...out.values()];
  }
  function update() {
    const { targets, recent } = lists();
    const next = JSON.stringify([account, surface, [...targets, null, ...recent].map(item => item && [item.key, controlLabel(item.label), item.action, item.checked])]);
    if (next === fingerprint) return;
    fingerprint = next;
    // A new revision gets new refs, so nothing chosen from an older screen can reach an item now.
    do revision = id(); while (!token.test(revision) || revision === published.revision);
    refs = new Map();
    const used = new Set();
    for (const item of [...targets, ...recent]) {
      if (refs.has(item.key)) continue;
      let ref;
      do ref = id(); while (!token.test(ref) || used.has(ref));
      used.add(ref); refs.set(item.key, ref);
    }
    published = { revision, surface, targets: entries(targets), recent: entries(recent) };
    for (const listener of listeners) listener();
  }

  return {
    /** Everything offered for one account goes when the account changes. */
    setAccount(/** @type {string|null} */ next) { if (next === account) return; account = next; parts.clear(); screenPage = 0; update(); },
    /** A new surface drops the controls found on the old one; the scan offers the new one's once it has drawn. */
    setSurface(/** @type {string} */ next) {
      const name = surfaceName.test(next) ? next : "home";
      if (name !== surface) { parts.delete(screenPart); screenPage = 0; }
      surface = name; update();
    },
    /** @param {string} name @param {ControlItem[]} items @param {any} [partState] */
    publish(name, items, partState) {
      const seen = new Set();
      // Opening or closing an overlay changes every control on offer, so the window starts again from the first.
      if (name === screenPart && !!partState?.modal !== !!parts.get(name)?.state?.modal) screenPage = 0;
      // A key names one item: a second copy in the same list would be the same item twice.
      const normalized = items.filter(item => controlActions.includes(item.action) && !seen.has(item.key + " " + item.action) && seen.add(item.key + " " + item.action))
        .map(item => {
          const alias = name === screenPart && item.key.startsWith("ui:section:") ? screenLabelAliases[item.label] : undefined;
          return alias ? { ...item, label: alias } : item;
        });
      parts.set(name, { items: normalized, state: partState });
      update();
    },
    remove(/** @type {string} */ name) { if (parts.delete(name)) update(); },
    setOverlayProbe(/** @type {(() => boolean)|null} */ probe) { overlay = probe; },
    context: () => published,
    state,
    subscribe(/** @type {()=>void} */ listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    /**
     * Runs one command once through the page's own handler and waits for the state it should produce.
     * Returns "" when that state was observed, otherwise the reason it was not applied.
     * @param {unknown} value @param {{valid:()=>boolean,wait:()=>Promise<void>,dirty?:()=>boolean}} clock
     */
    async execute(value, { valid, wait, dirty }) {
      const cmd = /** @type {any} */ (value);
      if (!cmd || typeof cmd.revision !== "string" || typeof cmd.ref !== "string" || !controlActions.includes(cmd.action)) return "This control command is incomplete.";
      if (cmd.revision !== published.revision) return "The screen changed before this command arrived. Ask again.";
      // An overlay opened or closed since the screen was offered: what was in reach then is not now.
      try { if (overlay && overlay() !== !!parts.get(screenPart)?.state?.modal) return "The screen changed before this command arrived. Ask again."; }
      catch { return "The screen changed before this command arrived. Ask again."; }
      const { targets, recent } = lists();
      const keys = [...refs].filter(([, ref]) => ref === cmd.ref).map(([key]) => key);
      if (keys.length !== 1) return "That item is no longer on screen.";
      const item = [...targets, ...recent].find(entry => entry.key === keys[0] && entry.action === cmd.action);
      if (!item) return "That action is not available for this item.";
      if ((item.key.startsWith("rail:") || item.action==="open" || item.action==="resume") && dirty?.())
        return "Finish the current edit before switching views.";
      const before = state();
      if (!valid()) return "The command expired.";
      const move = cmd.action==="move-before" || cmd.action==="move-after";
      const edit = cmd.action==="append" || cmd.action==="replace";
      const textOk = (/** @type {unknown} */ s) => typeof s==="string" && s.length<=4000 && !!s.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s);
      if ((edit ? !textOk(cmd.text) : cmd.text!==undefined) ||
          (cmd.action==="replace" ? !textOk(cmd.match) : cmd.match!==undefined) ||
          (!move && cmd.relativeRef!==undefined)) return "Invalid control arguments.";
      const sibling = move && cmd.relativeRef!==cmd.ref && targets.find(entry=>refs.get(entry.key)===cmd.relativeRef &&
        parts.get("layoutCommands")?.items.includes(entry));
      if (move && (!sibling || !parts.get("layoutCommands")?.items.includes(item))) return "The layout reference is unavailable.";
      try { item.run({text:cmd.text,match:cmd.match,relativeRef:cmd.relativeRef,relativeKey:sibling?sibling.key:undefined}); } catch (error) { return error instanceof ControlRefusal && error.message ? error.message : "The action could not be started."; }
      // The handler runs once. Only the page's own state, after it has drawn, confirms the result.
      while (valid()) {
        const result = item.check(state(), before);
        if (result === true) return "";
        if (typeof result === "string") return result;
        await wait();
      }
      return "The result was not seen before the command expired.";
    },
  };
}
const pageAliases = /** @type {Record<string,string>} */ ({ widget: "home", appearance: "settings", calendar: "daily", chat: "home", tasks: "notes", search: "knowledge" });
/**
 * The shared contract's page for a Windows surface, or undefined for one it has no name for (Proactive). The contract
 * refuses a snapshot whose page it does not know, and with it the whole control context, so such a page sends none.
 */
export function workspacePage(/** @type {string} */ surface) {
  const page = pageAliases[surface] ?? surface;
  return /** @type {readonly string[]} */ (workspaceNavigationPages).includes(page) ? page : undefined;
}

/** Clear label for the titlebar split-chat toggle so Decision never confuses it with navigating to full Chat. */
export const sideChatControlLabel = "Split view · Open Chat side pane beside current page";
const screenLabelAliases = /** @type {Record<string,string>} */ ({
  "Open Chat beside page": sideChatControlLabel,
  "Jarvis desktop · Open Chat beside page": sideChatControlLabel,
});

/** The rail's pages that Voice and Chat can pick from any other desktop page, in the rail's order. */
export const railPages = /** @type {const} */ ([["search", "Search"], ["chat", "full Chat"], ["tasks", "Tasks"], ["proactive", "Proactive"]]);
const railAliases = /** @type {Record<string,string>} */ ({ knowledge: "search" });
const railSurface = (/** @type {string} */ surface) => railAliases[surface] ?? surface;
/**
 * The rail's offers: its own handler for each page but the one in view (and never in the widget),
 * done only once that destination has drawn its own part (for Chat, as the full page, not beside).
 * @param {string} current @param {(id: typeof railPages[number][0]) => void} open @returns {ControlItem[]}
 */
export function railItems(current, open) {
  if (current === "widget") return [];
  const active = railSurface(current);
  return railPages.filter(([id]) => id !== active).map(([id, name]) => ({
    key: "rail:" + id, label: "Go to " + name + " page in Jarvis", action: "select",
    run: () => open(id),
    check: state => pageDrawn(id, state),
  }));
}
/** Whether that page is the one in view; a page the rail offers must also have drawn its own part (Chat as the full page). */
function pageDrawn(/** @type {string} */ page, /** @type {ControlState} */ state) {
  const id = railSurface(page);
  return railSurface(state.surface) === id && (!railPages.some(([rail]) => rail === id) || id in state.parts) &&
    (id !== "chat" || !state.parts.chat?.beside);
}
/**
 * The title bar's Back as a choice, through its own handler, so "go back" has something to pick. Kept in the rail's
 * slots after its pages, and refused like them while an edit is unfinished.
 * @param {string|undefined} page the page in view before this one @param {string|undefined} name its shown name
 * @param {() => void} back @returns {ControlItem[]}
 */
export function backItems(page, name, back) {
  if (!page || !name) return [];
  const shown = railPages.find(([id]) => id === railSurface(page))?.[1] ?? name;
  return [{ key: "rail:back", label: "Back to " + shown + " page in Jarvis", action: "select",
    run: back, check: state => pageDrawn(page, state) }];
}

/**
 * The Service status choice between all services and those that need attention, through the page's own toggle.
 * @param {boolean} issues the choice drawn now @param {(issues: boolean) => void} show @returns {ControlItem[]}
 */
export function statusItems(issues, show) {
  return /** @type {const} */ ([[false, "all", "All services"], [true, "attention", "Needs attention"]]).map(([value, key, name]) => ({
    key: "status:" + key, label: "Service status · " + name + (value === issues ? " (shown)" : ""), action: "select",
    run: () => show(value), check: state => state.surface === "status" && state.parts.status?.issues === value,
  }));
}

export const recentEditLimit = 5;
/** The notes most recently edited by one account, newest first. Edits under another account are dropped. */
export function recordEdit(/** @type {{account:string|null,ids:string[]}} */ recent, /** @type {string|null} */ account, /** @type {string} */ id) {
  if (!account) return recent.account === null && !recent.ids.length ? recent : { account: null, ids: [] };
  const ids = recent.account === account ? recent.ids : [];
  return ids[0] === id && recent.account === account ? recent : { account, ids: [id, ...ids.filter(other => other !== id)].slice(0, recentEditLimit) };
}
/** A saved note can come back under a new path (a new note, a rename or a move); it stays the same recent edit. */
export function renameEdit(/** @type {{account:string|null,ids:string[]}} */ recent, /** @type {string} */ from, /** @type {string} */ to) {
  return from === to || !recent.ids.includes(from) ? recent : { ...recent, ids: [...new Set(recent.ids.map(id => id === from ? to : id))] };
}
