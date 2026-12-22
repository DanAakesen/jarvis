import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import { AppWindow, Camera, Monitor, X } from "@phosphor-icons/react";
import { Button, IconButton } from "../design/Buttons";
import { notify } from "../design/Feedback";
import { devicePreferences } from "../ui/device-preferences";
import { capturedMatches } from "../../shared/capture-source.mjs";
import { captureHeld, captureState, currentCall, holdCapture, publishFeed, watchCallEnd, watchCaptures, watchStopAll } from "./live-video";
import { SharePreview, shareIcons } from "./SharePreview";
import type { PreviewChat } from "./usePreviewChat";

type Source = "screen" | "camera";
export type Choice = { kind: "jarvis" | "screen"; id: string; name: string };
type Feed = { kind: keyof typeof shareIcons; source: Source; stream: MediaStream; label: string; forCall: boolean };
/** The Live call's continuous video as the page knows it: `state` is "off" when nothing is shared (`null`: no Live call), and `source` and `label` name the capture that is shared, stopped or revoked. */
export type LiveShare = { state: "running" | "stopped" | "revoked" | "off"; source?: Source; label?: string } | null;
export const NOT_SHARING: LiveShare = { state: "off" };
type ShareAction = { label: string; Icon: ComponentType<{ size?: number }>; source: Source; run: (by: string) => void };
const release = (stream?: MediaStream) => stream?.getTracks().forEach(track => track.stop());

type VisualShare = {
  actions: ShareAction[];
  /** More than one monitor: the composer that asked offers them. */
  picking: { owner: string; monitors: Choice[] } | null;
  chooseMonitor: (choice: Choice) => void;
  cancelPick: (by: string) => void;
  /** Drops a start still in progress and leaves a running share alone. */
  cancel: () => void;
  stop: () => void;
  sample: () => { source: Source; frame: string } | undefined;
  starting: boolean;
  feed: { kind: keyof typeof shareIcons; label: string } | null;
  error: string;
  setError: (message: string) => void;
  sent: string;
  /** A Live call has its one capture (asked for or running), so no other source is offered until it is stopped. */
  busy: boolean;
};
const none: VisualShare = { actions: [], picking: null, chooseMonitor: () => {}, cancelPick: () => {}, cancel: () => {}, stop: () => {}, sample: () => undefined, starting: false, feed: null, error: "", setError: () => {}, sent: "", busy: false };
const Share = createContext<VisualShare>(none);
export const useVisualFeed = () => useContext(Share);

/** The one owner of what Dan shares from this PC: it captures, previews, stops and hands the feed to a call. Composers only ask. */
export function VisualShareProvider({ chat, children }: { chat?: PreviewChat; children: ReactNode }) {
  const api = window.jarvisWindow;
  const voice = !!chat?.state.voice;
  const shared: LiveShare = chat?.state.liveCall ? chat.state.liveShare ?? NOT_SHARING : null;
  const video = useRef<HTMLVideoElement | null>(null);
  const live = useRef<Feed | null>(null);
  // Everything still pending (the list, the permission, the capture) is dropped when this moves.
  const attempt = useRef(0);
  // True while the pending choice was made during a call: it ends with that call, like a feed chosen during one.
  const pendingForCall = useRef(false);
  // The number of the Live call the choice or capture in hand was made in (0: none), so only that call's end stops it.
  const bound = useRef(0);
  const busy = useSyncExternalStore(watchCaptures, captureState) === 2;
  const owner = useRef({});
  const voiceNow = useRef(voice);
  voiceNow.current = voice;
  const [feed, setFeed] = useState<Feed | null>(null);
  const [picking, setPicking] = useState<VisualShare["picking"]>(null);
  const [starting, setStarting] = useState(false);
  const [paused, setPaused] = useState(false);
  const [error, setError] = useState("");

  function cancel() {
    attempt.current++;
    pendingForCall.current = false;
    setPicking(null);
    setStarting(false);
    // Releases a capture still being asked for; a running feed is left alone.
    if (!live.current) {
      bound.current = 0;
      publishFeed(owner.current, null);
    }
  }
  function drop() {
    const old = live.current;
    live.current = null;
    release(old?.stream);
    publishFeed(owner.current, null);
  }
  function stop() {
    cancel();
    drop();
    setFeed(null);
    setPaused(false);
    setError("");
  }
  // Voice is over (either kind): what was chosen during it ends with it.
  function voiceEnded() {
    if (live.current?.forCall) stop();
    else if (pendingForCall.current) cancel();
  }
  // One capture at a time on a Live call: another choice while one is being asked for or running leaves it alone and says what to do. With no call a new choice replaces the old one.
  function refused() {
    if (!captureHeld()) return false;
    setPicking(null);
    setError("Stop the sharing in hand before choosing another source.");
    return true;
  }
  // Still wanted: nothing dropped the choice, and the call it was made in is still the one that is on.
  const wanted = (request: number, call: number) => attempt.current === request && (call === 0 || currentCall() === call);
  useEffect(() => {
    const off = api?.onMediaStop(stop);
    // A choice or capture made during a Live call ends with it, so a late grant never leaves the camera or screen running.
    const over = watchCallEnd(call => { if (bound.current === call) stop(); });
    const ended = watchStopAll(stop);
    const hide = () => { if (document.hidden) stop(); };
    document.addEventListener("visibilitychange", hide);
    return () => {
      off?.();
      over();
      ended();
      document.removeEventListener("visibilitychange", hide);
      attempt.current++;
      drop();
    };
  }, [api]);
  const hadVoice = useRef(voice);
  useEffect(() => {
    if (hadVoice.current && !voice) voiceEnded();
    hadVoice.current = voice;
  }, [voice]);

  /** "Jarvis" is this app's own window and "screen" one whole display; nothing stands in for either. */
  async function share(kind: Choice["kind"], by: string) {
    if (!api || refused()) return;
    cancel();
    setError("");
    const request = attempt.current;
    const call = bound.current = currentCall();
    pendingForCall.current = !!call || voiceNow.current;
    setStarting(true);
    let offered: Choice[];
    try {
      offered = (await api.listDisplays()).filter(item => item.kind === kind);
    } catch {
      if (!wanted(request, call)) return;
      cancel();
      setError("Could not list screens. Try again.");
      return;
    }
    if (!wanted(request, call)) return;
    setStarting(false);
    if (offered.length === 1) return capture(offered[0]);
    if (offered.length) setPicking({ owner: by, monitors: offered });
    else setError(kind === "jarvis" ? "The Jarvis window cannot be shared right now. Nothing is shared in its place." : "Windows offers no screen to share.");
  }

  async function capture(choice?: Choice) {
    if (!api || refused()) return;
    stop();
    const request = attempt.current;
    const call = bound.current = holdCapture(owner.current);
    const forCall = !!call || voiceNow.current;
    pendingForCall.current = forCall;
    setStarting(true);
    let stream: MediaStream | undefined;
    let failed = "Sharing could not start. Check Windows permissions and choose the source again.";
    try {
      const camera = devicePreferences().camera;
      if (choice) await api.chooseDisplay(choice.id).catch(reason => { failed = reason?.message || failed; throw reason; });
      else await api.prepareCamera();
      if (!wanted(request, call)) return;
      stream = choice
        ? await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false })
        : await navigator.mediaDevices.getUserMedia({ video: { ...(camera ? { deviceId: { exact: camera } } : {}), width: { ideal: 1280 } }, audio: false });
      if (!wanted(request, call)) return release(stream);
      const track = stream.getVideoTracks()[0];
      // This track is what leaves the PC, so it has to be the thing Dan chose.
      if (choice && !capturedMatches(choice, track.getSettings())) {
        failed = "Windows returned a different source, so nothing is shared. Choose again.";
        throw new Error(failed);
      }
      const picked: Feed = { kind: choice?.kind ?? "camera", source: choice ? "screen" : "camera", stream, label: choice?.name ?? "Camera", forCall };
      track.onended = () => {
        if (live.current !== picked) return;
        stop();
        const message = "Sharing stopped: " + picked.label + " is no longer available.";
        setError(message);
        notify(message, { error: true, tag: "visual-share" });
      };
      track.onmute = () => { if (live.current === picked) setPaused(true); };
      track.onunmute = () => { if (live.current === picked) setPaused(false); };
      live.current = picked;
      // A Live call reads this feed only through the registry, and ends the capture only through `stop` (a stale call never stops a newer feed).
      publishFeed(owner.current, { source: picked.source, stream, label: picked.label, stop: () => { if (live.current === picked) stop(); } });
      setFeed(picked);
    } catch {
      release(stream);
      if (wanted(request, call)) setError(failed);
    } finally {
      if (attempt.current === request) {
        if (!wanted(request, call)) stop();
        else {
          setStarting(false);
          if (!live.current) publishFeed(owner.current, null);
        }
      }
    }
  }

  function sample() {
    const current = live.current;
    if (!current) return undefined;
    const v = video.current;
    if (!v || v.srcObject !== current.stream || !current.stream.active || !v.videoWidth || v.readyState < 2 || current.stream.getVideoTracks()[0]?.muted) {
      throw Error("Wait for the preview or stop sharing.");
    }
    const c = document.createElement("canvas");
    const scale = Math.min(1, 1280 / v.videoWidth, 720 / v.videoHeight);
    c.width = Math.max(1, Math.round(v.videoWidth * scale));
    c.height = Math.max(1, Math.round(v.videoHeight * scale));
    try {
      c.getContext("2d")!.drawImage(v, 0, 0, c.width, c.height);
      return { source: current.source, frame: c.toDataURL("image/jpeg", 0.7).split(",")[1] };
    } finally {
      c.width = c.height = 0;
    }
  }

  const bind = useCallback((element: HTMLVideoElement | null) => {
    video.current = element;
    if (element && live.current) element.srcObject = live.current.stream;
  }, []);
  useEffect(() => {
    if (feed && video.current && video.current.srcObject !== feed.stream) video.current.srcObject = feed.stream;
  }, [feed]);

  // Realtime asks for one frame per spoken request. A Live call takes the track itself through the registry instead.
  const bridged = !!chat?.live && voice && !chat.state.liveCall;
  const sampleNow = useRef(sample);
  sampleNow.current = sample;
  useEffect(() => {
    if (!api || !feed || !bridged) return;
    const announce = () => api.voiceFrame({ type: "jarvis.voice.visual.source", source: feed.source });
    const off = api.onVoiceEvent(event => {
      // A new session starts without a source, so a share chosen before the call is announced to it again.
      if (event.type === "jarvis.session.ready") announce();
      if (event.type === "jarvis.voice.visual.error") setError("Jarvis could not see this frame.");
      if (event.type === "jarvis.voice.visual.request" && event.source === feed.source) {
        let frame: string | undefined;
        try {
          frame = sampleNow.current()?.frame;
          setError("");
        } catch {
          setError("Preview unavailable.");
        }
        api.voiceFrame({ type: "jarvis.voice.visual.result", id: event.id, frame });
      }
    });
    announce();
    return () => { off(); api.voiceFrame({ type: "jarvis.voice.visual.source", source: null }); };
  }, [api, feed, bridged]);

  const cancelPick = useCallback((by: string) => setPicking(old => old?.owner === by ? null : old), []);
  // Only the capture the call actually sends reads as shared.
  const sent = shared
    ? shared.state === "running" && feed && shared.source === feed.source && shared.label === feed.label ? "Shared live with Jarvis" : "Not shared with Jarvis yet"
    : voice ? "One frame per spoken request" : "One frame with each sent message";
  const value: VisualShare = {
    actions: [
      { label: "Share Jarvis window", Icon: AppWindow, source: "screen", run: by => void share("jarvis", by) },
      { label: "Share entire screen", Icon: Monitor, source: "screen", run: by => void share("screen", by) },
      { label: "Live camera", Icon: Camera, source: "camera", run: () => void capture() },
    ],
    picking,
    chooseMonitor: choice => void capture(choice),
    cancelPick, cancel, stop, sample, starting, error, setError, sent, busy,
    feed: feed && { kind: feed.kind, label: feed.label },
  };
  return <Share.Provider value={value}>
    {children}
    <SharePreview feed={feed} bind={bind} state={paused ? "Paused: no new frames" : sent} problem={feed ? error : ""} onStop={stop} />
  </Share.Provider>;
}

/** The composer's line about the share: what is shared, whether it has been sent, and Stop. The picture is the floating preview's alone. */
export function ShareStatus() {
  const { starting, cancel, feed, sent, stop, error, setError } = useVisualFeed();
  const Icon = feed && shareIcons[feed.kind];
  return <>
    {starting && <div className="visual-feed" role="status"><span>Starting preview…</span><Button variant="quiet" onClick={cancel}>Cancel</Button></div>}
    {feed && Icon && <div className="visual-feed">
      <Icon size={15} aria-hidden="true" /><strong>{feed.label}</strong><small>{sent}</small>
      <Button variant="quiet" onClick={stop}>Stop sharing</Button>
    </div>}
    {!feed && error && <div className="visual-feed" role="alert"><span>{error}</span><IconButton label="Dismiss" onClick={() => setError("")}><X size={14} /></IconButton></div>}
  </>;
}

/**
 * The camera and screen actions a call offers, read by the composer's "+". Without a Live call (`live` null) every action is offered.
 * On a Live call (`live` is the continuous video's state, or "off" when nothing is shared) they are offered only where the call takes video (shared/live-voice.mjs): after Dan stopped the video (choosing the same source
 * again resumes it), and, on a call whose host reserved video (`choices`: the sources Dan may still choose), from the start for those sources only. Never while a video is sharing, and never on a call that declared
 * no video or whose video Jarvis ended.
 */
export function offeredSources<T extends {source:"camera"|"screen"}>(actions:T[],live:LiveShare,choices:("camera"|"screen")[]|null=null):T[] {
  const open=live===null||live.state==="stopped"||(live.state==="off"&&!!choices?.length);
  return open?actions.filter(({source})=>!choices||choices.includes(source)):[];
}
