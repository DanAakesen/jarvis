"use strict";
// Offline check of what this PC does while Dan and Jarvis talk at once, with and without a shared page.
// Run: electron scripts/check-live-barge-in.cjs  (add --report for the measurements).
// The shipped createLivePeer talks over real loopback WebRTC to a stand-in for the provider in a second hidden renderer. The microphone is
// Chromium's fake device reading a generated file, so it passes through Chromium's own audio processing. The share is a frame capture of a
// generated page. Nothing is audible or visible, and no real device, screen, account or host is used.
// It does not cover room echo from a real speaker into a real microphone, a real network, or what the provider does with speech it receives.
const { app, BrowserWindow, session } = require("electron");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

const RATE = 48000;
const LOOP_SECONDS = 10;
const root = mkdtempSync(join(tmpdir(), "jarvis-barge-in-"));
const micFile = join(root, "mic.wav");
const report = process.argv.includes("--report");

/** Voiced syllables with irregular gaps over a faint steady hiss: enough like speech for noise suppression to keep it. */
function speech(seed, pitch) {
  let state = seed;
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  const out = new Float32Array(RATE * LOOP_SECONDS);
  for (let i = 0; i < out.length; i++) out[i] = (random() - 0.5) * 0.004;
  for (let at = 0.1; at < LOOP_SECONDS - 0.4;) {
    const length = 0.12 + random() * 0.22;
    const f0 = pitch * (0.85 + random() * 0.3);
    const formants = [350 + random() * 500, 1000 + random() * 1200, 2500];
    const start = Math.floor(at * RATE);
    const count = Math.floor(length * RATE);
    let phase = 0;
    for (let i = 0; i < count; i++) {
      phase += (2 * Math.PI * f0 * (1 + 0.08 * (i / count))) / RATE;
      let sample = 0;
      for (let h = 1; h * f0 < 3500; h++) {
        const gain = formants.reduce((sum, f) => sum + Math.exp(-(((h * f0 - f) / 160) ** 2)), 0.05);
        sample += gain * Math.sin(h * phase);
      }
      out[start + i] += 0.07 * Math.sin((Math.PI * i) / count) * sample;
    }
    at += length + (random() < 0.15 ? 0.35 : 0.04 + random() * 0.08);
  }
  return out;
}

function wav(samples) {
  const data = Buffer.alloc(44 + samples.length * 2);
  data.write("RIFF", 0); data.writeUInt32LE(36 + samples.length * 2, 4); data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22); data.writeUInt32LE(RATE, 24);
  data.writeUInt32LE(RATE * 2, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write("data", 36);
  data.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((value, i) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, value)) * 32767), 44 + i * 2));
  return data;
}

writeFileSync(micFile, wav(speech(7, 120)));
for (const [name, value] of [
  ["use-fake-device-for-media-stream"],
  ["use-file-for-fake-audio-capture", micFile],
  ["disable-features", "WebRtcHideLocalIpsWithMdns"],
  ["autoplay-policy", "no-user-gesture-required"],
  ["mute-audio"],
  ["host-resolver-rules", "MAP * ~NOTFOUND"],
  ["no-proxy-server"],
  ["disable-background-networking"],
  ["disable-renderer-backgrounding"],
  ["disable-backgrounding-occluded-windows"],
]) app.commandLine.appendSwitch(name, value);
app.setPath("userData", join(root, "profile"));
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});
app.on("will-quit", () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* Chromium may still hold the profile. */ } });
setTimeout(() => { console.error("live barge-in check timed out"); app.exit(3); }, 240000).unref();

const hidden = async file => {
  const win = new BrowserWindow({ width: 640, height: 480, show: false, focusable: false, skipTaskbar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false } });
  win.webContents.setAudioMuted(true);
  await win.loadFile(file);
  return win;
};
const run = (win, fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, true);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The provider stand-in: answers the offer and sends synthetic speech that can be switched on and off. */
async function providerAnswer(offer, samples, rate) {
  const context = new AudioContext({ sampleRate: rate });
  const buffer = context.createBuffer(1, samples.length, rate);
  buffer.copyToChannel(Float32Array.from(samples), 0);
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  const gain = context.createGain();
  gain.gain.value = 0;
  const out = context.createMediaStreamDestination();
  source.connect(gain).connect(out);
  source.start();
  await context.resume();
  const pc = new RTCPeerConnection({});
  const heard = [];
  pc.ontrack = event => {
    if (event.track.kind !== "audio") return;
    // The element must play for the received level to be measured; the window itself is muted.
    const sink = new Audio();
    sink.srcObject = new MediaStream([event.track]);
    void sink.play();
    heard.push(sink);
  };
  await pc.setRemoteDescription({ type: "offer", sdp: offer });
  const audio = pc.getTransceivers().find(t => t.receiver.track.kind === "audio");
  audio.direction = "sendrecv";
  await audio.sender.replaceTrack(out.stream.getAudioTracks()[0]);
  await pc.setLocalDescription(await pc.createAnswer());
  if (pc.iceGatheringState !== "complete") await new Promise(resolve => pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && resolve()));
  window.provider = {
    pc, heard,
    say: on => { gain.gain.setValueAtTime(on ? 1 : 0, context.currentTime); return Date.now(); },
  };
  return pc.localDescription.sdp;
}

/** This PC: the shipped peer, the microphone opened as the app opens it and remote audio played as useLiveTrialVoice plays it. */
async function deviceOffer(moduleUrl) {
  const { createLivePeer } = await import(moduleUrl);
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const speaker = new Audio();
  speaker.volume = 1;
  const device = window.device = { stream, speaker, mic: stream.getAudioTracks()[0] };
  const RecordingPeer = class extends RTCPeerConnection { constructor(config) { super(config); device.pc = this; } };
  device.peer = createLivePeer({
    RTCPeerConnection: RecordingPeer, stream,
    after: (ms, fn) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); },
    onRemote: (track, streams) => {
      speaker.srcObject = streams[0] ?? new MediaStream([track]);
      void speaker.play();
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      context.createMediaStreamSource(new MediaStream([track])).connect(analyser);
      void context.resume();
      const block = new Float32Array(analyser.fftSize);
      device.remoteLevel = () => { analyser.getFloatTimeDomainData(block); return Math.sqrt(block.reduce((sum, v) => sum + v * v, 0) / block.length); };
    },
  });
  const offer = await device.peer.createOffer({ shares: ["screen"], reserveVideo: true });
  return offer.sdp;
}

async function deviceSample() {
  const { pc, mic, speaker } = window.device;
  const stats = [...(await pc.getStats()).values()];
  const find = (type, kind) => stats.find(s => s.type === type && s.kind === kind) ?? {};
  const source = find("media-source", "audio"), sent = find("outbound-rtp", "audio"), received = find("inbound-rtp", "audio"), video = find("outbound-rtp", "video");
  const sender = pc.getTransceivers()[0].sender;
  return {
    energy: source.totalAudioEnergy, duration: source.totalSamplesDuration, packets: sent.packetsSent,
    inEnergy: received.totalAudioEnergy, inDuration: received.totalSamplesDuration,
    jitterDelay: received.jitterBufferDelay, jitterEmitted: received.jitterBufferEmittedCount, frames: video.framesSent ?? 0,
    state: { sameTrack: sender.track === mic, enabled: mic.enabled, live: mic.readyState === "live", playing: !speaker.paused },
  };
}
async function providerSample() {
  const stats = [...(await window.provider.pc.getStats()).values()];
  const received = stats.find(s => s.type === "inbound-rtp" && s.kind === "audio") ?? {};
  return { energy: received.totalAudioEnergy, duration: received.totalSamplesDuration, frames: stats.find(s => s.type === "inbound-rtp" && s.kind === "video")?.framesReceived ?? 0 };
}

const level = (from, to, energy = "energy", duration = "duration") => Math.sqrt((to[energy] - from[energy]) / (to[duration] - from[duration]));

async function measure(device, provider, talking) {
  await run(provider, on => window.provider.say(on), talking);
  await sleep(1000);
  const a = await run(device, deviceSample), p = await run(provider, providerSample);
  await sleep(LOOP_SECONDS * 1000);
  const b = await run(device, deviceSample), q = await run(provider, providerSample);
  return {
    jarvisTalking: talking,
    micSent: level(a, b), micHeard: level(p, q), remoteReceived: level(a, b, "inEnergy", "inDuration"),
    packets: b.packets - a.packets, playoutDelayMs: (1000 * (b.jitterDelay - a.jitterDelay)) / (b.jitterEmitted - a.jitterEmitted),
    videoFrames: q.frames - p.frames, state: b.state,
  };
}

/** How long after the provider stops sending speech this PC stops having any to play. */
async function cutoff(device, provider) {
  await run(provider, () => window.provider.say(true));
  await sleep(1500);
  const quiet = run(device, () => new Promise((resolve, reject) => {
    const started = Date.now();
    let since = 0;
    const poll = setInterval(() => {
      // Longer than any gap inside the synthetic speech.
      if (window.device.remoteLevel() > 0.02) since = 0; else since ||= Date.now();
      if (since && Date.now() - since > 600) { clearInterval(poll); resolve(since); }
      if (Date.now() - started > 8000) { clearInterval(poll); reject(new Error("remote audio never stopped")); }
    }, 10);
  }));
  const stopped = await run(provider, () => window.provider.say(false));
  return (await quiet) - stopped;
}

const page = (title, colour) => `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="background:${colour};color:#fff;font:64px sans-serif"><h1>${title}</h1><p id="n"></p><script>let n=0;setInterval(()=>{document.getElementById("n").textContent=++n},100)</script>`;

async function main() {
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest((details, done) => done({ cancel: !details.url.startsWith("file:") }));
  session.defaultSession.setPermissionRequestHandler((_contents, permission, done) => done(permission === "media" || permission === "display-capture"));
  writeFileSync(join(root, "blank.html"), "<!doctype html><meta charset=\"utf-8\">");
  writeFileSync(join(root, "first.html"), page("Synthetic page one", "#234"));
  writeFileSync(join(root, "second.html"), page("Synthetic page two", "#432"));
  const device = await hidden(join(root, "blank.html"));
  const provider = await hidden(join(root, "blank.html"));
  const shared = await hidden(join(root, "first.html"));
  shared.webContents.setFrameRate(10);
  session.defaultSession.setDisplayMediaRequestHandler((_request, done) => done({ video: shared.webContents.mainFrame }));

  const offer = await run(device, deviceOffer, pathToFileURL(join(__dirname, "..", "shared", "live-voice.mjs")).href);
  const answer = await run(provider, providerAnswer, offer, Array.from(speech(99, 205)), RATE);
  await run(device, async sdp => {
    await window.device.peer.applyAnswer(sdp, { video: true });
    const started = Date.now();
    while (window.device.pc.connectionState !== "connected" || !window.device.remoteLevel) {
      if (Date.now() - started > 15000) throw new Error(`not connected: ${window.device.pc.connectionState}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }, answer);
  await sleep(5000);

  const results = [];
  const condition = async name => {
    for (const talking of [false, true]) results.push({ condition: name, ...(await measure(device, provider, talking)) });
    results.push({ condition: name, cutoffMs: await cutoff(device, provider) });
  };
  await condition("no share");
  await run(device, async () => {
    const feed = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false });
    await window.device.peer.attachVideo(feed);
  });
  await condition("sharing");
  await shared.loadFile(join(root, "second.html"));
  await condition("sharing after navigation");

  const settings = await run(device, () => window.device.mic.getSettings());
  const processing = { echoCancellation: settings.echoCancellation, noiseSuppression: settings.noiseSuppression, autoGainControl: settings.autoGainControl };
  if (report) console.log(JSON.stringify({ electron: process.versions.electron, processing, results }, null, 1));

  const failures = [];
  const check = (ok, what) => { if (!ok) failures.push(what); };
  check(processing.echoCancellation === true, "the microphone ran without echo cancellation");
  for (const name of ["no share", "sharing", "sharing after navigation"]) {
    const [silent, talking, stop] = results.filter(r => r.condition === name);
    check(silent.micHeard > 0.01, `${name}: the provider heard no microphone speech`);
    check(talking.remoteReceived > 0.01, `${name}: this PC received no provider speech`);
    // 0.7 is about -3 dB.
    check(talking.micHeard > silent.micHeard * 0.7, `${name}: the microphone was suppressed while Jarvis talked`);
    check(talking.packets > silent.packets * 0.9, `${name}: the microphone stopped sending while Jarvis talked`);
    check(talking.playoutDelayMs < 250, `${name}: playback was held back`);
    check(stop.cutoffMs < 500, `${name}: audio kept playing after the provider stopped`);
    const s = talking.state;
    check(s.sameTrack && s.enabled && s.live && s.playing, `${name}: the microphone track changed or playback stopped`);
    check(name === "no share" ? talking.videoFrames === 0 : talking.videoFrames > 0, `${name}: unexpected shared video`);
  }
  if (failures.length) throw new Error(failures.join("; "));
  console.log("Live barge-in check passed: microphone and playback behave the same with and without a shared page.");
}

main().then(() => app.quit(), error => { console.error(error); app.exit(1); });
