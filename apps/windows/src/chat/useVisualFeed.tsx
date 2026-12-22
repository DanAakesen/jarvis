import { createContext, useCallback, useContext, useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { AppWindow, Camera, Monitor, X } from "@phosphor-icons/react";
import { Button, IconButton } from "../design/Buttons";
import { notify } from "../design/Feedback";
import { devicePreferences } from "../ui/device-preferences";
import { capturedMatches } from "../../shared/capture-source.mjs";
import { inCall, publishFeed, watchCallEnd } from "./live-video";
import { SharePreview, shareIcons } from "./SharePreview";
import type { PreviewChat } from "./usePreviewChat";

type Source = "screen" | "camera";
export type Choice = { kind: "jarvis" | "screen"; id: string; name: string };
type Feed = { kind: keyof typeof shareIcons; source: Source; stream: MediaStream; label: string; forCall: boolean };
type LiveShare = "running" | "stopped" | "revoked" | "off" | null;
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
};
const none: VisualShare = { actions: [], picking: null, chooseMonitor: () => {}, cancelPick: () => {}, cancel: () => {}, stop: () => {}, sample: () => undefined, starting: false, feed: null, error: "", setError: () => {}, sent: "" };
const Share = createContext<VisualShare>(none);
export const useVisualFeed = () => useContext(Share);

/** The one owner of what Dan shares from this PC: it captures, previews, stops and hands the feed to a call. Composers only ask. */
export function VisualShareProvider({ chat, children }: { chat?: PreviewChat; children: ReactNode }) {
  const api = window.jarvisWindow;
  const voice = !!chat?.state.voice;
  const shared: LiveShare = chat?.state.liveCall ? chat.state.liveShare?.state ?? "off" : null;
  const video = useRef<HTMLVideoElement | null>(null);
  const live = useRef<Feed | null>(null);
  // Everything still pending (the list, the permission, the capture) is dropped when this moves.
  const attempt = useRef(0);
  // True while the pending choice was made during a call: it ends with that call, like a feed chosen during one.
  const pendingForCall = useRef(false);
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
  function callEnded() {
    if (live.current?.forCall) stop();
    else if (pendingForCall.current) cancel();
  }
  useEffect(() => {
    const off = api?.onMediaStop(stop);
    // A choice or capture made during a Live call ends with it, so a late grant never leaves the camera or screen running.
    const over = watchCallEnd(callEnded);
    const hide = () => { if (document.hidden) stop(); };
    document.addEventListener("visibilitychange", hide);
    return () => {
      off?.();
      over();
      document.removeEventListener("visibilitychange", hide);
      attempt.current++;
      drop();
    };
  }, [api]);
  const hadVoice = useRef(voice);
  useEffect(() => {
    if (hadVoice.current && !voice) callEnded();
    hadVoice.current = voice;
  }, [voice]);

  /** "Jarvis" is this app's own window and "screen" one whole display; nothing stands in for either. */
  async function share(kind: Choice["kind"], by: string) {
    if (!api) return;
    cancel();
    setError("");
    const request = attempt.current;
    pendingForCall.current = inCall() || voiceNow.current;
    setStarting(true);
    let offered: Choice[];
    try {
      offered = (await api.listDisplays()).filter(item => item.kind === kind);
    } catch {
      if (attempt.current !== request) return;
      cancel();
      setError("Could not list screens. Try again.");
      return;
    }
    if (attempt.current !== request) return;
    if (offered.length === 1) return capture(offered[0]);
    setStarting(false);
    if (offered.length) setPicking({ owner: by, monitors: offered });
    else setError(kind === "jarvis" ? "The Jarvis window cannot be shared right now. Nothing is shared in its place." : "Windows offers no screen to share.");
  }

  async function capture(choice?: Choice) {
    if (!api) return;
    stop();
    const request = attempt.current;
    const forCall = inCall() || voiceNow.current;
    pendingForCall.current = forCall;
    setStarting(true);
    let stream: MediaStream | undefined;
    let failed = "Sharing could not start. Check Windows permissions and choose the source again.";
    try {
      const camera = devicePreferences().camera;
      if (choice) await api.chooseDisplay(choice.id).catch(reason => { failed = reason?.message || failed; throw reason; });
      else await api.prepareCamera();
      if (attempt.current !== request) return;
      stream = choice
        ? await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false })
        : await navigator.mediaDevices.getUserMedia({ video: { ...(camera ? { deviceId: { exact: camera } } : {}), width: { ideal: 1280 } }, audio: false });
      if (attempt.current !== request) return release(stream);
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
      if (attempt.current === request) setError(failed);
    } finally {
      if (attempt.current === request) setStarting(false);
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
  const sent = shared === "running" ? "Shared live with Jarvis" : shared !== null ? "Not shared with Jarvis yet" : voice ? "One frame per spoken request" : "One frame with each sent message";
  const value: VisualShare = {
    actions: [
      { label: "Share Jarvis window", Icon: AppWindow, source: "screen", run: by => void share("jarvis", by) },
      { label: "Share entire screen", Icon: Monitor, source: "screen", run: by => void share("screen", by) },
      { label: "Live camera", Icon: Camera, source: "camera", run: () => void capture() },
    ],
    picking,
    chooseMonitor: choice => void capture(choice),
    cancelPick, cancel, stop, sample, starting, error, setError, sent,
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
  const open=live===null||live==="stopped"||(live==="off"&&!!choices?.length);
  return open?actions.filter(({source})=>!choices||choices.includes(source)):[];
}
