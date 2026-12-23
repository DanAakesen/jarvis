import { useEffect, useRef } from "react";

type Rgb = [number, number, number];

function parseColor(raw: string, fallback: Rgb): Rgb {
  const value = raw.trim();
  const hex = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hex) {
    const d = hex[1].length === 3 ? hex[1].replace(/./g, c => c + c) : hex[1];
    return [parseInt(d.slice(0, 2), 16), parseInt(d.slice(2, 4), 16), parseInt(d.slice(4, 6), 16)];
  }
  const rgb = value.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  return rgb ? [Math.round(Number(rgb[1])), Math.round(Number(rgb[2])), Math.round(Number(rgb[3]))] : fallback;
}
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [0, 1, 2].map(i => Math.round(a[i] + (b[i] - a[i]) * t)) as Rgb;
const css = (c: Rgb, a = 1) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

type Palette = { light: boolean; page: Rgb; accent: Rgb; ink: Rgb; framed: boolean };

/** The still landscape: dust, rings, a scanline sun, layered ridges and a shore, all derived from the theme's page, accent and ink. */
function drawSky(ctx: CanvasRenderingContext2D, w: number, h: number, p: Palette) {
  let seed = 48;
  const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const { light, page, accent, ink } = p;
  const bright = mix(accent, [255, 224, 170], light ? 0.12 : 0.38);
  const deep = mix(accent, [150, 60, 40], 0.3);
  const ridgeDeep = light ? mix(accent, ink, 0.5) : accent;
  const X = w * 0.818, Y = h * (w < 555 ? 0.784 : 0.746), R = Math.min(h * 0.087, w * 0.078);
  const gain = light ? 1.5 : 1;
  ctx.clearRect(0, 0, w, h);
  for (let i = 0; i < 650; i++) {
    const x = r() * w, y = r() * h, s = r() ** 5 * 1.35 + 0.3;
    ctx.fillStyle = css(bright, Math.min(1, (0.03 + r() * 0.24 * (x / w)) * gain));
    ctx.fillRect(x, y, s, s);
  }
  ctx.lineWidth = 0.85;
  for (let j = 1; j < 5; j++) {
    ctx.setLineDash(j % 2 ? [1, 5] : []);
    ctx.strokeStyle = css(accent, Math.min(1, (0.093 / j) * gain));
    ctx.beginPath();
    ctx.arc(X, Y, R * (1 + j * 0.67), Math.PI * 1.08, Math.PI * 1.95);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  for (let i = 0; i < 3200; i++) {
    const a = r() * Math.PI * 2, rad = R * (1 + 3 * r() ** 2);
    ctx.fillStyle = css(accent, Math.min(1, 0.23 * Math.exp(1 - rad / R) * gain));
    ctx.fillRect(X + Math.cos(a) * rad, Y + Math.sin(a) * rad * 0.82, 0.9, 0.9);
  }
  ctx.save();
  ctx.beginPath();
  ctx.arc(X, Y, R, 0, Math.PI * 2);
  ctx.clip();
  for (let j = -R; j < R; j += 1.55) {
    ctx.fillStyle = css(mix(bright, deep, (j + R) / (2 * R)), 0.9 - (j / R) * 0.2);
    ctx.fillRect(X - R, Y + j, R * 2, 1.3 - (j / R) * 0.28);
  }
  ctx.restore();
  const tones = light ? [0.2, 0.3, 0.42, 0.56, 0.7] : [0.23, 0.17, 0.105, 0.063, 0.02];
  let ridge = 0;
  for (let j = 0; j < 5; j++) {
    ctx.fillStyle = css(mix(page, light ? ridgeDeep : accent, light ? tones[j] * 0.62 : tones[j]));
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let x = 0; x <= w; x += 2) {
      const u = x / w;
      ridge = 0.84 * ridge + 0.16 * (r() - 0.5);
      const y = Y + R * (-0.25 + j * 0.29 + 0.18 * Math.sin(u * 19 + j * 4) + 0.083 * Math.cos(u * 49 + j) + ridge * 0.48 - 1.6 * Math.max(0, u - 0.89) * 5 + (1 - u) * 0.74);
      const tree = j > 2 ? (0.1 + r() ** 3) * R * (0.04 + Math.abs(u - 0.8) * 0.21 + Math.max(0, u - 0.89) * 4) : 0;
      ctx.lineTo(x, y - tree);
      ctx.lineTo(x, y);
    }
    ctx.lineTo(w, h);
    ctx.fill();
  }
  const shore = Y + 0.88 * R;
  ctx.fillStyle = css(mix(page, light ? ridgeDeep : accent, light ? 0.26 : 0.005));
  ctx.fillRect(0, shore, w, h - shore);
  for (let i = 0; i < 2200; i++) {
    const t = r(), x = X + (r() - 0.5) * R * (0.6 + t * 3.4), y = shore + t * R * 1.8;
    ctx.fillStyle = css(bright, Math.min(1, 0.23 * r() * (1 - t) * gain));
    ctx.fillRect(x, y, r() * 8, 0.6);
  }
  // Type sits on the left, so the scene fades out behind it: into the page colour, or, over a chosen backdrop, to nothing.
  ctx.globalCompositeOperation = p.framed ? "destination-out" : "source-over";
  for (let x = 0; x < w * 0.75; x++) {
    ctx.globalAlpha = Math.max(0, 0.91 * (1 - (x / w) ** 4 * 3.16));
    ctx.fillStyle = css(page);
    ctx.fillRect(x, 0, 1, h);
  }
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
}

/**
 * The one living Horizon behind Manual, Interactive and Studio: a still layered landscape with an amber sun and a moving
 * dotted lake. It follows the theme, stills under Reduced Motion or with Background Motion off, and stops while hidden.
 */
export function HorizonField({ active, reduced, backgroundMotion, dimmed }: { active: boolean; reduced: boolean; backgroundMotion: boolean; dimmed?: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const sky = useRef<HTMLCanvasElement>(null);
  const lake = useRef<HTMLCanvasElement>(null);
  const live = useRef({ active, reduced, backgroundMotion });
  live.current = { active, reduced, backgroundMotion };

  useEffect(() => {
    const host = root.current, skyCanvas = sky.current, lakeCanvas = lake.current;
    const skyCtx = skyCanvas?.getContext("2d"), lakeCtx = lakeCanvas?.getContext("2d");
    if (!host || !skyCanvas || !lakeCanvas || !skyCtx || !lakeCtx) return;
    let palette: Palette = { light: false, page: [20, 18, 17], accent: [255, 180, 92], ink: [244, 241, 239], framed: false };
    let w = 0, h = 0, frame = 0, last = 0, drawnAt = 0;

    // A chosen colour or picture backdrop lies under the whole app, so the scene is built on it rather than on the page colour.
    const app = host.closest<HTMLElement>(".full-chat-app");
    const readTheme = () => {
      const styles = getComputedStyle(host.closest<HTMLElement>(".jv") ?? host);
      const light = document.documentElement.dataset.theme === "light";
      const base = app?.dataset.frameBase;
      palette = {
        light,
        framed: Boolean(base),
        page: parseColor(base || styles.getPropertyValue("--page"), light ? [247, 245, 244] : [20, 18, 17]),
        accent: parseColor(styles.getPropertyValue("--accent"), light ? [186, 116, 6] : [255, 180, 92]),
        ink: parseColor(styles.getPropertyValue("--ink"), light ? [29, 26, 23] : [244, 241, 239]),
      };
    };
    const size = (canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, cw: number, ch: number, dpr: number) => {
      canvas.width = Math.max(1, Math.round(cw * dpr));
      canvas.height = Math.max(1, Math.round(ch * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    // The lake is drawn in the bottom strip of the page, with the same y scale as the sky.
    const strip = () => h * 0.62;
    const drawLake = (now: number) => {
      lakeCtx.clearRect(0, 0, w, h - strip());
      const t = now * 0.00045, off = strip();
      const { accent, light } = palette;
      const energy = live.current.active ? 0.19 : 0.115;
      const dot = mix(accent, [255, 224, 170], light ? 0.05 : 0.3);
      lakeCtx.lineWidth = 0.72;
      for (let j = 0; j < 30; j++) {
        lakeCtx.strokeStyle = css(accent, Math.min(1, energy * (1 - j / 35) * (light ? 1.5 : 1)));
        lakeCtx.beginPath();
        let marks: number[] = [];
        for (let x = 0; x <= w; x += 3) {
          const u = x / w;
          const y = h * (0.845 + 0.035 * Math.sin(u * 7.9 + t + j * 0.051) + 0.016 * Math.sin(u * 16 - t * 0.6 + j * 0.11) + 0.0016 * j) - off;
          if (x) lakeCtx.lineTo(x, y); else lakeCtx.moveTo(x, y);
          if ((j * 79 + x) % 311 === 0) marks.push(x, y);
        }
        lakeCtx.stroke();
        lakeCtx.fillStyle = css(dot, light ? 0.8 : 0.6);
        for (let i = 0; i < marks.length; i += 2) lakeCtx.fillRect(marks[i], marks[i + 1], 1.7, 1.7);
      }
    };
    const render = () => {
      if (!w || !h) return;
      drawSky(skyCtx, w, h, palette);
      drawLake(drawnAt);
    };
    const moving = () => !document.hidden && !live.current.reduced && live.current.backgroundMotion && document.documentElement.dataset.motion !== "still";
    const tick = (now: number) => {
      frame = 0;
      if (now - last > 44) { last = now; drawnAt = now; drawLake(now); }
      if (moving()) frame = requestAnimationFrame(tick);
    };
    const sync = () => {
      if (moving()) { if (!frame) frame = requestAnimationFrame(tick); }
      else { if (frame) cancelAnimationFrame(frame); frame = 0; drawLake(drawnAt); }
    };
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = host.clientWidth; h = host.clientHeight;
      if (!w || !h) return;
      size(skyCanvas, skyCtx, w, h, dpr);
      size(lakeCanvas, lakeCtx, w, h - strip(), dpr);
      render();
    };
    readTheme();
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    const theme = new MutationObserver(() => { readTheme(); render(); sync(); });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-accent", "data-motion", "style"] });
    if (app) theme.observe(app, { attributes: true, attributeFilter: ["data-frame-base"] });
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      theme.disconnect();
      document.removeEventListener("visibilitychange", sync);
    };
  }, [reduced, backgroundMotion]);

  return <div ref={root} className="jv-ic-field" data-dimmed={dimmed || undefined} aria-hidden="true">
    <canvas ref={sky} className="jv-ic-field__sky" />
    <canvas ref={lake} className="jv-ic-field__lake" />
  </div>;
}
