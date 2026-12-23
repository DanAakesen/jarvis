// Offline, real app: during a spoken Live call with the Jarvis window shared, does the far end receive the page Dan is on after he leaves Chat?
// The built page (vite build) runs with the real preloads, Live controller, share picker, preview and video-encoder setting in a transparent frameless window placed off every
// monitor. Electron captures that window alone by its own source id. A hidden second page is the "provider": it answers the app's real offer with H.264 (what Live requires) and
// every decoded frame is compared pixel by pixel with the window. All data is synthetic: no network, account, device or screen capture.
// It guards a fault that only shows where the graphics hardware encodes H.264 badly (Windows on Snapdragon, #2763).
// Run: npx electron scripts/check-live-page-delivery.cjs
const { app, BrowserWindow, screen, nativeImage } = require("electron");
const { run } = require("./chat-harness.cjs");
const { useSoftwareVideoEncoder } = require("../electron/video-encoding.mjs");

useSoftwareVideoEncoder(app);
for (const [name, value] of [["host-resolver-rules", "MAP * ~NOTFOUND"], ["no-proxy-server"], ["disable-background-networking"], ["mute-audio"], ["disable-features", "WebRtcHideLocalIpsWithMdns,CalculateNativeWinOcclusion"]]) app.commandLine.appendSwitch(name, value);

// A healthy picture differs from the window in under 4% of its pixels; the broken encoder's in 6-16%.
const MAX_BROKEN = 5;

// Runs in the provider page: answers one offer and keeps the last decoded frame.
const PROVIDER = `<!doctype html><meta charset="utf-8"><script>
let pc, last;
const sleep = ms => new Promise(done => setTimeout(done, ms));
async function read(track) {
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  for (;;) {
    const { value: frame, done } = await reader.read();
    if (done) return;
    last?.close();
    last = frame;
  }
}
window.answer = async sdp => {
  pc = new RTCPeerConnection();
  pc.ontrack = event => { if (event.track.kind === "video") void read(event.track); };
  await pc.setRemoteDescription({ type: "offer", sdp });
  const codecs = RTCRtpReceiver.getCapabilities("video").codecs.filter(c => /h264|rtx/i.test(c.mimeType));
  for (const t of pc.getTransceivers()) if (t.receiver.track.kind === "video") t.setCodecPreferences(codecs);
  await pc.setLocalDescription(await pc.createAnswer());
  for (let i = 0; i < 50 && pc.iceGatheringState !== "complete"; i++) await sleep(60);
  return pc.localDescription.sdp;
};
window.picture = async () => {
  if (!last) return null;
  const canvas = new OffscreenCanvas(last.displayWidth, last.displayHeight);
  canvas.getContext("2d").drawImage(last, 0, 0);
  const blob = await canvas.convertToBlob();
  return new Promise(done => { const reader = new FileReader(); reader.onload = () => done(reader.result); reader.readAsDataURL(blob); });
};
</script>`;

// The share of pixels whose brightness is visibly off. The capture drops an odd row or column, so the window is cropped to the frame.
function broken(shown, received) {
  const size = received.getSize(), a = shown.crop({ x: 0, y: 0, ...size }).toBitmap(), b = received.toBitmap();
  if (a.length !== b.length) throw Error("The window and the received frame differ in size " + JSON.stringify([shown.getSize(), size]));
  let off = 0;
  for (let i = 0; i < a.length; i += 4) if (Math.abs((a[i + 2] - b[i + 2]) * 0.299 + (a[i + 1] - b[i + 1]) * 0.587 + (a[i] - b[i]) * 0.114) > 10) off++;
  return Math.round(10000 * off / (a.length / 4)) / 100;
}

const rightEdge = () => Math.max(...screen.getAllDisplays().map(d => d.bounds.x + d.bounds.width));
let provider, shareSource, started;
const askPeer = (wc, request) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(Error("The page did not answer the peer request " + request.op)), 20000);
  const listener = (_event, result) => {
    if (result?.id !== request.id) return;
    clearTimeout(timer); wc.ipc.removeListener("owner:live-peer-result", listener); resolve(result);
  };
  wc.ipc.on("owner:live-peer-result", listener);
  wc.send("owner:live-peer", request);
});

run({
  name: "live-page", live: true, timeout: 300000,
  capturable: () => ({
    x: rightEdge() + 4000, y: 0, width: 1360, height: 900, show: false, frame: false, transparent: true, hasShadow: false, focusable: false, skipTaskbar: true, backgroundColor: "#00000000",
  }),
  workspace: (op, input) => {
    if (op === "voiceSettings" && input?.version === 3) return { scope: "windows", revision: "1".repeat(64), voice: "marin", turnDetectionEagerness: "medium", startupGreetingEnabled: true, noiseReduction: "near_field", interruptResponse: true, speed: 1, englishStyle: "natural",
      options: { voices: ["marin"], turnDetectionEagerness: ["medium"], noiseReduction: ["near_field"], speed: { min: 0.25, max: 1.5, step: 0.05 }, interruptResponse: true, englishStyle: ["natural"], voiceModels: [{ id: "realtime", available: true }, { id: "live", available: true }] }, appliesTo: "next_session", voiceModel: "live" };
    if (op === "noteTree") return { directories: [] };
    return undefined;
  },
  handlers: ({ wc }) => ({
    "owner:live-start": async () => {
      const offer = await askPeer(wc, { id: 1, op: "offer", shares: ["screen", "camera"], reserveVideo: true });
      if (!offer.ok) throw Error("No offer.");
      const answer = await provider.webContents.executeJavaScript(`window.answer(${JSON.stringify(offer.sdp)})`, true);
      const applied = await askPeer(wc, { id: 2, op: "answer", sdp: answer, video: true });
      if (!applied.ok) throw Error("The answer was refused.");
      started = true;
      return { status: "started", mode: "live", video: true, reserved: ["camera", "screen"] };
    },
    "owner:live-stop": () => ({}),
    "owner:live-state": () => ({ mode: started ? "live" : "idle" }),
    "owner:live-control": () => ({ status: "applied" }),
    "owner:live-settle": () => ({ verdicts: [], answers: [] }),
    "owner:display-list": () => {
      shareSource = BrowserWindow.fromWebContents(wc).getMediaSourceId();
      return [{ kind: "jarvis", id: shareSource, name: "Jarvis window" }];
    },
    "owner:display-select": () => ({}),
  }),
}, async h => {
  const { wc, w, p, press, until, sleep, expect, failures, passed } = h;
  const bounds = w.getBounds();
  if (!screen.getAllDisplays().every(({ bounds: d }) => bounds.x >= d.x + d.width || bounds.x + bounds.width <= d.x)) throw Error("The fixture window is not off every monitor.");
  wc.session.setDisplayMediaRequestHandler((_request, done) => done({ video: { id: shareSource, name: "Jarvis window" } }));
  wc.session.setPermissionRequestHandler((_contents, permission, done) => done(permission === "display-capture" || permission === "media"));
  wc.session.setPermissionCheckHandler(() => true);
  provider = new BrowserWindow({ show: false, webPreferences: { sandbox: true, backgroundThrottling: false } });
  await provider.loadURL("data:text/html;base64," + Buffer.from(PROVIDER).toString("base64"));
  w.showInactive();

  await h.openChat("interactive");
  await h.stubMicrophone();
  await wc.executeJavaScript("document.querySelector('.jv-dock [data-slot=voice]').click()");
  await until(() => wc.executeJavaScript("!!document.querySelector('.jv-ic-voice')&&!!document.querySelector('.jv-ic-voice-controls')"), "the Live call");
  await sleep(1000);
  await wc.executeJavaScript("document.querySelector('[aria-label=\"Add to conversation\"]').click()");
  await press("Share Jarvis window");
  await until(() => wc.executeJavaScript("!!document.querySelector('.share-preview video')&&document.querySelector('.share-preview video').videoWidth>0"), "the preview");
  await expect("the call reads the window as shared", () => wc.executeJavaScript("document.querySelector('.share-preview [role=status]')?.textContent"), text => text === "Shared live with Jarvis");

  async function check(page) {
    await sleep(2500);
    const url = await provider.webContents.executeJavaScript("window.picture()");
    const off = url ? broken(await wc.capturePage(), nativeImage.createFromDataURL(url)) : null;
    console.log(page + ": " + (off === null ? "no frame" : off + "% of the received pixels are off"));
    if (off === null || off > MAX_BROKEN) failures.push(page + ": the far end does not show the page (" + off + "% off)");
    else passed.push(page + ": the far end shows the page");
  }

  await until(() => provider.webContents.executeJavaScript("window.picture().then(Boolean)"), "the first received frame");
  // The first frames of a new call start coarse.
  await sleep(2500);
  await check("Chat");
  for (const page of ["Home", "Notes", "Tasks", "Calendar", "Mail", "Health", "Usage", "Settings", "Chat"]) {
    await press(page, ".jv-rail");
    await check(page);
  }
  await wc.executeJavaScript("document.querySelector('[aria-label=\"End voice and return to typing\"]')?.click()");
  await sleep(500);
  provider.destroy();
});
