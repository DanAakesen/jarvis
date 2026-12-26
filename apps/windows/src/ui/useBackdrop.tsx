import { useEffect, useMemo, useState, useSyncExternalStore, type CSSProperties } from "react";
import { backdropFrameColors, backdropLook, displayMode } from "../design/backdrop.mjs";
import { useBackdropVeil, type Veil } from "./backdropVeil";

// At most a few pictures are held, each a data URL of up to 7 MB; the saved one is kept sealed on disk by the app itself.
const pictures = new Map<string, Promise<string>>();
/** The picture of a revision. `keep` asks the app to keep it for a start without a connection: only the saved choice is kept. */
export function backdropPicture(revision: string, keep: boolean): Promise<string> {
  const key = revision + (keep ? "*" : "");
  const held = pictures.get(key);
  if (held) return held;
  const native = window.jarvisWindow;
  if (!native) return Promise.reject(new Error("Pictures need the Jarvis app."));
  const loading = native.backdropImage(revision, keep);
  pictures.set(key, loading);
  loading.catch(() => { if (pictures.get(key) === loading) pictures.delete(key); });
  for (const [old] of pictures) { if (pictures.size <= 3) break; if (old !== key) pictures.delete(old); }
  return loading;
}

/** Forgets every held saved picture except the one saved now. A picture that was removed, here or on another device, is then gone
 *  from memory, and choosing it again is sealed on disk again instead of being served from memory. */
function forgetSaved(saved: string | null) {
  for (const key of [...pictures.keys()]) if (key.endsWith("*") && key.slice(0, -1) !== saved) pictures.delete(key);
}

type Picture = { url: string | null; loading: boolean; failed: boolean };
const none: Picture = { url: null, loading: false, failed: false };
/** Loads the picture of a revision. A picture that could not be loaded is tried again when the window is used again. */
export function useBackdropPicture(revision: string | null, keep: boolean): Picture {
  const [state, setState] = useState<{ revision: string | null; url: string | null; failed: boolean }>({ revision: null, url: null, failed: false });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!revision) return;
    let live = true;
    backdropPicture(revision, keep).then(
      url => { if (live) setState({ revision, url, failed: false }); },
      () => { if (live) setState({ revision, url: null, failed: true }); });
    return () => { live = false; };
  }, [revision, keep, attempt]);
  const failed = state.failed && state.revision === revision;
  useEffect(() => {
    if (!failed) return;
    const again = () => setAttempt(count => count + 1);
    window.addEventListener("focus", again);
    window.addEventListener("online", again);
    return () => { window.removeEventListener("focus", again); window.removeEventListener("online", again); };
  }, [failed]);
  if (!revision) return none;
  return state.revision === revision ? { url: state.url, loading: false, failed: state.failed } : { url: null, loading: true, failed: false };
}

const light = () => matchMedia("(prefers-color-scheme: light)");
/** The display mode in use: the chosen one, or the system's when the choice is System. */
export function useDisplayMode(theme: unknown): "dark" | "light" {
  const system = useSyncExternalStore(notify => { const query = light(); query.addEventListener("change", notify); return () => query.removeEventListener("change", notify); }, () => light().matches);
  return displayMode(theme, system);
}

/** What to draw behind the page for these Appearance values. The saved picture is the one kept for a start without a connection. */
export function useBackdrop(values: AppearanceValues | null, savedRevision?: string | null) {
  const mode = useDisplayMode(values?.theme);
  const look = useMemo(() => backdropLook(values ?? {}, mode), [values?.backdrop, values?.["backdrop-color"], values?.["backdrop-image"], mode]);
  useEffect(() => forgetSaved(savedRevision ?? null), [savedRevision]);
  const picture = useBackdropPicture(look.revision, look.revision !== null && look.revision === savedRevision);
  const veil = useBackdropVeil(look.revision, picture.url, mode);
  // A picture that cannot be loaded or read leaves the saved choice alone and shows the dotted page.
  const unusable = look.kind === "image" && (picture.failed || veil.state === "failed");
  const kind = unusable ? "dots" : look.kind;
  return { kind, look, mode, picture, veil, failed: unusable };
}

/** The colours the app frame takes from a colour or picture backdrop. None for the dotted page, which keeps the design's own. */
export function backdropFrame({ kind, look, mode, veil }: ReturnType<typeof useBackdrop>): { base: string; style: CSSProperties } | null {
  if (kind === "dots") return null;
  const { base, surface, raised, sunken } = backdropFrameColors(kind === "color" ? look.color : veil.tint, mode);
  return { base, style: { "--jv-frame-surface": surface, "--jv-frame-raised": raised, "--jv-frame-sunken": sunken } as CSSProperties };
}

type BackdropLook = ReturnType<typeof backdropLook>;
/** The page behind everything: the dotted page of the design, a flat colour or a picture. What is drawn is readable by construction
 *  (design/backdrop.mjs): a colour is already adjusted, and a picture is covered by the page colour only as strongly as each part of it
 *  needs (the veil, measured from the picture itself). The picture is never stretched, and it is shown only together with its cover. */
export function Backdrop({ kind, look, picture, veil }: { kind: "dots" | "color" | "image"; look: BackdropLook; picture: string | null; veil: Veil }) {
  const style = kind === "color" ? { "--jv-backdrop-color": look.color } : kind === "image" ? { "--jv-backdrop-scrim": look.scrim } : undefined;
  const cover = kind === "image" && picture && veil.state === "ready"
    ? { "--ar": veil.aspect, "--jv-backdrop-mask": veil.mask ? `url("${veil.mask}")` : "none" } : null;
  return <div className="jv jv-window-backdrop" data-backdrop={kind} style={style as CSSProperties | undefined} aria-hidden="true">
    {cover && picture && <span className="jv-window-backdrop__cover" style={cover as CSSProperties}>
      <img className="jv-window-backdrop__picture" src={picture} alt="" draggable={false}/>
      <span className="jv-window-backdrop__veil" data-measured={veil.mask ? "yes" : "no"}/>
    </span>}
  </div>;
}
