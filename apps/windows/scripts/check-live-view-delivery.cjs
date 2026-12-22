// Offline, real capture: does the far end of a Live call get the NEW picture when the shared Jarvis window changes page, not just a track that stays "live"?
// A frameless transparent window like Jarvis's, placed off every monitor, shows three SYNTHETIC pages in one colour each. Electron captures that window alone by its own
// source id (no window list, no screen, no camera, no microphone), shared/live-voice.mjs puts the track on a reserved-video offer, and a second RTCPeerConnection in the same
// page answers it: a loopback with no STUN, DNS or HTTP. The colour of the decoded frames is read at that receiving end. Run: npx electron scripts/check-live-view-delivery.cjs
const { app, BrowserWindow, protocol, session, screen } = require("electron");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { basename, join, resolve } = require("node:path");

protocol.registerSchemesAsPrivileged([{ scheme: "jvfix", privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
for (const [name, value] of [["host-resolver-rules", "MAP * ~NOTFOUND"], ["no-proxy-server"], ["disable-background-networking"], ["disable-features", "WebRtcHideLocalIpsWithMdns"], ["mute-audio"]]) app.commandLine.appendSwitch(name, value);
const userData = mkdtempSync(join(tmpdir(), "jarvis-view-"));
app.setPath("userData", userData);
app.on("will-quit", () => { try { rmSync(userData, { recursive: true, force: true }); } catch { /* Best effort. */ } });
setTimeout(() => app.exit(3), 120000).unref();

const PAGE = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:transparent}main{position:fixed;inset:0;padding:16px;font:20px sans-serif;color:#fff}
output{position:fixed;left:16px;bottom:16px;font:14px sans-serif;color:#fff}video{position:fixed;right:8px;top:60px;width:150px}video.none{display:none}video.hidden{width:1px;height:1px;opacity:0}</style><main></main><output></output><video class="none" autoplay muted playsinline></video><script type="module" src="fixture.mjs"></script>`;
const SCRIPT = `
import { createLivePeer } from "./shared/live-voice.mjs";
const PAGES = { Chat: [200, 30, 30], Settings: [20, 150, 50], Notes: [30, 60, 200] };
const main = document.querySelector("main");
const seen = [];
let peer, remote, stream;
const sleep = ms => new Promise(done => setTimeout(done, ms));
const name = rgb => Object.keys(PAGES).find(key => PAGES[key].every((value, i) => Math.abs(value - rgb[i]) < 60)) ?? "other " + rgb.join(",");
function go(page) { main.style.background = "rgb(" + PAGES[page] + ")"; main.textContent = "Synthetic " + page + " page"; return performance.now(); }
async function read(track) {
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  const canvas = new OffscreenCanvas(32, 32), paint = canvas.getContext("2d", { willReadFrequently: true });
  for (;;) {
    const { value: frame, done } = await reader.read();
    if (done) return;
    paint.drawImage(frame, 0, 0, 32, 32);
    seen.push({ at: performance.now(), page: name([...paint.getImageData(16, 20, 1, 1).data].slice(0, 3)), size: frame.displayWidth + "x" + frame.displayHeight });
    frame.close();
  }
}
const gathered = pc => new Promise(done => { const check = () => pc.iceGatheringState === "complete" && done(); pc.addEventListener("icegatheringstatechange", check); check(); setTimeout(done, 3000); });
window.fx = {
  go,
  /** shared: the capture already runs when Dan presses Voice, so the track is on the offer itself. */
  async call(shared = false) {
    seen.length = 0;
    if (shared) {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false });
      await sleep(1200);
    }
    const audio = new AudioContext();
    remote = new RTCPeerConnection();
    remote.ontrack = event => { if (event.track.kind === "video") void read(event.track); };
    peer = createLivePeer({ RTCPeerConnection, stream: audio.createMediaStreamDestination().stream, onRemote: () => {},
      video: shared ? { source: "screen", stream } : undefined,
      after: (ms, run) => { const timer = setTimeout(run, ms); return () => clearTimeout(timer); } });
    const offer = await peer.createOffer({ shares: ["screen", "camera"], reserveVideo: true });
    await remote.setRemoteDescription({ type: "offer", sdp: offer.sdp });
    await remote.setLocalDescription(await remote.createAnswer());
    await gathered(remote);
    const at = performance.now();
    await peer.applyAnswer(remote.localDescription.sdp, { video: true });
    for (let i = 0; i < 100 && remote.connectionState !== "connected"; i++) await sleep(100);
    return { at, connection: remote.connectionState, refused: peer.videoRefused(), share: offer.share };
  },
  async share(preview = "none", announce = false) {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false });
    const view = document.querySelector("video"), status = document.querySelector("output");
    view.srcObject = preview === "none" ? null : stream;
    view.className = preview;
    status.textContent = announce ? "Not shared with Jarvis yet" : "";
    await sleep(1200);
    await peer.attachVideo(stream);
    const at = performance.now();
    if (announce) status.textContent = "Shared live with Jarvis";
    const { displaySurface, deviceId, frameRate } = stream.getVideoTracks()[0].getSettings();
    return { at, displaySurface, deviceId, frameRate };
  },
  stop() { peer.stopVideo(); document.querySelector("video").srcObject = null; return performance.now(); },
  /** Milliseconds until the far end draws this page, and whether it is still the newest picture a second later. */
  async arrived(page, since, limit = 8000) {
    for (;;) {
      const hit = seen.find(frame => frame.at >= since && frame.page === page);
      if (hit) { await sleep(1000); const last = seen.at(-1); return { ms: Math.round(hit.at - since), newest: last.page, size: last.size }; }
      if (performance.now() - since > limit) return { ms: null, newest: seen.at(-1)?.page ?? "no frame", size: seen.at(-1)?.size };
      await sleep(50);
    }
  },
  async received() {
    const stats = [...(await remote.getStats()).values()].find(item => item.type === "inbound-rtp" && item.kind === "video");
    return { decoded: stats?.framesDecoded ?? 0, pages: seen.length, newest: seen.at(-1)?.page, track: stream?.getVideoTracks()[0]?.readyState };
  },
  end() { peer.close(); stream?.getTracks().forEach(track => track.stop()); remote.close(); },
};
go("Chat");
`;

const failures = [];
const expect = (ok, what, detail) => { console.log(`${ok ? "PASS" : "FAIL"} ${what}${detail === undefined ? "" : " " + JSON.stringify(detail)}`); if (!ok) failures.push(what); };
const wait = ms => new Promise(done => setTimeout(done, ms));

app.whenReady().then(async () => {
  protocol.handle("jvfix", request => {
    const path = new URL(request.url).pathname;
    const send = (body, type) => new Response(body, { headers: { "content-type": type } });
    if (path === "/") return send(PAGE, "text/html");
    if (path === "/fixture.mjs") return send(SCRIPT, "text/javascript");
    if (path.startsWith("/shared/") && path.endsWith(".mjs")) return send(readFileSync(resolve(__dirname, "../shared", basename(path))), "text/javascript");
    return new Response("", { status: 404 });
  });
  session.defaultSession.webRequest.onBeforeRequest((details, done) => done({ cancel: !details.url.startsWith("jvfix:") }));
  session.defaultSession.setPermissionRequestHandler((_contents, permission, done) => done(permission === "display-capture" || permission === "media"));
  const right = Math.max(...screen.getAllDisplays().map(display => display.bounds.x + display.bounds.width));
  const win = new BrowserWindow({
    x: right + 4000, y: 0, width: 420, height: 560, show: false, frame: false, transparent: true, hasShadow: false, focusable: false, skipTaskbar: true,
    backgroundColor: "#00000000", webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  session.defaultSession.setDisplayMediaRequestHandler((_request, done) => done({ video: { id: win.getMediaSourceId(), name: "Jarvis window" } }));
  await win.loadURL("jvfix://fixture/");
  win.showInactive();
  const bounds = win.getBounds();
  expect(screen.getAllDisplays().every(({ bounds: d }) => bounds.x >= d.x + d.width || bounds.x + bounds.width <= d.x), "the fixture window is off every monitor", bounds);
  const run = code => win.webContents.executeJavaScript(code, true);
  const go = page => run(`fx.go(${JSON.stringify(page)})`);
  const arrived = (page, since) => run(`fx.arrived(${JSON.stringify(page)}, ${since})`);

  const call = await run("fx.call()");
  expect(call.connection === "connected" && !call.refused, "the loopback call connects with video", call);
  const own = win.getMediaSourceId().split(":").slice(0, 2).join(":");
  // Sharing a page that stays still, with the video attached about a second after the capture started (the host's "started").
  for (const [preview, announce] of [["none", false], ["none", true], ["hidden", true], ["visible", true]]) {
    await run("fx.stop()");
    const settings = await run(`fx.share(${JSON.stringify(preview)}, ${announce})`);
    expect(settings.deviceId?.startsWith(own), "the capture is this window", settings);
    const first = await arrived("Chat", settings.at);
    expect(first.ms !== null && first.newest === "Chat", `a still page reaches the far end: preview ${preview}, status change ${announce}`, first);
  }

  // A long still page first: a sender that idles has to wake for the next page.
  for (const [page, pause] of [["Settings", 6000], ["Notes", 500], ["Chat", 3000], ["Settings", 500]]) {
    await wait(pause);
    const at = await go(page);
    const result = await arrived(page, at);
    expect(result.ms !== null && result.newest === page, `${page} reaches the far end after ${pause} ms still`, result);
  }
  win.setBounds({ ...bounds, width: 900, height: 700 });
  await wait(1500);
  const resized = await arrived("Notes", await go("Notes"));
  expect(resized.ms !== null && resized.newest === "Notes", "the next page arrives after the window grows", resized);

  const stopped = await run("fx.stop()");
  await wait(1500);
  const before = await run("fx.received()");
  await go("Chat");
  await wait(3000);
  const after = await run("fx.received()");
  expect(after.decoded === before.decoded && after.pages === before.pages && after.newest === "Notes", "after Stop no new picture arrives", { stopped: Math.round(stopped), before, after });
  await run("fx.end()");

  const early = await run("fx.call(true)");
  expect(early.connection === "connected" && early.share === "screen", "a second call connects with the share already on its offer", early);
  const still = await arrived("Chat", early.at);
  expect(still.ms !== null && still.newest === "Chat", "a still page shared before the call reaches the far end", still);
  const next = await arrived("Settings", await go("Settings"));
  expect(next.ms !== null && next.newest === "Settings", "and so does the next page", next);
  await run("fx.end()");
  console.log(failures.length ? `${failures.length} failed` : "all passed");
  app.exit(failures.length ? 1 : 0);
}).catch(error => { console.error(error); app.exit(1); });
