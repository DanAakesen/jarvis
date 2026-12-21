// Opt-in local developer diagnostics for Windows Voice latency boundaries.
// The opt-in console sink receives timing records only. Correlation IDs stay in memory.

export const VOICE_TIMING_SCHEMA = "jarvis.windows.voice.timing.v1";
export const VOICE_TIMING_ENV = "JARVIS_WINDOWS_VOICE_TIMING";
export const DEFAULT_SPEECH_RMS_THRESHOLD = 0.015;
export const DEFAULT_QUIET_RMS_THRESHOLD = 0.008;
export const DEFAULT_QUIET_HANGOVER_MS = 250;
export const STALE_PENDING_SPEECH_MS = 10_000;
export const AUDIBLE_PCM_FLOOR = 32;

const DEFAULT_MAX_HISTORY = 50;
const MAX_INPUT_GROUPS = 16;
const MAX_REVISIONS_PER_GROUP = 256;
// Timing v1. Only completed denotes a confirmed effect.
const knownOutcomes = new Set([
  "completed", "missing", "ambiguous", "unsupported", "stale", "refused", "failed", "unverified",
  "no_match", "decision_unavailable", "cancelled", "superseded",
]);

const timingIntervals = ["deltaToDecisionMs", "decisionMs", "decisionToDispatchMs", "dispatchToReceiptMs"];
const timingFields = new Set(["type", "itemId", "revision", "outcome", ...timingIntervals]);

function parseControlTimingEvent(event) {
  if (!event || event.type !== "jarvis.voice.control_timing") return null;
  if (Object.keys(event).some(key => !timingFields.has(key))) return null;
  if (typeof event.itemId !== "string" || event.itemId.length === 0 || event.itemId.length > 256) return null;
  if (!Number.isSafeInteger(event.revision) || event.revision < 1) return null;
  if (typeof event.outcome !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(event.outcome)) return null;

  const serverTimingsMs = {};
  for (const key of timingIntervals) {
    if (!Object.hasOwn(event, key)) continue;
    const value = event[key];
    if (!Number.isFinite(value) || (key !== "deltaToDecisionMs" && value < 0)) return null;
    serverTimingsMs[key] = Math.round(value);
  }
  return {
    itemId: event.itemId,
    revision: event.revision,
    outcome: knownOutcomes.has(event.outcome) ? event.outcome : "other",
    serverTimingsMs,
  };
}

/** Computes scalar PCM16LE energy metrics from base64 audio without retaining audio data. */
export function analyzePcm16LeBase64(base64) {
  if (typeof base64 !== "string" || base64.length === 0) return null;
  const buf = Buffer.from(base64, "base64");
  const sampleCount = Math.floor(buf.byteLength / 2);
  if (sampleCount === 0) return null;
  let sumSquares = 0;
  let peak = 0;
  for (let offset = 0; offset < sampleCount * 2; offset += 2) {
    const sample = buf.readInt16LE(offset);
    const abs = sample < 0 ? -sample : sample;
    if (abs > peak) peak = abs;
    sumSquares += sample * sample;
  }
  return { rms: Math.sqrt(sumSquares / sampleCount) / 32768, peak, sampleCount };
}

/** Matches the relay's near-silence floor (`|sample| > 32`) without retaining audio data. */
export function hasAudiblePcm16LeBase64(base64) {
  if (typeof base64 !== "string" || base64.length === 0) return false;
  const buf = Buffer.from(base64, "base64");
  const byteLength = buf.byteLength - (buf.byteLength % 2);
  for (let offset = 0; offset < byteLength; offset += 2) {
    const sample = buf.readInt16LE(offset);
    if (sample > AUDIBLE_PCM_FLOOR || sample < -AUDIBLE_PCM_FLOOR) return true;
  }
  return false;
}

function resolveEnabled(options) {
  if (options === false || options === null) return false;
  if (options === true) return true;
  if (options && typeof options === "object") {
    if (typeof options.enabled === "boolean") return options.enabled;
    if (typeof options.onRecord === "function") return true;
    const env = options.env ?? process.env;
    return env?.[VOICE_TIMING_ENV] === "1";
  }
  return process.env?.[VOICE_TIMING_ENV] === "1";
}

function defaultSink(record) {
  console.debug("[jarvis.voice.timing]", JSON.stringify(record));
}

function nonNegativeDelta(start, end) {
  if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end)) {
    return null;
  }
  return Math.max(0, Math.round(end - start));
}

function signedDelta(start, end) {
  if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end)) {
    return null;
  }
  return Math.round(end - start);
}

function freshSpeechWindow() {
  return {
    audioFrameCount: 0,
    speechFrameCount: 0,
    firstSpeechAt: null,
    lastSpeechAt: null,
    lastNonQuietAt: null,
    quietSinceAt: null,
    estimatedEndOfSpeechAt: null,
    endOfSpeechSource: null,
    overlapWithPlayback: false,
  };
}

function cloneSpeechWindow(source) {
  return { ...source };
}

const NOOP = Object.freeze({
  enabled: false,
  sessionStart() {},
  socketConnect() {},
  sessionReady() {},
  reconnecting() {},
  sessionStopRequested() {},
  sessionTerminal() {},
  sessionReset() {},
  contextUpdateSent() {},
  contextUpdateResult() {},
  microphoneStateSent() {},
  inputAudioSent() {},
  visualRequest() {},
  visualFrameReceived() {},
  visualResultSent() {},
  visualCancelled() {},
  controlTiming() {},
  serverEvent() {},
  playbackCompletedSent() {},
  records() { return []; },
});

export function createVoiceTiming(options) {
  if (!resolveEnabled(options)) return NOOP;

  const cfg = options && typeof options === "object" ? options : {};
  const now = typeof cfg.now === "function" ? cfg.now : () => performance.now();
  const sink = typeof cfg.onRecord === "function" ? cfg.onRecord : defaultSink;
  const maxHistory = Number.isInteger(cfg.maxHistory) && cfg.maxHistory >= 0 ? cfg.maxHistory : DEFAULT_MAX_HISTORY;
  const speechRmsThreshold = typeof cfg.speechRmsThreshold === "number" && cfg.speechRmsThreshold > 0
    ? cfg.speechRmsThreshold : DEFAULT_SPEECH_RMS_THRESHOLD;
  const quietRmsThreshold = typeof cfg.quietRmsThreshold === "number" && cfg.quietRmsThreshold >= 0
    ? Math.min(cfg.quietRmsThreshold, speechRmsThreshold) : DEFAULT_QUIET_RMS_THRESHOLD;
  const quietHangoverMs = typeof cfg.quietHangoverMs === "number" && cfg.quietHangoverMs >= 0
    ? cfg.quietHangoverMs : DEFAULT_QUIET_HANGOVER_MS;

  const history = [];

  let sessionActive = false;
  let sessionStartedAt = null;
  let firstReadySeen = false;
  let socketConnectAt = null;
  let reconnectStartedAt = null;
  let stopRequestedAt = null;
  let reconnectCount = 0;
  let currentAttempt = 0;
  let turnCounter = 0;

  let pendingSpeech = freshSpeechWindow();
  let pendingThinkingAt = null;
  let outputPlaybackActive = false;
  let contextUpdateSentAt = null;

  let currentTurn = null;
  let lastFlushedUtterance = null;
  // Private correlation map keyed by wire itemId; never emitted.
  const inputGroupsByItemId = new Map();

  function rememberInputGroup(itemId, turn) {
    if (typeof itemId !== "string" || itemId.length === 0) return null;
    let group = inputGroupsByItemId.get(itemId);
    if (!group) {
      group = {
        turnIndex: turn.turnIndex,
        speech: turn.speech,
        closed: false,
        latestRevision: 0,
        latestDeltaAt: null,
        completedAt: null,
        deltaAtByRevision: new Map(),
      };
      inputGroupsByItemId.set(itemId, group);
      while (inputGroupsByItemId.size > MAX_INPUT_GROUPS) {
        const oldestKey = inputGroupsByItemId.keys().next().value;
        inputGroupsByItemId.delete(oldestKey);
      }
    } else {
      group.turnIndex = turn.turnIndex;
      group.speech = turn.speech;
    }
    return group;
  }

  function recordGroupDelta(group, at) {
    if (!group) return 0;
    group.latestRevision += 1;
    group.latestDeltaAt = at;
    group.deltaAtByRevision.set(group.latestRevision, at);
    if (group.deltaAtByRevision.size > MAX_REVISIONS_PER_GROUP) {
      const oldestRevision = group.deltaAtByRevision.keys().next().value;
      group.deltaAtByRevision.delete(oldestRevision);
    }
    return group.latestRevision;
  }

  function lastVoicedAudioAtOf(speech) {
    if (!speech) return null;
    return speech.lastNonQuietAt ?? speech.lastSpeechAt;
  }

  function describeLastVoicedAudio(hasInputTurn, speech) {
    if (!hasInputTurn) {
      return { status: "unknown", reason: "no_input_turn" };
    }
    if (!speech || speech.audioFrameCount === 0) {
      return { status: "unknown", reason: "no_audio" };
    }
    if (lastVoicedAudioAtOf(speech) === null) {
      return { status: "unknown", reason: "no_speech_detected" };
    }
    return {
      status: "estimated",
      playbackOverlap: speech.overlapWithPlayback,
    };
  }

  function describeSpeechEndOfSpeech(hasInputTurn, speech) {
    if (!hasInputTurn) {
      return { status: "unknown", reason: "no_input_turn" };
    }
    if (!speech || speech.audioFrameCount === 0) {
      return { status: "unknown", reason: "no_audio" };
    }
    if (speech.estimatedEndOfSpeechAt !== null && speech.endOfSpeechSource) {
      return {
        status: "estimated",
        source: speech.endOfSpeechSource,
        playbackOverlap: speech.overlapWithPlayback,
      };
    }
    if (speech.speechFrameCount === 0) {
      return { status: "unknown", reason: "no_speech_detected" };
    }
    return { status: "unknown", reason: "no_quiet_transition" };
  }

  function emitRecord(record) {
    if (maxHistory > 0) {
      history.push(record);
      if (history.length > maxHistory) history.shift();
    }
    try {
      sink(record);
    } catch {
      // Developer diagnostics must never alter or interrupt voice transport behavior.
    }
  }

  function applyAudioFrame(window, metrics, at, playbackActive) {
    window.audioFrameCount += 1;
    if (!metrics) return;
    if (metrics.rms >= speechRmsThreshold) {
      window.speechFrameCount += 1;
      if (window.firstSpeechAt === null) window.firstSpeechAt = at;
      window.lastSpeechAt = at;
      window.lastNonQuietAt = at;
      window.quietSinceAt = null;
      window.estimatedEndOfSpeechAt = null;
      window.endOfSpeechSource = null;
      if (playbackActive) window.overlapWithPlayback = true;
      return;
    }
    if (metrics.rms > quietRmsThreshold) {
      if (window.lastSpeechAt !== null) {
        window.lastNonQuietAt = at;
        window.quietSinceAt = null;
        window.estimatedEndOfSpeechAt = null;
        window.endOfSpeechSource = null;
      }
      return;
    }
    if (window.lastSpeechAt !== null && window.estimatedEndOfSpeechAt === null) {
      if (window.quietSinceAt === null) window.quietSinceAt = at;
      const anchor = window.lastNonQuietAt ?? window.lastSpeechAt;
      if (at - anchor >= quietHangoverMs) {
        window.estimatedEndOfSpeechAt = anchor;
        window.endOfSpeechSource = "local_pcm_rms_hangover";
      }
    }
  }

  function applyMuteToSpeech(window) {
    if (window.lastSpeechAt !== null && window.estimatedEndOfSpeechAt === null) {
      window.estimatedEndOfSpeechAt = window.lastNonQuietAt ?? window.lastSpeechAt;
      window.endOfSpeechSource = "local_mute_after_speech";
    }
  }

  function takePendingSpeech(at) {
    const window = pendingSpeech;
    pendingSpeech = freshSpeechWindow();
    if (window.estimatedEndOfSpeechAt !== null && at - window.estimatedEndOfSpeechAt > STALE_PENDING_SPEECH_MS) {
      return freshSpeechWindow();
    }
    if (window.lastSpeechAt !== null && window.estimatedEndOfSpeechAt === null && at - window.lastSpeechAt > STALE_PENDING_SPEECH_MS) {
      return freshSpeechWindow();
    }
    return window;
  }

  function takePendingThinking(at) {
    const value = pendingThinkingAt;
    pendingThinkingAt = null;
    if (value !== null && at - value <= STALE_PENDING_SPEECH_MS) return value;
    return null;
  }

  function createTurn({ itemId = null, hasInputTurn = true, continuation = false, base = null, at }) {
    const speech = base
      ? cloneSpeechWindow(base.speech)
      : hasInputTurn
        ? takePendingSpeech(at)
        : freshSpeechWindow();
    const thinkingAt = base ? base.firstThinkingAt : takePendingThinking(at);
    return {
      turnIndex: base ? base.turnIndex : ++turnCounter,
      continuation,
      hasInputTurn,
      // Wire IDs are strictly private transient correlation keys; never emitted.
      itemId: base ? base.itemId : itemId,
      inputClosed: base ? base.inputClosed : !hasInputTurn,
      speech,
      firstInputTranscriptDeltaAt: base ? base.firstInputTranscriptDeltaAt : null,
      lastInputTranscriptDeltaAt: base ? base.lastInputTranscriptDeltaAt : null,
      inputTranscriptCompletedAt: base ? base.inputTranscriptCompletedAt : null,
      inputTranscriptDeltaCount: base ? base.inputTranscriptDeltaCount : 0,
      firstThinkingAt: thinkingAt,

      visualId: null,
      visualRequestCount: 0,
      visualRequestAt: null,
      visualFrameAt: null,
      visualCaptionSentAt: null,
      visualOutcome: null,

      runningToolIds: new Set(),
      runningToolCount: 0,
      toolCallCount: 0,
      firstToolStartedAt: null,
      lastToolFinishedAt: null,
      postToolResponseStartedAt: null,
      postToolFirstAudibleAudioAt: null,

      delegated: false,
      responseCount: 0,
      activeResponseId: null,
      firstResponseId: null,
      firstResponseStartedAt: null,
      firstOutputTranscriptDeltaAt: null,
      firstOutputAudioDeltaAt: null,
      firstAudibleOutputAudioDeltaAt: null,
      firstSpeakingAt: null,
      finalResponseStartedAt: null,
      finalResponseCompletedAt: null,
      finalResponseOutcome: null,
      finalPlaybackCompletedAt: null,
      audiblePlayback: null,
      outputTranscriptDeltaCount: 0,
      outputAudioDeltaCount: 0,
      serverControlTimings: [],
    };
  }

  function describeEndOfSpeech(turn) {
    return describeSpeechEndOfSpeech(turn.hasInputTurn, turn.speech);
  }

  function buildTurnRecord(turn, status) {
    const eosInfo = describeEndOfSpeech(turn);
    const lastVoicedInfo = describeLastVoicedAudio(turn.hasInputTurn, turn.speech);
    const eosAt = eosInfo.status === "estimated" ? turn.speech.estimatedEndOfSpeechAt : null;
    const lastVoicedAt = lastVoicedInfo.status === "estimated" ? lastVoicedAudioAtOf(turn.speech) : null;
    const firstSpeechAt = turn.hasInputTurn ? turn.speech.firstSpeechAt : null;
    const firstIn = turn.firstInputTranscriptDeltaAt;
    const lastIn = turn.lastInputTranscriptDeltaAt;
    const finalIn = turn.inputTranscriptCompletedAt;

    return {
      schema: VOICE_TIMING_SCHEMA,
      kind: "turn",
      turnIndex: turn.turnIndex,
      continuation: turn.continuation,
      status,
      delegated: turn.delegated,
      audiblePlayback: turn.audiblePlayback,
      visualOutcome: turn.visualOutcome,
      lastVoicedAudio: lastVoicedInfo,
      endOfSpeech: eosInfo,
      counts: {
        inputAudioFrames: turn.speech.audioFrameCount,
        inputSpeechFrames: turn.speech.speechFrameCount,
        inputTranscriptDeltas: turn.inputTranscriptDeltaCount,
        controlTimings: turn.serverControlTimings.length,
        toolCalls: turn.toolCallCount,
        visualRequests: turn.visualRequestCount,
        responses: turn.responseCount,
        outputTranscriptDeltas: turn.outputTranscriptDeltaCount,
        outputAudioDeltas: turn.outputAudioDeltaCount,
      },
      timingsMs: {
        firstSpeechToFirstInputTranscriptDeltaMs: signedDelta(firstSpeechAt, firstIn),
        lastVoicedAudioToLatestInputTranscriptDeltaMs: signedDelta(lastVoicedAt, lastIn),
        eosToLastInputTranscriptDeltaMs: signedDelta(eosAt, lastIn),
        eosToInputTranscriptCompletedMs: signedDelta(eosAt, finalIn),
        eosToThinkingMs: signedDelta(eosAt, turn.firstThinkingAt),
        eosToFirstToolStartedMs: signedDelta(eosAt, turn.firstToolStartedAt),
        eosToFirstResponseStartedMs: signedDelta(eosAt, turn.firstResponseStartedAt),
        eosToFirstOutputTranscriptDeltaMs: signedDelta(eosAt, turn.firstOutputTranscriptDeltaAt),
        eosToFirstOutputAudioDeltaMs: signedDelta(eosAt, turn.firstOutputAudioDeltaAt),
        eosToFirstAudibleAudioDeltaMs: signedDelta(eosAt, turn.firstAudibleOutputAudioDeltaAt),
        eosToFirstSpeakingMs: signedDelta(eosAt, turn.firstSpeakingAt),
        eosToFinalResponseStartedMs: signedDelta(eosAt, turn.finalResponseStartedAt),
        eosToFinalPlaybackCompletedMs: signedDelta(eosAt, turn.finalPlaybackCompletedAt),

        firstToLastInputTranscriptDeltaMs: nonNegativeDelta(firstIn, lastIn),
        lastInputTranscriptDeltaToCompletedMs: nonNegativeDelta(lastIn, finalIn),
        firstInputTranscriptDeltaToThinkingMs: signedDelta(firstIn, turn.firstThinkingAt),
        lastInputTranscriptDeltaToFirstResponseStartedMs: signedDelta(lastIn, turn.firstResponseStartedAt),
        lastInputTranscriptDeltaToFirstAudibleAudioMs: signedDelta(lastIn, turn.firstAudibleOutputAudioDeltaAt),
        inputTranscriptCompletedToThinkingMs: signedDelta(finalIn, turn.firstThinkingAt),
        inputTranscriptCompletedToFirstToolStartedMs: signedDelta(finalIn, turn.firstToolStartedAt),
        inputTranscriptCompletedToFirstResponseStartedMs: signedDelta(finalIn, turn.firstResponseStartedAt),
        inputTranscriptCompletedToFirstOutputTranscriptDeltaMs: signedDelta(finalIn, turn.firstOutputTranscriptDeltaAt),
        inputTranscriptCompletedToFirstOutputAudioDeltaMs: signedDelta(finalIn, turn.firstOutputAudioDeltaAt),
        inputTranscriptCompletedToFirstAudibleAudioMs: signedDelta(finalIn, turn.firstAudibleOutputAudioDeltaAt),
        inputTranscriptCompletedToFirstSpeakingMs: signedDelta(finalIn, turn.firstSpeakingAt),

        visualRequestToFrameMs: nonNegativeDelta(turn.visualRequestAt, turn.visualFrameAt),
        visualFrameToCaptionSentMs: nonNegativeDelta(turn.visualFrameAt, turn.visualCaptionSentAt),
        visualRequestToCaptionSentMs: nonNegativeDelta(turn.visualRequestAt, turn.visualCaptionSentAt),

        toolPhaseMs: nonNegativeDelta(turn.firstToolStartedAt, turn.lastToolFinishedAt),
        lastToolFinishedToNextResponseStartedMs: nonNegativeDelta(turn.lastToolFinishedAt, turn.postToolResponseStartedAt),
        lastToolFinishedToNextAudibleAudioMs: nonNegativeDelta(turn.lastToolFinishedAt, turn.postToolFirstAudibleAudioAt),

        responseStartedToFirstOutputTranscriptDeltaMs: nonNegativeDelta(turn.firstResponseStartedAt, turn.firstOutputTranscriptDeltaAt),
        responseStartedToFirstOutputAudioDeltaMs: nonNegativeDelta(turn.firstResponseStartedAt, turn.firstOutputAudioDeltaAt),
        responseStartedToFirstAudibleAudioMs: nonNegativeDelta(turn.firstResponseStartedAt, turn.firstAudibleOutputAudioDeltaAt),
        responseStartedToResponseCompletedMs: nonNegativeDelta(turn.finalResponseStartedAt, turn.finalResponseCompletedAt),
        responseCompletedToPlaybackCompletedMs: nonNegativeDelta(turn.finalResponseCompletedAt, turn.finalPlaybackCompletedAt),
        firstAudibleAudioToPlaybackCompletedMs: nonNegativeDelta(turn.firstAudibleOutputAudioDeltaAt, turn.finalPlaybackCompletedAt),
      },
      // Server-measured control timings kept strictly separate from Windows local monotonic timings.
      serverControlTimings: turn.serverControlTimings.slice(),
    };
  }

  function flushCurrentTurn(status) {
    if (!currentTurn) return;
    const finished = currentTurn;
    currentTurn = null;
    if (finished.hasInputTurn) {
      const speechSnapshot = cloneSpeechWindow(finished.speech);
      if (finished.itemId !== null) {
        const group = inputGroupsByItemId.get(finished.itemId);
        if (group) {
          group.speech = speechSnapshot;
          group.closed = true;
        }
      }
      lastFlushedUtterance = {
        turnIndex: finished.turnIndex,
        itemId: finished.itemId,
        inputClosed: finished.inputClosed,
        speech: speechSnapshot,
        firstInputTranscriptDeltaAt: finished.firstInputTranscriptDeltaAt,
        lastInputTranscriptDeltaAt: finished.lastInputTranscriptDeltaAt,
        inputTranscriptCompletedAt: finished.inputTranscriptCompletedAt,
        inputTranscriptDeltaCount: finished.inputTranscriptDeltaCount,
        firstThinkingAt: finished.firstThinkingAt,
      };
    }
    emitRecord(buildTurnRecord(finished, status));
  }

  function ensureTurnForFollowUp(at) {
    if (currentTurn) return currentTurn;
    if (lastFlushedUtterance) {
      currentTurn = createTurn({
        hasInputTurn: true,
        continuation: true,
        base: lastFlushedUtterance,
        at,
      });
      return currentTurn;
    }
    currentTurn = createTurn({ hasInputTurn: false, continuation: false, at });
    return currentTurn;
  }

  function clearTransientState() {
    pendingSpeech = freshSpeechWindow();
    pendingThinkingAt = null;
    outputPlaybackActive = false;
    contextUpdateSentAt = null;
    currentTurn = null;
    lastFlushedUtterance = null;
    inputGroupsByItemId.clear();
  }

  function emitSessionRecord(phase, at, capabilities) {
    emitRecord({
      schema: VOICE_TIMING_SCHEMA,
      kind: "session",
      phase,
      attempt: currentAttempt,
      reconnectCount,
      turnCount: turnCounter,
      ...(capabilities ? { capabilities } : {}),
      timingsMs: {
        startToConnectMs: phase === "ready" ? nonNegativeDelta(sessionStartedAt, socketConnectAt) : null,
        connectToReadyMs: phase === "ready" || phase === "reconnected" ? nonNegativeDelta(socketConnectAt, at) : null,
        startToReadyMs: phase === "ready" ? nonNegativeDelta(sessionStartedAt, at) : null,
        reconnectToReadyMs: phase === "reconnected" ? nonNegativeDelta(reconnectStartedAt, at) : null,
        stopToEndedMs: phase === "ended" || phase === "failed" ? nonNegativeDelta(stopRequestedAt, at) : null,
        sessionDurationMs: phase === "ended" || phase === "failed" || phase === "reset"
          ? nonNegativeDelta(sessionStartedAt, at) : null,
      },
    });
  }

  return {
    enabled: true,

    sessionStart() {
      const at = now();
      clearTransientState();
      sessionActive = true;
      sessionStartedAt = at;
      firstReadySeen = false;
      socketConnectAt = null;
      reconnectStartedAt = null;
      stopRequestedAt = null;
      reconnectCount = 0;
      currentAttempt = 0;
      turnCounter = 0;
    },

    socketConnect(attempt = 0) {
      if (!sessionActive) return;
      currentAttempt = Number.isInteger(attempt) && attempt >= 0 ? attempt : 0;
      socketConnectAt = now();
    },

    sessionReady(capabilities = {}) {
      if (!sessionActive) return;
      const at = now();
      const phase = firstReadySeen ? "reconnected" : "ready";
      firstReadySeen = true;
      emitSessionRecord(phase, at, {
        windowsVision: capabilities.windowsVision === true,
        contextUpdates: capabilities.contextUpdates === true,
        controlTiming: capabilities.controlTiming === true,
      });
      if (phase === "reconnected") reconnectStartedAt = null;
    },

    reconnecting(attempt = 1) {
      if (!sessionActive) return;
      const at = now();
      flushCurrentTurn("reconnecting");
      clearTransientState();
      reconnectCount += 1;
      currentAttempt = Number.isInteger(attempt) && attempt >= 0 ? attempt : reconnectCount;
      if (reconnectStartedAt === null) reconnectStartedAt = at;
    },

    sessionStopRequested() {
      if (!sessionActive || stopRequestedAt !== null) return;
      stopRequestedAt = now();
    },

    sessionTerminal(phase) {
      if (!sessionActive) return;
      const at = now();
      const normalized = phase === "ended" ? "ended" : "failed";
      flushCurrentTurn(normalized === "ended" ? "session_ended" : "session_failed");
      sessionActive = false;
      emitSessionRecord(normalized, at);
      clearTransientState();
      sessionStartedAt = null;
      socketConnectAt = null;
      reconnectStartedAt = null;
      stopRequestedAt = null;
    },

    sessionReset() {
      if (!sessionActive) {
        clearTransientState();
        return;
      }
      const at = now();
      flushCurrentTurn("reset");
      sessionActive = false;
      emitSessionRecord("reset", at);
      clearTransientState();
      sessionStartedAt = null;
      socketConnectAt = null;
      reconnectStartedAt = null;
      stopRequestedAt = null;
    },

    contextUpdateSent() {
      if (!sessionActive) return;
      contextUpdateSentAt = now();
    },

    contextUpdateResult(applied) {
      if (!sessionActive || contextUpdateSentAt === null) return;
      const at = now();
      const roundTripMs = nonNegativeDelta(contextUpdateSentAt, at);
      contextUpdateSentAt = null;
      emitRecord({
        schema: VOICE_TIMING_SCHEMA,
        kind: "context_update",
        applied: applied === true,
        timingsMs: { roundTripMs },
      });
    },

    microphoneStateSent(muted) {
      if (!sessionActive || muted !== true) return;
      if (currentTurn && !currentTurn.inputClosed && currentTurn.speech.estimatedEndOfSpeechAt === null) {
        applyMuteToSpeech(currentTurn.speech);
      } else {
        applyMuteToSpeech(pendingSpeech);
      }
    },

    inputAudioSent(base64Audio) {
      if (!sessionActive) return;
      const at = now();
      const metrics = analyzePcm16LeBase64(base64Audio);
      if (currentTurn) {
        const finishingTurnHangover =
          currentTurn.speech.estimatedEndOfSpeechAt === null &&
          currentTurn.speech.lastSpeechAt !== null &&
          metrics !== null &&
          metrics.rms <= quietRmsThreshold;
        const stillCapturingCurrentInput =
          !currentTurn.inputClosed &&
          !outputPlaybackActive &&
          !(currentTurn.speech.estimatedEndOfSpeechAt !== null && currentTurn.firstResponseStartedAt !== null);
        if (stillCapturingCurrentInput || finishingTurnHangover) {
          applyAudioFrame(currentTurn.speech, metrics, at, outputPlaybackActive);
          return;
        }
      }
      applyAudioFrame(pendingSpeech, metrics, at, outputPlaybackActive);
    },

    visualRequest(id) {
      if (!sessionActive) return;
      const at = now();
      const turn = ensureTurnForFollowUp(at);
      turn.visualRequestCount += 1;
      turn.visualId = typeof id === "string" ? id : null;
      turn.visualRequestAt = at;
      turn.visualFrameAt = null;
      turn.visualCaptionSentAt = null;
      turn.visualOutcome = null;
    },

    visualFrameReceived(id) {
      if (!sessionActive || !currentTurn) return;
      if (currentTurn.visualId !== null && id !== currentTurn.visualId) return;
      currentTurn.visualFrameAt = now();
    },

    visualResultSent(id, outcome) {
      if (!sessionActive || !currentTurn) return;
      if (currentTurn.visualId !== null && id !== currentTurn.visualId) return;
      currentTurn.visualCaptionSentAt = now();
      currentTurn.visualOutcome = outcome === "sent" ? "sent" : "error";
      currentTurn.visualId = null;
    },

    visualCancelled() {
      if (!sessionActive || !currentTurn || currentTurn.visualId === null) return;
      currentTurn.visualOutcome = "cancelled";
      currentTurn.visualId = null;
    },

    controlTiming(event) {
      if (!sessionActive) return;
      const parsed = parseControlTimingEvent(event);
      if (!parsed) return;
      const at = now();
      const group = inputGroupsByItemId.get(parsed.itemId) ?? null;
      const matchedDeltaAt = group ? (group.deltaAtByRevision.get(parsed.revision) ?? null) : null;
      const correlation = !group
        ? "unmatched"
        : matchedDeltaAt !== null
          ? "matched_revision"
          : "matched_group_only";

      const hasInputTurn = group !== null;
      const speech = group ? group.speech : null;
      const lastVoicedInfo = describeLastVoicedAudio(hasInputTurn, speech);
      const eosInfo = describeSpeechEndOfSpeech(hasInputTurn, speech);
      const lastVoicedAt = lastVoicedInfo.status === "estimated" ? lastVoicedAudioAtOf(speech) : null;
      const eosAt = eosInfo.status === "estimated" ? speech.estimatedEndOfSpeechAt : null;

      if (currentTurn && currentTurn.itemId === parsed.itemId) {
        currentTurn.serverControlTimings.push({
          revision: parsed.revision,
          correlation,
          outcome: parsed.outcome,
          serverTimingsMs: parsed.serverTimingsMs,
        });
      }

      emitRecord({
        schema: VOICE_TIMING_SCHEMA,
        kind: "control_timing",
        turnIndex: group ? group.turnIndex : null,
        revision: parsed.revision,
        latestRevision: group ? group.latestRevision : null,
        correlation,
        outcome: parsed.outcome,
        lastVoicedAudio: lastVoicedInfo,
        endOfSpeech: eosInfo,
        localTimingsMs: {
          lastVoicedAudioToMatchedDeltaMs: signedDelta(lastVoicedAt, matchedDeltaAt),
          lastVoicedAudioToLatestInputTranscriptDeltaMs: signedDelta(lastVoicedAt, group?.latestDeltaAt ?? null),
          eosToMatchedDeltaMs: signedDelta(eosAt, matchedDeltaAt),
          matchedDeltaToControlTimingReceivedMs: nonNegativeDelta(matchedDeltaAt, at),
          latestInputTranscriptDeltaToControlTimingReceivedMs: nonNegativeDelta(group?.latestDeltaAt ?? null, at),
          lastVoicedAudioToControlTimingReceivedMs: signedDelta(lastVoicedAt, at),
        },
        serverTimingsMs: parsed.serverTimingsMs,
      });
    },

    serverEvent(event) {
      if (!sessionActive || !event || typeof event.type !== "string") return;
      const at = now();
      switch (event.type) {
        case "jarvis.voice.input_transcript.delta": {
          const itemId = typeof event.itemId === "string" && event.itemId.length > 0 ? event.itemId : null;
          if (!currentTurn && itemId !== null && lastFlushedUtterance?.itemId === itemId && !lastFlushedUtterance.inputClosed) {
            const existing = inputGroupsByItemId.get(itemId);
            if (existing) {
              recordGroupDelta(existing, at);
              lastFlushedUtterance.lastInputTranscriptDeltaAt = at;
              lastFlushedUtterance.inputTranscriptDeltaCount = existing.latestRevision;
            }
            return;
          }
          if (currentTurn && (
            !currentTurn.hasInputTurn ||
            currentTurn.inputClosed ||
            (itemId !== null && currentTurn.itemId !== null && itemId !== currentTurn.itemId)
          )) {
            flushCurrentTurn("superseded");
          }
          if (!currentTurn) {
            lastFlushedUtterance = null;
            currentTurn = createTurn({ itemId, hasInputTurn: true, continuation: false, at });
          } else if (currentTurn.itemId === null && itemId !== null) {
            currentTurn.itemId = itemId;
          }
          const group = rememberInputGroup(currentTurn.itemId, currentTurn);
          if (currentTurn.firstInputTranscriptDeltaAt === null) {
            currentTurn.firstInputTranscriptDeltaAt = at;
          }
          currentTurn.lastInputTranscriptDeltaAt = at;
          currentTurn.inputTranscriptDeltaCount += 1;
          if (group) {
            recordGroupDelta(group, at);
          }
          return;
        }

        case "jarvis.voice.input_transcript.completed": {
          const itemId = typeof event.itemId === "string" && event.itemId.length > 0 ? event.itemId : null;
          if (itemId !== null) {
            const existing = inputGroupsByItemId.get(itemId);
            if (existing) {
              existing.closed = true;
              if (existing.completedAt === null) existing.completedAt = at;
            }
          }
          if (!currentTurn) {
            // Late completion for a direct turn whose playback already flushed: do not open a synthetic turn.
            if (lastFlushedUtterance && itemId !== null && lastFlushedUtterance.itemId === itemId) {
              lastFlushedUtterance.inputClosed = true;
              if (lastFlushedUtterance.inputTranscriptCompletedAt === null) {
                lastFlushedUtterance.inputTranscriptCompletedAt = at;
              }
            }
            return;
          }
          if (itemId !== null && currentTurn.itemId !== null && itemId !== currentTurn.itemId) return;
          if (currentTurn.inputTranscriptCompletedAt === null) {
            currentTurn.inputTranscriptCompletedAt = at;
          }
          currentTurn.inputClosed = true;
          return;
        }

        case "jarvis.voice.activity": {
          if (event.state === "thinking") {
            if (currentTurn) {
              if (currentTurn.firstThinkingAt === null) currentTurn.firstThinkingAt = at;
            } else if (pendingThinkingAt === null) {
              pendingThinkingAt = at;
            }
          } else if (event.state === "speaking") {
            if (currentTurn && currentTurn.firstSpeakingAt === null) {
              currentTurn.firstSpeakingAt = at;
            }
          } else if (event.state === "listening") {
            if (!currentTurn) pendingThinkingAt = null;
          }
          return;
        }

        case "jarvis.voice.tool.started": {
          const turn = ensureTurnForFollowUp(at);
          const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : null;
          if (toolCallId !== null) turn.runningToolIds.add(toolCallId);
          turn.runningToolCount = typeof event.running === "number" && Number.isInteger(event.running) && event.running >= 0
            ? event.running
            : turn.runningToolIds.size;
          turn.toolCallCount += 1;
          if (turn.firstToolStartedAt === null) turn.firstToolStartedAt = at;
          turn.lastToolFinishedAt = null;
          turn.postToolResponseStartedAt = null;
          turn.postToolFirstAudibleAudioAt = null;
          return;
        }

        case "jarvis.voice.tool.finished": {
          if (!currentTurn) return;
          const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : null;
          if (toolCallId !== null) currentTurn.runningToolIds.delete(toolCallId);
          currentTurn.runningToolCount = typeof event.running === "number" && Number.isInteger(event.running) && event.running >= 0
            ? event.running
            : currentTurn.runningToolIds.size;
          if (currentTurn.runningToolCount === 0) {
            currentTurn.lastToolFinishedAt = at;
          }
          return;
        }

        case "jarvis.voice.response.started": {
          const turn = ensureTurnForFollowUp(at);
          const responseId = typeof event.responseId === "string" ? event.responseId : null;
          if (typeof event.delegationId === "string" && event.delegationId.length > 0) {
            turn.delegated = true;
          }
          turn.responseCount += 1;
          turn.activeResponseId = responseId;
          if (turn.firstResponseStartedAt === null) {
            turn.firstResponseStartedAt = at;
            turn.firstResponseId = responseId;
          }
          turn.finalResponseStartedAt = at;
          turn.finalResponseCompletedAt = null;
          turn.finalResponseOutcome = null;
          if (turn.lastToolFinishedAt !== null && turn.postToolResponseStartedAt === null) {
            turn.postToolResponseStartedAt = at;
          }
          return;
        }

        case "jarvis.voice.output_transcript.delta": {
          if (!currentTurn) return;
          const responseId = typeof event.responseId === "string" ? event.responseId : null;
          if (responseId !== null && currentTurn.activeResponseId !== null && responseId !== currentTurn.activeResponseId) {
            return;
          }
          currentTurn.outputTranscriptDeltaCount += 1;
          if (
            currentTurn.firstOutputTranscriptDeltaAt === null &&
            (responseId === null || currentTurn.firstResponseId === null || responseId === currentTurn.firstResponseId)
          ) {
            currentTurn.firstOutputTranscriptDeltaAt = at;
          }
          return;
        }

        case "jarvis.voice.audio.delta": {
          if (!currentTurn) return;
          const responseId = typeof event.responseId === "string" ? event.responseId : null;
          if (responseId !== null && currentTurn.activeResponseId !== null && responseId !== currentTurn.activeResponseId) {
            return;
          }
          currentTurn.outputAudioDeltaCount += 1;
          outputPlaybackActive = true;
          const isFirstResponse = responseId === null || currentTurn.firstResponseId === null || responseId === currentTurn.firstResponseId;
          if (isFirstResponse && currentTurn.firstOutputAudioDeltaAt === null) {
            currentTurn.firstOutputAudioDeltaAt = at;
          }
          const needsFirstAudible = isFirstResponse && currentTurn.firstAudibleOutputAudioDeltaAt === null;
          const needsPostToolAudible = currentTurn.postToolResponseStartedAt !== null && currentTurn.postToolFirstAudibleAudioAt === null;
          if (needsFirstAudible || needsPostToolAudible) {
            if (hasAudiblePcm16LeBase64(event.delta)) {
              if (needsFirstAudible) currentTurn.firstAudibleOutputAudioDeltaAt = at;
              if (needsPostToolAudible) currentTurn.postToolFirstAudibleAudioAt = at;
            }
          }
          return;
        }

        case "jarvis.voice.response.completed":
        case "jarvis.voice.response.cancelled": {
          if (!currentTurn) return;
          const responseId = typeof event.responseId === "string" ? event.responseId : null;
          if (responseId !== null && currentTurn.activeResponseId !== null && responseId !== currentTurn.activeResponseId) {
            return;
          }
          currentTurn.finalResponseCompletedAt = at;
          currentTurn.finalResponseOutcome = event.type === "jarvis.voice.response.cancelled" ? "cancelled" : "completed";
          if (event.type === "jarvis.voice.response.cancelled") {
            outputPlaybackActive = false;
          }
          return;
        }

        default:
          return;
      }
    },

    playbackCompletedSent(responseId, audible) {
      if (!sessionActive) return;
      outputPlaybackActive = false;
      if (!currentTurn) return;
      if (currentTurn.activeResponseId !== null && responseId !== currentTurn.activeResponseId) {
        return;
      }
      const at = now();
      currentTurn.finalPlaybackCompletedAt = at;
      currentTurn.audiblePlayback = audible === true;
      // Keep the turn open if a PI tool is still running (e.g. spoken acknowledgement finished before tool returned).
      if (currentTurn.runningToolCount > 0) return;
      flushCurrentTurn(currentTurn.finalResponseOutcome === "cancelled" ? "cancelled" : "completed");
    },

    records() {
      return history.slice();
    },
  };
}
