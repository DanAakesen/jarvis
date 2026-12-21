import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { documentScreen, findScreenControls, overlayOpen, screenControlItems } from "../src/control/screen-controls.mjs";
import { createWorkspaceControl } from "../src/control/workspace-control.mjs";

const wait = () => new Promise(resolve => setImmediate(resolve));

function element(tag, attrs = {}, children = [], text = "") {
  const node = {
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    children: [],
    parentElement: null,
    isConnected: true,
    hidden: false,
    textContent: text,
    clicks: 0,
    onClick: null,
    get id() { return this.attrs.id ?? ""; },
    get disabled() { return "disabled" in this.attrs; },
    getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
    hasAttribute(name) { return name in this.attrs; },
    contains(other) { for (let p = other; p; p = p.parentElement) if (p === this) return true; return false; },
    click() { this.clicks++; this.onClick?.(this); },
  };
  for (const child of children) { child.parentElement = node; node.children.push(child); }
  return node;
}

const button = (attrs, text = "") => element("button", attrs, [], text);

function walk(root, out = []) {
  for (const child of root.children) {
    out.push(child);
    walk(child, out);
  }
  return out;
}

function screenOf(root) {
  return {
    candidates: () => walk(root).filter(n => n.isConnected && (n.tagName === "BUTTON" || n.getAttribute("role") === "tab")),
    modals: () => walk(root).filter(n => n.isConnected && (
      n.getAttribute("aria-modal") === "true" || (n.tagName === "DIALOG" && n.hasAttribute("open") && n.modal !== false)
    )),
    byId: id => walk(root).find(n => n.isConnected && n.attrs.id === id) ?? null,
    visible: node => {
      for (let p = node; p; p = p.parentElement) if (!p.isConnected || p.hidden) return false;
      return true;
    },
  };
}

function makeControl(env, surface = "notes") {
  const control = createWorkspaceControl();
  control.setAccount("owner@example.com");
  control.setSurface(surface);
  control.setOverlayProbe(() => overlayOpen(env));
  const refresh = () => {
    const screen = screenControlItems(env);
    control.publish("screen", screen.items, { modal: screen.modal });
  };
  const run = (cmd, limit = 6) => {
    let ticks = 0;
    return control.execute(cmd, {
      valid: () => ticks < limit,
      wait: async () => { ticks++; await wait(); },
    });
  };
  refresh();
  return { control, refresh, run };
}

const targetOf = (control, label) => control.context().targets.find(t => t.label === label);

test("data-control-toggle offers enable/disable on one key with live checked state and idempotent already-requested handling", async () => {
  // Exact NotesDesktop Focus button shape: flipping aria-label + aria-pressed, stable data-control-toggle.
  const focus = button({
    "data-control-toggle": "Focus on note",
    "aria-label": "Focus on note",
    "aria-pressed": "false",
  });
  focus.onClick = el => {
    const next = el.attrs["aria-pressed"] !== "true";
    el.attrs["aria-pressed"] = String(next);
    el.attrs["aria-label"] = next ? "Show folders and notes" : "Focus on note";
  };

  // Explicit aria-expanded toggle + empty data-control-toggle falling back to non-English aria-label.
  const props = button({ "data-control-toggle": "Properties", "aria-expanded": "true" });
  props.onClick = el => { el.attrs["aria-expanded"] = el.attrs["aria-expanded"] === "true" ? "false" : "true"; };
  const localized = button({ "data-control-toggle": "", "aria-label": "Vis sidepanel", "aria-pressed": "false" });
  localized.onClick = el => { el.attrs["aria-pressed"] = el.attrs["aria-pressed"] === "true" ? "false" : "true"; };

  const root = element("div", {}, [focus, props, localized]);
  const env = screenOf(root);
  const { control, refresh, run } = makeControl(env, "notes");

  const initialItems = screenControlItems(env).items.filter(i => i.label === "Focus on note");
  assert.equal(initialItems.length, 2);
  assert.equal(initialItems[0].key, initialItems[1].key);
  assert.deepEqual(initialItems.map(i => i.action), ["enable", "disable"]);
  assert.equal(initialItems[0].checked, false);

  const entry = targetOf(control, "Focus on note");
  assert.deepEqual(entry.actions, ["enable", "disable"]);
  assert.equal(entry.checked, false);
  assert.equal(targetOf(control, "Properties").checked, true);
  assert.deepEqual(targetOf(control, "Vis sidepanel").actions, ["enable", "disable"]);

  // Enable flips aria-pressed false -> true and clicks once.
  const rev0 = control.context().revision;
  assert.equal(await run({ revision: rev0, ref: entry.ref, action: "enable" }), "");
  assert.equal(focus.clicks, 1);
  assert.equal(focus.attrs["aria-pressed"], "true");

  // Same key survives aria-label flip; checked updates to true and rotates revision.
  refresh();
  const afterItems = screenControlItems(env).items.filter(i => i.label === "Focus on note");
  assert.equal(afterItems[0].key, initialItems[0].key);
  assert.equal(afterItems[0].checked, true);
  const entryOn = targetOf(control, "Focus on note");
  assert.equal(entryOn.checked, true);
  assert.notEqual(control.context().revision, rev0);

  // Already enabled: enable succeeds without clicking (never inverts toggle).
  assert.equal(await run({ revision: control.context().revision, ref: entryOn.ref, action: "enable" }), "");
  assert.equal(focus.clicks, 1);
  assert.equal(focus.attrs["aria-pressed"], "true");

  // Disable flips true -> false with one click.
  assert.equal(await run({ revision: control.context().revision, ref: entryOn.ref, action: "disable" }), "");
  assert.equal(focus.clicks, 2);
  assert.equal(focus.attrs["aria-pressed"], "false");

  // External state flip before execute: live observed state prevents a double-click inversion.
  refresh();
  const entryOff = targetOf(control, "Focus on note");
  focus.attrs["aria-pressed"] = "true";
  assert.equal(await run({ revision: control.context().revision, ref: entryOff.ref, action: "enable" }), "");
  assert.equal(focus.clicks, 2);
  assert.equal(focus.attrs["aria-pressed"], "true");

  // Also test aria-expanded toggle disable -> false.
  assert.equal(await run({ revision: control.context().revision, ref: targetOf(control, "Properties").ref, action: "disable" }), "");
  assert.equal(props.attrs["aria-expanded"], "false");
  assert.equal(props.clicks, 1);

  // Click that fails to update live DOM attribute never reports false success.
  const broken = button({ "data-control-toggle": "Broken view", "aria-pressed": "false" });
  broken.parentElement = root;
  root.children.push(broken);
  refresh();
  const brokenRes = await run({ revision: control.context().revision, ref: targetOf(control, "Broken view").ref, action: "enable" });
  assert.match(brokenRes, /not seen/i);
  assert.equal(broken.clicks, 1);
});

test("data-control-activate opens and closes a real controlled dialog and verifies live dialog visibility", async () => {
  const paletteId = ":r1:";
  const close = button({ "aria-label": "Close command palette", "data-control-activate": "Close", "aria-controls": paletteId }, "Esc");
  const dialog = element("dialog", { id: paletteId, "aria-label": "Command palette" }, [close]);
  dialog.hidden = true;
  const opener = button({
    "aria-label": "Command palette",
    "data-control-activate": "Command palette",
    "aria-haspopup": "dialog",
    "aria-controls": paletteId,
  });
  opener.onClick = () => {
    dialog.attrs.open = "";
    dialog.hidden = false;
  };
  close.onClick = () => {
    delete dialog.attrs.open;
    dialog.hidden = true;
  };

  const nav = element("nav", { "aria-label": "Jarvis desktop" }, [opener, dialog]);
  const root = element("div", {}, [nav]);
  const env = screenOf(root);
  const { control, refresh, run } = makeControl(env, "home");

  // Closed: opener is offered as activate (no checked); close button inside closed dialog is not offered.
  const openEntry = targetOf(control, "Jarvis desktop · Command palette");
  assert.deepEqual(openEntry.actions, ["activate"]);
  assert.equal("checked" in openEntry, false);
  assert.equal(targetOf(control, "Command palette · Close"), undefined);

  // Activate opens real dialog and confirms it is open + visible.
  assert.equal(await run({ revision: control.context().revision, ref: openEntry.ref, action: "activate" }), "");
  assert.equal(opener.clicks, 1);
  assert.equal(dialog.hasAttribute("open"), true);

  // While dialog is open: opener behind modal is excluded; Close inside modal is offered and closes dialog.
  refresh();
  assert.equal(targetOf(control, "Jarvis desktop · Command palette"), undefined);
  const closeEntry = targetOf(control, "Command palette · Close");
  assert.deepEqual(closeEntry.actions, ["activate"]);
  assert.equal(await run({ revision: control.context().revision, ref: closeEntry.ref, action: "activate" }), "");
  assert.equal(close.clicks, 1);
  assert.equal(dialog.hasAttribute("open"), false);

  // Opener whose dialog opens while hidden (invisible) never confirms success.
  refresh();
  opener.onClick = () => { dialog.attrs.open = ""; dialog.hidden = true; };
  const hiddenRes = await run({
    revision: control.context().revision,
    ref: targetOf(control, "Jarvis desktop · Command palette").ref,
    action: "activate",
  });
  assert.match(hiddenRes, /not seen/i);
  delete dialog.attrs.open;

  // Already open when stale activate command executes: refused without clicking.
  refresh();
  const staleOpenRef = targetOf(control, "Jarvis desktop · Command palette").ref;
  const staleRev = control.context().revision;
  dialog.attrs.open = "";
  dialog.hidden = false;
  const clicksBefore = opener.clicks;
  const refused = await run({ revision: staleRev, ref: staleOpenRef, action: "activate" });
  assert.notEqual(refused, "");
  assert.equal(opener.clicks, clicksBefore);
});

test("excludes content, writes, switches, malformed/unknown opt-in, ambiguous labels, modal-covered and stale elements", async () => {
  const validDialog = element("dialog", { id: "real-dlg", "aria-label": "Real" });
  validDialog.hidden = true;
  const skipDialog = element("dialog", { id: "skip-dlg", "aria-label": "Skipped" });
  skipDialog.hidden = true;
  const nonDialog = element("div", { id: "plain-div" });

  // Ambiguous pair across kinds (explicit toggle + generic section sharing spoken name, case-insensitive).
  const dupToggle = button({ "data-control-toggle": "Filters", "aria-pressed": "false" });
  const dupSection = button({ "aria-label": "filters", "aria-expanded": "false" });

  // Stale/guarded toggle to mutate before execute.
  const guarded = button({ "data-control-toggle": "Compact rows", "aria-pressed": "true" });

  // Stale activate trigger whose dialog element gets swapped before execute.
  const swapDialog = element("dialog", { id: "swap-dlg", "aria-label": "Swap" });
  swapDialog.hidden = true;
  const swapOpener = button({ "data-control-activate": "Swap dialog", "aria-haspopup": "dialog", "aria-controls": "swap-dlg" });

  // Generic select controls that must remain intact.
  const tab = button({ role: "tab", "aria-selected": "false" }, "Activity");
  const tablist = element("div", { role: "tablist", "aria-label": "Views" }, [tab]);
  const choiceBtn = button({ "aria-pressed": "false" }, "Week");
  const choiceGroup = element("div", { role: "group", "aria-label": "Range", "data-control": "choice" }, [choiceBtn]);
  const sectionBtn = button({ "aria-expanded": "false", "aria-label": "Details" });

  const root = element("div", {}, [
    validDialog,
    nonDialog,
    // Content exclusions
    element("div", { "data-control": "skip" }, [
      button({ "data-control-toggle": "Skip toggle", "aria-pressed": "false" }),
      skipDialog,
    ]),
    button({ "data-control-activate": "Skip target", "aria-haspopup": "dialog", "aria-controls": "skip-dlg" }),
    element("div", { class: "browser-pane" }, [button({ "data-control-toggle": "Web toggle", "aria-pressed": "false" })]),
    element("div", { role: "log" }, [button({ "data-control-toggle": "Log toggle", "aria-pressed": "false" })]),
    element("div", { id: "chat-side-panel" }, [button({ "data-control-toggle": "Side toggle", "aria-pressed": "false" })]),
    element("fieldset", { disabled: "" }, [button({ "data-control-toggle": "Disabled group", "aria-pressed": "false" })]),
    // State-changing writes & non-buttons (never discovered even if tagged)
    button({ role: "switch", "aria-checked": "false", "data-control-toggle": "Quiet hours" }),
    button({ role: "checkbox", "aria-checked": "false", "data-control-toggle": "Complete task" }),
    element("a", { role: "button", "data-control-toggle": "Link toggle", "aria-pressed": "false" }),
    button({ "aria-label": "Delete note" }),
    button({ "aria-label": "Pin note", "aria-pressed": "false" }),
    // Malformed / unknown opt-in (must NOT fall through to generic select)
    button({ "data-control-toggle": "Both attrs", "data-control-activate": "Both attrs", "aria-pressed": "false", "aria-haspopup": "dialog", "aria-controls": "real-dlg" }),
    button({ "data-control-toggle": "Missing state" }),
    button({ "data-control-toggle": "Mixed state", "aria-pressed": "mixed" }),
    button({ "data-control-toggle": "Two states", "aria-pressed": "false", "aria-expanded": "false" }),
    button({ "data-control-toggle": "Menu toggle", "aria-expanded": "false", "aria-haspopup": "menu" }),
    button({ "data-control-toggle": "   ", "aria-label": "Blank explicit", "aria-pressed": "false" }),
    element("div", { "data-control": "choice" }, [button({ "data-control-toggle": "Inside choice", "aria-pressed": "false" })]),
    button({ "data-control-activate": "No controls", "aria-haspopup": "dialog" }),
    button({ "data-control-activate": "Multi controls", "aria-haspopup": "dialog", "aria-controls": "real-dlg plain-div" }),
    button({ "data-control-activate": "Missing target", "aria-haspopup": "dialog", "aria-controls": "does-not-exist" }),
    button({ "data-control-activate": "Non dialog target", "aria-haspopup": "dialog", "aria-controls": "plain-div" }),
    button({ "data-control-activate": "Wrong popup", "aria-haspopup": "menu", "aria-controls": "real-dlg" }),
    button({ "data-control-activate": "Has state", "aria-haspopup": "dialog", "aria-controls": "real-dlg", "aria-expanded": "false" }),
    button({ "data-control-activate": "Outside no popup", "aria-controls": "real-dlg" }),
    // Ambiguous pair
    dupToggle,
    dupSection,
    // Valid controls
    guarded,
    swapDialog,
    swapOpener,
    tablist,
    choiceGroup,
    sectionBtn,
  ]);

  const env = screenOf(root);
  const { controls } = findScreenControls(env);
  assert.deepEqual(controls.map(c => [c.kind, c.label]), [
    ["toggle", "Compact rows"],
    ["activate", "Swap dialog"],
    ["tab", "Views · Activity"],
    ["choice", "Range · Week"],
    ["section", "Details"],
  ]);

  // Modal-covered toggle is refused without clicking even when already in requested state (checked === true).
  const { control, run } = makeControl(env, "home");
  const guardedEntry = targetOf(control, "Compact rows");
  const swapEntry = targetOf(control, "Swap dialog");
  const rev = control.context().revision;

  const blocker = element("div", { role: "dialog", "aria-modal": "true", "aria-label": "Confirm" });
  blocker.parentElement = root;
  root.children.push(blocker);
  assert.notEqual(await run({ revision: rev, ref: guardedEntry.ref, action: "enable" }), "");
  assert.equal(guarded.clicks, 0);
  root.children.pop();

  // Detached (stale) toggle is refused without clicking.
  guarded.isConnected = false;
  assert.notEqual(await run({ revision: rev, ref: guardedEntry.ref, action: "enable" }), "");
  assert.equal(guarded.clicks, 0);
  guarded.isConnected = true;

  // Replaced target dialog (stale target) refuses activate without clicking.
  const replacementDialog = element("dialog", { id: "swap-dlg", "aria-label": "Swap" });
  replacementDialog.hidden = true;
  replacementDialog.parentElement = root;
  root.children[root.children.indexOf(swapDialog)] = replacementDialog;
  swapDialog.isConnected = false;
  assert.notEqual(await run({ revision: rev, ref: swapEntry.ref, action: "activate" }), "");
  assert.equal(swapOpener.clicks, 0);
});

test("documentScreen queries explicit toggle/activate selectors alongside generic select controls and matches component opt-in", () => {
  const seen = [];
  const fakeDoc = {
    defaultView: null,
    querySelectorAll(selector) { seen.push(selector); return []; },
    getElementById() { return null; },
    elementFromPoint() { return null; },
  };
  const env = documentScreen(/** @type {any} */ (fakeDoc));
  env.candidates();
  assert.equal(seen.length, 1);
  assert.match(seen[0], /button\[data-control-toggle\]/);
  assert.match(seen[0], /button\[data-control-activate\]/);
  assert.match(seen[0], /button\[aria-expanded="false"\]/);
  assert.match(seen[0], /button\[aria-pressed="false"\]/);
  assert.match(seen[0], /\[role="tab"\]\[aria-selected="false"\]/);

  const commandsSource = readFileSync(new URL("../src/chat/DesktopCommands.tsx", import.meta.url), "utf8");
  assert.match(commandsSource, /data-control-activate="Command palette"/);
  assert.match(commandsSource, /aria-haspopup="dialog"/);
  assert.match(commandsSource, /aria-controls=\{paletteId\}/);
  assert.match(commandsSource, /<dialog id=\{paletteId\}/);
  assert.match(commandsSource, /data-control-activate="Close"/);
  assert.match(commandsSource, /data-control-toggle="Expand navigation"/);

  const notesSource = readFileSync(new URL("../src/library/NotesDesktop.tsx", import.meta.url), "utf8");
  assert.match(notesSource, /data-control-toggle="Focus on note"\s+aria-pressed=\{focused\}/);
});
