// How the window was left, so Jarvis opens the same way: as the widget or the full app, and maximized or not.
const key = "jarvis.windows.window";
type Memory = { full?: boolean; maximized?: boolean };

export function windowMemory(): Memory {
  try { return JSON.parse(localStorage.getItem(key) ?? "{}") as Memory; } catch { return {}; }
}
export function rememberWindow(patch: Memory) {
  try { localStorage.setItem(key, JSON.stringify({ ...windowMemory(), ...patch })); } catch { /* Jarvis then opens as the widget. */ }
}
