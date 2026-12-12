import { spawn as nodeSpawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The browser pane's engine runs in its own program, `browser-host/` (Microsoft WebView2), started from here.
// The two talk in JSON lines on stdin and stdout; `browser-host/Program.cs` lists every message.
export const hostExecutable = fileURLToPath(new URL("../dist/native/browser-host/Jarvis.BrowserHost.exe", import.meta.url))
  .replace(/\.asar([\\/])/, ".asar.unpacked$1");

export const encodeLine = message => JSON.stringify(message) + "\n";

/** Splits text from the helper into JSON objects, one per line. A line that is not a JSON object, or one longer
 *  than `maxLine` characters, is dropped. */
export function lineDecoder(onMessage, maxLine = 4 << 20) {
  let buffer = "", skipping = false;
  return chunk => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at).replace(/\r$/, "");
      buffer = buffer.slice(at + 1);
      if (skipping) { skipping = false; continue; }
      if (!line) continue;
      let value;
      try { value = JSON.parse(line); } catch { continue; }
      if (value && typeof value === "object" && !Array.isArray(value)) onMessage(value);
    }
    if (buffer.length > maxLine) { buffer = ""; skipping = true; }
  };
}

/** What the pane says when the helper ended before it was ready. The .NET host returns codes 0x800080xx when it
 *  cannot find the .NET runtime the program was built for. */
export function startFailure(code, reason) {
  if (reason === "webview2") return "The browser needs the Microsoft Edge WebView2 Runtime. Install it from Microsoft, then open the tab again.";
  if (reason === "missing") return "The browser is missing from this build of Jarvis. Build or install Jarvis again.";
  const status = Number.isInteger(code) ? code >>> 0 : 0;
  if (status >= 0x80008080 && status <= 0x800080ff)
    return "The browser needs the .NET 10 Desktop Runtime. Install it from Microsoft, then open the tab again.";
  return "The browser could not start. Open the tab again.";
}

/** The helper starts again whenever a tab needs it. After `limit` failures within `window` milliseconds it waits
 *  until the oldest of them is a `window` old, so a helper that keeps failing does not restart in a loop. */
export function restartGate(now = Date.now, limit = 3, window = 60000) {
  let failures = [];
  return {
    failed() { failures = [...failures.filter(at => now() - at < window), now()].slice(-limit); },
    wait() {
      const recent = failures.filter(at => now() - at < window);
      return recent.length >= limit ? window - (now() - recent[0]) : 0;
    },
  };
}

/** Starts one helper. `ready` settles once WebView2 runs, or rejects with words for the pane. `onExit` gets
 *  `{started, message}` once, however the helper ended. */
export function startBrowserHost({ parent, profile, remember, onEvent = () => {}, onExit = () => {}, executable = hostExecutable,
  spawn = nodeSpawn, readyTimeout = 30000 }) {
  const pending = new Map();
  let alive = true, started = false, fatal, next = 0, settle;
  const ready = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  ready.catch(() => {});
  if (spawn === nodeSpawn && !existsSync(executable)) {
    alive = false;
    const message = startFailure(undefined, "missing");
    settle.reject(Error(message));
    queueMicrotask(() => onExit({ started: false, message }));
    return { ready, request: () => Promise.reject(Error(message)), stop: async () => {}, get alive() { return false; } };
  }
  // A missing .NET runtime makes the .NET host show a dialog; the pane says it instead.
  const child = spawn(executable, ["--parent", String(parent), "--profile", profile, ...(remember ? ["--remember"] : [])],
    { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: { ...process.env, DOTNET_DISABLE_GUI_ERRORS: "1" } });
  const exited = new Promise(resolve => {
    child.once("exit", code => { finish(code); resolve(); });
    child.once("error", () => { finish(undefined); resolve(); });
  });
  const timer = setTimeout(() => { if (!started) { fatal ??= "timeout"; child.kill(); } }, readyTimeout);
  child.stdin.on("error", () => {});
  child.stdout.setEncoding?.("utf8");
  child.stdout.on("data", lineDecoder(message => {
    if (message.type === "reply") {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id); clearTimeout(entry.timer);
      if (message.ok === true) entry.resolve(message.value ?? null);
      else entry.reject(Object.assign(Error("The browser could not do that."), { code: typeof message.error === "string" ? message.error.slice(0, 32) : "failed" }));
    } else if (message.type === "ready") {
      started = true; clearTimeout(timer); settle.resolve();
    } else if (message.type === "fatal") {
      fatal = typeof message.reason === "string" ? message.reason.slice(0, 32) : "start";
    } else if (started) onEvent(message);
  }));

  function finish(code) {
    if (!alive) return;
    alive = false; clearTimeout(timer);
    const message = started ? "The browser stopped." : startFailure(code, fatal);
    settle.reject(Error(message));
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(Error(message)); }
    pending.clear();
    onExit({ started, message });
  }

  return {
    ready,
    get alive() { return alive; },
    request(op, fields = {}, timeout = 15000) {
      if (!alive) return Promise.reject(Error("The browser stopped."));
      const id = ++next;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(Error("The browser did not answer.")); }, timeout);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(encodeLine({ ...fields, id, op }));
      });
    },
    /** Closes stdin, which ends the helper; it is killed if it is still there after `grace` milliseconds. */
    async stop(grace = 3000) {
      if (alive) {
        child.stdin.end();
        const kill = setTimeout(() => child.kill(), grace);
        await exited;
        clearTimeout(kill);
      }
    },
  };
}
