// Real input for a tab the owner shared: what Jarvis may press and type there, as a closed set. The browser helper
// turns these into the page's own mouse, text and key events (`input` in browser-host/Program.cs), so a page sees
// them as it sees the owner's. Nothing here reads the page; the checks on the page itself are in panel-reading.mjs.

// The keys a page handles itself. Browser and Windows shortcuts (the address bar, print, close, the clipboard) are
// left out: the pane has no such commands, and a paste would hand the owner's clipboard to the page.
const named = new Map([
  ["enter", { key: "Enter", code: "Enter", vk: 13, text: "\r" }], ["tab", { key: "Tab", code: "Tab", vk: 9 }],
  ["escape", { key: "Escape", code: "Escape", vk: 27 }], ["esc", { key: "Escape", code: "Escape", vk: 27 }],
  ["space", { key: " ", code: "Space", vk: 32, text: " " }], ["backspace", { key: "Backspace", code: "Backspace", vk: 8 }],
  ["delete", { key: "Delete", code: "Delete", vk: 46 }], ["home", { key: "Home", code: "Home", vk: 36 }], ["end", { key: "End", code: "End", vk: 35 }],
  ["pageup", { key: "PageUp", code: "PageUp", vk: 33 }], ["pagedown", { key: "PageDown", code: "PageDown", vk: 34 }],
  ["arrowup", { key: "ArrowUp", code: "ArrowUp", vk: 38 }], ["arrowdown", { key: "ArrowDown", code: "ArrowDown", vk: 40 }],
  ["arrowleft", { key: "ArrowLeft", code: "ArrowLeft", vk: 37 }], ["arrowright", { key: "ArrowRight", code: "ArrowRight", vk: 39 }],
]);
const shift = 8, control = 2;

/** One chord, such as "Enter", "Shift+Tab", "k" or "Ctrl+A", as a key event for the helper; null when the pane does not press it. */
function chord(text) {
  if (typeof text !== "string" || text.length < 1 || text.length > 32) return null;
  const plus = text === "+" || text.endsWith("++"), parts = plus ? text.slice(0, -1).split("+").filter(Boolean) : text.split("+");
  const name = plus ? "+" : parts.pop(), held = parts.map(part => part.toLowerCase());
  if (!name || new Set(held).size !== held.length || held.some(part => part !== "shift" && part !== "ctrl")) return null;
  const withShift = held.includes("shift"), withControl = held.includes("ctrl"), key = named.get(name.toLowerCase());
  if (withControl) {
    // Select all, and the send key of many editors; nothing else with Ctrl.
    if (withShift) return null;
    if (name.toLowerCase() === "a") return { kind: "key", key: "a", code: "KeyA", vk: 65, modifiers: control, select: true };
    return key?.key === "Enter" ? { kind: "key", key: "Enter", code: "Enter", vk: 13, modifiers: control } : null;
  }
  if (key) return { kind: "key", ...key, modifiers: withShift ? shift : 0 };
  // One printable character: a page's own shortcut, such as "k" or "/".
  if (name.length !== 1 || name.charCodeAt(0) < 0x21 || name.charCodeAt(0) > 0x7e) return null;
  const typed = withShift ? name.toUpperCase() : name, letter = /[a-z]/i.test(name), digit = /\d/.test(name);
  return { kind: "key", key: typed, code: letter ? "Key" + name.toUpperCase() : digit ? "Digit" + name : "", vk: letter || digit ? name.toUpperCase().charCodeAt(0) : 0, text: typed, modifiers: withShift ? shift : 0 };
}
/** A sequence of one to four chords as key events, or null when any of them is not offered. @param {unknown} keys */
export function keyEvents(keys) {
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 4) return null;
  const events = keys.map(chord);
  return events.every(Boolean) ? events : null;
}
/** Keys that cannot be taken back: they wait for the owner's yes. */
export const irreversibleKeys = events => events.some(event => event.key === "Delete" || event.key === "Enter" && event.modifiers === control);

/** A value Jarvis never types, whatever the field: a short code of digits, or a payment card number. The same rule as the Chrome helper's. */
export function looksSecret(value) {
  if (/^\d{4,8}$/.test(value)) return true;
  const digits = value.replace(/\D/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0, alternate = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = Number(digits[i]);
    if (alternate && (digit *= 2) > 9) digit -= 9;
    sum += digit; alternate = !alternate;
  }
  return sum % 10 === 0;
}

/** The words of a control that cannot be taken back (send, delete, pay and the like): a click on one, or a key that
 *  presses one, waits for the owner's yes. English as in the Chrome helper's `IrreversibleActionPattern`, and Danish,
 *  because the owner uses Danish sites. Used with the flags "iu"; a word counts only on its own, so "Købmand" and
 *  "slet ikke" (not at all) do not. */
const english = "send|sending|delete|deletion|erase|overwrite|overwriting|purchase|buy|pay|paid|payment|post|posting|publish|push|pushing|transfer|donate|clear\\s+(?:all|history|data|account)";
const danish = "slet(?!\\s+ikke)|slette[rs]?|sletning|fjern(?:e[rs]?)?|betal(?:e[rs]?|ing(?:en)?|t)?|køb(?:e[rs]?|t)?|bestil(?:le[rs]?|ling(?:en)?|t)?|sende[rs]?|sendt|indsend(?:e[rs]?|t)?|" +
  "udgiv(?:e[rs]?|et)?|offentliggør(?:e[rs]?)?|overfør(?:e[rs]?|sel|t)?|don[eé]r|slå\\s+op|ryd\\s+(?:alt|alle|historik|data)|(?:bekræft|gennemfør)\\s+(?:køb|ordre|bestilling|betaling)(?:en|et)?|" +
  "(?:annull[eé]r|opsig|afmeld)\\s+(?:abonnement|medlemskab)(?:et)?";
export const irreversiblePattern = "(?<![\\p{L}\\p{N}_])(?:" + english + "|" + danish + ")(?![\\p{L}\\p{N}_])";