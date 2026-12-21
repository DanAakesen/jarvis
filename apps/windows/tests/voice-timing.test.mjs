import test from "node:test";
import assert from "node:assert/strict";
import { createVoiceTransport } from "../electron/voice-transport.mjs";
import {
  VOICE_TIMING_ENV,
  VOICE_TIMING_SCHEMA,
  analyzePcm16LeBase64,
  createVoiceTiming,
  hasAudiblePcm16LeBase64,
} from "../electron/voice-timing.mjs";

function pcmBase64(sampleValue, sampleCount = 480) {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    buf.writeInt16LE(sampleValue, i * 2);
  }
  return buf.toString("base64");
}

function fakeClock(start = 1000) {
  let t = start;
  return {
    now: () => t,
    advance(ms) {
      t += ms;
      return t;
    },
    set(ms) {
      t = ms;
      return t;
    },
  };
}

function fakeSocket() {
  const listeners = new Map();
  const sent = [];
  const ws = {
    readyState: 1,
    bufferedAmount: 0,
    sent,
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    send(raw) {
      sent.push(raw);
    },
    close(code = 1000) {
      if (ws.readyState === 3) return;
      ws.readyState = 3;
      for (const fn of listeners.get("close") ?? []) fn({ code });
    },
    receive(event) {
      const data = JSON.stringify(event);
      for (const fn of listeners.get("message") ?? []) fn({ data });
    },
  };
  return ws;
}

function makeOrigins({ lease = "lease-1", tabId = "tab-1", grant = "grant-secret-1", title = "Private Tab Title" } = {}) {
  let current = {
    lease,
    tabId,
    share: grant ? { sharedWindowTitle: title, windowsTab: { grant } } : null,
  };
  return {
    set(next) {
      current = next;
    },
    captureOrigin: () => current,
    resolveOrigin: async (capture) => ({
      sessionId: "ws-session-secret-1",
      surface: "browser",
      tabId: capture.tabId,
    }),
    liveGrant: (capture) => capture.share?.windowsTab?.grant,
  };
}

test("opt-in default-off, env activation, and zero wire or emit drift", async () => {
  assert.equal(createVoiceTiming({ env: {} }).enabled, false);
  assert.equal(createVoiceTiming({ env: { [VOICE_TIMING_ENV]: "0" } }).enabled, false);
  assert.equal(createVoiceTiming({ env: { [VOICE_TIMING_ENV]: "1" } }).enabled, true);
  assert.equal(createVoiceTiming(false).enabled, false);

  async function runTranscript(diagnostics) {
    const sockets = [];
    const emitted = [];
    const transport = createVoiceTransport({
      origin: "https://jarvis.example",
      owner: async () => ({ token: "tok-1" }),
      emit: (e) => emitted.push(e),
      connect: () => {
        const ws = fakeSocket();
        sockets.push(ws);
        return ws;
      },
      diagnostics,
    });
    await transport.start();
    const ws = sockets[0];
    ws.receive({ type: "jarvis.session.ready", sessionId: "sess-1" });
    transport.send({ type: "jarvis.microphone.active" });
    transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(3000) });
    transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(0) });
    ws.receive({ type: "jarvis.voice.input_transcript.delta", itemId: "item-1", delta: "hi" });
    ws.receive({ type: "jarvis.voice.response.started", responseId: "resp-1" });
    ws.receive({ type: "jarvis.voice.audio.delta", responseId: "resp-1", delta: pcmBase64(1200) });
    ws.receive({ type: "jarvis.voice.response.completed", responseId: "resp-1" });
    transport.send({ type: "jarvis.voice.playback.completed", responseId: "resp-1", audible: true });
    transport.stop();
    ws.receive({ type: "jarvis.session.ended" });
    return { sent: ws.sent, emitted };
  }

  const records = [];
  const off = await runTranscript(false);
  const on = await runTranscript({ enabled: true, now: fakeClock().now, onRecord: (r) => records.push(r) });

  assert.deepEqual(on.sent, off.sent);
  assert.deepEqual(on.emitted, off.emitted);
  assert.equal(records.length, 3); // session ready, turn, session ended
});

test("direct turn measures monotonic session, local PCM EOS hangover, audible audio floor, and ignores late completion", async () => {
  const clock = fakeClock(1000);
  const records = [];
  const sockets = [];
  const transport = createVoiceTransport({
    origin: "https://jarvis.example",
    owner: async () => {
      clock.advance(40);
      return { token: "tok-direct" };
    },
    emit: () => {},
    connect: () => {
      const ws = fakeSocket();
      sockets.push(ws);
      return ws;
    },
    diagnostics: { enabled: true, now: clock.now, onRecord: (r) => records.push(r) },
  });

  await transport.start();
  const ws = sockets[0];
  clock.advance(110); // t=1150
  ws.receive({ type: "jarvis.session.ready", sessionId: "sess-direct" });
  transport.send({ type: "jarvis.microphone.active" });

  // Speech frame (rms ~0.122 >= 0.015) at t=1200, decay frame (rms ~0.011 in hysteresis band) at t=1285,
  // then quiet frames at t=1370 and t=1540 (255ms after lastNonQuietAt=1285 -> confirms EOS=1285).
  clock.set(1200);
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(4000) });
  clock.set(1285);
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(360) });
  clock.set(1310);
  ws.receive({ type: "jarvis.voice.input_transcript.delta", itemId: "item-direct", delta: "What time" });
  clock.set(1370);
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(20) });
  clock.set(1540);
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(10) });
  clock.set(1580);
  ws.receive({ type: "jarvis.voice.input_transcript.delta", itemId: "item-direct", delta: " is it?" });
  clock.set(1620);
  ws.receive({ type: "jarvis.voice.activity", state: "thinking" });
  clock.set(1700);
  ws.receive({ type: "jarvis.voice.response.started", responseId: "resp-direct" });
  clock.set(1740);
  ws.receive({ type: "jarvis.voice.output_transcript.delta", responseId: "resp-direct", delta: "It is noon." });
  clock.set(1760);
  // Leading inaudible padding chunk (|sample| <= 32)
  ws.receive({ type: "jarvis.voice.audio.delta", responseId: "resp-direct", delta: pcmBase64(16) });
  clock.set(1810);
  // First audible chunk (|sample| > 32)
  ws.receive({ type: "jarvis.voice.audio.delta", responseId: "resp-direct", delta: pcmBase64(1600) });
  clock.set(1820);
  ws.receive({ type: "jarvis.voice.activity", state: "speaking" });
  clock.set(2200);
  ws.receive({ type: "jarvis.voice.response.completed", responseId: "resp-direct" });
  clock.set(2350);
  transport.send({ type: "jarvis.voice.playback.completed", responseId: "resp-direct", audible: true });

  // Late relay input_transcript.completed arriving after playback finished (1500ms quiet window) must not emit a bogus turn.
  clock.set(2900);
  ws.receive({ type: "jarvis.voice.input_transcript.completed", itemId: "item-direct", transcript: "What time is it?" });

  clock.set(3000);
  transport.stop();
  clock.set(3065);
  ws.receive({ type: "jarvis.session.ended" });

  assert.equal(records.length, 3);
  const [readyRec, turnRec, endRec] = records;

  assert.equal(readyRec.schema, VOICE_TIMING_SCHEMA);
  assert.equal(readyRec.kind, "session");
  assert.equal(readyRec.phase, "ready");
  assert.deepEqual(readyRec.timingsMs, {
    startToConnectMs: 40,
    connectToReadyMs: 110,
    startToReadyMs: 150,
    reconnectToReadyMs: null,
    stopToEndedMs: null,
    sessionDurationMs: null,
  });

  assert.equal(turnRec.kind, "turn");
  assert.equal(turnRec.turnIndex, 1);
  assert.equal(turnRec.continuation, false);
  assert.equal(turnRec.status, "completed");
  assert.equal(turnRec.delegated, false);
  assert.equal(turnRec.audiblePlayback, true);
  assert.deepEqual(turnRec.endOfSpeech, {
    status: "estimated",
    source: "local_pcm_rms_hangover",
    playbackOverlap: false,
  });
  assert.equal(turnRec.timingsMs.firstSpeechToFirstInputTranscriptDeltaMs, 110);
  assert.equal(turnRec.timingsMs.lastVoicedAudioToLatestInputTranscriptDeltaMs, 295);
  assert.equal(turnRec.timingsMs.eosToLastInputTranscriptDeltaMs, 295);
  assert.equal(turnRec.timingsMs.eosToInputTranscriptCompletedMs, null);
  assert.equal(turnRec.timingsMs.eosToThinkingMs, 335);
  assert.equal(turnRec.timingsMs.eosToFirstResponseStartedMs, 415);
  assert.equal(turnRec.timingsMs.eosToFirstOutputTranscriptDeltaMs, 455);
  assert.equal(turnRec.timingsMs.eosToFirstOutputAudioDeltaMs, 475);
  assert.equal(turnRec.timingsMs.eosToFirstAudibleAudioDeltaMs, 525);
  assert.equal(turnRec.timingsMs.eosToFirstSpeakingMs, 535);
  assert.equal(turnRec.timingsMs.eosToFinalPlaybackCompletedMs, 1065);
  assert.equal(turnRec.timingsMs.responseStartedToFirstOutputAudioDeltaMs, 60);
  assert.equal(turnRec.timingsMs.responseStartedToFirstAudibleAudioMs, 110);
  assert.equal(turnRec.timingsMs.responseStartedToResponseCompletedMs, 500);
  assert.equal(turnRec.timingsMs.responseCompletedToPlaybackCompletedMs, 150);
  assert.equal(turnRec.timingsMs.firstAudibleAudioToPlaybackCompletedMs, 540);

  assert.equal(endRec.kind, "session");
  assert.equal(endRec.phase, "ended");
  assert.equal(endRec.turnCount, 1);
  assert.equal(endRec.timingsMs.stopToEndedMs, 65);
  assert.equal(endRec.timingsMs.sessionDurationMs, 2065);
});

test("explicit unknown EOS reasons and mute-after-speech EOS estimation", () => {
  const clock = fakeClock(100);
  const records = [];
  const timing = createVoiceTiming({ enabled: true, now: clock.now, onRecord: (r) => records.push(r) });
  timing.sessionStart();
  timing.socketConnect(0);
  timing.sessionReady({});

  // 1. no_input_turn (proactive/unsolicited response without user input)
  clock.advance(50);
  timing.serverEvent({ type: "jarvis.voice.response.started", responseId: "r-proactive" });
  clock.advance(50);
  timing.serverEvent({ type: "jarvis.voice.response.completed", responseId: "r-proactive" });
  clock.advance(20);
  timing.playbackCompletedSent("r-proactive", false);

  // 2. no_audio (transcript without any input_audio.append frames)
  clock.advance(100);
  timing.serverEvent({ type: "jarvis.voice.input_transcript.delta", itemId: "i-no-audio", delta: "hi" });
  clock.advance(50);
  timing.serverEvent({ type: "jarvis.voice.response.started", responseId: "r-no-audio" });
  clock.advance(40);
  timing.serverEvent({ type: "jarvis.voice.response.completed", responseId: "r-no-audio" });
  clock.advance(10);
  timing.playbackCompletedSent("r-no-audio", false);

  // 3. no_speech_detected (only quiet audio frames)
  clock.advance(100);
  timing.inputAudioSent(pcmBase64(20));
  clock.advance(90);
  timing.serverEvent({ type: "jarvis.voice.input_transcript.delta", itemId: "i-quiet", delta: "whisper" });
  clock.advance(50);
  timing.serverEvent({ type: "jarvis.voice.response.started", responseId: "r-quiet" });
  clock.advance(40);
  timing.serverEvent({ type: "jarvis.voice.response.completed", responseId: "r-quiet" });
  clock.advance(10);
  timing.playbackCompletedSent("r-quiet", false);

  // 4. no_quiet_transition (continuous speech with no hangover silence before reply)
  clock.advance(100);
  timing.inputAudioSent(pcmBase64(5000));
  clock.advance(80);
  timing.inputAudioSent(pcmBase64(5000));
  clock.advance(20);
  timing.serverEvent({ type: "jarvis.voice.input_transcript.delta", itemId: "i-loud", delta: "hello" });
  clock.advance(30);
  timing.serverEvent({ type: "jarvis.voice.response.started", responseId: "r-loud" });
  clock.advance(40);
  timing.serverEvent({ type: "jarvis.voice.response.completed", responseId: "r-loud" });
  clock.advance(10);
  timing.playbackCompletedSent("r-loud", false);

  // 5. local_mute_after_speech (user mutes right after talking)
  clock.advance(100);
  timing.inputAudioSent(pcmBase64(5000));
  const speechAt = clock.now();
  clock.advance(40);
  timing.microphoneStateSent(true);
  clock.advance(60);
  timing.serverEvent({ type: "jarvis.voice.input_transcript.delta", itemId: "i-mute", delta: "done" });
  clock.advance(100);
  timing.serverEvent({ type: "jarvis.voice.response.started", responseId: "r-mute" });
  clock.advance(40);
  timing.serverEvent({ type: "jarvis.voice.response.completed", responseId: "r-mute" });
  clock.advance(10);
  timing.playbackCompletedSent("r-mute", false);

  const turns = records.filter((r) => r.kind === "turn");
  assert.equal(turns.length, 5);
  assert.deepEqual(turns[0].endOfSpeech, { status: "unknown", reason: "no_input_turn" });
  assert.deepEqual(turns[1].endOfSpeech, { status: "unknown", reason: "no_audio" });
  assert.deepEqual(turns[2].endOfSpeech, { status: "unknown", reason: "no_speech_detected" });
  assert.deepEqual(turns[3].endOfSpeech, { status: "unknown", reason: "no_quiet_transition" });
  assert.deepEqual(turns[0].lastVoicedAudio, { status: "unknown", reason: "no_input_turn" });
  assert.deepEqual(turns[1].lastVoicedAudio, { status: "unknown", reason: "no_audio" });
  assert.deepEqual(turns[2].lastVoicedAudio, { status: "unknown", reason: "no_speech_detected" });
  assert.deepEqual(turns[3].lastVoicedAudio, { status: "estimated", playbackOverlap: false });
  assert.equal(turns[0].timingsMs.lastVoicedAudioToLatestInputTranscriptDeltaMs, null);
  assert.equal(turns[1].timingsMs.lastVoicedAudioToLatestInputTranscriptDeltaMs, null);
  assert.equal(turns[2].timingsMs.lastVoicedAudioToLatestInputTranscriptDeltaMs, null);
  assert.equal(turns[3].timingsMs.lastVoicedAudioToLatestInputTranscriptDeltaMs, 20);
  for (const t of turns.slice(0, 4)) {
    assert.equal(t.timingsMs.eosToFirstResponseStartedMs, null);
    assert.equal(t.timingsMs.eosToFinalPlaybackCompletedMs, null);
  }
  assert.deepEqual(turns[4].endOfSpeech, {
    status: "estimated",
    source: "local_mute_after_speech",
    playbackOverlap: false,
  });
  assert.equal(turns[4].timingsMs.eosToFirstResponseStartedMs, (speechAt + 200) - speechAt);
});

test("delegated turn with Windows visual capture, spoken ack, PI tool phase, and final response", async () => {
  const clock = fakeClock(5000);
  const records = [];
  const sockets = [];
  const origins = makeOrigins();
  let resolveFrameUpload;

  const transport = createVoiceTransport({
    origin: "https://jarvis.example",
    owner: async () => ({ token: "tok-delegated" }),
    emit: () => {},
    origins,
    request: async () => new Promise((resolve) => {
      resolveFrameUpload = () => resolve({
        json: async () => ({ description: "Caption text", capturedAt: "2026-01-01T00:00:00Z" }),
      });
    }),
    connect: () => {
      const ws = fakeSocket();
      sockets.push(ws);
      return ws;
    },
    diagnostics: { enabled: true, now: clock.now, onRecord: (r) => records.push(r) },
  });

  await transport.start(origins.captureOrigin());
  const ws = sockets[0];
  clock.advance(50);
  ws.receive({
    type: "jarvis.session.ready",
    sessionId: "sess-vision",
    windowsVision: true,
    windowsVoiceContextUpdates: true,
  });
  transport.send({ type: "jarvis.microphone.active" });
  transport.send({ type: "jarvis.voice.visual.source", source: "screen" });

  // Speech + silence hangover -> EOS at 5200
  clock.set(5200);
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(4500) });
  clock.set(5460);
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(0) });
  clock.set(5500);
  ws.receive({ type: "jarvis.voice.input_transcript.delta", itemId: "item-vis", delta: "What is on my screen?" });
  clock.set(5700);
  ws.receive({ type: "jarvis.voice.input_transcript.completed", itemId: "item-vis", transcript: "What is on my screen?" });

  // Visual request -> frame arrives -> caption uploaded and sent
  clock.set(5800);
  ws.receive({ type: "jarvis.voice.visual.request", id: "vis-1", source: "screen", question: "Describe screen" });
  clock.set(5860);
  transport.send({ type: "jarvis.voice.visual.result", id: "vis-1", frame: "/9j/fakejpeg" });
  clock.set(6120);
  resolveFrameUpload();
  await new Promise((r) => setImmediate(r));

  // Spoken ack + running tool -> ack finishes while tool is still running (turn must stay open!)
  clock.set(6200);
  ws.receive({ type: "jarvis.voice.response.started", responseId: "resp-ack", delegationId: "del-1" });
  clock.set(6240);
  ws.receive({ type: "jarvis.voice.audio.delta", responseId: "resp-ack", delta: pcmBase64(1200) });
  clock.set(6280);
  ws.receive({ type: "jarvis.voice.tool.started", toolCallId: "tool-1", running: 1 });
  clock.set(6500);
  ws.receive({ type: "jarvis.voice.response.completed", responseId: "resp-ack" });
  clock.set(6600);
  transport.send({ type: "jarvis.voice.playback.completed", responseId: "resp-ack", audible: true });

  assert.equal(records.filter((r) => r.kind === "turn").length, 0);

  // Tool finishes -> final delegated answer arrives and completes
  clock.set(7100);
  ws.receive({ type: "jarvis.voice.tool.finished", toolCallId: "tool-1", running: 0 });
  clock.set(7350);
  ws.receive({ type: "jarvis.voice.response.started", responseId: "resp-final", delegationId: "del-1" });
  clock.set(7430);
  ws.receive({ type: "jarvis.voice.audio.delta", responseId: "resp-final", delta: pcmBase64(1400) });
  clock.set(7900);
  ws.receive({ type: "jarvis.voice.response.completed", responseId: "resp-final" });
  clock.set(8050);
  transport.send({ type: "jarvis.voice.playback.completed", responseId: "resp-final", audible: true });

  const turns = records.filter((r) => r.kind === "turn");
  assert.equal(turns.length, 1);
  const turn = turns[0];
  assert.equal(turn.delegated, true);
  assert.equal(turn.visualOutcome, "sent");
  assert.equal(turn.counts.visualRequests, 1);
  assert.equal(turn.counts.toolCalls, 1);
  assert.equal(turn.counts.responses, 2);
  assert.equal(turn.timingsMs.visualRequestToFrameMs, 60);
  assert.equal(turn.timingsMs.visualFrameToCaptionSentMs, 260);
  assert.equal(turn.timingsMs.visualRequestToCaptionSentMs, 320);
  assert.equal(turn.timingsMs.toolPhaseMs, 820);
  assert.equal(turn.timingsMs.lastToolFinishedToNextResponseStartedMs, 250);
  assert.equal(turn.timingsMs.lastToolFinishedToNextAudibleAudioMs, 330);
  assert.equal(turn.timingsMs.eosToFirstResponseStartedMs, 1000);
  assert.equal(turn.timingsMs.eosToFinalResponseStartedMs, 2150);
  assert.equal(turn.timingsMs.eosToFinalPlaybackCompletedMs, 2850);
  assert.equal(turn.timingsMs.inputTranscriptCompletedToFirstResponseStartedMs, 500);
});

test("barge-in overlap cancellation, context-update RTT, and reconnect timings", async () => {
  const clock = fakeClock(2000);
  const records = [];
  const sockets = [];
  const origins = makeOrigins();

  const transport = createVoiceTransport({
    origin: "https://jarvis.example",
    owner: async () => ({ token: "tok-ctx" }),
    emit: () => {},
    origins,
    connect: () => {
      const ws = fakeSocket();
      sockets.push(ws);
      return ws;
    },
    diagnostics: { enabled: true, now: clock.now, onRecord: (r) => records.push(r) },
  });

  await transport.start(origins.captureOrigin());
  const ws = sockets[0];
  clock.advance(50);
  ws.receive({ type: "jarvis.session.ready", sessionId: "sess-ctx", windowsVoiceContextUpdates: true });
  transport.send({ type: "jarvis.microphone.active" });

  // First audio binds context and triggers revision 1; switching tabs and refreshing sends revision 2.
  clock.set(2100);
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(0) });
  await new Promise((r) => setImmediate(r));
  origins.set({ lease: "lease-1", tabId: "tab-2", share: { sharedWindowTitle: "Second Tab", windowsTab: { grant: "grant-2" } } });
  clock.set(2200);
  await transport.refresh();
  clock.set(2245);
  ws.receive({ type: "jarvis.voice.windows.context.result", revision: 2, applied: true });

  // Assistant is speaking when user speaks loudly (barge-in overlap) -> response cancelled, then barge-in turn completes.
  clock.set(2400);
  ws.receive({ type: "jarvis.voice.input_transcript.delta", itemId: "i-1", delta: "Tell me a story" });
  clock.set(2500);
  ws.receive({ type: "jarvis.voice.response.started", responseId: "r-1" });
  clock.set(2550);
  ws.receive({ type: "jarvis.voice.audio.delta", responseId: "r-1", delta: pcmBase64(1500) });
  clock.set(2600);
  // Barge-in speech while playback is active
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(6000) });
  clock.set(2700);
  ws.receive({ type: "jarvis.voice.response.cancelled", responseId: "r-1" });
  clock.set(2730);
  transport.send({ type: "jarvis.voice.playback.completed", responseId: "r-1", audible: true });
  clock.set(2860);
  // Silence hangover completes barge-in EOS (260ms after speech at 2600)
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(0) });
  clock.set(2900);
  ws.receive({ type: "jarvis.voice.input_transcript.delta", itemId: "i-2", delta: "Stop" });
  clock.set(3000);
  ws.receive({ type: "jarvis.voice.response.started", responseId: "r-2" });
  clock.set(3050);
  ws.receive({ type: "jarvis.voice.response.completed", responseId: "r-2" });
  clock.set(3070);
  transport.send({ type: "jarvis.voice.playback.completed", responseId: "r-2", audible: false });

  const ctxRecord = records.find((r) => r.kind === "context_update");
  assert.ok(ctxRecord);
  assert.equal(ctxRecord.applied, true);
  assert.equal(ctxRecord.timingsMs.roundTripMs, 45);

  const turns = records.filter((r) => r.kind === "turn");
  assert.equal(turns.length, 2);
  assert.equal(turns[0].status, "cancelled");
  assert.deepEqual(turns[1].endOfSpeech, {
    status: "estimated",
    source: "local_pcm_rms_hangover",
    playbackOverlap: true,
  });
  assert.equal(turns[1].timingsMs.eosToFirstResponseStartedMs, 400);

  // Cleanly reset without waiting on real reconnect timers.
  transport.reset();

  // Verify reconnect timing cycle deterministically via createVoiceTiming.
  const recClock = fakeClock(100);
  const recEvents = [];
  const timing = createVoiceTiming({ enabled: true, now: recClock.now, onRecord: (r) => recEvents.push(r) });
  timing.sessionStart();
  recClock.advance(20);
  timing.socketConnect(0);
  recClock.advance(80);
  timing.sessionReady({ windowsVision: false, contextUpdates: true });
  recClock.advance(100);
  timing.serverEvent({ type: "jarvis.voice.input_transcript.delta", itemId: "i-drop", delta: "still talking" });
  recClock.advance(50);
  timing.reconnecting(1);
  recClock.advance(1000);
  timing.socketConnect(1);
  recClock.advance(90);
  timing.sessionReady({ windowsVision: false, contextUpdates: true });

  assert.equal(recEvents[1].kind, "turn");
  assert.equal(recEvents[1].status, "reconnecting");
  assert.equal(recEvents[2].kind, "session");
  assert.equal(recEvents[2].phase, "reconnected");
  assert.equal(recEvents[2].reconnectCount, 1);
  assert.equal(recEvents[2].timingsMs.reconnectToReadyMs, 1090);
  assert.equal(recEvents[2].timingsMs.connectToReadyMs, 90);
});

test("privacy: emitted records never contain payloads, content, wire IDs, audio, or secrets, and sink errors are isolated", async () => {
  const canaries = [
    "CANARY_BEARER_SECRET_999",
    "CANARY_SESSION_ID_888",
    "CANARY_ITEM_ID_777",
    "CANARY_RESPONSE_ID_666",
    "CANARY_DELEGATION_ID_555",
    "CANARY_TOOL_CALL_ID_444",
    "CANARY_VISUAL_ID_333",
    "CANARY_USER_TRANSCRIPT_SECRET",
    "CANARY_ASSISTANT_REPLY_SECRET",
    "CANARY_VISION_QUESTION_SECRET",
    "CANARY_VISION_CAPTION_SECRET",
    "CANARY_TAB_TITLE_SECRET",
    "CANARY_TAB_GRANT_SECRET",
    "/9j/CANARY_JPEG_PAYLOAD",
  ];
  const audioCanary = pcmBase64(3456, 32);

  const clock = fakeClock(100);
  const records = [];
  const emitted = [];
  const sockets = [];
  const origins = makeOrigins({
    grant: "CANARY_TAB_GRANT_SECRET",
    title: "CANARY_TAB_TITLE_SECRET",
  });

  const transport = createVoiceTransport({
    origin: "https://jarvis.example",
    owner: async () => ({ token: "CANARY_BEARER_SECRET_999" }),
    emit: (e) => emitted.push(e),
    origins,
    request: async () => ({
      json: async () => ({ description: "CANARY_VISION_CAPTION_SECRET", capturedAt: "2026-01-01T00:00:00Z" }),
    }),
    connect: () => {
      const ws = fakeSocket();
      sockets.push(ws);
      return ws;
    },
    diagnostics: {
      enabled: true,
      now: clock.now,
      onRecord: (r) => {
        records.push(r);
        throw new Error("Simulated developer sink failure");
      },
    },
  });

  await transport.start(origins.captureOrigin());
  const ws = sockets[0];
  ws.receive({
    type: "jarvis.session.ready",
    sessionId: "CANARY_SESSION_ID_888",
    timingVersion: 1,
    windowsVision: true,
    windowsVoiceContextUpdates: true,
  });
  transport.send({ type: "jarvis.microphone.active" });
  transport.send({ type: "jarvis.voice.visual.source", source: "screen" });
  transport.send({ type: "jarvis.voice.input_audio.append", audio: audioCanary });
  clock.advance(300);
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(0) });
  ws.receive({ type: "jarvis.voice.input_transcript.delta", itemId: "CANARY_ITEM_ID_777", delta: "CANARY_USER_TRANSCRIPT_SECRET" });
  ws.receive({
    type: "jarvis.voice.control_timing",
    itemId: "CANARY_ITEM_ID_777",
    revision: 1,
    deltaToDecisionMs: -5,
    decisionMs: 12,
    decisionToDispatchMs: 3,
    dispatchToReceiptMs: 19,
    outcome: "dispatched",
  });
  ws.receive({ type: "jarvis.voice.input_transcript.completed", itemId: "CANARY_ITEM_ID_777", transcript: "CANARY_USER_TRANSCRIPT_SECRET" });
  ws.receive({ type: "jarvis.voice.visual.request", id: "CANARY_VISUAL_ID_333", source: "screen", question: "CANARY_VISION_QUESTION_SECRET" });
  transport.send({ type: "jarvis.voice.visual.result", id: "CANARY_VISUAL_ID_333", frame: "/9j/CANARY_JPEG_PAYLOAD" });
  await new Promise((r) => setImmediate(r));
  ws.receive({ type: "jarvis.voice.tool.started", toolCallId: "CANARY_TOOL_CALL_ID_444", running: 1 });
  ws.receive({ type: "jarvis.voice.tool.finished", toolCallId: "CANARY_TOOL_CALL_ID_444", running: 0 });
  ws.receive({ type: "jarvis.voice.response.started", responseId: "CANARY_RESPONSE_ID_666", delegationId: "CANARY_DELEGATION_ID_555" });
  ws.receive({ type: "jarvis.voice.output_transcript.delta", responseId: "CANARY_RESPONSE_ID_666", delta: "CANARY_ASSISTANT_REPLY_SECRET" });
  ws.receive({ type: "jarvis.voice.audio.delta", responseId: "CANARY_RESPONSE_ID_666", delta: audioCanary });
  ws.receive({ type: "jarvis.voice.response.completed", responseId: "CANARY_RESPONSE_ID_666" });
  transport.send({ type: "jarvis.voice.playback.completed", responseId: "CANARY_RESPONSE_ID_666", audible: true });
  transport.stop();
  ws.receive({ type: "jarvis.session.ended" });

  // Throwing sink must not break transport event delivery, and control_timing stays in main (not emitted to renderer).
  assert.ok(emitted.some((e) => e.type === "jarvis.voice.output_transcript.delta"));
  assert.ok(emitted.some((e) => e.type === "ended"));
  assert.equal(emitted.some((e) => e.type === "jarvis.voice.control_timing"), false);
  assert.equal(records.length, 4); // session ready, control_timing, turn, session ended

  const serialized = JSON.stringify(records);
  for (const canary of [...canaries, audioCanary]) {
    assert.equal(serialized.includes(canary), false, `Found leaked canary: ${canary}`);
  }
  for (const forbiddenKey of ["sessionId", "itemId", "responseId", "delegationId", "toolCallId", "transcript", "delta", "audio", "frame", "question", "description", "token", "grant"]) {
    assert.equal(serialized.includes(`"${forbiddenKey}"`), false, `Found forbidden key: ${forbiddenKey}`);
  }
});

test("signed last-voiced-to-latest-delta updates until end and optional jarvis.voice.control_timing keeps server timings separate", async () => {
  const clock = fakeClock(1000);
  const records = [];
  const emitted = [];
  const sockets = [];
  const transport = createVoiceTransport({
    origin: "https://jarvis.example",
    owner: async () => ({ token: "tok-ctrl" }),
    origins: makeOrigins(),
    emit: (e) => emitted.push(e),
    connect: () => {
      const ws = fakeSocket();
      sockets.push(ws);
      return ws;
    },
    diagnostics: { enabled: true, now: clock.now, onRecord: (r) => records.push(r) },
  });

  await transport.start(makeOrigins().captureOrigin());
  const ws = sockets[0];
  ws.receive({ type: "jarvis.session.ready", sessionId: "sess-ctrl", timingVersion: 1 });
  transport.send({ type: "jarvis.microphone.active" });
  ws.receive({ type:"jarvis.voice.control_timing", itemId:"group-1", revision:1, deltaToDecisionMs:1, decisionMs:5, outcome:"ignored" });
  assert.equal(records.some(r => r.kind === "control_timing"), false);

  // Group 1: voiced at 1100 -> delta rev 1 at 1180 (+80ms) -> control_timing rev 1 (signed negative deltaToDecisionMs, optional fields omitted).
  clock.set(1100);
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(4200) });
  clock.set(1180);
  ws.receive({ type: "jarvis.voice.input_transcript.delta", itemId: "group-1", delta: "open" });
  clock.set(1210);
  ws.receive({
    type: "jarvis.voice.control_timing",
    itemId: "group-1",
    revision: 1,
    deltaToDecisionMs: -14,
    decisionMs: 11,
    outcome: "no_match",
  });

  // User keeps speaking: voiced at 1260 -> delta rev 2 at 1290 -> trailing voiced syllable at 1350 with no further delta.
  // Signed lastVoicedAudio -> latest delta updates until actual end: 1290 - 1350 = -60ms.
  clock.set(1260);
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(4500) });
  clock.set(1290);
  ws.receive({ type: "jarvis.voice.input_transcript.delta", itemId: "group-1", delta: " calendar" });
  clock.set(1350);
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(3800) });
  clock.set(1400);
  ws.receive({ type: "jarvis.voice.input_transcript.completed", itemId: "group-1", transcript: "open calendar" });

  // Malformed control_timing events must be rejected (negative nonnegative fields, revision < 1, unsafe outcome).
  ws.receive({ type: "jarvis.voice.control_timing", itemId: "group-1", revision: 0, deltaToDecisionMs: 1, decisionMs: 5, outcome: "dispatched" });
  ws.receive({ type: "jarvis.voice.control_timing", itemId: "group-1", revision: 2, deltaToDecisionMs: 1, decisionMs: -1, outcome: "dispatched" });
  ws.receive({ type: "jarvis.voice.control_timing", itemId: "group-1", revision: 2, deltaToDecisionMs: 1, decisionMs: 5, decisionToDispatchMs: -2, outcome: "dispatched" });
  ws.receive({ type: "jarvis.voice.control_timing", itemId: "group-1", revision: 2, deltaToDecisionMs: 1, decisionMs: 5, dispatchToReceiptMs: -3, outcome: "dispatched" });
  ws.receive({ type: "jarvis.voice.control_timing", itemId: "group-1", revision: 2, deltaToDecisionMs: 1, decisionMs: 5, outcome: "bad outcome with spaces" });

  // Group 2 supersedes group 1 (flushing group 1 turn without a spoken response).
  clock.set(1500);
  ws.receive({ type: "jarvis.voice.input_transcript.delta", itemId: "group-2", delta: "next" });

  // Late control_timing for flushed group-1 rev 2 still correlates privately without leaking group-1.
  clock.set(1520);
  ws.receive({
    type: "jarvis.voice.control_timing",
    itemId: "group-1",
    revision: 2,
    deltaToDecisionMs: 22,
    decisionMs: 17,
    decisionToDispatchMs: 6,
    dispatchToReceiptMs: 31,
    outcome: "dispatched",
  });
  // Group-matched revision miss and unknown group miss.
  clock.set(1530);
  ws.receive({ type: "jarvis.voice.control_timing", itemId: "group-2", revision: 9, deltaToDecisionMs: 4, decisionMs: 8, outcome: "ignored" });
  ws.receive({ type: "jarvis.voice.control_timing", itemId: "unknown-group", revision: 1, deltaToDecisionMs: 0, decisionMs: 2, outcome: "private_canary" });

  assert.equal(ws.sent.filter((raw) => raw.includes("timingVersion")).length, 1);
  assert.equal(JSON.stringify(records).includes("private_canary"), false);
  assert.equal(emitted.some((e) => e.type === "jarvis.voice.control_timing"), false);

  const controlRecs = records.filter((r) => r.kind === "control_timing");
  assert.equal(controlRecs.length, 4);

  // 1st control_timing: rev 1 on group-1 while open
  assert.equal(controlRecs[0].correlation, "matched_revision");
  assert.equal(controlRecs[0].revision, 1);
  assert.equal(controlRecs[0].latestRevision, 1);
  assert.equal(controlRecs[0].outcome, "no_match");
  assert.equal(controlRecs[0].localTimingsMs.lastVoicedAudioToMatchedDeltaMs, 80);
  assert.equal(controlRecs[0].localTimingsMs.lastVoicedAudioToLatestInputTranscriptDeltaMs, 80);
  assert.equal(controlRecs[0].localTimingsMs.matchedDeltaToControlTimingReceivedMs, 30);
  assert.deepEqual(controlRecs[0].serverTimingsMs, {
    deltaToDecisionMs: -14,
    decisionMs: 11,
  });

  // 2nd control_timing: late rev 2 on flushed group-1 with negative signed local delta
  assert.equal(controlRecs[1].correlation, "matched_revision");
  assert.equal(controlRecs[1].revision, 2);
  assert.equal(controlRecs[1].latestRevision, 2);
  assert.equal(controlRecs[1].localTimingsMs.lastVoicedAudioToMatchedDeltaMs, -60);
  assert.equal(controlRecs[1].localTimingsMs.lastVoicedAudioToLatestInputTranscriptDeltaMs, -60);
  assert.equal(controlRecs[1].localTimingsMs.matchedDeltaToControlTimingReceivedMs, 230);
  assert.deepEqual(controlRecs[1].serverTimingsMs, {
    deltaToDecisionMs: 22,
    decisionMs: 17,
    decisionToDispatchMs: 6,
    dispatchToReceiptMs: 31,
  });

  // 3rd & 4th: group-only match and unmatched
  assert.equal(controlRecs[2].correlation, "matched_group_only");
  assert.equal(controlRecs[2].latestRevision, 1);
  assert.equal(controlRecs[2].localTimingsMs.lastVoicedAudioToMatchedDeltaMs, null);
  assert.equal(controlRecs[3].correlation, "unmatched");
  assert.equal(controlRecs[3].turnIndex, null);
  assert.deepEqual(controlRecs[3].lastVoicedAudio, { status: "unknown", reason: "no_input_turn" });

  // Flushed turn for group-1 reflects updated final signed local delta (-60ms) and separate serverControlTimings.
  const turn1 = records.find((r) => r.kind === "turn" && r.turnIndex === 1);
  assert.ok(turn1);
  assert.equal(turn1.counts.inputTranscriptDeltas, 2);
  assert.equal(turn1.counts.controlTimings, 1);
  assert.deepEqual(turn1.lastVoicedAudio, { status: "estimated", playbackOverlap: false });
  assert.equal(turn1.timingsMs.lastVoicedAudioToLatestInputTranscriptDeltaMs, -60);
  assert.equal("deltaToDecisionMs" in turn1.timingsMs, false);
  assert.deepEqual(turn1.serverControlTimings, [
    {
      revision: 1,
      correlation: "matched_revision",
      outcome: "no_match",
      serverTimingsMs: {
        deltaToDecisionMs: -14,
        decisionMs: 11,
      },
    },
  ]);

  const serialized = JSON.stringify(records);
  assert.equal(serialized.includes("group-1"), false);
  assert.equal(serialized.includes("group-2"), false);
  assert.equal(serialized.includes("unknown-group"), false);
  assert.equal(serialized.includes('"itemId"'), false);

  transport.reset();
});

test("timingVersion:1 handshake requires opt-in, Windows binding, numeric 1 before first audio, strips renderer fields, and resets on reconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  async function runInitialAppend({ diagnostics, readyEvent, withOrigins = true, secondReadyEvent = null }) {
    const sockets = [];
    const emitted = [];
    const origins = withOrigins ? makeOrigins() : undefined;
    const transport = createVoiceTransport({
      origin: "https://jarvis.example",
      owner: async () => ({ token: "tok-hs" }),
      emit: (e) => emitted.push(e),
      origins,
      connect: () => {
        const ws = fakeSocket();
        sockets.push(ws);
        return ws;
      },
      diagnostics,
    });
    await transport.start(origins?.captureOrigin());
    const ws = sockets[0];
    ws.receive(readyEvent);
    transport.send({ type: "jarvis.microphone.active" });
    transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(1000) });
    if (secondReadyEvent) ws.receive(secondReadyEvent);
    transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(0) });
    const parsedSent = ws.sent.map((raw) => JSON.parse(raw));
    transport.reset();
    return { parsedSent, emitted };
  }

  // 1. Supported: opt-in ON + Windows-bound + numeric timingVersion:1 before first append
  const recSupported = [];
  const supported = await runInitialAppend({
    diagnostics: { enabled: true, now: fakeClock().now, onRecord: (r) => recSupported.push(r) },
    readyEvent: { type: "jarvis.session.ready", sessionId: "s-1", timingVersion: 1, windowsVoiceContextUpdates: true },
  });
  const supportedAudio = supported.parsedSent.filter((m) => m.type === "jarvis.voice.input_audio.append");
  assert.equal(supportedAudio.length, 2);
  assert.equal(supportedAudio[0].timingVersion, 1);
  assert.ok(supportedAudio[0].windowsOrigin);
  assert.equal("timingVersion" in supportedAudio[1], false);
  // Renderer never receives timingVersion on jarvis.session.ready
  const readyEmitted = supported.emitted.find((e) => e.type === "jarvis.session.ready");
  assert.ok(readyEmitted);
  assert.equal("timingVersion" in readyEmitted, false);
  assert.equal(recSupported[0].capabilities.controlTiming, true);

  // 2. No flag: opt-in OFF even when server sends timingVersion:1
  const optOut = await runInitialAppend({
    diagnostics: false,
    readyEvent: { type: "jarvis.session.ready", sessionId: "s-2", timingVersion: 1 },
  });
  assert.equal("timingVersion" in optOut.parsedSent[0], false);
  assert.equal("timingVersion" in optOut.emitted.find((e) => e.type === "jarvis.session.ready"), false);

  // 3. No flag: opt-in ON, server omits timingVersion
  const noServerFlag = await runInitialAppend({
    diagnostics: { enabled: true, now: fakeClock().now, onRecord: () => {} },
    readyEvent: { type: "jarvis.session.ready", sessionId: "s-3" },
  });
  assert.equal("timingVersion" in noServerFlag.parsedSent[0], false);

  // 4. Not Windows-bound: opt-in ON + timingVersion:1 without origins -> skip
  const unbound = await runInitialAppend({
    diagnostics: { enabled: true, now: fakeClock().now, onRecord: () => {} },
    readyEvent: { type: "jarvis.session.ready", sessionId: "s-4", timingVersion: 1 },
    withOrigins: false,
  });
  assert.equal("timingVersion" in unbound.parsedSent[0], false);

  // 5. Late flag: timingVersion:1 arrives in a later ready after first audio append -> never sent
  const late = await runInitialAppend({
    diagnostics: { enabled: true, now: fakeClock().now, onRecord: () => {} },
    readyEvent: { type: "jarvis.session.ready", sessionId: "s-5" },
    secondReadyEvent: { type: "jarvis.session.ready", sessionId: "s-5", timingVersion: 1 },
  });
  assert.equal("timingVersion" in late.parsedSent[0], false);
  assert.equal("timingVersion" in late.parsedSent[1], false);

  // 6. Mismatches: non-1 or non-numeric timingVersion -> skip, no delay
  for (const badVersion of [2, 0, "1", true, null]) {
    const mismatch = await runInitialAppend({
      diagnostics: { enabled: true, now: fakeClock().now, onRecord: () => {} },
      readyEvent: { type: "jarvis.session.ready", sessionId: "s-bad", timingVersion: badVersion },
    });
    assert.equal("timingVersion" in mismatch.parsedSent[0], false, `Expected skip for timingVersion=${String(badVersion)}`);
  }

  // 7. Reset on reconnect: conn 1 has timingVersion:1 -> drop -> conn 2 omits it (must not send) -> drop -> conn 3 has 1 (sends once)
  const sockets = [];
  const emitted = [];
  const origins = makeOrigins();
  const transport = createVoiceTransport({
    origin: "https://jarvis.example",
    owner: async () => ({ token: "tok-rec" }),
    emit: (e) => emitted.push(e),
    origins,
    connect: () => {
      const ws = fakeSocket();
      sockets.push(ws);
      return ws;
    },
    diagnostics: { enabled: true, now: fakeClock().now, onRecord: () => {} },
  });

  await transport.start(origins.captureOrigin());
  sockets[0].receive({ type: "jarvis.session.ready", sessionId: "r-1", timingVersion: 1 });
  transport.send({ type: "jarvis.microphone.active" });
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(1000) });
  assert.equal(JSON.parse(sockets[0].sent[1]).timingVersion, 1);

  // Drop connection 1 -> advance fake timer 1000ms to trigger reconnect attempt 1
  sockets[0].close(1006);
  t.mock.timers.tick(1000);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(sockets.length, 2);
  sockets[1].receive({ type: "jarvis.session.ready", sessionId: "r-2" });
  transport.send({ type: "jarvis.microphone.active" });
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(1000) });
  assert.equal("timingVersion" in JSON.parse(sockets[1].sent[1]), false);

  // Drop connection 2 -> advance fake timer 1000ms (attempts reset to 0 on ready)
  sockets[1].close(1006);
  t.mock.timers.tick(1000);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(sockets.length, 3);
  sockets[2].receive({ type: "jarvis.session.ready", sessionId: "r-3", timingVersion: 1 });
  transport.send({ type: "jarvis.microphone.active" });
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(1000) });
  transport.send({ type: "jarvis.voice.input_audio.append", audio: pcmBase64(0) });
  assert.equal(JSON.parse(sockets[2].sent[1]).timingVersion, 1);
  assert.equal("timingVersion" in JSON.parse(sockets[2].sent[2]), false);
  assert.equal(emitted.some((e) => "timingVersion" in e || e.type === "jarvis.voice.control_timing"), false);

  transport.reset();
});

test("PCM16LE helpers handle silence, audible boundary, and empty input", () => {
  assert.equal(analyzePcm16LeBase64(""), null);
  assert.equal(hasAudiblePcm16LeBase64(""), false);
  assert.equal(hasAudiblePcm16LeBase64(pcmBase64(32, 16)), false);
  assert.equal(hasAudiblePcm16LeBase64(pcmBase64(33, 16)), true);
  assert.equal(hasAudiblePcm16LeBase64(pcmBase64(-33, 16)), true);
  const metrics = analyzePcm16LeBase64(pcmBase64(16384, 16));
  assert.ok(metrics && Math.abs(metrics.rms - 0.5) < 0.001 && metrics.peak === 16384 && metrics.sampleCount === 16);
});

test("timing v1 preserves only the twelve outcomes and omits unobserved intervals", () => {
  const records = [];
  const timing = createVoiceTiming({enabled:true, onRecord:r => records.push(r)});
  timing.sessionStart();
  const send = (outcome, extra = {}) => timing.controlTiming({
    type:"jarvis.voice.control_timing", itemId:"fixture", revision:1, outcome, ...extra
  });
  const expected = ["completed","missing","ambiguous","unsupported","stale","refused","failed",
    "unverified","no_match","decision_unavailable","cancelled","superseded"];
  expected.forEach(code => send(code));
  const unknown = ["dispatched","ok","applied","ignored","timeout","private_canary"];
  unknown.forEach(code => send(code));
  for (const raw of ["Completed","bad value","a.b","",null,42]) send(raw);
  send("completed",{revision:0});
  send("completed",{reason:"private_canary"});
  send("completed",{dispatchToReceiptMs:null});
  const rows = records.filter(r=>r.kind==="control_timing");
  assert.deepEqual(rows.map(r=>r.outcome), [...expected, ...unknown.map(()=>"other")]);
  assert.ok(rows.every(r=>Object.keys(r.serverTimingsMs).length===0));
  assert.equal(JSON.stringify(records).includes("private_canary"),false);
});
