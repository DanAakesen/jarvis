// The wires of the Synapse chat: from each source in use to the orb, and from the orb to what it produced. Drawn only
// from what the columns show, so nothing lights up without a real row, line or result behind it.
import { useEffect, useRef, type RefObject } from "react";

type Point = [number, number];
type Wire = { from: Point; to: Point; bend: Point; colour: string; alpha: number; flow: boolean };

const along = ([x0, y0]: Point, [x1, y1]: Point, [x2, y2]: Point, [x3, y3]: Point, t: number): Point => {
  const u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return [a * x0 + b * x1 + c * x2 + d * x3, a * y0 + b * y1 + c * y2 + d * y3];
};

export function SynapseWires({ root, still }: { root: RefObject<HTMLElement | null>; still: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const node = canvas.current, host = root.current, context = node?.getContext("2d");
    if (!node || !host || !context) return;
    let request = 0, timer = 0, stopped = false, active = false;
    const rings: number[] = [];
    let seen = new Set<string>();

    const draw = (now: number) => {
      const frame = host.getBoundingClientRect(), width = host.clientWidth, height = host.clientHeight;
      const scale = Math.min(2, devicePixelRatio || 1);
      if (node.width !== Math.round(width * scale) || node.height !== Math.round(height * scale)) {
        node.width = Math.round(width * scale);
        node.height = Math.round(height * scale);
      }
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.clearRect(0, 0, width, height);
      const orb = host.querySelector<HTMLElement>(".jv-syn-orb__box")?.getBoundingClientRect();
      const state = host.querySelector<HTMLElement>(".jv-syn-orb")?.dataset;
      active = false;
      if (!orb || !orb.width || !state) return;
      const cx = orb.left + orb.width / 2 - frame.left, cy = orb.top + orb.height / 2 - frame.top, size = orb.width;
      const radius = size * .545, activity = state.activity ?? "idle", reading = state.reading === "true";
      const style = getComputedStyle(node), accent = style.color, line = style.outlineColor;
      const onRing = (angle: number): Point => [cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius];
      const bendOf = ([x, y]: Point): Point => [x + (x - cx) * .35, y + (y - cy) * .35];
      const hearing = activity === "listening", speaking = activity === "speaking";
      const running = new Set<string>();
      const wires: Wire[] = [];

      const rows = [...host.querySelectorAll<HTMLElement>(".jv-syn-mods [data-syn-row]")];
      rows.forEach((row, index) => {
        const { on, run, flow, source } = row.dataset;
        if (on !== "true") return;
        if (run === "true" && !flow) running.add("row:" + source);
        const box = row.getBoundingClientRect(), head = row.firstElementChild?.getBoundingClientRect() ?? box;
        if (!box.width) return;
        const angle = Math.PI + 1.12 - 2.24 * index / Math.max(1, rows.length - 1);
        const alpha = flow === "voice" ? hearing ? 1 : .3 : flow ? flow === "live" ? 1 : .35 : run === "true" ? 1 : .42;
        const to = onRing(angle);
        wires.push({ from: [box.right + 4 - frame.left, head.top + head.height / 2 - frame.top], to, bend: bendOf(to), colour: getComputedStyle(row).outlineColor, alpha,
          flow: flow === "live" || flow === "voice" && hearing || !flow && run === "true" });
      });

      const targets = [...host.querySelectorAll<HTMLElement>(".jv-syn-acts [data-syn-line], .jv-syn-acts [data-syn-plug]")]
        .map(element => ({ element, box: element.getBoundingClientRect() }))
        .filter(({ box }) => box.width > 0 && box.top < frame.bottom && box.bottom > frame.top);
      targets.forEach(({ element, box }, index) => {
        const id = element.dataset.synLine, angle = targets.length > 1 ? -1.12 + 2.24 * index / (targets.length - 1) : 0;
        if (id) running.add("line:" + id);
        const from = onRing(angle);
        wires.push({ from, to: [box.left - 1 - frame.left, box.top + (id ? box.height / 2 : 16) - frame.top], bend: bendOf(from), colour: accent, alpha: id ? 1 : .42, flow: !!id });
      });

      // A ring goes out when work starts; calls that start together share one.
      if (!still && [...running].some(key => !seen.has(key)) && !(rings.length && now - rings[rings.length - 1] < 160)) rings.push(now);
      seen = running;
      active = !still && (running.size > 0 || rings.length > 0 || activity !== "idle");
      const dim = reading ? .16 : 1;

      context.lineCap = "round";
      context.strokeStyle = line;
      context.lineWidth = 1;
      context.globalAlpha = .7 * dim;
      const turn = still ? 0 : now / 9000, segment = Math.PI * 2 / 28;
      for (let at = 0; at < 28; at++) {
        context.beginPath();
        context.arc(cx, cy, radius, turn + at * segment, turn + (at + .55) * segment);
        context.stroke();
      }

      for (const { from, to, bend, colour, alpha, flow } of wires) {
        // The bend sits at the orb end; the far end leaves its row level.
        const leaving = Math.abs(from[0] - cx) > Math.abs(to[0] - cx);
        const first: Point = leaving ? [from[0] + (to[0] - from[0]) * .45, from[1]] : bend;
        const second: Point = leaving ? bend : [to[0] - (to[0] - from[0]) * .45, to[1]];
        context.strokeStyle = context.fillStyle = colour;
        context.globalAlpha = alpha * dim * .75;
        context.lineWidth = 1.25;
        context.beginPath();
        context.moveTo(...from);
        context.bezierCurveTo(...first, ...second, ...to);
        context.stroke();
        context.globalAlpha = alpha * dim;
        for (const end of [from, to]) { context.beginPath(); context.arc(end[0], end[1], 2, 0, Math.PI * 2); context.fill(); }
        if (still || !flow || reading) continue;
        for (let dot = 0; dot < 3; dot++) {
          const at = along(from, first, second, to, (now / 1100 + dot / 3) % 1);
          context.beginPath(); context.arc(at[0], at[1], 1.8, 0, Math.PI * 2); context.fill();
        }
      }

      while (rings.length && now - rings[0] > 850) rings.shift();
      if (still || reading) return;
      context.strokeStyle = context.fillStyle = accent;
      for (const start of rings) {
        const u = (now - start) / 850;
        context.globalAlpha = .5 * (1 - u);
        context.lineWidth = 2.5 * (1 - u) + .5;
        context.beginPath(); context.arc(cx, cy, size * (.46 + .24 * u), 0, Math.PI * 2); context.stroke();
      }
      if (running.size && !speaking) for (let dot = 0; dot < 3; dot++) {
        const angle = now / 700 + dot * Math.PI * 2 / 3;
        for (let tail = 0; tail < 5; tail++) {
          context.globalAlpha = .8 * (1 - tail / 5);
          context.beginPath(); context.arc(cx + Math.cos(angle - tail * .07) * size * .6, cy + Math.sin(angle - tail * .07) * size * .6, 1.8 * (1 - tail / 8), 0, Math.PI * 2); context.fill();
        }
      }
      if (hearing || speaking) for (let arc = 0; arc < 3; arc++) {
        const u = (now / 1400 + arc / 3) % 1, reach = speaking ? u : 1 - u, side = speaking ? 0 : Math.PI;
        context.globalAlpha = .45 * Math.sin(Math.PI * u);
        context.lineWidth = 1.25;
        context.beginPath(); context.arc(cx, cy, size * (.58 + .26 * reach), side - .42, side + .42); context.stroke();
      }
    };

    const tick = (now: number) => {
      request = 0;
      draw(now);
      plan();
    };
    const plan = () => {
      if (stopped || document.hidden) return;
      // Still or idle drawings only follow the layout, so they run slowly.
      if (active) request = requestAnimationFrame(tick);
      else timer = window.setTimeout(() => { request = requestAnimationFrame(tick); }, still ? 250 : 60);
    };
    const wake = () => { cancelAnimationFrame(request); clearTimeout(timer); request = 0; if (!document.hidden) request = requestAnimationFrame(tick); };
    document.addEventListener("visibilitychange", wake);
    wake();
    return () => {
      stopped = true;
      cancelAnimationFrame(request);
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [root, still]);
  return <canvas ref={canvas} className="jv-syn-wires" aria-hidden="true" />;
}
