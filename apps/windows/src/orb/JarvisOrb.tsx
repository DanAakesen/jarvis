import { useEffect, useRef } from "react";
import { ORB_WAKE_SECONDS, createOrbPainter, type OrbColours } from "./filament-orb";
import type { JarvisOrbState } from "./orb-state";

type Rgb = [number, number, number];

/** A theme colour as numbers. The browser resolves the token, whatever notation the theme wrote it in. `outside` names the token to use where the orb is not inside a design-system page (the voice stage): there the accent chosen in Appearance. */
function themeColour(host: HTMLElement, probe: CanvasRenderingContext2D, token: string, fallback: string, outside?: string): Rgb {
  const sample = document.createElement("span");
  sample.style.cssText = `display:none;color:var(${token},${outside ? `var(${outside},${fallback})` : fallback})`;
  host.append(sample);
  const colour = getComputedStyle(sample).color;
  sample.remove();
  probe.clearRect(0, 0, 1, 1);
  probe.fillStyle = fallback; probe.fillStyle = colour;
  probe.fillRect(0, 0, 1, 1);
  const [r, g, b] = probe.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

/** The Jarvis orb at any size, from the mark of the widget to the voice stage. It fills its parent's box.
 *  `levels` feeds it the live voice; without it a voiced state plays a simulated level. `wakeAt` (a `performance.now()`
 *  time) plays the wake once from that moment. */
export function JarvisOrb({ reduced, activity = "idle", levels, wakeAt }: {
  reduced: boolean; activity?: JarvisOrbState; levels?: () => { input: number; playback: number }; wakeAt?: number;
}) {
  const host = useRef<HTMLSpanElement>(null);
  const current = useRef({ reduced, activity, levels, wakeAt });
  current.current = { reduced, activity, levels, wakeAt };
  const redraw = useRef(() => {});
  useEffect(() => { redraw.current(); }, [reduced, activity, wakeAt]);
  useEffect(() => {
    const parent = host.current, canvas = parent?.querySelector("canvas");
    const context = canvas?.getContext("2d"), probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    if (!parent || !canvas || !context || !probe) return;
    const paint = createOrbPainter(context);
    let size = 0, colours: OrbColours | null = null, coloursAt = -Infinity, last = 0, request = 0, inView = true;
    const frame = (now: number) => {
      request = 0;
      const { reduced, activity, levels, wakeAt } = current.current;
      if (!size || !inView || document.hidden) return;
      const since = wakeAt === undefined ? Infinity : Math.max(0, now - wakeAt) / 1000;
      const waking = !reduced && since < ORB_WAKE_SECONDS;
      // A mark moves little, so half the frames are enough for it.
      if (!reduced && !waking && size < 72 && now - last < 30) { request = requestAnimationFrame(frame); return; }
      if (!colours || now - coloursAt > 500) {
        coloursAt = now;
        colours = { ink: themeColour(parent, probe, "--ink", "#f2f0ec"), accent: themeColour(parent, probe, "--accent", "#f5b461", "--amber"), caution: themeColour(parent, probe, "--caution", "#e0a03a"), critical: themeColour(parent, probe, "--critical", "#e5484d") };
      }
      const scale = Math.min(2, devicePixelRatio || 1), pixels = Math.round(size * scale);
      if (canvas.width !== pixels) { canvas.width = canvas.height = pixels; }
      context.setTransform(scale, 0, 0, scale, 0, 0);
      const heard = levels?.();
      paint({ size, state: activity, still: reduced, colours, level: heard && (activity === "speaking" ? heard.playback : heard.input), wake: waking ? since : undefined }, last ? (now - last) / 1000 : 0.016);
      last = now;
      parent.dataset.painted = "true";
      if (waking) parent.dataset.waking = "true"; else delete parent.dataset.waking;
      if (!reduced) request = requestAnimationFrame(frame);
    };
    const wake = () => { if (!request) { last = 0; coloursAt = -Infinity; request = requestAnimationFrame(frame); } };
    redraw.current = wake;
    const resize = new ResizeObserver(([entry]) => { size = Math.min(entry.contentRect.width, entry.contentRect.height); wake(); });
    resize.observe(parent);
    const visibility = new IntersectionObserver(([entry]) => { inView = entry.isIntersecting; wake(); });
    visibility.observe(parent);
    // A still orb is drawn once, so it is drawn again when the theme changes.
    const theme = new MutationObserver(wake);
    theme.observe(document.documentElement, { attributes: true });
    document.addEventListener("visibilitychange", wake);
    return () => {
      redraw.current = () => {};
      cancelAnimationFrame(request); resize.disconnect(); visibility.disconnect(); theme.disconnect();
      document.removeEventListener("visibilitychange", wake);
    };
  }, []);
  return <span ref={host} className="orb-canvas" aria-hidden="true"><canvas /></span>;
}
