import { useEffect, useId, useMemo, useRef, useState } from "react";
import { niceStep } from "../design/charts";
import { layoutFlow } from "./flow";

/** The colour of the nth largest group. Past the fourth, groups share the neutral "Other" colour. */
export const groupColour = (rank: number) => rank < 4 ? "var(--data-" + [1, 2, 3, 5][rank] + ")" : "var(--data-6)";
const key = (colour: string) => ({ "--c": colour }) as React.CSSProperties;

function usePlotSize() {
  const host = useRef<HTMLDivElement>(null), [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = host.current; if (!el) return;
    const watch = new ResizeObserver(() => setSize({ width: el.clientWidth, height: el.clientHeight }));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  return [host, size.width, size.height] as const;
}

export type Bucket = { at: number; label: string; tick: string; total: number; parts: number[] };

/** How the cost per interval is drawn. */
export type CostType = "stacked" | "grouped" | "line" | "area";

/** Cost per interval with a value axis, gridlines and the unit: stacked or grouped bars, a line per group, or a
 *  stacked area. Every interval is a button: it reads out its exact values on hover or focus and selects its interval
 *  when pressed. */
export function CostChart({ buckets, series, unit, format, selected, onSelect, label, type = "stacked" }: {
  type?: CostType; buckets: Bucket[]; series: { name: string; colour: string }[]; unit: string; format: (value: number) => string;
  selected: number | null; onSelect: (at: number | null) => void; label: string;
}) {
  const id = useId();
  const [host, width, plotHeight] = usePlotSize(), [at, setAt] = useState<number | null>(null);
  const height = plotHeight || 232;
  const count = buckets.length;
  const apart = type === "grouped" || type === "line", used = series.map((_, part) => part).filter(part => buckets.some(b => b.parts[part] !== 0));
  // Credits are negative amounts: bars hang below the axis, so a net total is never mistaken for a total of charges.
  const values = buckets.flatMap(b => apart ? b.parts : [b.parts.reduce((sum, v) => v > 0 ? sum + v : sum, 0), b.parts.reduce((sum, v) => v < 0 ? sum + v : sum, 0), b.total]);
  const top = Math.max(...values, 0), lowest = Math.min(...values, 0);
  const step = niceStep((top - lowest) || 1, 4), max = Math.max(step, Math.ceil(top / step) * step), min = Math.floor(lowest / step) * step;
  const left = 46, right = 4, bottom = 20, pad = 24, plotW = Math.max(0, width - left - right), plotH = height - bottom - pad;
  const slot = count ? plotW / count : 0, bar = Math.max(1, Math.min(22, slot - Math.min(3, slot * .25)));
  const y = (v: number) => pad + (max - v) / (max - min) * plotH;
  const cx = (i: number) => left + slot * (i + .5);
  const every = Math.max(1, Math.ceil(count / Math.max(1, Math.floor(plotW / 54))));
  const ticks: number[] = [];
  for (let v = min; v <= max + step / 2; v += step) ticks.push(Math.abs(v) < step / 1e6 ? 0 : v);
  const shown = at !== null && buckets[at] ? buckets[at] : null;
  return <div className="jv-plot" ref={host}>
    <svg className="jv-svg" width={width} height={height} role="img" aria-labelledby={id}>
      <title id={id}>{label}</title>
      <text className="jv-tick" x={left - 6} y={9} textAnchor="end">{unit}</text>
      {ticks.map(v => <g key={v}><line className={v ? "jv-grid" : "jv-base"} x1={left} x2={width - right} y1={Math.round(y(v)) + .5} y2={Math.round(y(v)) + .5} />
        <text className="jv-tick" x={left - 6} y={y(v) + 4} textAnchor="end">{format(v)}</text></g>)}
      {buckets.map((b, i) => i % every === 0 && <text key={b.at} className="jv-tick" x={cx(i)} y={height - 5} textAnchor="middle">{b.tick}</text>)}
      {(type === "stacked" || type === "grouped") && buckets.map((b, i) => {
        let up = 0, down = 0;
        const wide = type === "grouped" ? bar / Math.max(1, used.length) : bar;
        return <g key={i} opacity={(selected === null || selected === b.at) && (at === null || at === i) ? 1 : .5}>{b.parts.map((v, part) => {
          const from = type === "grouped" ? 0 : v < 0 ? down : up, x = cx(i) - bar / 2 + (type === "grouped" ? used.indexOf(part) * wide : 0), w = Math.max(1, type === "grouped" && wide > 3 ? wide - 1 : wide);
          if (type !== "grouped") { if (v < 0) down += v; else up += v; }
          if (v === 0) return null;
          const gap = from && bar > 3 ? 1.5 : 0;
          return <rect key={part} className="jv-mark" x={x} width={w} y={Math.min(y(from), y(from + v)) + (v < 0 ? gap : 0)} height={Math.max(1, Math.abs(y(from) - y(from + v)) - gap)} rx={Math.min(2, w / 2)} fill={series[part].colour} />;
        })}</g>;
      })}
      {(type === "line" || type === "area") && count > 0 && used.map((part, n) => {
        // A stacked area stands on the groups below it; a line is the group's own value.
        const under = (i: number) => type === "area" ? used.slice(0, n).reduce((sum, below) => sum + buckets[i].parts[below], 0) : 0;
        const line = buckets.map((b, i) => (i ? "L" : "M") + cx(i).toFixed(1) + " " + y(under(i) + b.parts[part]).toFixed(1)).join("");
        const back = buckets.map((_, k) => "L" + cx(count - 1 - k).toFixed(1) + " " + y(under(count - 1 - k)).toFixed(1)).join("");
        return <g key={part + "-" + buckets.length} className="jv-stroke">
          {type === "area" && <path d={line + back + "Z"} fill={series[part].colour} opacity={.26} />}
          <path d={line} fill="none" stroke={series[part].colour} strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" />
          {(at !== null || count === 1) && <circle className="jv-dot-mark" cx={cx(at ?? 0)} cy={y(under(at ?? 0) + buckets[at ?? 0].parts[part])} r={3.5} fill={series[part].colour} />}
        </g>;
      })}
      {(type === "line" || type === "area") && at !== null && <line className="jv-cross" x1={cx(at)} x2={cx(at)} y1={pad} y2={pad + plotH} />}
    </svg>
    <div className="jv-usage-bars" style={{ left, right, top: pad, height: plotH }} onPointerLeave={() => setAt(null)}>
      {buckets.map((b, i) => <button type="button" key={b.at} aria-pressed={selected === b.at} aria-label={b.label + " · " + format(b.total) + " " + unit}
        onPointerEnter={() => setAt(i)} onFocus={() => setAt(i)} onBlur={() => setAt(null)} onClick={() => onSelect(selected === b.at ? null : b.at)} />)}
    </div>
    {shown && <div className="jv-tip" style={{ opacity: 1, left: Math.min(Math.max(0, cx(at!) + 14), Math.max(0, width - 190)), top: 4 }}>
      <div className="jv-tip__x">{shown.label}</div>
      {series.map((s, part) => shown.parts[part] !== 0 && <div key={s.name}><i className="jv-key" style={key(s.colour)} /><span>{s.name}</span><b>{format(shown.parts[part])}</b></div>)}
      <div className="is-total"><i /><span>Total</span><b>{format(shown.total)} {unit}</b></div>
    </div>}
  </div>;
}

/** Where the value went, as bands through columns: band height is the value. Exact figures stand beside every node. */
export function FlowChart({ paths, heads, unit, format, colour, label }: {
  paths: { keys: string[]; value: number }[]; heads: string[]; unit: string; format: (value: number) => string; colour: (name: string) => string; label: string;
}) {
  const id = useId();
  const [host, width, plotHeight] = usePlotSize();
  const head = 22, body = Math.max(100, plotHeight - head), node = 6, room = 190;
  const flow = useMemo(() => layoutFlow(paths, body), [paths, body]);
  const columns = heads.length;
  const x = (column: number) => columns < 2 ? 0 : column * Math.max(0, width - room - node) / (columns - 1);
  // Names sit beside their node; where nodes are thinner than a line of text the names move down so none overlap.
  const texts = new Map<(typeof flow.nodes)[number], number>();
  let deepest = body;
  for (let column = 0; column < columns; column++) {
    let previous = -14;
    for (const n of flow.nodes.filter(n => n.column === column)) {
      const at = Math.max(n.y + n.height / 2 + 4, previous + 14);
      texts.set(n, at); previous = at; deepest = Math.max(deepest, at + 6);
    }
  }
  const band = (x0: number, x1: number, y0: number, y1: number, h: number) => {
    const mid = (x0 + x1) / 2, t = Math.max(1, h);
    return "M" + x0 + " " + y0 + "C" + mid + " " + y0 + "," + mid + " " + y1 + "," + x1 + " " + y1 + "L" + x1 + " " + (y1 + t) + "C" + mid + " " + (y1 + t) + "," + mid + " " + (y0 + t) + "," + x0 + " " + (y0 + t) + "Z";
  };
  return <div className="jv-plot" ref={host}>
    <svg className="jv-svg jv-flow" width={width} height={head + deepest} role="img" aria-labelledby={id}>
      <title id={id}>{label}</title>
      {heads.map((text, column) => <text key={text} className="jv-tick" x={x(column)} y={11}>{text}</text>)}
      {width > 0 && <g transform={"translate(0 " + head + ")"}>
        {flow.links.map((link, i) => <path key={i} className="jv-flow__l" d={band(x(link.from.column) + node, x(link.to.column), link.y0, link.y1, link.height)} fill={colour(link.lead.name)}>
          <title>{link.from.name + " → " + link.to.name + " · " + format(link.value) + " " + unit}</title></path>)}
        {flow.nodes.map(n => <rect key={n.column + n.name} x={x(n.column)} y={n.y} width={node} height={Math.max(1, n.height)} rx={1.5} fill={n.column ? "var(--ink-muted)" : colour(n.name)} />)}
        {flow.nodes.map(n => <text key={n.column + n.name} className="jv-flow__t" x={x(n.column) + node + 6} y={texts.get(n)}>
          <tspan className="jv-flow__n">{n.name.length > 26 ? n.name.slice(0, 25) + "…" : n.name}</tspan>
          <tspan className="jv-flow__v" dx={7}>{format(n.value)} · {Math.round(100 * n.value / flow.total)}%</tspan></text>)}
      </g>}
    </svg>
  </div>;
}
