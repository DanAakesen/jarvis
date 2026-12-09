import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";

export const tone = (index: number) => "var(--data-" + index + ")";
/** The same data colour at a lower strength, for ordered steps of one measure. */
export const shade = (index: number, share: number) => "color-mix(in oklab, var(--data-" + index + ") " + Math.round(share * 100) + "%, var(--surface))";
export const whole = (value: number) => Math.round(value).toLocaleString();
export const fixed = (digits: number) => (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });

function useWidth() {
  const ref = useRef<HTMLDivElement>(null), [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const watch = new ResizeObserver(() => setWidth(el.clientWidth));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  return [ref, width] as const;
}
function niceStep(range: number, ticks: number) {
  const raw = range / ticks, power = 10 ** Math.floor(Math.log10(raw || 1));
  return [1, 2, 2.5, 5, 10].map(m => m * power).find(step => step >= raw) ?? raw;
}

type Values = (number | null)[];
export type Layer =
  | { kind: "bars"; series: { name: string; colour: string; values: Values }[] }
  | { kind: "line"; name: string; colour: string; values: Values; area?: boolean }
  /** A short line across the column: a second measure on the days that have one. */
  | { kind: "tick"; name: string; colour: string; values: Values; none?: string }
  /** A dashed outline: what a column needs to reach. */
  | { kind: "outline"; name: string; values: Values }
  /** A bar between two values, such as bedtime to wake. */
  | { kind: "range"; name: string; colour: string; from: Values; to: Values };
type Mark = { name: string; on: (boolean | null)[]; yes: string; no: string };

/** A chart on one category axis: a value axis with its unit, gridlines, targets as dashed reference lines, zone bands,
 *  and the exact values of a column on hover or with the arrow keys. A missing value is a gap, never zero. */
export function Chart({ labels, axis, layers, unit, format = whole, goals = [], bands = [], marks, min = 0, max, step, flip, height = 176, label, picked, onPick, note, tickEvery }: {
  labels: string[]; axis?: string[]; layers: Layer[]; unit: string; format?: (value: number) => string; goals?: { value: number; label: string }[];
  bands?: { from: number; to: number; label: string; share: number }[]; marks?: Mark; min?: number | "auto"; max?: number; step?: number; flip?: boolean;
  height?: number; label: string; picked?: number | null; onPick?: (index: number) => void; note?: (index: number) => ReactNode; tickEvery?: number;
}) {
  const id = useId(), [ref, width] = useWidth(), [at, setAt] = useState<number | null>(null);
  const count = labels.length;
  const stack = (layer: Extract<Layer, { kind: "bars" }>, i: number) => layer.series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0);
  const all: number[] = [...goals.map(g => g.value), ...bands.flatMap(b => [b.from, b.to])];
  for (const layer of layers) {
    if (layer.kind === "bars") for (let i = 0; i < count; i++) all.push(stack(layer, i));
    else if (layer.kind === "range") all.push(...[...layer.from, ...layer.to].filter((v): v is number => v !== null));
    else all.push(...layer.values.filter((v): v is number => v !== null));
  }
  const top = max ?? Math.max(...all, 0), low = min === "auto" ? Math.min(...all, top) : min;
  const size = step ?? niceStep((top - low) || 1, 4), from = min === "auto" ? Math.floor(low / size) * size : low, to = Math.max(from + size, Math.ceil(top / size - 1e-9) * size);
  const left = Math.max(30, format(to).length * 6.4 + 12), right = bands.length ? 26 : 6, bottom = marks ? 32 : 20, pad = 8;
  const plotW = Math.max(0, width - left - right), plotH = height - bottom - pad, slot = count ? plotW / count : 0;
  const y = (v: number) => pad + (flip ? (v - from) : (to - v)) / (to - from) * plotH;
  const cx = (i: number) => left + slot * (i + .5), bar = Math.max(1.5, Math.min(26, slot * .74));
  const names = axis ?? labels, every = tickEvery ?? Math.max(1, Math.ceil(count / Math.max(1, Math.floor(plotW / 50))));
  const ticks: number[] = [];
  for (let v = from; v <= to + size / 2; v += size) ticks.push(v);
  const path = (values: Values) => { let open = false; return values.map((v, i) => { if (v === null) { open = false; return ""; } const d = (open ? "L" : "M") + cx(i).toFixed(1) + " " + y(v).toFixed(1); open = true; return d; }).join(""); };
  const shown = at ?? picked ?? null;
  const say = (v: number | null | undefined, none = "–") => v === null || v === undefined ? none : format(v) + (unit ? " " + unit : "");
  return <div className="jv-chart">
    <div ref={ref} className="jv-plot jv-hl-plot" tabIndex={0} role="group" aria-label={label + ". Use the arrow keys to read each value."} style={{ height }}
      onPointerLeave={() => setAt(null)} onBlur={() => setAt(null)}
      onPointerMove={e => { const box = e.currentTarget.getBoundingClientRect(), i = Math.floor((e.clientX - box.left - left) / (slot || 1)); setAt(i >= 0 && i < count ? i : null); }}
      onClick={() => { if (at !== null) onPick?.(at); }}
      onKeyDown={e => {
        if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault(); setAt(Math.max(0, Math.min(count - 1, (at ?? (e.key === "ArrowRight" ? -1 : count)) + (e.key === "ArrowRight" ? 1 : -1)))); }
        if (e.key === "Enter" && at !== null) onPick?.(at);
        if (e.key === "Escape") setAt(null);
      }}>
      {width > 0 && <svg className="jv-svg" width={width} height={height} role="img" aria-labelledby={id}>
        <title id={id}>{label}</title>
        {bands.map((band, i) => <g key={i}><rect x={left} width={plotW} y={Math.min(y(band.from), y(band.to))} height={Math.abs(y(band.from) - y(band.to))} fill="var(--accent)" opacity={band.share} />
          <text className="jv-tick" x={width - right + 6} y={(y(band.from) + y(band.to)) / 2 + 4}>{band.label}</text></g>)}
        {ticks.map(v => <g key={v}><line className={v === (flip ? to : from) ? "jv-base" : "jv-grid"} x1={left} x2={width - right} y1={Math.round(y(v)) + .5} y2={Math.round(y(v)) + .5} />
          <text className="jv-tick" x={left - 6} y={y(v) + 4} textAnchor="end">{format(v)}</text></g>)}
        {names.map((text, i) => i % every === 0 && <text key={i} className="jv-tick" x={cx(i)} y={height - (marks ? 4 : 5)} textAnchor="middle">{text}</text>)}
        {picked !== null && picked !== undefined && picked < count && <rect x={cx(picked) - slot / 2} width={slot} y={pad} height={plotH} fill="var(--accent-soft)" />}
        {shown !== null && <line className="jv-cross" x1={cx(shown)} x2={cx(shown)} y1={pad} y2={pad + plotH} />}
        {layers.map((layer, index) => {
          if (layer.kind === "bars") return <g key={index}>{labels.map((_, i) => {
            let base = 0;
            return <g key={i} opacity={shown === null || shown === i ? 1 : .6}>{layer.series.map(s => {
              const v = s.values[i] ?? 0, start = base;
              base += v;
              // A single series may go below zero, such as a day with more eaten than burned.
              if (v < 0 && layer.series.length === 1) return <rect key={s.name} x={cx(i) - bar / 2} width={bar} y={y(0)} height={Math.max(1, y(v) - y(0))} rx={1.5} fill={s.colour} opacity={.6} />;
              return v > 0 && <rect key={s.name} x={cx(i) - bar / 2} width={bar} y={y(start + v)} height={Math.max(1, y(start) - y(start + v) - (start ? 1 : 0))} rx={1.5} fill={s.colour} />;
            })}</g>;
          })}</g>;
          if (layer.kind === "range") return <g key={index}>{labels.map((_, i) => { const a = layer.from[i], b = layer.to[i]; return a !== null && b !== null && <rect key={i} x={cx(i) - bar / 2} width={bar} y={Math.min(y(a), y(b))} height={Math.max(2, Math.abs(y(b) - y(a)))} rx={2} fill={layer.colour} opacity={shown === null || shown === i ? 1 : .6} />; })}</g>;
          if (layer.kind === "outline") return <g key={index}>{layer.values.map((v, i) => v !== null && v > 0 && <rect key={i} className="jv-hl-need" x={cx(i) - bar / 2 + .5} width={Math.max(1, bar - 1)} y={y(v)} height={Math.max(1, y(from) - y(v))} rx={1.5} />)}</g>;
          if (layer.kind === "tick") return <g key={index}>{layer.values.map((v, i) => v !== null && <line key={i} x1={cx(i) - bar / 2 - 2} x2={cx(i) + bar / 2 + 2} y1={y(v)} y2={y(v)} stroke={layer.colour} strokeWidth={2} strokeLinecap="round" />)}</g>;
          const d = path(layer.values), first = layer.values.findIndex(v => v !== null), last = layer.values.reduce<number>((found, v, i) => v !== null ? i : found, -1);
          const lone = layer.values.map((v, i) => v !== null && (layer.values[i - 1] ?? null) === null && (layer.values[i + 1] ?? null) === null ? i : -1).filter(i => i >= 0);
          return <g key={index}>
            {layer.area && first >= 0 && !layer.values.slice(first, last + 1).includes(null) && <path d={d + "L" + cx(last).toFixed(1) + " " + y(flip ? to : from) + "L" + cx(first).toFixed(1) + " " + y(flip ? to : from) + "Z"} fill={layer.colour} opacity={.16} />}
            <path d={d} fill="none" stroke={layer.colour} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
            {lone.map(i => <circle key={i} cx={cx(i)} cy={y(layer.values[i]!)} r={2} fill={layer.colour} />)}
            {shown !== null && layer.values[shown] !== null && layer.values[shown] !== undefined && <circle className="jv-dot-mark" cx={cx(shown)} cy={y(layer.values[shown]!)} r={3.5} fill={layer.colour} />}
          </g>;
        })}
        {goals.map(goal => <g key={goal.label} data-goal={goal.value}><line className="jv-goal" x1={left} x2={width - right} y1={y(goal.value)} y2={y(goal.value)} />
          <text className="jv-tick jv-hl-goaltext" x={width - right - 2} y={y(goal.value) - 4} textAnchor="end">{goal.label}</text></g>)}
        {marks && marks.on.map((on, i) => on !== null && <circle key={i} className={on ? "jv-hl-on" : "jv-hl-off"} cx={cx(i)} cy={height - 22} r={Math.max(1.5, Math.min(3, slot / 3))} />)}
      </svg>}
      {shown !== null && shown < count && <div className="jv-tip" style={{ opacity: 1, left: Math.min(Math.max(0, cx(shown) + 10), Math.max(0, width - 190)), top: 4 }}>
        <div className="jv-tip__x">{labels[shown]}</div>
        {layers.flatMap(layer => layer.kind === "bars" ? [...layer.series.map(s => ({ name: s.name, colour: s.colour, text: say(s.values[shown]) })),
            ...(layer.series.length > 1 ? [{ name: "Total", colour: "", text: layer.series.some(s => s.values[shown] !== null && s.values[shown] !== undefined) ? say(stack(layer, shown)) : "–" }] : [])]
          : layer.kind === "range" ? [{ name: layer.name, colour: layer.colour, text: layer.from[shown] === null || layer.to[shown] === null ? "–" : format(layer.from[shown]!) + " – " + format(layer.to[shown]!) }]
          : [{ name: layer.name, colour: layer.kind === "outline" ? "" : layer.colour, text: say(layer.values[shown], layer.kind === "tick" ? layer.none : undefined) }])
          .map(row => <div key={row.name}><i className="jv-key" style={{ "--c": row.colour || "transparent" } as CSSProperties} /><span>{row.name}</span><b>{row.text}</b></div>)}
        {goals.map(goal => <div key={goal.label}><i className="jv-key is-goal" /><span>{goal.label}</span></div>)}
        {marks && marks.on[shown] !== null && <div><i className="jv-key" style={{ "--c": "transparent" } as CSSProperties} /><span>{marks.name}</span><b>{marks.on[shown] ? marks.yes : marks.no}</b></div>}
        {note?.(shown)}
      </div>}
    </div>
  </div>;
}

/** The legend of a chart: a key per series, with a figure where one is given. */
export function Legend({ items }: { items: { name: string; colour?: string; kind?: "line" | "need" | "goal" | "ring"; value?: string }[] }) {
  return <div className="jv-legend">{items.map(item => <span key={item.name}>
    <i className={"jv-key" + (item.kind === "goal" ? " is-goal" : item.kind === "line" ? " is-dash" : item.kind === "need" ? " jv-hl-keyneed" : item.kind === "ring" ? " jv-hl-keyring" : "")} style={{ "--c": item.colour } as CSSProperties} />{item.name}{item.value && <b>{item.value}</b>}</span>)}</div>;
}

/** One square per day in week columns, Monday at the top. The strength of the colour is the value (0 to 1);
 *  null is a day with nothing to show. Hover or focus a day for its figures; a day can be selected. */
export function DayGrid({ days, values, today, selected, onSelect, describe, weeks, label }: {
  days: string[]; values: (number | null)[]; today: string; selected?: string; onSelect?: (day: string) => void;
  describe: (index: number) => string; weeks?: (boolean | null)[]; label: string;
}) {
  const [at, setAt] = useState<number | null>(null);
  const offset = (new Date(days[0] + "T12:00:00").getDay() + 6) % 7, columns = Math.ceil((days.length + offset) / 7);
  const month = (day: string) => new Date(day + "T12:00:00").toLocaleDateString(undefined, { month: "short" });
  const heads = Array.from({ length: columns }, (_, c) => {
    const first = days[Math.max(0, c * 7 - offset)], before = c ? days[Math.max(0, (c - 1) * 7 - offset)] : "";
    return c && first.slice(0, 7) !== before.slice(0, 7) ? month(first) : "";
  });
  const column = at === null ? 0 : Math.floor((at + offset) / 7);
  return <div className="jv-hl-year" style={{ "--cols": columns } as CSSProperties} role="group" aria-label={label} onPointerLeave={() => setAt(null)}>
    <span />{heads.map((text, c) => <span key={c} className="jv-hl-year__m">{text}</span>)}
    {["Mon", "", "Wed", "", "Fri", "", "Sun"].map((name, r) => <span key={r} className="jv-hl-year__d" style={{ gridRow: r + 2 }}>{name}</span>)}
    {days.map((day, i) => {
      const v = values[i], cell = { gridColumn: Math.floor((i + offset) / 7) + 2, gridRow: (i + offset) % 7 + 2, "--v": v ?? 0 } as CSSProperties;
      const classes = "jv-hl-cell" + (v === null ? "" : " is-on") + (day === today ? " is-today" : "") + (day === selected ? " is-selected" : "");
      return onSelect ? <button type="button" key={day} className={classes} style={cell} aria-label={describe(i)} aria-pressed={day === selected}
        onPointerEnter={() => setAt(i)} onFocus={() => setAt(i)} onBlur={() => setAt(null)} onClick={() => onSelect(day)} />
        : <i key={day} className={classes} style={cell} role="img" aria-label={describe(i)} onPointerEnter={() => setAt(i)} />;
    })}
    {weeks && <><span className="jv-hl-year__d" style={{ gridRow: 9 }}>Week</span>{weeks.map((met, c) => met !== null && <i key={c} className={"jv-hl-week" + (met ? " is-met" : "")} style={{ gridColumn: c + 2, gridRow: 9 }} />)}</>}
    {at !== null && <div className="jv-tip jv-hl-year__tip" style={{ opacity: 1, [column > columns / 2 ? "right" : "left"]: "calc(" + (column > columns / 2 ? columns - column : column + 1) + " * (100% - 34px) / " + columns + " + " + (column > columns / 2 ? 4 : 38) + "px)", top: ((at + offset) % 7) * 12 + 4 } as CSSProperties}>{describe(at)}</div>}
  </div>;
}

/** A value against a scale with reference ticks, such as a lift as a multiple of body weight. */
export function Bullet({ value, max, ticks, label }: { value: number; max: number; ticks: number[]; label: string }) {
  return <span className="jv-hl-bullet" role="img" aria-label={label}><i style={{ width: Math.min(100, value / max * 100) + "%" }} />{ticks.map(t => <u key={t} style={{ left: t / max * 100 + "%" }} />)}</span>;
}

/** Parts of one whole on a single bar, each with its exact value in the legend beside it. */
export function Split({ parts, label }: { parts: { name: string; colour: string; value: number | null; text: string }[]; label: string }) {
  const known = parts.filter(part => part.value !== null && part.value > 0);
  return <div className="jv-col"><div className="jv-split" role="img" aria-label={label}>{known.map(part => <i key={part.name} style={{ "--v": part.value, "--c": part.colour } as CSSProperties} />)}</div>
    <Legend items={parts.filter(part => part.value !== null).map(part => ({ name: part.name, colour: part.colour, value: part.text }))} /></div>;
}
