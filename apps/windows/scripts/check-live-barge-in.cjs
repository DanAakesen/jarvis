"use strict";
// Offline, rendered: Dan and Jarvis talking at once on a Live call, with and without a shared screen. The real built app (hidden,
// offscreen), its own microphone capture, its own speaker element and the real Live peer over loopback WebRTC, around a SYNTHETIC main
// process and a stand-in for the provider in a second hidden renderer. Dan is Chromium's fake device reading generated tones (so they pass
// through Chromium's own audio processing), Jarvis is other generated tones, and what the app plays is read from that speaker element's
// capture stream. The shared screen is a frame capture of a generated page. Nothing is audible or visible, and no real device, screen,
// account, host or paid service is used.
// The stand-in stops Jarvis as soon as it hears Dan, so the cut-off measured here is what this PC and WebRTC add. It does not cover whether
// or when the real provider stops, speech the provider generates ahead of real time, the Windows output device's own buffer, room echo from
// a speaker into a microphone, a real network or a packaged app. Build first (vite build) and run:
// npx electron scripts/check-live-barge-in.cjs  (add --report for numbers).
const { app, BrowserWindow, ipcMain } = require("electron");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { run } = require("./chat-harness.cjs");

const RATE = 48000;
const DAN = [400, 1100, 1900];
const JARVIS = [700, 1500, 2600];
const HEARD = 0.02;
const report = process.argv.includes("--report");
const root = mkdtempSync(join(tmpdir(), "jarvis-barge-in-audio-"));

/** Syllable-like bursts of one tone set over a faint hiss, so noise suppression sees a changing signal. */
function tones(freqs, seconds, from, to) {
  let state = freqs[0];
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  const out = new Float32Array(RATE * seconds);
  for (let i = 0; i < out.length; i++) out[i] = (random() - 0.5) * 0.004;
  for (let at = from; at < to - 0.1;) {
    const length = Math.min(0.14 + random() * 0.18, to - at);
    const parts = freqs.map(f => ({ step: (2 * Math.PI * f * (0.99 + random() * 0.02)) / RATE, gain: 0.04 + random() * 0.08 }));
    const start = Math.floor(at * RATE), count = Math.floor(length * RATE);
    for (let i = 0; i < count; i++) {
      const envelope = Math.sin((Math.PI * i) / count);
      for (const part of parts) out[start + i] += part.gain * envelope * Math.sin(part.step * i);
    }
    at += length + 0.05 + random() * 0.07;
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

// Dan is quiet for 3.5 s, talks for 4 s, and so on: the file loops for as long as the microphone is open.
writeFileSync(join(root, "mic.wav"), wav(tones(DAN, 8, 3.5, 7.5)));
for (const [name, value] of [
  ["use-fake-device-for-media-stream"],
  ["use-file-for-fake-audio-capture", join(root, "mic.wav")],
  ["disable-features", "WebRtcHideLocalIpsWithMdns"],
  ["autoplay-policy", "no-user-gesture-required"],
  ["mute-audio"],
  ["host-resolver-rules", "MAP * ~NOTFOUND"],
  ["no-proxy-server"],
  ["disable-background-networking"],
  ["disable-renderer-backgrounding"],
  ["disable-backgrounding-occluded-windows"],
]) app.commandLine.appendSwitch(name, value);

/** Runs in a page: the level of one tone set in a stream, one `[time, level]` per 21 ms. */
function listen(stream, freqs, onFrame) {
  const context = new AudioContext({ sampleRate: 48000 });
  const node = context.createScriptProcessor(1024, 1, 1);
  const frames = [];
  node.onaudioprocess = event => {
    const x = event.inputBuffer.getChannelData(0);
    let level = 0;
    for (const f of freqs) {
      const c = 2 * Math.cos((2 * Math.PI * f) / context.sampleRate);
      let a = 0, b = 0;
      for (let i = 0; i < x.length; i++) {
        const s = x[i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (x.length - 1))) + c * a - b;
        b = a; a = s;
      }
      level += (4 * Math.sqrt(Math.max(0, a * a + b * b - c * a * b))) / x.length;
    }
    frames.push([Date.now(), level]);
    onFrame?.(level);
  };
  context.createMediaStreamSource(stream).connect(node).connect(context.destination);
  void context.resume();
  return frames;
}

/** Runs in the provider stand-in: answers the offer, hears Dan and talks in Jarvis's tones when told to. */
async function providerAnswer(offer, hear, samples, freqs, threshold) {
  const context = new AudioContext({ sampleRate: 48000 });
  const buffer = context.createBuffer(1, samples.length, 48000);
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
  const provider = window.provider = { pc: new RTCPeerConnection({}), frames: [], armed: false, stoppedAt: 0 };
  const say = on => gain.gain.setValueAtTime(on ? 1 : 0, context.currentTime);
  provider.say = say;
  provider.pc.ontrack = event => {
    if (event.track.kind !== "audio") return;
    // The remote track only reaches Web Audio while an element plays it; the window itself is muted.
    provider.sink = new Audio();
    provider.sink.srcObject = new MediaStream([event.track]);
    void provider.sink.play();
    provider.frames = hear(new MediaStream([event.track]), freqs, level => {
      if (!provider.armed || level < threshold) return;
      provider.armed = false;
      say(false);
      provider.stoppedAt = Date.now();
    });
  };
  await provider.pc.setRemoteDescription({ type: "offer", sdp: offer });
  const audio = provider.pc.getTransceivers().find(t => t.receiver.track.kind === "audio");
  audio.direction = "sendrecv";
  await audio.sender.replaceTrack(out.stream.getAudioTracks()[0]);
  await provider.pc.setLocalDescription(await provider.pc.createAnswer());
  if (provider.pc.iceGatheringState !== "complete") await new Promise(resolve => provider.pc.addEventListener("icegatheringstatechange", () => provider.pc.iceGatheringState === "complete" && resolve()));
  return provider.pc.localDescription.sdp;
}

/** Runs in the app page before the Voice press: keeps hold of what the app itself creates, changing nothing it does. */
function observe(hear, freqs) {
  const seen = window.__barge = { peers: [], players: [], mic: null, frames: [] };
  const media = navigator.mediaDevices;
  const getUserMedia = media.getUserMedia.bind(media);
  media.getUserMedia = async constraints => {
    const stream = await getUserMedia(constraints);
    // A clone, so what Dan said is still heard here if the app gates the track it sends.
    if (constraints?.audio && !constraints.video) { seen.mic = stream.getAudioTracks()[0]; seen.frames = hear(stream.clone(), freqs); }
    return stream;
  };
  // A frame capture of a page reports itself as a tab; the app shares only what reports itself as the chosen screen.
  const getDisplayMedia = media.getDisplayMedia.bind(media);
  media.getDisplayMedia = async constraints => {
    const stream = await getDisplayMedia(constraints);
    stream.getVideoTracks()[0].getSettings = () => ({ displaySurface: "monitor", deviceId: "screen:1:0" });
    return stream;
  };
  window.RTCPeerConnection = class extends window.RTCPeerConnection { constructor(config) { super(config); seen.peers.push(this); } };
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    if (this.srcObject?.getAudioTracks().length && !seen.players.includes(this)) seen.players.push(this);
    return play.call(this);
  };
  return true;
}

async function appState() {
  const { peers, players, mic } = window.__barge;
  const pc = peers.at(-1), speaker = players.at(-1);
  const stats = [...(await pc.getStats()).values()];
  const find = (type, kind) => stats.find(s => s.type === type && s.kind === kind) ?? {};
  const sender = pc.getTransceivers()[0].sender;
  const received = find("inbound-rtp", "audio"), settings = mic.getSettings();
  return {
    sameTrack: sender.track === mic, micEnabled: mic.enabled, micLive: mic.readyState === "live",
    echoCancellation: settings.echoCancellation, noiseSuppression: settings.noiseSuppression, autoGainControl: settings.autoGainControl,
    playing: !speaker.paused, muted: speaker.muted, volume: speaker.volume,
    framesSent: find("outbound-rtp", "video").framesSent ?? 0,
    jitterDelay: received.jitterBufferDelay, jitterEmitted: received.jitterBufferEmittedCount,
  };
}

const REV = "1".repeat(64);
const voiceProfile = {
  scope: "windows", revision: REV, voice: "marin", turnDetectionEagerness: "medium", startupGreetingEnabled: true, noiseReduction: "near_field", interruptResponse: true, speed: 1, englishStyle: "natural",
  options: { voices: ["marin"], turnDetectionEagerness: ["medium"], noiseReduction: ["near_field"], speed: { min: 0.25, max: 1.5, step: 0.05 }, interruptResponse: true, englishStyle: ["natural"], voiceModels: [{ id: "realtime", available: true }, { id: "live", available: true }] },
  appliesTo: "next_session", voiceModel: "live",
};

const hidden = async file => {
  const win = new BrowserWindow({ width: 640, height: 480, show: false, focusable: false, skipTaskbar: true,
    webPreferences: { sandbox: true, offscreen: true, backgroundThrottling: false } });
  win.webContents.setAudioMuted(true);
  await win.loadFile(file);
  return win;
};
const sharedPage = (title, colour) => `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="background:${colour};color:#fff;font:64px sans-serif"><h1>${title}</h1><p id="n"></p><script>let n=0;setInterval(()=>{document.getElementById("n").textContent=++n},100)</script>`;

const peerResults = new Map();
ipcMain.on("owner:live-peer-result", (_event, result) => { peerResults.get(result?.id)?.(result); peerResults.delete(result?.id); });
let requests = 0;
const askPeer = (wc, request) => new Promise(resolve => { const id = ++requests; peerResults.set(id, resolve); wc.send("owner:live-peer", { id, ...request }); });

let provider, shared, live = false;
run({ name: "live-barge-in", live: true, timeout: 400000, workspace: op => (op === "voiceSettings" ? voiceProfile : undefined), handlers: ({ wc }) => {
  wc.session.setDisplayMediaRequestHandler((_request, done) => done({ video: shared.webContents.mainFrame }));
  return {
    "owner:live-start": async () => {
      const offer = await askPeer(wc, { op: "offer", shares: ["camera", "screen"], reserveVideo: true });
      if (!offer.ok) throw new Error("No offer.");
      const sdp = await provider.webContents.executeJavaScript(`(${providerAnswer})(${JSON.stringify(offer.sdp)},${listen},${JSON.stringify(Array.from(tones(JARVIS, 10, 0, 10)))},${JSON.stringify(DAN)},${HEARD})`, true);
      const answered = await askPeer(wc, { op: "answer", sdp, video: true });
      if (!answered.ok) throw new Error("The answer was not applied.");
      live = true;
      setTimeout(() => wc.send("owner:live-event", { type: "jarvis.voice.input_text.ready", maxChars: 4000 }), 50);
      return { status: "started", mode: "live", video: true, reserved: ["camera", "screen"] };
    },
    "owner:live-state": () => ({ mode: live ? "live" : "idle" }),
    "owner:live-stop": () => { live = false; return {}; },
    "owner:live-control": request => (request?.kind === "share" ? { status: "applied" } : { status: "nothing_running" }),
    "owner:live-settle": () => ({ verdicts: [], answers: [] }),
    "owner:live-text": () => ({ status: "unconfirmed" }),
    "owner:live-forget": () => ({}),
    "owner:display-list": () => [{ kind: "screen", id: "screen:1:0", name: "Entire screen" }],
  };
} }, async h => {
  const { wc, sleep, failures, passed } = h;
  const inPage = (code, gesture = true) => wc.executeJavaScript(code, gesture);
  writeFileSync(join(root, "blank.html"), "<!doctype html><meta charset=\"utf-8\">");
  writeFileSync(join(root, "first.html"), sharedPage("Synthetic page one", "#234"));
  writeFileSync(join(root, "second.html"), sharedPage("Synthetic page two", "#432"));
  provider = await hidden(join(root, "blank.html"));
  shared = await hidden(join(root, "first.html"));
  shared.webContents.setFrameRate(10);
  await h.openChat("interactive");
  await inPage(`(${observe})(${listen},${JSON.stringify(DAN)})`);
  await h.until(() => inPage("!!document.querySelector('.jv-dock [data-slot=voice]')"), "the Voice button");
  await inPage("document.querySelector('.jv-dock [data-slot=voice]').click()");
  await h.until(() => live && inPage("window.__barge.players.length>0&&window.__barge.peers.at(-1)?.connectionState==='connected'"), "the Live call playing");
  // What the app's own speaker element plays, without changing where it plays it.
  await inPage(`(async()=>{
    const out=window.__barge.players.at(-1).captureStream();
    if(!out.getAudioTracks().length)await new Promise(resolve=>{out.onaddtrack=resolve;});
    window.__barge.playback=(${listen})(out,${JSON.stringify(JARVIS)});
    return true;
  })()`);
  await sleep(4000);

  const say = on => provider.webContents.executeJavaScript(`window.provider.say(${on})`);
  const since = (contents, frames, from) => contents.executeJavaScript(`${frames}.filter(f=>f[0]>=${from})`);
  const mic = from => since(wc, "window.__barge.frames", from);
  const heard = from => since(provider.webContents, "window.provider.frames", from);
  const playback = from => since(wc, "window.__barge.playback", from);
  const loud = frames => frames.filter(f => f[1] >= HEARD);
  const share = frames => (frames.length ? loud(frames).length / frames.length : 0);
  const window_ = (frames, from, to) => frames.filter(f => f[0] >= from && f[0] < to);
  const mean = frames => frames.reduce((sum, f) => sum + f[1], 0) / (frames.length || 1);

  /** Waits for Dan's next turn after at least a second of quiet, and returns when it began on the app's own microphone. */
  async function nextTurn() {
    const from = Date.now();
    for (let i = 0; i < 400; i++) {
      await sleep(50);
      const frames = await mic(from);
      const onset = frames.find(f => f[1] >= HEARD && f[0] - from > 1000 && !window_(frames, f[0] - 1000, f[0]).some(x => x[1] >= HEARD));
      if (onset) { await sleep(Math.max(0, onset[0] + 5000 - Date.now())); return onset[0]; }
    }
    throw new Error("The microphone never began a turn.");
  }

  async function doubleTalk(jarvisTalking) {
    await say(jarvisTalking);
    const onset = await nextTurn();
    const sent = window_(await mic(onset - 100), onset, onset + 4500);
    const got = window_(await heard(onset - 100), onset, onset + 4800);
    const first = loud(got)[0];
    return {
      jarvisTalking,
      heardOfSent: loud(got).length / loud(sent).length,
      heardLevel: mean(loud(got)),
      onsetDelayMs: first ? first[0] - onset : null,
      jarvisPlaying: share(window_(await playback(onset), onset, onset + 4000)),
    };
  }

  async function interrupt() {
    await say(false);
    await nextTurn();
    const from = Date.now();
    await say(true);
    await sleep(1200);
    const startedAt = loud(await playback(from))[0]?.[0];
    await provider.webContents.executeJavaScript("window.provider.armed=true,window.provider.stoppedAt=0");
    const onset = await nextTurn();
    const stoppedAt = await provider.webContents.executeJavaScript("window.provider.stoppedAt");
    const last = loud(window_(await playback(from), from, onset + 4500)).at(-1)?.[0];
    return {
      playbackStartMs: startedAt ? startedAt - from : null,
      providerHeardDanMs: stoppedAt ? stoppedAt - onset : null,
      playbackTailMs: stoppedAt && last ? last - stoppedAt : null,
      danToSilenceMs: last ? last - onset : null,
    };
  }

  const results = [];
  async function condition(name, sharing) {
    const before = await inPage(`(${appState})()`);
    const silent = await doubleTalk(false), talking = await doubleTalk(true);
    const stop = await interrupt();
    const state = await inPage(`(${appState})()`);
    const videoFrames = state.framesSent - before.framesSent;
    const bufferMs = (1000 * (state.jitterDelay - before.jitterDelay)) / (state.jitterEmitted - before.jitterEmitted);
    results.push({ condition: name, silent, talking, interrupt: stop, bufferMs, videoFrames, state });

    const failed = [];
    const check = (ok, what) => { if (!ok) failed.push(name + ": " + what); };
    check(silent.heardOfSent > 0.8, "the provider missed Dan");
    check(talking.heardOfSent > silent.heardOfSent * 0.8 && talking.heardLevel > silent.heardLevel * 0.7, "Dan was suppressed while Jarvis talked");
    check(talking.onsetDelayMs !== null && talking.onsetDelayMs < silent.onsetDelayMs + 150, "the start of Dan's turn was cut or held back while Jarvis talked");
    check(silent.jarvisPlaying < 0.05 && talking.jarvisPlaying > 0.4, "the captured playback does not follow what Jarvis says");
    check(stop.providerHeardDanMs !== null && stop.playbackTailMs !== null && stop.playbackTailMs < 500, "audio stayed queued after Jarvis stopped");
    check(stop.danToSilenceMs !== null && stop.danToSilenceMs < 900, "this PC was slow to fall silent after Dan began");
    check(state.sameTrack && state.micEnabled && state.micLive && state.playing && !state.muted && state.volume === before.volume, "the microphone track or the playback settings changed");
    check(sharing ? videoFrames > 0 : videoFrames === 0, "unexpected shared video");
    failures.push(...failed);
    if (!failed.length) passed.push(name + ": Dan is heard over Jarvis and playback falls silent when Jarvis stops");
  }

  await condition("no share", false);
  await h.until(() => inPage("const b=[...document.querySelectorAll('.jv-dock .jv-dock__plus')].find(e=>e.offsetParent&&!e.disabled);b?.click();!!b"), "the composer's +");
  await h.until(() => inPage("const i=[...document.querySelectorAll('.jv-dock__menu [role=menuitem]')].find(e=>e.textContent.trim()==='Share entire screen');i?.click();!!i"), "Share entire screen");
  await h.until(() => inPage("!!document.querySelector('video[aria-label=\"Sharing preview\"]')?.srcObject"), "the shared screen");
  await condition("sharing", true);
  await shared.loadFile(join(root, "second.html"));
  await condition("sharing after navigation", true);
  if (report) console.log(JSON.stringify({ electron: process.versions.electron, results }, (_key, value) => (typeof value === "number" ? Math.round(value * 1000) / 1000 : value), 1));

  for (const win of [shared, provider]) win.destroy();
  try { rmSync(root, { recursive: true, force: true }); } catch { /* The fake microphone may still hold its file. */ }
});
