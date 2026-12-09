import { useEffect, useId, useMemo, useRef, useState } from "react";
import { layoutFlow } from "./flow";

/** The colour of the nth largest group. Past the fourth, groups share the neutral "Other" colour. */
export const groupColour = (rank: number) => rank < 4 ? "var(--data-" + [1, 2, 3, 5][rank] + ")" : "var(--data-6)";
const key = (colour: string) => ({ "--c": colour }) as React.CSSProperties;

function useWidth() {
  const host = useRef<HTMLDivElement>(null), [width, setWidth] = useState(0);
  useEffect(() => {
    const el = host.current; if (!el) return;
    const watch = new ResizeObserver(() => setWidth(el.clientWidth));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  return [host, width] as const;
}

function niceStep(max: number, ticks: number) {
  const raw = max / ticks, power = 10 ** Math.floor(Math.log10(raw || 1));
  return [1, 2, 2.5, 5, 10].map(m => m * power).find(step => step >= raw) ?? raw;
}

export type Bucket = { at: number; label: string; tick: string; total: number; parts: number[] };

/** Cost per interval as stacked bars with a value axis, gridlines and the unit. Every bar is a button: it reads out
 *  its exact values on hover or focus and selects its interval when pressed. */
export function CostChart({ buckets, series, unit, format, selected, onSelect, height = 232, label }: {
  buckets: Bucket[]; series: { name: string; colour: string }[]; unit: string; format: (value: number) => string;
  selected: number | null; onSelect: (at: number | null) => void; height?: number; label: string;
}) {
  const id = useId();
  const [host, width] = useWidth(), [at, setAt] = useState<number | null>(null);
  const count = buckets.length;
  const top = Math.max(...buckets.map(b => b.total), 0);
  const step = niceStep(top || 1, 4), max = Math.max(step, Math.ceil(top / step) * step);
  const left = 46, right = 4, bottom = 20, pad = 24, plotW = Math.max(0, width - left - right), plotH = height - bottom - pad;
  const slot = count ? plotW / count : 0, bar = Math.max(1, Math.min(22, slot - Math.min(3, slot * .25)));
  const y = (v: number) => pad + plotH - v / max * plotH;
  const cx = (i: number) => left + slot * (i + .5);
  const every = Math.max(1, Math.ceil(count / Math.max(1, Math.floor(plotW / 54))));
  const ticks: number[] = [];
  for (let v = 0; v <= max + step / 2; v += step) ticks.push(v);
  const shown = at !== null && buckets[at] ? buckets[at] : null;
  return <div className="jv-plot" ref={host}>
    <svg className="jv-svg" width={width} height={height} role="img" aria-labelledby={id}>
      <title id={id}>{label}</title>
      <text className="jv-tick" x={left - 6} y={9} textAnchor="end">{unit}</text>
      {ticks.map(v => <g key={v}><line className={v ? "jv-grid" : "jv-base"} x1={left} x2={width - right} y1={Math.round(y(v)) + .5} y2={Math.round(y(v)) + .5} />
        <text className="jv-tick" x={left - 6} y={y(v) + 4} textAnchor="end">{format(v)}</text></g>)}
      {buckets.map((b, i) => i % every === 0 && <text key={b.at} className="jv-tick" x={cx(i)} y={height - 5} textAnchor="middle">{b.tick}</text>)}
      {buckets.map((b, i) => {
        let base = 0;
        return <g key={b.at} opacity={(selected === null || selected === b.at) && (at === null || at === i) ? 1 : .5}>{b.parts.map((v, part) => {
          const from = base;
          base += v;
          return v > 0 && <rect key={part} x={cx(i) - bar / 2} width={bar} y={y(from + v)} height={Math.max(1, y(from) - y(from + v) - (from && bar > 3 ? 1 : 0))} rx={bar > 4 ? 1.5 : 0} fill={series[part].colour} />;
        })}</g>;
      })}
    </svg>
    <div className="jv-usage-bars" style={{ left, right, top: pad, height: plotH }} onPointerLeave={() => setAt(null)}>
      {buckets.map((b, i) => <button type="button" key={b.at} aria-pressed={selected === b.at} aria-label={b.label + " · " + format(b.total) + " " + unit}
        onPointerEnter={() => setAt(i)} onFocus={() => setAt(i)} onBlur={() => setAt(null)} onClick={() => onSelect(selected === b.at ? null : b.at)} />)}
    </div>
    {shown && <div className="jv-tip" style={{ opacity: 1, left: Math.min(Math.max(0, cx(at!) + 14), Math.max(0, width - 190)), top: 4 }}>
      <div className="jv-tip__x">{shown.label}</div>
      {series.map((s, part) => shown.parts[part] > 0 && <div key={s.name}><i className="jv-key" style={key(s.colour)} /><span>{s.name}</span><b>{format(shown.parts[part])}</b></div>)}
      <div className="is-total"><i /><span>Total</span><b>{format(shown.total)} {unit}</b></div>
    </div>}
  </div>;
}

/** Where the value went, as bands through columns: band height is the value. Exact figures stand beside every node. */
export function FlowChart({ paths, heads, unit, format, colour, label }: {
  paths: { keys: string[]; value: number }[]; heads: string[]; unit: string; format: (value: number) => string; colour: (name: string) => string; label: string;
}) {
  const id = useId();
  const [host, width] = useWidth();
  const body = 228, head = 22, node = 6, room = 190;
  const flow = useMemo(() => layoutFlow(paths, body), [paths]);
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
