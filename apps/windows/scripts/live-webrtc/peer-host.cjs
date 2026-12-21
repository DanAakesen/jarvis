"use strict";
// Electron host of the Live WebRTC prototype peers. Run by scripts/check-live-webrtc.mjs, never by itself and never part of the app.
// Electron's main process gets no stdin on Windows, so it dials the named pipe in LIVE_WEBRTC_PIPE that the runner listens on and speaks
// JSON lines over it: {id, cmd, args} in, {id, ok, result|error} out. A named pipe is local to this machine and opens no socket.
// The window is created hidden and offscreen: not visible, not focusable, not on the taskbar, every call that could show or focus it is
// refused and counted, no other window may exist, and every permission and every request except the page's own file is denied.
// Chromium is told to resolve no host name, to use no proxy, to mute all audio and to send WebRTC no UDP at all.
const { app, BrowserWindow, session } = require("electron");
const { mkdtempSync, rmSync } = require("node:fs");
const { connect } = require("node:net");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createInterface } = require("node:readline");

const switches = [
  ["disable-features", "WebRtcHideLocalIpsWithMdns"],
  ["autoplay-policy", "no-user-gesture-required"],
  ["mute-audio"],
  ["host-resolver-rules", "MAP * ~NOTFOUND"],
  ["no-proxy-server"],
  ["disable-background-networking"],
  // A hidden window's renderer otherwise starts at Idle priority and, on a busy machine, can stay starved for a minute or more.
  ["disable-renderer-backgrounding"],
  ["disable-backgrounding-occluded-windows"],
];
for (const [name, value] of switches) app.commandLine.appendSwitch(name, value);
// The runner normally hands over the profile folder and removes it after this process and its helpers are gone, because Chromium's helper
// processes still hold files in it when this process quits.
const ownsUserData = !process.env.LIVE_WEBRTC_USER_DATA;
const userData = process.env.LIVE_WEBRTC_USER_DATA || mkdtempSync(join(tmpdir(), "jarvis-live-peers-"));
app.setPath("userData", userData);
app.disableHardwareAcceleration();
setTimeout(() => app.exit(3), Number(process.env.LIVE_WEBRTC_HOST_MAX_MS) || 240000).unref();

const guard = { violations: [], blocked: [], denied: [] };
const violate = what => guard.violations.push(what);
let win;
let pipe;
const reply = message => pipe.write(`${JSON.stringify(message)}\n`);

const hidden = () => ({
  visible: win.isVisible(),
  focused: win.isFocused(),
  focusable: win.isFocusable(),
  windows: BrowserWindow.getAllWindows().length,
  visibleWindows: BrowserWindow.getAllWindows().filter(w => w.isVisible()).length,
  audioMuted: win.webContents.isAudioMuted(),
  blockedRequests: guard.blocked.length,
  deniedPermissions: guard.denied.length,
  problems: [...guard.violations],
});

async function call(cmd, args) {
  if (cmd === "host.hidden") return hidden();
  // The pids of this host's own processes, so the runner can ask the OS which sockets they own.
  if (cmd === "host.processes") return app.getAppMetrics().map(metric => metric.pid);
  if (cmd === "host.quit") { setImmediate(() => app.quit()); return true; }
  return win.webContents.executeJavaScript(`window.__peer.run(${JSON.stringify(cmd)}, ${JSON.stringify(args ?? null)})`);
}

void app.whenReady().then(async () => {
  pipe = connect(process.env.LIVE_WEBRTC_PIPE);
  pipe.on("error", () => app.exit(5));
  pipe.on("close", () => app.quit());
  let created = 0;
  app.on("browser-window-created", () => { if (++created > 1) violate("another window was created"); });
  app.on("browser-window-focus", () => violate("a window took focus"));
  app.on("web-contents-created", (_event, contents) => {
    contents.focus = () => violate("focus was called");
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
  });
  session.defaultSession.setPermissionRequestHandler((_contents, permission, done) => { guard.denied.push(permission); done(false); });
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.webRequest.onBeforeRequest((details, done) => {
    const allowed = details.url.startsWith("file:");
    if (!allowed) guard.blocked.push(details.url.split(":")[0]);
    done({ cancel: !allowed });
  });
  win = new BrowserWindow({
    width: 320, height: 240, show: false, focusable: false, skipTaskbar: true, frame: false, resizable: false,
    minimizable: false, maximizable: false, fullscreenable: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false },
  });
  for (const name of ["show", "showInactive", "focus", "restore", "moveTop", "setAlwaysOnTop", "maximize", "flashFrame", "setFullScreen"]) win[name] = () => violate(`${name} was called`);
  for (const name of ["show", "focus", "restore", "maximize", "enter-full-screen"]) win.on(name, () => violate(`${name} event`));
  const contents = win.webContents;
  contents.setAudioMuted(true);
  contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  contents.setFrameRate(5);
  contents.on("will-navigate", event => event.preventDefault());
  contents.on("render-process-gone", (_event, details) => { console.error(`renderer gone: ${details.reason}`); app.exit(4); });
  contents.on("console-message", event => { if (event.level === "error") console.error(`page: ${event.message}`); });
  await win.loadFile(join(__dirname, "peer-page.html"));

  const lines = createInterface({ input: pipe });
  lines.on("line", line => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    call(message.cmd, message.args).then(
      result => reply({ id: message.id, ok: true, result: result ?? null }),
      error => reply({ id: message.id, ok: false, error: String(error?.message ?? error) }),
    );
  });
  reply({ id: 0, ok: true, result: "ready" });
}).catch(error => { console.error(error); app.exit(1); });

app.on("will-quit", () => { if (ownsUserData) try { rmSync(userData, { recursive: true, force: true }); } catch { /* Best effort. */ } });
