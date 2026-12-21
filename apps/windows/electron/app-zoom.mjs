import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// Zoom of the desktop window: Ctrl with +, - or 0, and Ctrl with the mouse wheel. The widget always shows at 100%,
// because its window is sized around a layout measured in unzoomed pixels.
export const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

const known = (factor) => ZOOM_STEPS.includes(factor);

export function nextZoom(factor, action) {
  if (action === "reset") return 1;
  const at = ZOOM_STEPS.indexOf(known(factor) ? factor : 1);
  return ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, at + (action === "in" ? 1 : -1)))];
}

// Which zoom action a key press asks for, or null. AltGr arrives as Ctrl+Alt, so Alt never zooms. "=" counts only
// on the key right of 0 on a US keyboard (Ctrl+= without Shift); on a Danish keyboard "=" is Shift+0.
export function zoomAction(input) {
  if (input?.type !== "keyDown" || !input.control || input.alt || input.meta) return null;
  if (input.key === "+" || (input.key === "=" && input.code === "Equal")) return "in";
  if (input.key === "-" || input.key === "_") return "out";
  if (input.key === "0" && !input.shift) return "reset";
  return null;
}

export function readZoom(file) {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    return value?.version === 1 && known(value.factor) ? value.factor : 1;
  } catch {
    return 1;
  }
}

export function saveZoom(file, factor) {
  if (!known(factor)) throw new Error("Invalid zoom");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, factor }), "utf8");
  renameSync(`${file}.tmp`, file);
}

// `desktop()` says whether the window is the desktop window now. Call `apply()` after a load and after each switch
// between the widget and the desktop window.
export function registerAppZoom({ contents, file, desktop, now = () => performance.now() }) {
  let factor = readZoom(file);
  const apply = () => {
    if (!contents.isDestroyed()) contents.setZoomFactor(desktop() ? factor : 1);
  };
  const change = (action) => {
    if (!desktop()) return;
    const next = nextZoom(factor, action);
    if (next === factor) return;
    factor = next;
    apply();
    try {
      saveZoom(file, factor);
    } catch (error) {
      console.warn("Could not remember Jarvis zoom:", error.message);
    }
  };
  contents.on("before-input-event", (event, input) => {
    const action = zoomAction(input);
    if (!action) return;
    // Taken in the widget too, so the built-in shortcuts cannot zoom it.
    event.preventDefault();
    change(action);
  });
  // Electron reports one notch of the wheel twice, a millisecond or two apart; the second report is dropped.
  let wheelAt = -Infinity;
  contents.on("zoom-changed", (_event, direction) => {
    const at = now();
    if (at - wheelAt < 10) return;
    wheelAt = at;
    change(direction);
  });
  return { apply, change };
}
