import { useEffect, useMemo, useState } from "react";
import { backdropToneGrid, backdropVeil, type BackdropToneGrid } from "@jarvis/contracts";
import { backdropMeanColor, backdropMeasureSize, backdropVeilPixels } from "../design/backdrop.mjs";

/** What a picture needs from the page in front of it: its proportions, its mean colour, and where it is light and where it is dark.
 *  A null grid means the picture could be shown but not measured, so a uniform cover is used instead. */
type Measured = { aspect: number; grid: BackdropToneGrid | null; tint: string | null };
export type Veil = { state: "pending" | "ready" | "failed"; aspect: number; mask: string | null; tint: string | null };
const pending: Veil = { state: "pending", aspect: 1, mask: null, tint: null };
const failed: Veil = { state: "failed", aspect: 1, mask: null, tint: null };

// Transparent areas are flattened onto the grey the backend flattens them onto, so a picture is measured as it will be stored.
const flat = "#808080";
function draw(source: CanvasImageSource, from: { width: number; height: number }, to: { width: number; height: number }) {
  const canvas = document.createElement("canvas");
  canvas.width = to.width; canvas.height = to.height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("No canvas.");
  context.fillStyle = flat;
  context.fillRect(0, 0, to.width, to.height);
  context.imageSmoothingQuality = "high";
  context.drawImage(source, 0, 0, from.width, from.height, 0, 0, to.width, to.height);
  return { canvas, context };
}

async function measure(url: string): Promise<Measured> {
  const image = new Image();
  image.src = url;
  await image.decode();
  const width = image.naturalWidth, height = image.naturalHeight;
  if (!(width > 0) || !(height > 0)) throw new Error("The picture has no size.");
  try {
    const target = backdropMeasureSize(width, height);
    // Halve until close to the target size, so every pixel of a large photograph counts in the average.
    let source: CanvasImageSource = image, size = { width, height };
    while (size.width >= 2 * target.width && size.height >= 2 * target.height) {
      const half = { width: Math.ceil(size.width / 2), height: Math.ceil(size.height / 2) };
      source = draw(source, size, half).canvas;
      size = half;
    }
    const { context } = draw(source, size, target);
    const pixels = context.getImageData(0, 0, target.width, target.height);
    return { aspect: width / height, grid: backdropToneGrid(pixels.data, pixels.width, pixels.height), tint: backdropMeanColor(pixels.data) };
  } catch {
    return { aspect: width / height, grid: null, tint: null };
  }
}

// A few pictures are kept so a window that comes back, or a change of display mode, does not measure again.
const held = new Map<string, Promise<Measured>>();
function measured(key: string, url: string) {
  const known = held.get(key);
  if (known) return known;
  const working = measure(url);
  held.set(key, working);
  working.catch(() => { if (held.get(key) === working) held.delete(key); });
  for (const [old] of held) { if (held.size <= 4) break; if (old !== key) held.delete(old); }
  return working;
}

function maskUrl(columns: number, rows: number, pixels: Uint8ClampedArray<ArrayBuffer>) {
  const canvas = document.createElement("canvas");
  canvas.width = columns; canvas.height = rows;
  canvas.getContext("2d")?.putImageData(new ImageData(pixels, columns, rows), 0, 0);
  return canvas.toDataURL("image/png");
}

/** How the picture at `url` is covered so text stays readable: measured once, then worked out again for each display mode.
 *  `key` names the picture (its revision, or the file being previewed) for the cache. */
export function useBackdropVeil(key: string | null, url: string | null, mode: "dark" | "light"): Veil {
  const [result, setResult] = useState<{ key: string; value: Measured | null } | null>(null);
  useEffect(() => {
    if (!key || !url) return;
    let live = true;
    measured(key, url).then(value => { if (live) setResult({ key, value }); }, () => { if (live) setResult({ key, value: null }); });
    return () => { live = false; };
  }, [key, url]);
  const current = result && result.key === key ? result : null;
  return useMemo(() => {
    if (!key || !url || !current) return pending;
    if (!current.value) return failed;
    const { aspect, grid, tint } = current.value;
    if (!grid) return { state: "ready", aspect, mask: null, tint };
    try {
      const veil = backdropVeil(grid, mode);
      return { state: "ready", aspect, mask: maskUrl(veil.columns, veil.rows, backdropVeilPixels(veil) as Uint8ClampedArray<ArrayBuffer>), tint };
    } catch {
      return { state: "ready", aspect, mask: null, tint };
    }
  }, [key, url, current, mode]);
}
