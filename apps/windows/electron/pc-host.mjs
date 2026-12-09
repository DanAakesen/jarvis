import { spawn, execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, extname, isAbsolute, join } from "node:path";

const executable = fileURLToPath(new URL("../dist/native/pc-host/Jarvis.PcHost.exe", import.meta.url)).replace(/\.asar([\\/])/, ".asar.unpacked$1");
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const commands = new Set(["open_url", "open_app", "close_app", "open_folder", "open_file", "focus_window", "media", "clipboard_read", "clipboard_write",
  "active_window", "uia_snapshot", "uia_act", "window_capture", "click_point", "scroll_point", "browser_tabs", "browser_snapshot", "browser_act"]);
const errors = new Set(["not_allowed", "not_found", "paused", "browser_off", "blocked", "stale", "covered", "too_large", "failed"]);
/** The Chrome extension's native-messaging host, and the extension's fixed ID (it comes from the `key` in `chrome-extension/manifest.json`). */
export const chromeHost = "com.jarvis.desktop", chromeExtension = "emeeijaopandgohikamdpjajpmkkdlbg";

// The wake word is off until the owner switches it on: listening keeps the microphone open, and an open microphone
// on a Bluetooth headset drops its music to call quality. It also needs a keyword model, which `model` is the path of.
/** What the owner can switch: all of Jarvis's control of the PC, acting in Chrome, and the wake word. */
export function pcSettings(value, model = null) {
  return { controlPaused: value?.controlPaused === true, chrome: value?.chrome !== false, wakeWord: value?.wakeWord === true && !!model, wakeWordModelPath: model };
}

const maxModelBytes = 64 * 1024 * 1024;
/** A keyword model the helper can load: a `.table` file on a local drive, not empty and of sane size. */
async function usableModel(path) {
  if (typeof path !== "string" || path.length > 512 || !isAbsolute(path) || path.startsWith("\\\\") || extname(path).toLowerCase() !== ".table") return false;
  try { const info = await stat(path); return info.isFile() && info.size > 0 && info.size <= maxModelBytes; } catch { return false; }
}

/** The settings file of the retired PC bridge (`%LOCALAPPDATA%\Jarvis\PcBridge\settings.json`), or null when it is missing or unreadable. */
async function readBridgeSettings(legacy) {
  try {
    if ((await stat(legacy)).size > 65536) return null;
    const old = JSON.parse((await readFile(legacy, "utf8")).replace(/^\uFEFF/, ""));
    return old && typeof old === "object" ? old : null;
  } catch { return null; }
}

/** Puts a keyword model in the app's own folder, because the bridge's folder is deleted with the bridge. A usable model already there stays:
 *  the owner may have put a newer one there. Returns whether `source` is a model the helper can load. */
async function keepModel(source, model) {
  if (!await usableModel(source)) return false;
  if (!await usableModel(model)) {
    await mkdir(dirname(model), { recursive: true });
    await copyFile(source, model + ".tmp");
    await rename(model + ".tmp", model);
  }
  return true;
}

/** What the first run takes from the bridge's settings: the two switches when they are explicit booleans, and the wake word model. Nothing else is read. */
async function carryBridgeSettings(old, model) {
  const carried = { ...(typeof old.ControlPaused === "boolean" ? { controlPaused: old.ControlPaused } : {}), ...(typeof old.BrowserEnabled === "boolean" ? { chrome: old.BrowserEnabled } : {}) };
  // The bridge listened whenever a model was set up, unless the owner switched the wake word off.
  if (await keepModel(old.WakeWordModelPath, model)) carried.wakeWord = old.WakeWordEnabled !== false;
  return carried;
}

/** The desktop app as the PC host: it takes the backend's PC commands from the workspace feed, runs them in the helper
 *  program (the executors in `pc-host/`), and posts one receipt each. Nothing here needs a window.
 *  `legacySettings` is where the retired PC bridge kept its settings; null means there is nothing to carry over. */
export function createPcHost({ userData, appVersion, emit = () => {}, onWake = () => {}, start = spawn, legacySettings = null }) {
  const present = () => start !== spawn || existsSync(executable);
  const file = join(userData, "pc-host.json");
  const model = join(userData, "pc-host", "wake-word.table");
  let settings, child, link, stopped = false, restart, state = { extension: false, wakeWord: false }, backoff = 1000, reported = "", queue = Promise.resolve();
  const pending = new Map();

  async function load() {
    if (settings) return settings;
    let saved = null;
    try { saved = JSON.parse(await readFile(file, "utf8")); } catch { /* First run. */ }
    const old = legacySettings ? await readBridgeSettings(legacySettings) : null;
    if (!saved && old) {
      try {
        saved = await carryBridgeSettings(old, model);
        await mkdir(userData, { recursive: true });
        await writeFile(file, JSON.stringify(saved));
      } catch { saved = null; /* Tried again at the next start. */ }
    } else if (!await usableModel(model)) {
      // The owner's own switches stay as saved, but the model still moves out of the bridge's folder. An earlier build of this app saved the path
      // of the bridge's copy beside its switches.
      try { if (!await keepModel(saved?.wakeWordModelPath, model)) await keepModel(old?.WakeWordModelPath, model); } catch { /* Tried again at the next start. */ }
    }
    settings = pcSettings(saved, await usableModel(model) ? model : null);
    return settings;
  }
  const write = message => { if (child?.stdin.writable) child.stdin.write(JSON.stringify(message) + "\n"); };
  const available = () => !!child && !stopped;

  async function report() {
    const current = link;
    if (!current || !settings) return;
    const body = { sessionId: current.sessionId, controlPaused: settings.controlPaused, wakeWord: available() && state.wakeWord,
      capabilities: available() ? ["apps", "media", "clipboard", "windows", "chrome"] : [], appVersion: String(appVersion).slice(0, 32),
      ...(state.extension ? {} : { chromeExtensionVersion: null }) };
    const key = JSON.stringify(body);
    if (key === reported) return;
    reported = key;
    try { await current.post("/now/windows/pc/status", body); } catch { if (link === current) reported = ""; }
  }

  async function answer(message) {
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id); clearTimeout(entry.timer);
    if (link !== entry.link) return;
    const body = message.type === "result" && message.result && typeof message.result === "object"
      ? { sessionId: entry.link.sessionId, type: "result", result: message.result }
      : { sessionId: entry.link.sessionId, type: "error", error: errors.has(message.error) ? message.error : "failed" };
    try { await entry.link.post("/now/windows/pc/" + message.id + "/receipt", body); } catch { /* The backend times the command out. */ }
  }

  function run() {
    if (child || stopped || !present()) return;
    const next = start(executable, [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    child = next; state = { extension: false, wakeWord: false };
    next.stdin.on("error", () => {});
    write({ type: "settings", ...settings });
    createInterface({ input: next.stdout }).on("line", line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message?.type === "state") { backoff = 1000; state = { extension: message.extension === true, wakeWord: message.wakeWord === true }; emit(view()); void report(); }
      else if (message?.type === "wake" && typeof message.at === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(message.at)) {
        onWake(message.at);
        const current = link;
        if (current) void current.post("/now/windows/pc/wake", { sessionId: current.sessionId, at: message.at }).catch(() => {});
      } else if (uuid.test(message?.id ?? "")) void answer(message);
    });
    next.once("exit", () => {
      if (child !== next) return;
      child = undefined; state = { extension: false, wakeWord: false };
      for (const id of [...pending.keys()]) void answer({ id, type: "error", error: "failed" });
      emit(view()); void report();
      if (!stopped) { restart = setTimeout(run, backoff); backoff = Math.min(backoff * 2, 30000); }
    });
    void report();
  }
  const view = () => ({ ...settings, installed: present(), running: available(), extension: state.extension, listening: state.wakeWord, connected: !!link });

  return {
    /** Starts the helper. Called once the owner is signed in; safe to call again. */
    async start() { stopped = false; await load(); run(); },
    stop() {
      stopped = true; clearTimeout(restart); link = undefined; reported = "";
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
      const old = child; child = undefined;
      old?.stdin.end();
    },
    /** The feed is connected and the backend knows this app as the PC host. `post` sends to the backend. */
    attach(sessionId, post) { link = { sessionId, post }; reported = ""; void report(); },
    detach() {
      link = undefined; reported = "";
      for (const [id, entry] of pending) { clearTimeout(entry.timer); write({ type: "cancel", id }); }
      pending.clear(); write({ type: "voice_state", active: false });
    },
    command(frame) {
      const current = link;
      if (!current || !uuid.test(frame?.id ?? "") || !Number.isSafeInteger(frame.expiresAt) || frame.expiresAt <= Date.now() || pending.has(frame.id)) return;
      const refuse = error => void current.post("/now/windows/pc/" + frame.id + "/receipt", { sessionId: current.sessionId, type: "error", error }).catch(() => {});
      if (!commands.has(frame.command) || !frame.arguments || typeof frame.arguments !== "object" || Array.isArray(frame.arguments)) return refuse("not_allowed");
      if (!available() || pending.size >= 16) return refuse("failed");
      const timer = setTimeout(() => { pending.delete(frame.id); write({ type: "cancel", id: frame.id }); }, Math.min(frame.expiresAt - Date.now(), 30000));
      pending.set(frame.id, { link: current, timer });
      write({ type: "command", id: frame.id, command: frame.command, arguments: frame.arguments });
    },
    cancel(id) {
      const entry = pending.get(id);
      if (!entry) return;
      clearTimeout(entry.timer); pending.delete(id); write({ type: "cancel", id });
    },
    voiceState(active) { write({ type: "voice_state", active: active === true }); },
    async settings() { await load(); return view(); },
    /** Changes run one at a time, so two quick switches both persist; a failed write leaves the earlier settings in place. */
    change(patch) {
      const done = queue.then(async () => {
        await load();
        const next = pcSettings({ ...settings, ...(typeof patch?.controlPaused === "boolean" ? { controlPaused: patch.controlPaused } : {}),
          ...(typeof patch?.chrome === "boolean" ? { chrome: patch.chrome } : {}), ...(typeof patch?.wakeWord === "boolean" ? { wakeWord: patch.wakeWord } : {}) }, settings.wakeWordModelPath);
        await mkdir(userData, { recursive: true });
        await writeFile(file, JSON.stringify({ controlPaused: next.controlPaused, chrome: next.chrome, wakeWord: next.wakeWord }));
        settings = next; write({ type: "settings", ...settings }); void report();
        return view();
      });
      queue = done.catch(() => {});
      return done;
    },
    /** Tells Chrome where the extension's host program is. The path changes with every installed release. */
    async registerChromeHost() {
      if (process.platform !== "win32" || !existsSync(executable)) return;
      const manifest = join(userData, "chrome-host", chromeHost + ".json");
      await mkdir(dirname(manifest), { recursive: true });
      await writeFile(manifest, JSON.stringify({ name: chromeHost, description: "Jarvis desktop Chrome extension transport", path: executable, type: "stdio",
        allowed_origins: ["chrome-extension://" + chromeExtension + "/"] }));
      // The extension is loaded unpacked in Chrome from one fixed folder, refreshed from each installed release.
      await cp(join(dirname(executable), "chrome-extension"), join(userData, "chrome-extension"), { recursive: true, force: true }).catch(() => {});
      await new Promise(done => execFile("reg.exe", ["add", "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\" + chromeHost, "/ve", "/t", "REG_SZ", "/d", manifest, "/f"],
        { windowsHide: true }, () => done()));
    },
  };
}
