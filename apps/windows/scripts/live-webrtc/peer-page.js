"use strict";
// Renderer half of the Live WebRTC prototype (see scripts/check-live-webrtc.mjs). Hidden, offscreen, never part of the product.
// What is REAL here: two Chromium RTCPeerConnections (the Windows CLIENT and one PROVIDER stand-in per Foundry session) that produce and
// consume genuine SDP offers and answers, transceivers, senders and replaceTrack, plus synthetic media (an oscillator and a canvas) that
// is counted, timed and measured with real browser APIs (insertable streams, a WebAudio analyser, a video element). What the CLIENT decides
// without a browser API (platform RTCConfiguration, the offer plan, the call identity, frame acceptance) is live-device-adapter.js.
// What is SIMULATED: the transport. Chromium on Windows gathers no 127.0.0.1 candidate (it skips the loopback adapter), so the only real
// route would be the machine's own LAN address. The brief asks for loopback only, so ICE is switched off (LOOPBACK_RTC: relay-only policy with no
// servers: no candidate, no UDP socket, no STUN) and a PIPE inside this page hands each sender's current track to the other peer's sink.
// No microphone, camera or screen, no recording, no audible output, nothing leaves this page.
const live = { pcs: new Set(), tracks: new Set(), contexts: new Set(), timers: new Set(), elements: new Set(), readers: new Set() };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const now = () => performance.now();
const KINDS = ["audio", "video"];

const sdpFacts = sdp => ({
  candidateLines: sdp.split("\r\n").filter(line => line.startsWith("a=candidate:")).length,
  sections: [...sdp.matchAll(/^m=([a-z]+) (\d+) /gmu)].map(match => ({ kind: match[1], active: match[2] !== "0" })),
  length: sdp.length,
});

// Gathering has nothing to do with no servers and a relay-only policy, so this returns at once; the bound only covers a stuck browser.
async function settled(pc, ms = 3000) {
  if (pc.iceGatheringState === "complete") return;
  await new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState === "complete") { clearTimeout(timer); resolve(); }
    });
  });
}

function tone(hz, level) {
  const context = new AudioContext({ latencyHint: "interactive" });
  live.contexts.add(context);
  const oscillator = context.createOscillator();
  oscillator.frequency.value = hz;
  const gain = context.createGain();
  gain.gain.value = level;
  const destination = context.createMediaStreamDestination();
  oscillator.connect(gain).connect(destination);
  oscillator.start();
  const track = destination.stream.getAudioTracks()[0];
  live.tracks.add(track);
  return {
    kind: "audio",
    track,
    gain,
    async stop() { track.stop(); oscillator.stop(); await context.close(); live.contexts.delete(context); },
  };
}

function pattern(width, height, fps, hue, label) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext("2d");
  let n = 0;
  const draw = () => {
    n += 1;
    g.fillStyle = `hsl(${(hue + n * 3) % 360} 60% 40%)`;
    g.fillRect(0, 0, width, height);
    g.fillStyle = "#fff";
    g.fillRect((n * 5) % width, Math.floor(height / 3), 24, 24);
    g.font = "14px monospace";
    g.fillText(`${label} ${n}`, 8, 18);
  };
  draw();
  const timer = setInterval(draw, Math.round(1000 / fps));
  live.timers.add(timer);
  const track = canvas.captureStream(fps).getVideoTracks()[0];
  live.tracks.add(track);
  return {
    kind: "video",
    label,
    track,
    width,
    height,
    stop() { clearInterval(timer); live.timers.delete(timer); track.stop(); },
  };
}

// Counts every frame a track delivers and discards it: nothing is stored, rendered to a file or kept.
function read(track, onFrame) {
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  const handle = { stopped: false, stop() { if (handle.stopped) return; handle.stopped = true; live.readers.delete(handle); reader.cancel().catch(() => {}); } };
  live.readers.add(handle);
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        onFrame(value);
        value.close();
        if (handle.stopped) break;
      }
    } catch { /* The track ended or the reader was cancelled. */ }
  })();
  return handle;
}

class Meter {
  constructor() { this.count = 0; this.samples = 0; this.maxGapMs = 0; this.first = undefined; this.last = undefined; this.size = undefined; this.armedAt = undefined; }
  arm() { this.armedAt ??= now(); }
  add(frame) {
    const at = now();
    if (this.first === undefined) this.first = at; else this.maxGapMs = Math.max(this.maxGapMs, at - this.last);
    this.last = at;
    this.count += 1;
    if (frame.numberOfFrames !== undefined) this.samples += frame.numberOfFrames;
    else this.size = `${frame.displayWidth}x${frame.displayHeight}`;
  }
  // firstFrameMs: from the moment the source was attached (a sender's track, or the pipe opening) to the first frame counted.
  snapshot() {
    return {
      count: this.count, samples: this.samples, maxGapMs: Math.round(this.maxGapMs), size: this.size,
      firstFrameMs: this.first === undefined || this.armedAt === undefined ? null : Math.round(this.first - this.armedAt),
    };
  }
}

const rms = analyser => {
  const data = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(data);
  let sum = 0;
  for (const x of data) sum += x * x;
  return Math.sqrt(sum / data.length);
};

const peakHz = (analyser, rate) => {
  const spectrum = new Float32Array(analyser.frequencyBinCount);
  analyser.getFloatFrequencyData(spectrum);
  let best = 0;
  for (let i = 1; i < spectrum.length; i += 1) if (spectrum[i] > spectrum[best]) best = i;
  return Math.round(best * rate / analyser.fftSize);
};

// The device's playback path: what arrives is measured before the gate; what is heard is measured after it. The graph has no output.
function buildPlayback() {
  const context = new AudioContext();
  live.contexts.add(context);
  const analyser = () => { const node = context.createAnalyser(); node.fftSize = 1024; node.smoothingTimeConstant = 0; return node; };
  const arriving = analyser();
  const heard = analyser();
  const gate = context.createGain();
  gate.connect(heard);
  return { context, arriving, heard, gate, source: undefined };
}

// Only this harness needs these: a loopback with no network, no server list and relay-only so that nothing gathers a real address. They are a
// stand-in for offline tests and never part of the adapter, whose platform default (live-device-adapter.js) names none of them.
const LOOPBACK_RTC = { iceServers: [], iceTransportPolicy: "relay", bundlePolicy: "max-bundle" };

class Endpoint {
  constructor(name, toneHz) {
    this.name = name;
    this.toneHz = toneHz;
    this.pc = new RTCPeerConnection(LiveDevice.rtcConfig(LOOPBACK_RTC));
    live.pcs.add(this.pc);
    this.closed = false;
    this.candidates = [];
    this.owned = new Set();
    this.tx = {};
    this.out = { audio: new Meter(), video: new Meter() };
    this.in = { audio: new Meter(), video: new Meter() };
    this.sourceReaders = {};
    this.feeds = {};
    this.switches = [];
    this.playback = undefined;
    this.screen = undefined;
    this.link = undefined;
    this.channel = { label: undefined, sent: 0 };
    this.t0 = now();
    this.pc.addEventListener("icecandidate", event => { if (event.candidate) this.candidates.push(event.candidate.candidate); });
    this.pc.addEventListener("datachannel", event => { this.dc = event.channel; this.channel.label = event.channel.label; });
  }

  own(media) { this.owned.add(media); return media; }

  async setTrack(kind, media) {
    // A line the other side declined is stopped for good: there is nothing to attach a track to.
    if (this.tx[kind].currentDirection !== "stopped") await this.tx[kind].sender.replaceTrack(media ? media.track : null);
    this.sourceReaders[kind]?.stop();
    if (media) this.out[kind].arm();
    this.sourceReaders[kind] = media ? read(media.track, frame => this.out[kind].add(frame)) : undefined;
    this.link?.sync();
  }

  async offer(video) {
    const plan = LiveDevice.offerPlan(video);
    this.tx.audio = this.pc.addTransceiver("audio", { direction: plan.audio });
    await this.setTrack("audio", this.own(tone(this.toneHz, 0.35)));
    if (plan.video) {
      this.tx.video = this.pc.addTransceiver("video", { direction: plan.video });
      this.camera = this.own(pattern(192, 108, 15, 200, "camera"));
      await this.setTrack("video", this.camera);
    }
    const [label] = plan.channels;
    this.dc = this.pc.createDataChannel(label);
    this.channel.label = label;
    await this.pc.setLocalDescription(await this.pc.createOffer());
    await settled(this.pc);
    return this.pc.localDescription.sdp;
  }

  async answer(sdp, acceptVideo) {
    await this.pc.setRemoteDescription({ type: "offer", sdp });
    for (const transceiver of this.pc.getTransceivers()) {
      const kind = transceiver.receiver.track.kind;
      if (kind === "video" && !acceptVideo) { transceiver.stop(); continue; }
      this.tx[kind] = transceiver;
      // Foundry sends no video: it takes the device's share and offers none back.
      transceiver.direction = kind === "audio" ? "sendrecv" : "recvonly";
      if (kind === "audio") await this.setTrack(kind, this.own(tone(this.toneHz, 0.35)));
    }
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    await settled(this.pc);
    return this.pc.localDescription.sdp;
  }

  // The media this endpoint receives: the other peer's current sender track, or nothing once the pipe is cut or the sender has none.
  deliver(kind, track) {
    const current = this.feeds[kind];
    if ((current?.track ?? null) === (track ?? null)) return;
    current?.reader.stop();
    if (track) this.in[kind].arm();
    this.feeds[kind] = track ? { track, reader: read(track, frame => this.in[kind].add(frame)) } : undefined;
    this.switches.push({ kind, at: Math.round(now() - this.t0), source: track ? track.id.slice(0, 8) : null });
    if (kind === "audio") this.hear(track); else this.show(track);
  }

  hear(track) {
    if (!this.playback) this.playback = buildPlayback();
    const sink = this.playback;
    sink.source?.disconnect();
    sink.source = undefined;
    if (!track) return;
    sink.source = sink.context.createMediaStreamSource(new MediaStream([track]));
    sink.source.connect(sink.arriving);
    sink.source.connect(sink.gate);
  }

  show(track) {
    if (!this.screen) {
      this.screen = document.createElement("video");
      this.screen.muted = true;
      document.body.append(this.screen);
      live.elements.add(this.screen);
    }
    this.screen.srcObject = track ? new MediaStream([track]) : null;
    if (track) void this.screen.play().catch(() => {});
  }

  setSpeech(on) {
    for (const media of this.owned) if (media.gain) media.gain.gain.value = on ? 0.35 : 0;
  }

  // Device-local playback suppression: the audio keeps arriving, only what is heard goes to zero.
  suppress(on) { if (this.playback) this.playback.gate.gain.value = on ? 0 : 1; }

  // A measurement starts once the levels it is about are up (bounded wait, reported as `warmedMs`), so it measures a change and not a stream
  // that has not started yet. A silence is only a silence after the level was once up, and only once it has stayed under the floor for a few
  // samples in a row, so a measurement that never heard anything cannot pass as "quiet", and one dropped render quantum is not read as the
  // stream stopping. `quietMs` is when that run of silence began (the measured decay) and `afterQuiet` is the loudest it was after that.
  async levels(ms, act, warm = []) {
    const floor = 0.01;
    const run = 5;
    const warming = now();
    while (warm.length > 0 && now() - warming < 6000 && (!this.playback || warm.some(name => rms(this.playback[name]) < floor))) await sleep(10);
    const sink = this.playback;
    const track = () => ({ max: 0, loud: false, quietMs: null, afterQuiet: 0, quietSamples: 0, run: 0, runStart: 0 });
    const out = { arriving: track(), heard: track(), hz: 0, samples: 0, warmedMs: Math.round(now() - warming) };
    const start = now();
    act?.();
    for (; now() - start < ms; await sleep(4)) {
      if (!sink) break;
      const at = now() - start;
      for (const [name, node] of [["arriving", sink.arriving], ["heard", sink.heard]]) {
        const level = rms(node);
        const t = out[name];
        if (level > t.max) { t.max = level; if (name === "arriving") out.hz = peakHz(node, sink.context.sampleRate); }
        if (level >= floor) { t.loud = true; t.run = 0; } else { if (t.run === 0) t.runStart = at; t.run += 1; t.quietSamples += 1; }
        if (t.quietMs === null) { if (t.loud && t.run >= run) t.quietMs = Math.round(t.runStart); } else if (level > t.afterQuiet) t.afterQuiet = level;
      }
      out.samples += 1;
    }
    for (const t of [out.arriving, out.heard]) { delete t.run; delete t.runStart; }
    return out;
  }

  stats() {
    const side = kind => ({ out: this.out[kind].snapshot(), in: this.in[kind].snapshot() });
    const quality = this.screen?.getVideoPlaybackQuality?.();
    return {
      audio: side("audio"),
      video: { ...side("video"), rendered: quality?.totalVideoFrames ?? 0, sending: this.tx.video?.sender.track?.id.slice(0, 8) ?? null },
      signaling: this.pc.signalingState,
      ice: this.pc.iceConnectionState,
      gathering: this.pc.iceGatheringState,
      candidates: this.candidates.length,
      directions: Object.fromEntries(KINDS.map(kind => [kind, this.tx[kind]?.currentDirection ?? null])),
      transceivers: this.pc.getTransceivers().length,
      channel: { ...this.channel, state: this.dc?.readyState ?? "none" },
      switches: this.switches,
    };
  }

  // Waits (bounded) until this endpoint has counted at least that many audio and video frames from the other side.
  async until(audio, video, ms = 6000) {
    const start = now();
    while (now() - start < ms && (this.in.audio.count < audio || this.in.video.count < video)) await sleep(10);
    return this.stats();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.pc.close();
    live.pcs.delete(this.pc);
    this.link?.sync();
    for (const kind of KINDS) { this.sourceReaders[kind]?.stop(); this.feeds[kind]?.reader.stop(); }
    for (const owned of this.owned) await owned.stop();
    if (this.playback) {
      this.playback.source?.disconnect();
      await this.playback.context.close();
      live.contexts.delete(this.playback.context);
    }
    if (this.screen) { this.screen.srcObject = null; this.screen.remove(); live.elements.delete(this.screen); }
  }
}

// The simulated transport between two endpoints: hands each side's current sender track to the other side's sink, per negotiated kind.
// It follows replaceTrack and close at once, so a revoked share or a closed peer stops delivering in the same call.
class Pipe {
  constructor(a, b) {
    this.ends = [a, b];
    a.link = this;
    b.link = this;
  }

  // A flow from one end to the other is open when the sender's side of its negotiated line may send and the receiver's side may receive.
  open(tx, sends) {
    const direction = tx?.mid === null ? null : tx?.currentDirection;
    return sends ? direction === "sendrecv" || direction === "sendonly" : direction === "sendrecv" || direction === "recvonly";
  }

  sync() {
    const [a, b] = this.ends;
    for (const [from, to] of [[a, b], [b, a]]) {
      for (const kind of KINDS) {
        const open = !from.closed && !to.closed && this.open(from.tx[kind], true) && this.open(to.tx[kind], false);
        to.deliver(kind, open ? from.tx[kind].sender.track : null);
      }
    }
  }
}

// The Windows client: one call at a time, a generation per attempt. What it holds of a call (identity, stamping, which frames count) is the adapter's.
class Client {
  constructor() {
    this.generation = 0;
    this.log = { staleAnswersDropped: 0, staleFramesDropped: [], received: [], held: [], suppressions: 0, revokeAppliedAt: undefined, retainedAccepted: [] };
    this.ignoreRevocations = false;
    this.closed = [];
    // The work the server told this device about, by epoch and call. It belongs to the device, not to one call: a lookup that outlives a lost
    // session is still listed after the reconnect, which is how the device knows a later frame about it is genuine.
    this.work = new Map();
    this.call = new LiveDevice.LiveCall({ log: this.log, work: this.work });
  }

  get session() { return this.call.session; }

  async begin({ video }) {
    if (this.ep) await this.cancel();
    const generation = ++this.generation;
    this.ep = new Endpoint("client", 440);
    const sdp = await this.ep.offer(video);
    this.share = video ? { source: "camera", media: this.ep.camera } : undefined;
    return { generation, sdp, facts: sdpFacts(sdp) };
  }

  async cancel() {
    const ep = this.ep;
    this.ep = undefined;
    this.call.release();
    this.share = undefined;
    this.generation += 1;
    if (ep) { await ep.close(); this.closed.push(ep); }
  }

  // `ready` (jarvisSessionId, grantId, epoch) is the identity of the call from the moment it arrives: the device binds it BEFORE it applies the
  // answer, so a hangup can be built, and sent, before any stamped frame has come back. `requireGrant` is true wherever the connect result
  // carries the grant (fc93067a5); a pin without `ready.grantId` (595ec3317 and earlier) has the host hand it over instead.
  async answer({ generation, sdp, provider, jarvisSessionId, grantId, epoch, video, requireGrant }) {
    if (generation !== this.generation || !this.ep || this.ep.closed) {
      this.log.staleAnswersDropped += 1;
      return { applied: false, reason: "stale_generation" };
    }
    const from = now();
    this.call.bind({ jarvisSessionId, grantId, epoch }, { requireGrant: requireGrant === true });
    try {
      await this.ep.pc.setRemoteDescription({ type: "answer", sdp });
    } catch (error) {
      this.call.release();
      throw error;
    }
    // Video the server did not accept is no share: a camera started for it is released at once. What the browser negotiated counts as much as
    // what the broker reported, because the broker reads only the port of the video line and an inactive line still has one.
    const sending = ["sendrecv", "sendonly"].includes(this.ep.tx.video?.currentDirection);
    if ((video === false || !sending) && this.share) await this.stopShare(this.share.source);
    new Pipe(this.ep, providers.get(provider)).sync();
    const outbound = this.share ? [this.shareFrame(this.share.source, "started")] : [];
    return { applied: true, applyMs: Math.round(now() - from), outbound };
  }

  // What the browser itself does with an answer that arrives after its peer connection was closed.
  async applyToClosed(sdp) {
    const ep = this.closed.at(-1);
    if (!ep) return { rejected: false, reason: "no closed peer" };
    try { await ep.pc.setRemoteDescription({ type: "answer", sdp }); return { rejected: false }; } catch (error) { return { rejected: true, name: error.name }; }
  }

  // The identity of `ready` and a request id: the device's own, unless the caller names one. A caller may name an older grant on the frame, or `as`
  // another identity (a grant, epoch or session the device held before), which is how a frame built under a binding that has since been replaced is reproduced.
  stamp(frame, as) { return this.call.stamp(frame, as); }

  shareFrame(source, state) { return this.stamp({ type: "jarvis.live.share", source, state }); }

  // The final control, built from `ready` alone. It goes to the authenticated Jarvis host and ends this call's work on the device only when
  // the server's own session.ended comes back: nothing here closes the peer or marks anything as heard.
  hangup(as) { return { outbound: [this.call.hangup(as)] }; }

  async stopShare(source) {
    if (this.share?.source !== source) return;
    const media = this.share.media;
    this.share = undefined;
    await this.ep.setTrack("video", null);
    media.stop();
    this.ep.owned.delete(media);
  }

  // Switching what is shared never renegotiates: the negotiated video line stays and only its track changes.
  async startShare(source) {
    const media = this.ep.own(pattern(source === "screen" ? 320 : 192, source === "screen" ? 180 : 108, 15, source === "screen" ? 120 : 200, source));
    const old = this.share;
    await this.ep.setTrack("video", media);
    this.share = { source, media };
    if (old) { old.media.stop(); this.ep.owned.delete(old.media); }
    return { outbound: [this.shareFrame(source, "started")] };
  }

  // Frames from the server: only this call's session, grant and epoch count (the adapter decides), and a stale one never touches the media.
  async frame(frame) {
    const { accepted } = this.call.accept(frame);
    if (!accepted) return { handled: false, outbound: [] };
    const outbound = [];
    if (frame.type === "jarvis.live.share.revoke" && !this.ignoreRevocations) {
      await this.stopShare(frame.source);
      this.log.revokeAppliedAt = now();
      outbound.push(this.shareFrame(frame.source, "stopped"));
    }
    this.call.note(frame);
    if (frame.type === "jarvis.live.session.ended") await this.cancel();
    return { handled: true, outbound };
  }

  // Typed text has no route to the server in the pinned broker of 650458f5d, so that check holds it here and only the device's own playback stops.
  // The typed path of the later check (live-typed-windows.fixture.ts) never calls this: typed text travels on the Voice socket, never in the page.
  typed(text) {
    this.log.held.push(text);
    return this.stopPlayback();
  }

  // The device's own playback goes quiet; the frame it sends is a receipt request, never a provider command. A fixture may name the request id.
  stopPlayback(requestId) {
    this.ep.suppress(true);
    this.log.suppressions += 1;
    return { outbound: [this.stamp({ type: "jarvis.live.stop", target: { kind: "speech" }, ...(requestId ? { requestId } : {}) })] };
  }

  resumePlayback() { this.ep.suppress(false); }

  control(frame, as) { return this.stamp(frame, as); }
}

let client;
const providers = new Map();

const commands = {
  environment: async () => ({ agent: navigator.userAgent, hasRtc: typeof RTCPeerConnection === "function", hasProcessor: typeof MediaStreamTrackProcessor === "function" }),
  "client.begin": args => { client ??= new Client(); return client.begin(args); },
  "client.cancel": () => client?.cancel(),
  "client.answer": args => client.answer(args),
  "client.applyToClosed": args => client.applyToClosed(args.sdp),
  "client.frame": args => client.frame(args.frame),
  "client.control": args => client.control(args.frame, args.as),
  "client.hangup": args => client.hangup(args.as),
  "client.typed": args => client.typed(args.text),
  "client.resumePlayback": () => client.resumePlayback(),
  "client.startShare": args => client.startShare(args.source),
  "client.stopShare": async args => { await client.stopShare(args.source); return { outbound: [client.shareFrame(args.source, "stopped")] }; },
  "client.configure": args => { Object.assign(client, args); },
  // Runs one action and samples the playback levels right from it. The action is the device's own stop or a simulated provider change.
  "client.levels": async args => {
    let outbound = [];
    const acts = {
      stopPlayback: () => { outbound = client.stopPlayback(args.requestId).outbound; },
      typed: () => { outbound = client.typed(args.text).outbound; },
      resume: () => client.resumePlayback(),
      providerSpeech: () => providers.get(args.id).setSpeech(args.on),
    };
    // The device's own playback must already be audible for a stop to be measurable; a resume starts from a closed gate, so only the stream counts.
    const warm = !args.act ? [] : args.act === 'resume' ? ["arriving"] : ["arriving", "heard"];
    return { ...(await client.ep.levels(args.ms, args.act ? acts[args.act] : undefined, warm)), outbound };
  },
  "client.stats": async () => ({ ...(client.ep?.stats() ?? {}), share: client.share?.source ?? null, generation: client.generation, identity: client.session ?? null, log: client.log, work: Object.fromEntries(client.work) }),
  "client.until": args => client.ep.until(args.audio, args.video, args.ms),
  "provider.answer": async args => {
    const ep = new Endpoint(`provider:${args.id}`, 880);
    providers.set(args.id, ep);
    const sdp = await ep.answer(args.sdp, args.acceptVideo !== false);
    return { sdp, facts: sdpFacts(sdp) };
  },
  "provider.stats": args => providers.get(args.id).stats(),
  "provider.levels": args => providers.get(args.id).levels(args.ms),
  "provider.until": args => providers.get(args.id).until(args.audio, args.video, args.ms),
  "provider.close": async args => { await providers.get(args.id)?.close(); },
  "provider.state": args => { const ep = providers.get(args.id); return ep ? { signaling: ep.pc.signalingState, closed: ep.closed } : null; },
  // Everything the page still holds. After a reset all of it must be empty.
  resources: async () => ({
    peers: [...live.pcs].filter(pc => pc.signalingState !== "closed").length,
    tracks: [...live.tracks].filter(track => track.readyState === "live").length,
    contexts: [...live.contexts].filter(context => context.state !== "closed").length,
    timers: live.timers.size,
    elements: live.elements.size,
    readers: live.readers.size,
  }),
  reset: async () => {
    await client?.cancel();
    client = undefined;
    for (const ep of providers.values()) await ep.close();
    providers.clear();
    return commands.resources();
  },
};

window.__peer = { run: (name, args) => { const command = commands[name]; if (!command) throw new Error(`Unknown command ${name}`); return Promise.resolve(command(args ?? {})); } };
