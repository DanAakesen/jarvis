// The wires of the Synapse chat: from each source in use to the orb, and from the orb to what it produced. Drawn only
// from what the columns show, so nothing lights up without a real row, line or result behind it. While the orb is docked,
// the wires travel in the gutters beside the conversation and across the orb's own band, never over an answer.
import { useEffect, useRef, type RefObject } from "react";
import { ORB_WAKE_SECONDS, orbWake } from "../orb/filament-orb";

type Point = [number, number];
type Wire = { key: string; from: Point; to: Point; gutter: number; orbAtStart: boolean; angle: number; colour: string; alpha: number; flow: boolean };
const SAMPLES = 48;

const along = ([x0, y0]: Point, [x1, y1]: Point, [x2, y2]: Point, [x3, y3]: Point, t: number): Point => {
  const u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return [a * x0 + b * x1 + c * x2 + d * x3, a * y0 + b * y1 + c * y2 + d * y3];
};
const mix = (a: Point, b: Point, t: number): Point => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const towards = (a: Point, b: Point, distance: number): Point => {
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return length ? mix(a, b, distance / length) : a;
};
const pointAt = (points: Point[], t: number): Point => {
  const at = Math.min(SAMPLES - 1e-6, t * SAMPLES), index = Math.floor(at);
  return mix(points[index], points[index + 1], at - index);
};

/** A level run, a turn down the gutter and a level run again, with rounded corners, as evenly spaced points. */
function gutterRoute(from: Point, to: Point, gutter: number): Point[] {
  const corners: Point[] = [from, [gutter, from[1]], [gutter, to[1]], to];
  const line: Point[] = [from];
  for (let at = 1; at < corners.length - 1; at++) {
    const [before, corner, after] = [corners[at - 1], corners[at], corners[at + 1]];
    const radius = Math.min(12, Math.hypot(corner[0] - before[0], corner[1] - before[1]) / 2, Math.hypot(after[0] - corner[0], after[1] - corner[1]) / 2);
    const enter = towards(corner, before, radius), leave = towards(corner, after, radius);
    for (let step = 0; step <= 6; step++) line.push(mix(mix(enter, corner, step / 6), mix(corner, leave, step / 6), step / 6));
  }
  line.push(to);
  const lengths = [0];
  for (let at = 1; at < line.length; at++) lengths.push(lengths[at - 1] + Math.hypot(line[at][0] - line[at - 1][0], line[at][1] - line[at - 1][1]));
  const total = lengths[lengths.length - 1];
  let segment = 1;
  return Array.from({ length: SAMPLES + 1 }, (_, index) => {
    const want = total * index / SAMPLES;
    while (segment < line.length - 1 && lengths[segment] < want) segment++;
    const span = lengths[segment] - lengths[segment - 1];
    return span ? mix(line[segment - 1], line[segment], Math.min(1, (want - lengths[segment - 1]) / span)) : line[segment];
  });
}

export function SynapseWires({ root, still }: { root: RefObject<HTMLElement | null>; still: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const node = canvas.current, host = root.current, context = node?.getContext("2d");
    if (!node || !host || !context) return;
    let request = 0, timer = 0, stopped = false, active = false, last = 0, dim = 1, seenOrb = "";
    const rings: number[] = [];
    let seen = new Set<string>();
    // How far each wire has moved to the gutter route, so a changing conversation eases it across.
    const routed = new Map<string, number>();

    const draw = (now: number) => {
      const elapsed = last ? Math.min(.1, (now - last) / 1000) : .016;
      last = now;
      const ease = (value: number, goal: number) => still || Math.abs(goal - value) < .01 ? goal : value + (goal - value) * (1 - Math.exp(-9 * elapsed));
      const frame = host.getBoundingClientRect(), width = host.clientWidth, height = host.clientHeight;
      const scale = Math.min(2, devicePixelRatio || 1);
      if (node.width !== Math.round(width * scale) || node.height !== Math.round(height * scale)) {
        node.width = Math.round(width * scale);
        node.height = Math.round(height * scale);
      }
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.clearRect(0, 0, width, height);
      const element = host.querySelector<HTMLElement>(".jv-syn-orb");
      const orb = element?.querySelector(".jv-syn-orb__box")?.getBoundingClientRect();
      const state = element?.dataset;
      active = false;
      if (!element || !orb || !orb.width || !state) return;
      const cx = orb.left + orb.width / 2 - frame.left, cy = orb.top + orb.height / 2 - frame.top, size = orb.width;
      const variable = (name: string) => parseFloat(host.style.getPropertyValue(name)) || 0;
      const large = variable("--syn-orb"), small = variable("--syn-dock"), band = variable("--syn-band");
      // 0 while the orb is large, 1 once it is in its band, in between while it moves.
      const docked = large > small && small ? Math.min(1, Math.max(0, (large - element.offsetWidth) / (large - small))) : 0;
      const reach = (radius: number) => radius + (Math.min(radius, band / 2 - 2) - radius) * docked;
      const radius = reach(size * .545), activity = state.activity ?? "idle", reading = state.reading === "true";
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
        const from: Point = [box.right + 4 - frame.left, head.top + head.height / 2 - frame.top];
        wires.push({ key: "row:" + source, from, to: [0, 0], gutter: from[0] + 6 + index % 4 * 3, orbAtStart: false, angle, colour: getComputedStyle(row).outlineColor, alpha,
          flow: flow === "live" || flow === "voice" && hearing || !flow && run === "true" });
      });

      const targets = [...host.querySelectorAll<HTMLElement>(".jv-syn-acts [data-syn-line], .jv-syn-acts [data-syn-plug]")]
        .map(target => ({ target, box: target.getBoundingClientRect() }))
        .filter(({ box }) => box.width > 0 && box.top < frame.bottom && box.bottom > frame.top);
      targets.forEach(({ target, box }, index) => {
        const id = target.dataset.synLine, angle = targets.length > 1 ? -1.12 + 2.24 * index / (targets.length - 1) : 0;
        if (id) running.add("line:" + id);
        const to: Point = [box.left - 1 - frame.left, box.top + (id ? box.height / 2 : 16) - frame.top];
        wires.push({ key: "act:" + (id ?? index), from: [0, 0], to, gutter: to[0] - 7 - index % 4 * 3, orbAtStart: true, angle, colour: accent, alpha: id ? 1 : .42, flow: !!id });
      });

      // A ring goes out when work starts; calls that start together share one.
      if (!still && [...running].some(key => !seen.has(key)) && !(rings.length && now - rings[rings.length - 1] < 160)) rings.push(now);
      seen = running;
      const since = state.wake ? Math.max(0, now - Number(state.wake)) / 1000 : Infinity;
      const wake = !still && since < ORB_WAKE_SECONDS ? orbWake(since) : null;
      const goalDim = reading ? .35 : 1;
      dim = ease(dim, goalDim);
      // The orb moving is followed frame by frame.
      const at = [cx, cy, size].map(Math.round).join();
      const moving = at !== seenOrb;
      seenOrb = at;
      active = !still && (running.size > 0 || rings.length > 0 || activity !== "idle" || !!wake || moving || dim !== goalDim);

      // A wire that would cross the conversation on its way to a large orb takes the gutter too.
      const content = host.querySelector(".jv-chatscroll > .jv-thread > :first-child")?.getBoundingClientRect();
      const contentTop = content ? content.top - frame.top : Infinity;

      context.lineCap = "round";
      context.lineJoin = "round";
      context.strokeStyle = line;
      context.lineWidth = 1;
      context.globalAlpha = .7 * dim;
      const turn = still ? 0 : now / 9000, segment = Math.PI * 2 / 28;
      for (let step = 0; step < 28; step++) {
        context.beginPath();
        context.arc(cx, cy, radius, turn + step * segment, turn + (step + .55) * segment);
        context.stroke();
      }

      const keys = new Set<string>();
      for (const wire of wires) {
        keys.add(wire.key);
        const endY = wire.orbAtStart ? wire.to[1] : wire.from[1];
        const goal = docked > 0 || endY > contentTop - 12 ? 1 : 0;
        const known = routed.get(wire.key) ?? goal;
        const route = docked > 0 ? Math.max(docked, known) : ease(known, goal);
        routed.set(wire.key, route);
        if (route !== goal) active ||= !still;
        // In the gutter the wire meets the orb from the side, so its end stays near the level of the band.
        const side = wire.orbAtStart ? 0 : Math.PI;
        const ring = onRing(side + (wire.angle - side) * (1 - .65 * route));
        const from = wire.orbAtStart ? ring : wire.from, to = wire.orbAtStart ? wire.to : ring;
        // The bend sits at the orb end; the far end leaves its row level.
        const leaving = Math.abs(from[0] - cx) > Math.abs(to[0] - cx);
        const first: Point = leaving ? [from[0] + (to[0] - from[0]) * .45, from[1]] : bendOf(from);
        const second: Point = leaving ? bendOf(to) : [to[0] - (to[0] - from[0]) * .45, to[1]];
        const curve = route < 1 ? Array.from({ length: SAMPLES + 1 }, (_, index) => along(from, first, second, to, index / SAMPLES)) : null;
        const gutter = route > 0 ? gutterRoute(from, to, wire.gutter) : null;
        const points = curve && gutter ? curve.map((point, index) => mix(point, gutter[index], route)) : (curve ?? gutter)!;

        context.strokeStyle = context.fillStyle = wire.colour;
        context.globalAlpha = wire.alpha * dim * .75;
        context.lineWidth = 1.25;
        context.beginPath();
        context.moveTo(...points[0]);
        for (const point of points) context.lineTo(...point);
        context.stroke();
        context.globalAlpha = wire.alpha * dim;
        for (const end of [from, to]) { context.beginPath(); context.arc(end[0], end[1], 2, 0, Math.PI * 2); context.fill(); }
        if (still || !wire.flow || reading) continue;
        for (let dot = 0; dot < 3; dot++) {
          const spot = pointAt(points, (now / 1100 + dot / 3) % 1);
          context.beginPath(); context.arc(spot[0], spot[1], 1.8, 0, Math.PI * 2); context.fill();
        }
      }
      for (const key of routed.keys()) if (!keys.has(key)) routed.delete(key);

      context.strokeStyle = context.fillStyle = accent;
      // The wake's light leaves the orb: a ring through free space, or two streaks along the band.
      if (wake && wake.waveAlpha > 0) {
        const glow = wake.waveAlpha * dim;
        if (docked < 1) {
          for (const [lag, weight] of [[0, 1], [.16, .5]]) {
            context.globalAlpha = .7 * glow * weight * (1 - docked);
            context.lineWidth = 1 + 3 * wake.waveAlpha * weight;
            context.beginPath(); context.arc(cx, cy, size * (.5 + .42 * Math.max(0, wake.wave - lag)), 0, Math.PI * 2); context.stroke();
          }
        }
        if (docked > 0) {
          const inner = size * .56, span = Math.max(0, (width - variable("--syn-lw") - variable("--syn-rw")) / 2 - inner - 16);
          for (const way of [-1, 1]) {
            const head = cx + way * (inner + span * wake.wave), tail = cx + way * (inner + span * Math.max(0, wake.wave - .34));
            if (Math.abs(head - tail) < 1) continue;
            const streak = context.createLinearGradient(tail, cy, head, cy);
            streak.addColorStop(0, "transparent");
            streak.addColorStop(1, accent);
            context.strokeStyle = streak;
            context.globalAlpha = glow * docked;
            context.lineWidth = 1 + 2 * wake.waveAlpha;
            context.beginPath(); context.moveTo(tail, cy); context.lineTo(head, cy); context.stroke();
            context.globalAlpha = glow * docked;
            context.beginPath(); context.arc(head, cy, 1.2 + 1.6 * wake.waveAlpha, 0, Math.PI * 2); context.fill();
          }
          context.strokeStyle = accent;
        }
      }

      while (rings.length && now - rings[0] > 850) rings.shift();
      if (still || reading) return;
      for (const start of rings) {
        const u = (now - start) / 850;
        context.globalAlpha = .5 * (1 - u);
        context.lineWidth = 2.5 * (1 - u) + .5;
        context.beginPath(); context.arc(cx, cy, reach(size * (.46 + .24 * u)), 0, Math.PI * 2); context.stroke();
      }
      if (running.size && !speaking) for (let dot = 0; dot < 3; dot++) {
        const angle = now / 700 + dot * Math.PI * 2 / 3, orbit = reach(size * .6);
        for (let tail = 0; tail < 5; tail++) {
          context.globalAlpha = .8 * (1 - tail / 5);
          context.beginPath(); context.arc(cx + Math.cos(angle - tail * .07) * orbit, cy + Math.sin(angle - tail * .07) * orbit, 1.8 * (1 - tail / 8), 0, Math.PI * 2); context.fill();
        }
      }
      if (hearing || speaking) for (let arc = 0; arc < 3; arc++) {
        const u = (now / 1400 + arc / 3) % 1, out = speaking ? u : 1 - u, side = speaking ? 0 : Math.PI;
        context.globalAlpha = .45 * Math.sin(Math.PI * u);
        context.lineWidth = 1.25;
        context.beginPath(); context.arc(cx, cy, size * (.58 + .26 * out), side - .42, side + .42); context.stroke();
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
    // A dock, a wake or a state change is drawn on its first frame.
    const orbChanges = new MutationObserver(wake);
    const element = host.querySelector(".jv-syn-orb");
    if (element) orbChanges.observe(element, { attributes: true });
    wake();
    return () => {
      stopped = true;
      cancelAnimationFrame(request);
      clearTimeout(timer);
      orbChanges.disconnect();
      document.removeEventListener("visibilitychange", wake);
    };
  }, [root, still]);
  return <canvas ref={canvas} className="jv-syn-wires" aria-hidden="true" />;
}
