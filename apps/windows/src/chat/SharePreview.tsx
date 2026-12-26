import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { AppWindow, ArrowsIn, ArrowsOut, Camera, DotsSixVertical, Eye, EyeSlash, FlipHorizontal, Monitor, Stop } from "@phosphor-icons/react";
import { Button, IconButton } from "../design/Buttons";

export const shareIcons = { jarvis: AppWindow, screen: Monitor, camera: Camera };
const MARGIN = 8;

type Point = { x: number; y: number };

/** The one preview of what Dan shares, floating over the app window: it moves, grows, hides to a chip, and always keeps Stop. */
export function SharePreview({ feed, bind, state, problem, onStop }: {
  feed: { kind: keyof typeof shareIcons; label: string } | null;
  bind: (element: HTMLVideoElement | null) => void;
  state: string;
  problem: string;
  onStop: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; dx: number; dy: number }>(undefined);
  const moved = useRef<Point | null>(null);
  const reserved = useRef<HTMLElement | null>(null);
  const [at, setAt] = useState<Point | null>(null);
  const [wide, setWide] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [mirrored, setMirrored] = useState(true);
  useEffect(() => { setHidden(false); setMirrored(true); }, [feed]);

  // The whole panel stays inside the window, whatever moved it: a drag, a key, a new size or a smaller window.
  function fit(point: Point): Point {
    const el = panel.current!;
    const clamp = (value: number, max: number) => Math.max(MARGIN, Math.min(value, max));
    return { x: clamp(point.x, window.innerWidth - el.offsetWidth - MARGIN), y: clamp(point.y, window.innerHeight - el.offsetHeight - MARGIN) };
  }
  // The widget's mark and bar must stay reachable (Expand and Close live there), so the preview never rests on them.
  function clear({ x, y }: Point): Point {
    const el = panel.current!;
    for (const control of document.querySelectorAll(".jv-wg .orb-button, .jv-wg__head, .jv-wbar")) {
      if (control.closest("[inert]")) continue;
      const box = control.getBoundingClientRect();
      if (x >= box.right || x + el.offsetWidth <= box.left || y >= box.bottom || y + el.offsetHeight <= box.top) continue;
      y = box.top < window.innerHeight / 2 ? box.bottom + MARGIN : box.top - el.offsetHeight - MARGIN;
    }
    return fit({ x, y });
  }
  // The Synapse chat keeps results on the right, so a preview nobody moved docks at the foot of its sources column, which makes room for it.
  function dock(): Point | null {
    const el = panel.current!;
    const found = moved.current ? null : document.querySelector<HTMLElement>(".jv-syn-mods:not(.jv-syn-drawer)");
    const column = found && !found.closest("[inert]") && found.getBoundingClientRect().width ? found : null;
    const frame = column?.offsetParent?.getBoundingClientRect();
    if (!column || !frame) {
      resize(null);
      reserve(null);
      return null;
    }
    const box = column.getBoundingClientRect();
    resize(wide || hidden ? null : Math.max(220, Math.round(box.width)));
    reserve(wide ? null : column, el.offsetHeight + MARGIN);
    return { x: box.left, y: frame.bottom - 10 - el.offsetHeight };
  }
  // Set without the enlarge transition, so the position is worked out from the final width.
  function resize(width: number | null) {
    const el = panel.current!, next = width ? width + "px" : "";
    if (el.style.width === next) return;
    el.style.transition = "none";
    el.style.width = next;
    void el.offsetWidth;
    el.style.transition = "";
  }
  function reserve(column: HTMLElement | null, height = 0) {
    if (reserved.current !== column) reserved.current?.style.removeProperty("--syn-preview");
    reserved.current = column;
    column?.style.setProperty("--syn-preview", height + "px");
  }
  function place() {
    const el = panel.current;
    if (!el) return;
    const next = clear(fit(moved.current ?? dock() ?? { x: window.innerWidth - el.offsetWidth - 16, y: 104 }));
    setAt(old => old?.x === next.x && old.y === next.y ? old : next);
  }
  const moveTo = (point: Point) => { moved.current = fit(point); reserve(null); resize(null); place(); };
  useLayoutEffect(() => {
    const el = panel.current;
    if (!el) return;
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    window.addEventListener("resize", place);
    // The widget docks, folds and returns from the full app without resizing anything observed here.
    const timer = window.setInterval(place, 300);
    return () => { observer.disconnect(); window.removeEventListener("resize", place); window.clearInterval(timer); reserve(null); };
  }, [feed, wide, hidden]);

  // The widget window is click-through outside [data-interactive], so a drag clamped at an edge would lose its release.
  const hold = (held: boolean) => document.documentElement.toggleAttribute("data-interactive", held);
  const origin = (): Point => { const box = panel.current!.getBoundingClientRect(); return { x: box.left, y: box.top }; };
  function grab(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || (event.target as Element).closest("[data-control]")) return;
    const start = origin();
    drag.current = { pointer: event.pointerId, dx: event.clientX - start.x, dy: event.clientY - start.y };
    event.currentTarget.setPointerCapture(event.pointerId);
    hold(true);
    event.preventDefault();
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    const held = drag.current;
    if (held?.pointer === event.pointerId) moveTo({ x: event.clientX - held.dx, y: event.clientY - held.dy });
  }
  const drop = () => { if (drag.current) { drag.current = undefined; hold(false); } };
  useEffect(() => drop, [feed]);
  function nudge(event: KeyboardEvent) {
    const step = event.shiftKey ? 64 : 16;
    const by = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[event.key];
    if (!by) return;
    event.preventDefault();
    const from = origin();
    moveTo({ x: from.x + by[0], y: from.y + by[1] });
  }

  if (!feed) return null;
  const Icon = shareIcons[feed.kind];
  const camera = feed.kind === "camera";
  return <div ref={panel} data-interactive role="group" aria-label="Sharing preview"
    className={"jv jv-float share-preview" + (wide ? " is-wide" : "") + (hidden ? " is-hidden" : "")}
    style={at ? { left: at.x, top: at.y, right: "auto" } : undefined}
    onKeyDown={event => { if (event.key === "Escape") event.stopPropagation(); }}>
    <div className="share-preview__head" onPointerDown={grab} onPointerMove={move} onPointerUp={drop} onPointerCancel={drop} onLostPointerCapture={drop}>
      <button type="button" className="share-preview__grip" aria-label={"Move preview of " + feed.label + ". Use the arrow keys."} title="Drag to move" onKeyDown={nudge}>
        <DotsSixVertical size={14} aria-hidden="true" /><Icon size={15} aria-hidden="true" /><span>{feed.label}</span></button>
      {!hidden && camera && <IconButton data-control label="Mirror preview" aria-pressed={mirrored} onClick={() => setMirrored(!mirrored)}><FlipHorizontal size={15} /></IconButton>}
      {!hidden && <IconButton data-control label={wide ? "Shrink preview" : "Enlarge preview"} aria-pressed={wide} onClick={() => setWide(!wide)}>{wide ? <ArrowsIn size={15} /> : <ArrowsOut size={15} />}</IconButton>}
      <IconButton data-control label={hidden ? "Show preview" : "Hide preview"} onClick={() => setHidden(!hidden)}>{hidden ? <Eye size={15} /> : <EyeSlash size={15} />}</IconButton>
    </div>
    {/* Kept mounted while hidden: frames are still read from it. */}
    <video ref={bind} className={camera && mirrored ? "is-mirrored" : undefined} autoPlay muted playsInline aria-label="Sharing preview" />
    <div className="share-preview__foot">
      <span role="status">{problem || state}</span>
      <Button variant="quiet" className="share-preview__stop" onClick={onStop}><Stop size={14} weight="fill" aria-hidden="true" />Stop sharing</Button>
    </div>
  </div>;
}
