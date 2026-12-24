import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChartBar, ChartLine, ChartScatter, Columns, GridNine, Stack, Triangle } from "@phosphor-icons/react";
import { Menu, MenuRow } from "./Menu";

// Every chart in the app is drawn here, with the marks of the Jarvis design system: bars with a square base and 2px
// rounded tops, 1.5px between stacked parts, 1.75px lines, and a fade under an area whose strength follows the
// Gradient setting. A missing value is a gap, never zero.

export const tone = (index: number) => "var(--data-" + index + ")";
/** The same data colour at a lower strength, for ordered steps of one measure. */
export const shade = (index: number, share: number) => "color-mix(in oklab, var(--data-" + index + ") " + Math.round(share * 100) + "%, var(--surface))";
/** The colours a single-series chart can be given: slots of the theme's chart set, so a choice follows the theme and
 *  the light or dark appearance. Slot 4 is the neutral one. Status colours are never offered. */
export const colourSlots = [1, 2, 3, 5, 4];
const slotNames: Record<number, string> = { 1: "Accent", 2: "Second colour", 3: "Third colour", 5: "Fourth colour", 4: "Neutral" };
/** The `data-swap` of an element whose charts trade the slot they are drawn in for the chosen one. The legend beside
 *  a chart follows, and a second series that had the chosen slot takes the other, so two series never share a colour. */
export const swap = (from: number, to: number | undefined) => to && to !== from && colourSlots.includes(to) ? Math.min(from, to) + "-" + Math.max(from, to) : undefined;
/** The row of colours in a chart's menu. */
export function Swatches({ now, onPick }: { now: number; onPick: (slot: number) => void }) {
  return <><div className="jv-menu-head">Colour</div>
    <div className="jv-swatches">{colourSlots.map(slot => <button type="button" key={slot} role="menuitemradio" aria-checked={slot === now} aria-label={slotNames[slot]} title={slotNames[slot]}
      style={{ "--swatch": tone(slot) } as CSSProperties} onClick={() => onPick(slot)} />)}</div></>;
}
export const whole = (value: number) => Math.round(value).toLocaleString();
export const fixed = (digits: number) => (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });

/** The size of an element, kept current. */
export function useBox() {
  const ref = useRef<HTMLDivElement>(null), [box, setBox] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const watch = new ResizeObserver(() => setBox(now => now.width === el.clientWidth && now.height === el.clientHeight ? now : { width: el.clientWidth, height: el.clientHeight }));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  return [ref, box] as const;
}
export function niceStep(range: number, ticks: number) {
  const raw = range / ticks, power = 10 ** Math.floor(Math.log10(raw || 1));
  return [1, 2, 2.5, 5, 10].map(m => m * power).find(step => step >= raw) ?? raw;
}

type Values = (number | null)[];
/** How one series is drawn. */
export type Mark = "bars" | "line" | "area" | "dots";
/** Every way a chart can be drawn. Stacked and grouped are for several series; heat is drawn by HeatDays. */
export type ChartType = Mark | "stacked" | "grouped" | "heat";
export const chartTypes: Record<ChartType, { name: string; icon: ReactNode }> = {
  bars: { name: "Bars", icon: <ChartBar size={16} aria-hidden="true" /> },
  stacked: { name: "Stacked bars", icon: <Stack size={16} aria-hidden="true" /> },
  grouped: { name: "Grouped bars", icon: <Columns size={16} aria-hidden="true" /> },
  line: { name: "Line", icon: <ChartLine size={16} aria-hidden="true" /> },
  area: { name: "Area", icon: <Triangle size={16} aria-hidden="true" /> },
  dots: { name: "Dots", icon: <ChartScatter size={16} aria-hidden="true" /> },
  heat: { name: "Heatmap", icon: <GridNine size={16} aria-hidden="true" /> },
};

/** The fade under an area. It is the only gradient in a chart, and the Gradient setting scales it. */
function Fade({ id, colour }: { id: string; colour: string }) {
  return <linearGradient id={id} x1={0} y1={0} x2={0} y2={1}>
    <stop offset={0} stopColor={colour} style={{ stopOpacity: "calc(.08 + var(--jv-gradient, .85) * .36)" } as CSSProperties} /><stop offset={1} stopColor={colour} stopOpacity={0} />
  </linearGradient>;
}

/** A small trend beside a figure, with no axis. Gaps in the data stay gaps. A line can carry the period before it, dashed. */
export function Spark({ data, mark = "line", width = 44, height = 18, label, compare, colour = tone(1), stretch, connect }: { data: (number | null)[]; mark?: Mark; width?: number; height?: number; label: string; compare?: (number | null)[]; colour?: string; /** Fill the width it is given. */ stretch?: boolean; /** Join readings across days without one, for a measure that is only read now and then. */ connect?: boolean }) {
  const id = useId();
  const known = data.filter((v): v is number => v !== null);
  if (known.length < 2) return null;
  const earlier = mark === "line" ? (compare ?? []).filter((v): v is number => v !== null) : [];
  const low = mark === "bars" || mark === "dots" ? Math.min(0, ...known) : Math.min(...known, ...earlier), high = Math.max(...known, ...earlier, low + 1e-9);
  const slot = width / data.length;
  const x = (i: number, count = data.length) => mark === "bars" || mark === "dots" ? (i + .5) * slot : 1 + i * (width - 2) / Math.max(1, count - 1);
  const y = (v: number) => height - 1.5 - (v - low) / (high - low) * (height - 3);
  const box = stretch ? { width: "100%", height, viewBox: "0 0 " + width + " " + height, preserveAspectRatio: "none" } : { width, height };
  const route = (values: (number | null)[]) => { let open = false; return values.map((v, i) => { if (v === null) { open &&= !!connect; return ""; } const d = (open ? "L" : "M") + x(i, values.length).toFixed(1) + " " + y(v).toFixed(1); open = true; return d; }).join(""); };
  if (mark === "bars") {
    const bar = Math.max(1, Math.min(26, slot - Math.max(1, slot * .22)));
    return <svg className="jv-svg" width={width} height={height} role="img" aria-label={label}>
      {data.map((v, i) => v === null ? null : <rect key={i} className="jv-mark" x={x(i) - bar / 2} width={bar} y={Math.min(y(v), height - 1.5)} height={Math.max(1.5, height - y(v))} rx={Math.min(2, bar / 2)} fill={colour} />)}
    </svg>;
  }
  if (mark === "dots") {
    const r = Math.max(1.25, Math.min(3, slot / 3.2));
    return <svg className="jv-svg" width={width} height={height} role="img" aria-label={label}>
      {data.map((v, i) => v === null ? null : <g key={i} className="jv-stroke"><line x1={x(i)} x2={x(i)} y1={height} y2={y(v)} stroke={colour} strokeWidth={1} opacity={.4} /><circle cx={x(i)} cy={Math.max(r, y(v))} r={r} fill={colour} /></g>)}
    </svg>;
  }
  const line = route(data);
  const last = data.map((v, i) => [v, i] as const).filter(([v]) => v !== null).at(-1)!;
  return <svg className="jv-svg" {...box} role="img" aria-label={label}>
    {mark === "area" && <><defs><Fade id={id} colour={colour} /></defs>
      <path className="jv-stroke" d={line + "L" + x(last[1]).toFixed(1) + " " + height + "L" + x(data.findIndex(v => v !== null)).toFixed(1) + " " + height + "Z"} fill={"url(#" + id + ")"} /></>}
    {earlier.length > 1 && <path d={route(compare!)} fill="none" stroke="var(--ink-faint)" strokeWidth={1} strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />}
    <path className="jv-stroke" d={line} fill="none" stroke={colour} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    {!stretch && <circle cx={x(last[1])} cy={y(last[0]!)} r={2} fill={colour} />}
  </svg>;
}

export type Layer =
  /** One column per label: its series stacked, or side by side when grouped. */
  | { kind: "bars"; series: { name: string; colour: string; values: Values }[]; grouped?: boolean }
  /** A line; with `base` it is stacked on those values. */
  | { kind: "line"; name: string; colour: string; values: Values; area?: boolean; base?: number[]; /** A comparison: thinner, dashed and neutral. */ dashed?: boolean;
      /** A measure in another unit, read on a second value axis at the right. */ side?: { unit: string; format?: (value: number) => string; /** The least range of the axis, so a figure that barely moves stays a calm line. */ least?: number } }
  /** A dot on a thin stem: the value without the weight of a bar. */
  | { kind: "dots"; name: string; colour: string; values: Values }
  /** A short line across the column: a second measure on the days that have one. */
  | { kind: "tick"; name: string; colour: string; values: Values; none?: string }
  /** A dashed outline: what a column needs to reach. */
  | { kind: "outline"; name: string; values: Values }
  /** A bar between two values, such as bedtime to wake. */
  | { kind: "range"; name: string; colour: string; from: Values; to: Values };
type Dots = { name: string; on: (boolean | null)[]; yes: string; no: string };

/** True while a page is in its edit mode: a click on a chart then opens its choice of type and colour, as on Home. */
export const ChartEditing = createContext(false);
const storage = "jarvis.windows.chart-types.v1", colourStorage = "jarvis.windows.chart-colours.v1";
function saved<T>(key: string): Record<string, T> {
  try { const value = JSON.parse(localStorage.getItem(key) ?? "{}"); return value && typeof value === "object" ? value : {}; } catch { return {}; }
}
/** Keeps one choice of a chart under its label; the chart's own way is not stored. */
function keep<T>(key: string, label: string, value: T, natural: T) {
  try { const all = saved<T>(key); if (value === natural) delete all[label]; else all[label] = value; localStorage.setItem(key, JSON.stringify(all)); } catch { /* The choice then lasts until the page closes. */ }
}
/** A drawing that is not a `Chart` (a grid of days, the small trends of a table) with the same choice of type and
 *  colour. In a page's edit mode a click on it opens the menu; the choice is kept on this PC under `label`. */
export function Pickable({ label, types = [], natural, slot = 1, children }: { label: string; types?: ChartType[]; natural?: ChartType; slot?: number; children: (type: ChartType | undefined) => ReactNode }) {
  const editing = useContext(ChartEditing), [menu, setMenu] = useState<HTMLElement | null>(null), close = useCallback(() => setMenu(null), []);
  const [chosen, setChosen] = useState(() => saved<ChartType>(storage)[label] as ChartType | undefined), [colour, setColour] = useState(() => saved<number>(colourStorage)[label] as number | undefined);
  const type = chosen && types.includes(chosen) ? chosen : natural, now = colour && colourSlots.includes(colour) ? colour : slot;
  return <><div className={"jv-pick" + (editing ? " is-pickable" : "")} data-swap={swap(slot, now)}
    onClickCapture={editing ? e => { e.preventDefault(); e.stopPropagation(); setMenu(menu ? null : e.target as HTMLElement); } : undefined}>{children(type)}</div>
    {menu && <Menu anchor={menu} label="Chart type and colour" width={190} onClose={close}>
      {types.length > 0 && <><div className="jv-menu-head">Chart type</div>
        {types.map(item => <MenuRow key={item} icon={chartTypes[item].icon} checked={item === type} onSelect={() => { setChosen(item); setMenu(null); keep(storage, label, item, natural); }}>{chartTypes[item].name}</MenuRow>)}</>}
      <Swatches now={now} onPick={next => { setColour(next); setMenu(null); keep(colourStorage, label, next, slot); }} />
    </Menu>}</>;
}
/** The first layer that can be drawn another way, and the ways it can. */
function convertible(layers: Layer[]) {
  const at = layers.findIndex(layer => layer.kind === "bars" || layer.kind === "dots" || layer.kind === "line" && !layer.base);
  if (at < 0) return null;
  const layer = layers[at] as Extract<Layer, { kind: "bars" | "dots" | "line" }>;
  const series = layer.kind === "bars" ? layer.series : [{ name: layer.name, colour: layer.colour, values: layer.values }];
  const natural: ChartType = layer.kind === "bars" ? series.length > 1 ? layer.grouped ? "grouped" : "stacked" : "bars" : layer.kind === "dots" ? "dots" : layer.area ? "area" : "line";
  return { at, series, natural, types: (series.length > 1 ? ["stacked", "grouped", "line", "area"] : ["bars", "line", "area", "dots"]) as ChartType[] };
}
/** A second value axis that shares the gridlines of the first: the smallest round step whose `lines` ticks hold every value. */
function sideAxis(values: number[], lines: number, least = 0) {
  const lowest = Math.min(...values), highest = Math.max(...values), spare = Math.max(0, least - (highest - lowest)) / 2;
  const low = lowest - spare, top = highest + spare, parts = Math.max(1, lines - 1), raw = ((top - low) || 1) / parts;
  for (let power = Math.floor(Math.log10(raw)) - 1; ; power++) for (const times of [1, 2, 5]) {
    const size = times * 10 ** power, from = Math.floor(low / size + 1e-9) * size;
    if (size >= raw - 1e-12 && from + size * parts >= top - 1e-9) return { from, size, to: from + size * parts };
  }
}
/** The same layers with the first convertible one drawn as `type`. */
function retype(layers: Layer[], type: ChartType | undefined): Layer[] {
  const found = convertible(layers);
  if (!found || !type || type === found.natural || !found.types.includes(type)) return layers;
  const { series } = found;
  let drawn: Layer[];
  if (series.length === 1) drawn = type === "line" || type === "area" ? [{ kind: "line", ...series[0], area: type === "area" }] : type === "dots" ? [{ kind: "dots", ...series[0] }] : [{ kind: "bars", series }];
  else if (type === "line") drawn = series.map(s => ({ kind: "line" as const, ...s }));
  else if (type === "area") {
    let base = series[0].values.map(() => 0);
    drawn = series.map(s => { const layer = { kind: "line" as const, ...s, area: true, base }; base = base.map((b, i) => b + (s.values[i] ?? 0)); return layer; });
  } else drawn = [{ kind: "bars", series, grouped: type === "grouped" }];
  return [...layers.slice(0, found.at), ...drawn, ...layers.slice(found.at + 1)];
}

/** A chart on one category axis: a value axis with its unit, gridlines, targets as dashed reference lines, zone bands,
 *  and the exact values of a column on hover or with the arrow keys. A missing value is a gap, never zero.
 *  `type` draws the main series another way. Without it the chart offers the choice itself, in a button that shows
 *  on hover or focus, and remembers it on this PC under the chart's label. A chart of one series offers its colour
 *  there too. `fill` takes the height of the parent. `compare` draws the same measure of the period before as a dashed
 *  neutral line, and `legend` a key per series whose figure is the latest value, or the one under the pointer. */
export function Chart({ compare, legend, labels, axis, layers: given, unit, format = whole, goals = [], bands = [], marks, min = 0, max, step, flip, height: fixedHeight = 176, fill, label, picked, onPick, note, tickEvery, type, choice = true, children }: {
  labels: string[]; axis?: string[]; layers: Layer[]; unit: string; format?: (value: number) => string; goals?: { value: number; label: string }[];
  bands?: { from: number; to: number; label: string; share: number }[]; marks?: Dots; min?: number | "auto"; max?: number; step?: number; flip?: boolean;
  height?: number; fill?: boolean; label: string; picked?: number | null; onPick?: (index: number) => void; note?: (index: number) => ReactNode; tickEvery?: number;
  type?: ChartType; choice?: boolean; children?: ReactNode; compare?: { name: string; values: Values } | null; legend?: boolean;
}) {
  const id = useId(), [ref, box] = useBox(), [at, setAt] = useState<number | null>(null);
  const [chosen, setChosen] = useState(() => saved<ChartType>(storage)[label] as ChartType | undefined), [menu, setMenu] = useState<HTMLElement | null>(null);
  const [colour, setColour] = useState(() => saved<number>(colourStorage)[label] as number | undefined);
  const closeMenu = useCallback(() => setMenu(null), []), editing = useContext(ChartEditing);
  const options = choice && !type ? convertible(given) : null;
  const current = options ? chosen && options.types.includes(chosen) ? chosen : options.natural : undefined;
  const main = retype(given, type ?? current);
  const layers: Layer[] = compare && compare.values.some(v => v !== null) ? [...main, { kind: "line", name: compare.name, colour: "var(--ink-faint)", values: compare.values, dashed: true }] : main;
  function choose(next: ChartType) { setChosen(next); setMenu(null); keep(storage, label, next, options!.natural); }
  // One series drawn in a colour of the theme's set can take another colour of that set.
  const own = options?.series.length === 1 ? Number(/^var\(--data-([1-5])\)$/.exec(options.series[0].colour)?.[1] ?? 0) : 0;
  const ownNow = own && colour && colourSlots.includes(colour) ? colour : own;
  function paint(next: number) { setColour(next); setMenu(null); keep(colourStorage, label, next, own); }
  const width = box.width, height = fill ? box.height : fixedHeight, count = labels.length;
  const stack = (layer: Extract<Layer, { kind: "bars" }>, i: number) => layer.series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0);
  const all: number[] = [...goals.map(g => g.value), ...bands.flatMap(b => [b.from, b.to])];
  for (const layer of layers) {
    if (layer.kind === "bars") for (let i = 0; i < count; i++) all.push(...(layer.grouped ? layer.series.map(s => s.values[i] ?? 0) : [stack(layer, i)]));
    else if (layer.kind === "range") all.push(...[...layer.from, ...layer.to].filter((v): v is number => v !== null));
    else if (layer.kind === "line" && layer.side) continue;
    else if (layer.kind === "line" && layer.base) layer.values.forEach((v, i) => all.push((v ?? 0) + layer.base![i]));
    else all.push(...layer.values.filter((v): v is number => v !== null));
  }
  const top = max ?? Math.max(...all, 0), low = min === "auto" ? Math.min(...all, top) : min;
  const size = step ?? niceStep((top - low) || 1, height < 120 ? 3 : 4), from = min === "auto" ? Math.floor(low / size) * size : low, to = Math.max(from + size, Math.ceil(top / size - 1e-9) * size);
  const ticks: number[] = [];
  for (let v = from; v <= to + size / 2; v += size) ticks.push(v);
  // Lines in another unit share the gridlines and get their own figures at the right, in the line's colour when there is one.
  const sided = layers.filter((layer): layer is Extract<Layer, { kind: "line" }> => layer.kind === "line" && !!layer.side), sideValues = sided.flatMap(layer => layer.values.filter((v): v is number => v !== null));
  const second = sideValues.length ? { ...sideAxis(sideValues, ticks.length, sided[0].side!.least), unit: sided[0].side!.unit, format: sided[0].side!.format ?? format, colour: sided.length === 1 ? sided[0].colour : undefined } : null;
  const sideText = (v: number) => second!.format(v) + (second!.unit.length === 1 ? second!.unit : "");
  // A chart with little room (a tile on Home) keeps its figures short, small and few, so nothing lies over anything else:
  // thousands as "6k", no text on the target line (the tile and the tooltip say it), and a day name wherever one fits.
  const small = width > 0 && (width < 280 || height < 130);
  const axisText = (v: number) => small && Math.abs(v) >= 1000 ? (Math.round(v / 100) / 10).toLocaleString() + "k" : format(v);
  const left = small ? Math.max(18, Math.max(...ticks.map(v => axisText(v).length)) * 5.6 + 8) : Math.max(30, format(to).length * 6.4 + 12), right = second ? Math.max(30, sideText(second.to).length * 6.4 + 12) : bands.length ? 26 : 6, bottom = marks ? 32 : 20, pad = 8;
  const plotW = Math.max(0, width - left - right), plotH = Math.max(0, height - bottom - pad), slot = count ? plotW / count : 0;
  const y = (v: number) => pad + (flip ? (v - from) : (to - v)) / (to - from) * plotH;
  const y2 = (v: number) => pad + (second!.to - v) / (second!.to - second!.from) * plotH;
  const cx = (i: number) => left + slot * (i + .5), bar = Math.max(1.5, Math.min(26, slot * .74));
  const names = axis ?? labels, every = tickEvery ?? Math.max(1, Math.ceil(count / Math.max(1, Math.floor(plotW / (small ? 32 : 50)))));
  // Figures on the value axis keep a line of space each: where the gridlines stand closer, every second or third one is named.
  let named = Math.max(1, Math.ceil(15 / Math.max(1, plotH / Math.max(1, ticks.length - 1))));
  // Two gridlines never carry the same figure: where rounding makes them read alike, fewer are named.
  const reads = (gap: number) => ticks.filter((_, i) => i % gap === 0).map(axisText);
  while (named < ticks.length && new Set(reads(named)).size < reads(named).length) named++;
  // Where a bar, a stem or an area stands: zero when it is on the axis, the bottom of the plot otherwise.
  const floor = y(flip ? to : Math.max(from, Math.min(to, 0)));
  const path = (values: Values, base?: number[], scale = y) => { let open = false; return values.map((v, i) => { if (v === null) { open = false; return ""; } const d = (open ? "L" : "M") + cx(i).toFixed(1) + " " + scale(v + (base?.[i] ?? 0)).toFixed(1); open = true; return d; }).join(""); };
  const shown = at ?? picked ?? null;
  const say = (v: number | null | undefined, none = "–", side?: { unit: string; format?: (value: number) => string }) => v === null || v === undefined ? none : (side?.format ?? format)(v) + ((side?.unit ?? unit) ? " " + (side?.unit ?? unit) : "");
  const sideOf = (layer: Layer) => layer.kind === "line" ? layer.side : undefined;
  const dim = (i: number) => shown === null || shown === i ? 1 : .6;
  // Marks arrive from left to right, the last one a quarter of a second after the first at the standard speed.
  const late = (i: number) => ({ animationDelay: "calc(" + Math.round(Math.min(18, 250 / Math.max(1, count)) * i) + "ms * var(--jv-motion))" }) as CSSProperties;
  // The figure a legend shows for a series: the column under the pointer, the latest reading otherwise.
  const latest = (values: Values) => { if (shown !== null) return values[shown] ?? null; for (let i = values.length - 1; i >= 0; i--) if (values[i] !== null && values[i] !== undefined) return values[i]; return null; };
  return <div className={"jv-chart" + (fill ? " jv-chart--fill" : "") + (small ? " is-small" : "")} data-swap={own ? swap(own, ownNow) : undefined}>
    <div ref={ref} className="jv-plot jv-hl-plot" tabIndex={0} role="group" aria-label={label + ". Use the arrow keys to read each value."} style={fill ? undefined : { height }}
      onPointerLeave={() => setAt(null)} onBlur={() => setAt(null)}
      onPointerMove={e => { const area = e.currentTarget.getBoundingClientRect(), i = Math.floor((e.clientX - area.left - left) / (slot || 1)); setAt(i >= 0 && i < count ? i : null); }}
      onClickCapture={editing && options ? e => { e.preventDefault(); e.stopPropagation(); setMenu(menu ? null : e.currentTarget); } : undefined}
      onClick={() => { if (at !== null) onPick?.(at); }}
      onKeyDown={e => {
        if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault(); setAt(Math.max(0, Math.min(count - 1, (at ?? (e.key === "ArrowRight" ? -1 : count)) + (e.key === "ArrowRight" ? 1 : -1)))); }
        if (e.key === "Enter" && at !== null) onPick?.(at);
        if (e.key === "Escape") setAt(null);
      }}>
      {width > 0 && height > 0 && <svg className="jv-svg" width={width} height={height} role="img" aria-labelledby={id}>
        <title id={id}>{label}</title>
        {bands.map((band, i) => <g key={i}><rect x={left} width={plotW} y={Math.min(y(band.from), y(band.to))} height={Math.abs(y(band.from) - y(band.to))} fill="var(--accent)" opacity={band.share} />
          <text className="jv-tick" x={width - right + 6} y={(y(band.from) + y(band.to)) / 2 + 4}>{band.label}</text></g>)}
        {ticks.map(v => <g key={v}><line className={v === (flip ? to : from) ? "jv-base" : "jv-grid"} x1={left} x2={width - right} y1={Math.round(y(v)) + .5} y2={Math.round(y(v)) + .5} />
          {(flip ? ticks.length - 1 - ticks.indexOf(v) : ticks.indexOf(v)) % named === 0 && <text className="jv-tick" x={left - (small ? 4 : 6)} y={y(v) + 4} textAnchor="end">{axisText(v)}</text>}</g>)}
        {second && ticks.map((v, i) => i % named === 0 && <text key={v} className="jv-tick" x={width - right + 6} y={y(v) + 4} style={second.colour ? { fill: second.colour } : undefined}>{sideText(second.from + i * second.size)}</text>)}
        {names.map((text, i) => i % every === 0 && <text key={i} className="jv-tick" x={cx(i)} y={height - (marks ? 4 : 5)} textAnchor="middle">{text}</text>)}
        {picked !== null && picked !== undefined && picked < count && <rect x={cx(picked) - slot / 2} width={slot} y={pad} height={plotH} fill="var(--accent-soft)" />}
        {shown !== null && <line className="jv-cross" x1={cx(shown)} x2={cx(shown)} y1={pad} y2={pad + plotH} />}
        {layers.map((layer, index) => {
          if (layer.kind === "bars") {
            const part = layer.grouped ? bar / layer.series.length : bar;
            return <g key={index}>{labels.map((_, i) => {
              let base = 0;
              return <g key={i} opacity={dim(i)}>{layer.series.map((s, n) => {
                const v = s.values[i] ?? 0, start = layer.grouped ? 0 : base, x = cx(i) - bar / 2 + (layer.grouped ? n * part + .5 : 0), w = Math.max(1, layer.grouped ? part - 1 : bar);
                base += v;
                // A single series may go below zero, such as a day with more eaten than burned.
                if (v < 0 && (layer.series.length === 1 || layer.grouped)) return <rect key={s.name} className="jv-mark is-down" x={x} width={w} y={y(0)} height={Math.max(1, y(v) - y(0))} rx={Math.min(2, w / 2)} fill={s.colour} opacity={.6} />;
                return v > 0 && <rect key={s.name} className="jv-mark" style={late(i)} x={x} width={w} y={y(start + v)} height={Math.max(1, (start ? y(start) : floor) - y(start + v) - (start ? 1.5 : 0))} rx={Math.min(2, w / 2)} fill={s.colour} />;
              })}</g>;
            })}</g>;
          }
          if (layer.kind === "range") return <g key={index}>{labels.map((_, i) => { const a = layer.from[i], b = layer.to[i]; return a !== null && b !== null && <rect key={i} x={cx(i) - bar / 2} width={bar} y={Math.min(y(a), y(b))} height={Math.max(2, Math.abs(y(b) - y(a)))} rx={2} fill={layer.colour} opacity={dim(i)} />; })}</g>;
          if (layer.kind === "outline") return <g key={index}>{layer.values.map((v, i) => v !== null && v > 0 && <rect key={i} className="jv-hl-need" x={cx(i) - bar / 2 + .5} width={Math.max(1, bar - 1)} y={y(v)} height={Math.max(1, y(from) - y(v))} rx={1.5} />)}</g>;
          if (layer.kind === "tick") return <g key={index}>{layer.values.map((v, i) => v !== null && <line key={i} x1={cx(i) - bar / 2 - 2} x2={cx(i) + bar / 2 + 2} y1={y(v)} y2={y(v)} stroke={layer.colour} strokeWidth={2} strokeLinecap="round" />)}</g>;
          if (layer.kind === "dots") {
            const r = Math.max(1.5, Math.min(4, slot / 3.2));
            return <g key={index}>{layer.values.map((v, i) => v !== null && <g key={i} className="jv-stroke" opacity={dim(i)}>
              <line x1={cx(i)} x2={cx(i)} y1={floor} y2={y(v)} stroke={layer.colour} strokeWidth={1.5} opacity={.4} /><circle cx={cx(i)} cy={y(v)} r={r} fill={layer.colour} /></g>)}</g>;
          }
          const scale = layer.side && second ? y2 : y;
          const d = path(layer.values, layer.base, scale), first = layer.values.findIndex(v => v !== null), last = layer.values.reduce<number>((found, v, i) => v !== null ? i : found, -1);
          const lone = layer.values.map((v, i) => v !== null && (layer.values[i - 1] ?? null) === null && (layer.values[i + 1] ?? null) === null ? i : -1).filter(i => i >= 0);
          const unbroken = first >= 0 && !layer.values.slice(first, last + 1).includes(null), peak = (i: number) => scale(layer.values[i]! + (layer.base?.[i] ?? 0));
          // The fade is for one series. Stacked areas are flat, so a part never reads as lighter where it is thicker.
          const under = layer.base ? layer.base.slice(first, last + 1).map((_, k) => "L" + cx(last - k).toFixed(1) + " " + y(layer.base![last - k]).toFixed(1)).join("") : "L" + cx(last).toFixed(1) + " " + floor + "L" + cx(first).toFixed(1) + " " + floor;
          return <g key={index + "." + layer.values.length}>
            {layer.area && unbroken && <><defs><Fade id={id + "f" + index} colour={layer.colour} /></defs>
              <path className="jv-stroke" d={d + under + "Z"} fill={layer.base ? layer.colour : "url(#" + id + "f" + index + ")"} opacity={layer.base ? .26 : 1} /></>}
            <path className="jv-stroke jv-line" d={d} fill="none" stroke={layer.colour} strokeWidth={layer.dashed ? 1.25 : 1.75} strokeDasharray={layer.dashed ? "4 3" : undefined} strokeLinejoin="round" strokeLinecap="round" />
            {lone.map(i => <circle key={i} cx={cx(i)} cy={peak(i)} r={2} fill={layer.colour} />)}
            {shown !== null && layer.values[shown] !== null && layer.values[shown] !== undefined && <circle className="jv-dot-mark" cx={cx(shown)} cy={peak(shown)} r={3.5} fill={layer.colour} />}
          </g>;
        })}
        {goals.map(goal => <g key={goal.label} data-goal={goal.value}><line className="jv-goal" x1={left} x2={width - right} y1={y(goal.value)} y2={y(goal.value)} />
          {!small && <text className="jv-tick jv-hl-goaltext" x={width - right - 2} y={y(goal.value) - 4 < pad + 8 ? y(goal.value) + 13 : y(goal.value) - 4} textAnchor="end">{goal.label}</text>}</g>)}
        {marks && marks.on.map((on, i) => on !== null && <circle key={i} className={on ? "jv-hl-on" : "jv-hl-off"} cx={cx(i)} cy={height - 22} r={Math.max(1.5, Math.min(3, slot / 3))} />)}
      </svg>}
      {shown !== null && shown < count && <div className="jv-tip" style={{ opacity: 1, left: Math.min(Math.max(0, cx(shown) + 10), Math.max(0, width - 190)), top: 4 }}>
        <div className="jv-tip__x">{labels[shown]}</div>
        {layers.flatMap(layer => layer.kind === "bars" ? [...layer.series.map(s => ({ name: s.name, colour: s.colour, text: say(s.values[shown]) })),
            ...(layer.series.length > 1 ? [{ name: "Total", colour: "", text: layer.series.some(s => s.values[shown] !== null && s.values[shown] !== undefined) ? say(stack(layer, shown)) : "–" }] : [])]
          : layer.kind === "range" ? [{ name: layer.name, colour: layer.colour, text: layer.from[shown] === null || layer.to[shown] === null ? "–" : format(layer.from[shown]!) + " – " + format(layer.to[shown]!) }]
          : [{ name: layer.name, colour: layer.kind === "outline" ? "" : layer.colour, text: say(layer.values[shown], layer.kind === "tick" ? layer.none : undefined, sideOf(layer)) }])
          .map(row => <div key={row.name}><i className="jv-key" style={{ "--c": row.colour || "transparent" } as CSSProperties} /><span>{row.name}</span><b>{row.text}</b></div>)}
        {goals.map(goal => <div key={goal.label}><i className="jv-key is-goal" /><span>{goal.label}</span></div>)}
        {marks && marks.on[shown] !== null && <div><i className="jv-key" style={{ "--c": "transparent" } as CSSProperties} /><span>{marks.name}</span><b>{marks.on[shown] ? marks.yes : marks.no}</b></div>}
        {note?.(shown)}
      </div>}
    </div>
    {options && current && <button type="button" className="jv-icon-btn jv-icon-btn--sm jv-chart__type" aria-label={"Chart type: " + chartTypes[current].name}
      title={own ? "Chart type and colour" : "Chart type"} aria-haspopup="menu" aria-expanded={!!menu} onClick={e => setMenu(menu ? null : e.currentTarget)}>{chartTypes[current].icon}</button>}
    {options && menu && <Menu anchor={menu} label="Chart type" width={190} onClose={closeMenu}>
      <div className="jv-menu-head">Chart type</div>
      {options.types.map(item => <MenuRow key={item} icon={chartTypes[item].icon} checked={item === current} onSelect={() => choose(item)}>{chartTypes[item].name}</MenuRow>)}
      {own > 0 && <Swatches now={ownNow} onPick={paint} />}
    </Menu>}
    {legend && <Legend items={layers.flatMap(layer => layer.kind === "bars" ? layer.series.map(s => ({ name: s.name, colour: s.colour, value: say(latest(s.values)) }))
      : layer.kind === "range" || layer.kind === "outline" ? [] : [{ name: layer.name, colour: layer.colour, kind: layer.kind === "line" && layer.dashed ? "line" as const : undefined, value: say(latest(layer.values), layer.kind === "tick" ? layer.none : undefined, sideOf(layer)) }])} />}
    {children}
  </div>;
}

/** The legend of a chart: a key per series, with a figure where one is given. */
export function Legend({ items }: { items: { name: string; colour?: string; kind?: "line" | "need" | "goal" | "ring"; value?: string }[] }) {
  return <div className="jv-legend">{items.map(item => <span key={item.name}>
    <i className={"jv-key" + (item.kind === "goal" ? " is-goal" : item.kind === "line" ? " is-dash" : item.kind === "need" ? " jv-hl-keyneed" : item.kind === "ring" ? " jv-hl-keyring" : "")} style={{ "--c": item.colour } as CSSProperties} />{item.name}{item.value && <b>{item.value}</b>}</span>)}</div>;
}

/** A ring of how much of a limit is used, with its figure in the middle. Without a share only the track is drawn. */
export function Dial({ share, over, label, children }: { share: number | null; over?: boolean; label: string; children: ReactNode }) {
  return <div className={"jv-dial" + (over ? " is-critical" : "")} role="img" aria-label={label}>
    <svg viewBox="0 0 120 120" aria-hidden="true"><circle cx="60" cy="60" r="54" pathLength="100" />
      {share !== null && share > 0 && <circle className="jv-dial__arc" cx="60" cy="60" r="54" pathLength="100" strokeDasharray={Math.min(100, share * 100) + " 100"} />}</svg>
    <div aria-hidden="true">{children}</div>
  </div>;
}

export type Series = { name: string; colour: number; values: number[] };

/** Several series over time, drawn the way the caller picked: stacked or grouped bars, lines, or a stacked area.
 *  Without `parts` the series are summed into one total. */
export function TimeChart({ series, labels, unit, type, parts, height = 132, label, format }: {
  series: Series[]; labels: string[]; unit: string; type: Exclude<ChartType, "heat">; parts: boolean; height?: number; label: string; format: (value: number) => string;
}) {
  const totals = labels.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0));
  const shown: Series[] = parts || series.length === 1 ? series : [{ name: "Total", colour: 1, values: totals }];
  return <Chart labels={labels} unit={unit} format={format} height={height} label={label} choice={false} type={shown.length > 1 ? type === "bars" ? "stacked" : type : type === "stacked" || type === "grouped" ? "bars" : type}
    legend={shown.length > 1} layers={[{ kind: "bars", series: shown.map(s => ({ name: s.name, colour: tone(s.colour), values: s.values })) }]} />;
}

/** One cell per day, its strength the value: where the high and low days fall. A day without a reading is hatched,
 *  so "no data" never reads as zero. The ends of the scale are written out. */
export function HeatDays({ data, labels, format, unit, label }: { data: (number | null)[]; labels: string[]; format: (value: number) => string; unit: string; label: string }) {
  const [at, setAt] = useState<number | null>(null);
  const known = data.filter((v): v is number => v !== null);
  if (!known.length) return null;
  const low = Math.min(...known), high = Math.max(...known);
  // More than two weeks are folded into rows of seven, so a weekday keeps its column.
  const columns = data.length > 14 ? 7 : data.length, lead = data.length > 14 ? (7 - data.length % 7) % 7 : 0;
  const say = (v: number | null) => v === null ? "no reading" : format(v) + (unit ? " " + unit : "");
  return <div className="jv-heat" role="group" aria-label={label} onPointerLeave={() => setAt(null)}>
    <div className="jv-heatgrid" style={{ gridTemplateColumns: "repeat(" + columns + ", minmax(0, 1fr))" }}>
      {Array.from({ length: lead }, (_, i) => <span key={"lead" + i} />)}
      {data.map((v, i) => <i key={i} className={v === null ? "is-miss" : undefined} role="img" aria-label={labels[i] + ": " + say(v)} title={labels[i] + " · " + say(v)}
        style={{ "--v": v === null ? 0 : high > low ? .18 + .82 * (v - low) / (high - low) : 1 } as CSSProperties} onPointerEnter={() => setAt(i)} />)}
    </div>
    <div className="jv-scale">{at === null ? <><span>{format(low)}</span><i /><i /><i /><i /><i /><span>{format(high)}{unit ? " " + unit : ""}</span></> : <span>{labels[at]} · <b>{say(data[at])}</b></span>}</div>
  </div>;
}
