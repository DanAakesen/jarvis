import { spawn, execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const executable = fileURLToPath(new URL("../dist/native/pc-host/Jarvis.PcHost.exe", import.meta.url)).replace(/\.asar([\\/])/, ".asar.unpacked$1");
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const commands = new Set(["open_url", "open_app", "close_app", "open_folder", "open_file", "focus_window", "media", "clipboard_read", "clipboard_write",
  "active_window", "previous_window", "uia_snapshot", "uia_act", "window_capture", "window_text", "click_point", "scroll_point", "browser_tabs", "browser_snapshot", "browser_act"]);
const errors = new Set(["not_allowed", "not_created", "not_found", "paused", "browser_off", "blocked", "stale", "covered", "too_large", "taken", "has_text", "user_input", "failed"]);
/** The Chrome extension's native-messaging host. The name is new, so the old bridge's extension keeps its own. */
export const chromeHost = "com.jarvis.desktop", chromeExtension = "emeeijaopandgohikamdpjajpmkkdlbg";

// The wake word is off until the owner switches it on: listening keeps the microphone open, and an open microphone
// on a Bluetooth headset drops its music to call quality.
/** What the owner can switch: all of Jarvis's control of the PC, acting in Chrome, and the wake word. */
export function pcSettings(value, fallbackModel = null) {
  const model = typeof value?.wakeWordModelPath === "string" && value.wakeWordModelPath.length <= 512 ? value.wakeWordModelPath : fallbackModel;
  return { controlPaused: value?.controlPaused === true, chrome: value?.chrome !== false, wakeWord: value?.wakeWord === true && !!model, wakeWordModelPath: model };
}

/** The desktop app as the PC host: it takes the backend's PC commands from the workspace feed, runs each at most once in
 *  the helper program (the old PC bridge's executors, see `pc-host/`), and posts one receipt each. Nothing here needs a window. */
export function createPcHost({ userData, appVersion, emit = () => {}, onWake = () => {}, start = spawn }) {
  const present = () => start !== spawn || existsSync(executable);
  const file = join(userData, "pc-host.json");
  let settings, child, link, stopped = false, restart, state = { extension: false, wakeWord: false }, backoff = 1000, reported = "";
  const pending = new Map();
  // `pending` guards a command while it runs; `taken` keeps the newest ids of those finished or refused, across reconnects,
  // sign-out and helper restarts. The backend gives every request a new id, so a repeat is the same delivery again.
  const taken = new Set();
  function remember(id) {
    taken.add(id);
    if (taken.size > 1024) taken.delete(taken.values().next().value);
  }
  function settle(id) {
    clearTimeout(pending.get(id).timer); pending.delete(id); remember(id);
  }

  async function load() {
    if (settings) return settings;
    let saved = null, bridgeModel = null;
    try { saved = JSON.parse(await readFile(file, "utf8")); } catch { /* First run. */ }
    // The wake word model the PC bridge was set up with is reused, so the owner does not configure it twice.
    try { bridgeModel = JSON.parse(readFileSync(join(process.env.LOCALAPPDATA ?? "", "Jarvis", "PcBridge", "settings.json"), "utf8").replace(/^\uFEFF/, "")).WakeWordModelPath ?? null; } catch { /* No bridge here. */ }
    settings = pcSettings(saved, typeof bridgeModel === "string" && existsSync(bridgeModel) ? bridgeModel : null);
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
    settle(message.id);
    if (link !== entry.link) return;
    const body = { sessionId: entry.link.sessionId, ...(message.type === "result" && message.result && typeof message.result === "object"
      ? { type: "result", result: message.result }
      : { type: "error", error: errors.has(message.error) ? message.error : "failed" }),
      // The helper's count of Dan's own input, which lets the backend notice that he took over.
      ...(Number.isSafeInteger(message.userInput) ? { userInput: message.userInput } : {}) };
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
      for (const id of pending.keys()) settle(id);
      const old = child; child = undefined;
      old?.stdin.end();
    },
    /** The feed is connected and the backend knows this app as the PC host. `post` sends to the backend. */
    attach(sessionId, post) { link = { sessionId, post }; reported = ""; void report(); },
    detach() {
      link = undefined; reported = "";
      for (const id of pending.keys()) { settle(id); write({ type: "cancel", id }); }
      write({ type: "voice_state", active: false });
    },
    command(frame) {
      const current = link;
      if (!current || !uuid.test(frame?.id ?? "") || !Number.isSafeInteger(frame.expiresAt) || frame.expiresAt <= Date.now()) return;
      // A repeat is neither run nor answered: the first one may have acted, and a new answer could tell the backend it did not.
      if (pending.has(frame.id) || taken.has(frame.id)) return;
      const refuse = error => {
        remember(frame.id);
        void current.post("/now/windows/pc/" + frame.id + "/receipt", { sessionId: current.sessionId, type: "error", error }).catch(() => {});
      };
      if (!commands.has(frame.command) || !frame.arguments || typeof frame.arguments !== "object" || Array.isArray(frame.arguments)) return refuse("not_allowed");
      if (!available() || pending.size >= 16) return refuse("failed");
      const timer = setTimeout(() => { settle(frame.id); write({ type: "cancel", id: frame.id }); }, Math.min(frame.expiresAt - Date.now(), 30000));
      pending.set(frame.id, { link: current, timer });
      write({ type: "command", id: frame.id, command: frame.command, arguments: frame.arguments,
        ...(frame.windowIdentity === true ? { windowIdentity: true } : {}),
        ...(frame.tabIdentity === true ? { tabIdentity: true } : {}),
        ...(frame.command === "uia_snapshot" && frame.controlIdentity === true ? { controlIdentity: true } : {}),
        ...(frame.command === "uia_snapshot" && frame.windowOnly === true ? { windowOnly: true } : {}),
        ...(frame.userInput === true ? { userInput: true } : {}),
        ...(Number.isSafeInteger(frame.inputSince) ? { inputSince: frame.inputSince } : {}) });
    },
    cancel(id) {
      if (!pending.has(id)) return;
      settle(id); write({ type: "cancel", id });
    },
    voiceState(active) { write({ type: "voice_state", active: active === true }); },
    async settings() { await load(); return view(); },
    async change(patch) {
      await load();
      const next = pcSettings({ ...settings, ...(typeof patch?.controlPaused === "boolean" ? { controlPaused: patch.controlPaused } : {}),
        ...(typeof patch?.chrome === "boolean" ? { chrome: patch.chrome } : {}), ...(typeof patch?.wakeWord === "boolean" ? { wakeWord: patch.wakeWord } : {}) }, settings.wakeWordModelPath);
      await mkdir(userData, { recursive: true });
      await writeFile(file, JSON.stringify(next));
      settings = next; write({ type: "settings", ...settings }); void report();
      return view();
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
