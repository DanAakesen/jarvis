import assert from "node:assert/strict";
import test from "node:test";
import { irreversibleKeys, irreversiblePattern, keyEvents, looksSecret } from "../electron/browser-input.mjs";
import { browserReason, tabLanes } from "../electron/browser-reasons.mjs";

const tick = () => new Promise(resolve => setTimeout(resolve, 5));

test("a failed browser command is named by a fixed code, never by the page's own words", () => {
  assert.equal(browserReason(Error("Sharing ended for this tab.")), "sharing_ended");
  assert.equal(browserReason(Error("Open the full Jarvis window to browse.")), "widget_mode");
  assert.equal(browserReason(Error("<script>alert(1)</script> from a page")), "failed");
  assert.equal(browserReason(undefined), "failed");
  const expired = new AbortController(), cancelled = new AbortController();
  expired.abort("expired"); cancelled.abort("cancelled");
  assert.equal(browserReason(Error("anything"), expired.signal), "expired");
  assert.equal(browserReason(Error("anything"), cancelled.signal), "cancelled");
});

test("the commands of a tab run one at a time and in order; other tabs do not wait", async () => {
  const run = tabLanes(), order = [], never = new AbortController().signal;
  let finishOpen;
  const open = run("a", true, never, () => new Promise(resolve => { finishOpen = () => { order.push("open done"); resolve("opened"); }; }));
  const inspect = run("a", false, never, async () => { order.push("inspect"); return "read"; });
  const other = run("b", false, never, async () => { order.push("other tab"); return "b"; });
  await tick();
  assert.deepEqual(order, ["other tab"]);
  finishOpen();
  assert.deepEqual(await Promise.all([open, inspect, other]), ["opened", "read", "b"]);
  assert.deepEqual(order, ["other tab", "open done", "inspect"]);
});

test("a newer open takes the tab from one still loading, and a command that expires in the line does not block it", async () => {
  const run = tabLanes(), never = new AbortController().signal;
  const first = run("a", true, never, replaced => new Promise((_, reject) => replaced.addEventListener("abort", () => reject(Error("A newer address replaced this one.")))));
  await tick();
  const second = run("a", true, never, async () => "second");
  await assert.rejects(first, /newer address/);
  assert.equal(await second, "second");

  let finish;
  const slow = run("c", false, never, () => new Promise(resolve => { finish = resolve; }));
  const gone = new AbortController();
  const waiting = run("c", false, gone.signal, async () => "must not run");
  const after = run("c", false, never, async () => "after");
  await tick();
  gone.abort("expired");
  await assert.rejects(waiting);
  finish("slow");
  assert.equal(await slow, "slow");
  assert.equal(await after, "after");
});

test("keys for a shared tab: a page's own keys only, never a browser or Windows shortcut or the clipboard", () => {
  assert.deepEqual(keyEvents(["Enter"]), [{ kind: "key", key: "Enter", code: "Enter", vk: 13, text: "\r", modifiers: 0 }]);
  assert.deepEqual(keyEvents(["Shift+Tab", "k"]).map(event => [event.key, event.modifiers]), [["Tab", 8], ["k", 0]]);
  assert.equal(keyEvents(["Ctrl+A"])[0].select, true);
  for (const refused of [["Ctrl+V"], ["Ctrl+C"], ["Alt+F4"], ["Win+L"], ["Ctrl+L"], ["F5"], ["Ctrl+Shift+P"], [], ["Enter", "Enter", "Enter", "Enter", "Enter"], "Enter", [7]])
    assert.equal(keyEvents(refused), null, JSON.stringify(refused));
  // Keys that cannot be taken back wait for the owner's yes.
  assert.equal(irreversibleKeys(keyEvents(["Delete"])), true);
  assert.equal(irreversibleKeys(keyEvents(["Ctrl+Enter"])), true);
  assert.equal(irreversibleKeys(keyEvents(["Enter", "Backspace"])), false);
});

test("a value that looks like a code or a card number is never typed", () => {
  assert.equal(looksSecret("123456"), true);
  assert.equal(looksSecret("4111 1111 1111 1111"), true);
  assert.equal(looksSecret("4111 1111 1111 1112"), false);
  assert.equal(looksSecret("lo-fi music 2026 mix"), false);
  assert.equal(browserReason(Error("Jarvis does not type there.")), "blocked");
  assert.equal(browserReason(Error("This step waits for the owner's yes.")), "confirmation_required");
});
test("a control that cannot be taken back is known by its words, in English and in Danish", () => {
  const lasting = new RegExp(irreversiblePattern, "iu");
  for (const text of ["Send", "Delete account", "Pay now", "Køb nu", "Slet konto", "Betal 299 kr.", "Bestil", "Indsend", "Bekræft køb", "Overfør penge", "Offentliggør", "Annuller abonnement", "Fjern", "Slå op"])
    assert.equal(lasting.test(text), true, text);
  for (const text of ["Search", "Søg", "Læs mere", "Næste", "Det er slet ikke svært", "Købmand", "Postnummer", "Sendai", "Payload"])
    assert.equal(lasting.test(text), false, text);
});