import { useId, useState } from "react";

export type Mark = "bars" | "line" | "area";
const colour = (index: number) => "var(--data-" + index + ")";

/** A small trend beside a figure. Gaps in the data stay gaps. */
export function Spark({ data, mark = "line", width = 44, height = 18, label }: { data: (number | null)[]; mark?: Mark; width?: number; height?: number; label: string }) {
  const known = data.filter((v): v is number => v !== null);
  if (known.length < 2) return null;
  const low = mark === "bars" ? 0 : Math.min(...known), high = Math.max(...known, low + 1e-9);
  const x = (i: number) => data.length === 1 ? width / 2 : 1 + i * (width - 2) / (data.length - 1);
  const y = (v: number) => height - 1.5 - (v - low) / (high - low) * (height - 3);
  if (mark === "bars") {
    const slot = width / data.length;
    return <svg className="jv-svg" width={width} height={height} role="img" aria-label={label}>
      {data.map((v, i) => v === null ? null : <rect key={i} x={i * slot + .5} width={Math.max(1, slot - 1)} y={Math.min(y(v), height - 1.5)} height={Math.max(1.5, height - y(v))} rx={1} fill={colour(1)} />)}
    </svg>;
  }
  const runs: string[] = [];
  let open = false;
  data.forEach((v, i) => { if (v === null) { open = false; return; } runs.push((open ? "L" : "M") + x(i).toFixed(1) + " " + y(v).toFixed(1)); open = true; });
  const last = data.map((v, i) => [v, i] as const).filter(([v]) => v !== null).at(-1)!;
  return <svg className="jv-svg" width={width} height={height} role="img" aria-label={label}>
    {mark === "area" && <path d={runs.join("") + "L" + x(last[1]).toFixed(1) + " " + height + "L" + x(data.findIndex(v => v !== null)).toFixed(1) + " " + height + "Z"} fill={colour(1)} opacity={.22} />}
    <path d={runs.join("")} fill="none" stroke={colour(1)} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    <circle cx={x(last[1])} cy={y(last[0]!)} r={2} fill={colour(1)} />
  </svg>;
}

export type Series = { name: string; colour: number; values: number[] };

function niceStep(max: number, ticks: number) {
  const raw = max / ticks, power = 10 ** Math.floor(Math.log10(raw || 1));
  return [1, 2, 2.5, 5, 10].map(m => m * power).find(step => step >= raw) ?? raw;
}

/** A time series with a value axis, gridlines, a unit and a readout on hover or keyboard focus. */
export function TimeChart({ series, labels, unit, mark, stacked, height = 132, label, format }: {
  series: Series[]; labels: string[]; unit: string; mark: Mark; stacked: boolean; height?: number; label: string; format: (value: number) => string;
}) {
  const id = useId();
  const [width, setWidth] = useState(0), [at, setAt] = useState<number | null>(null);
  const count = labels.length;
  const totals = labels.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0));
  const shown: Series[] = stacked || series.length === 1 ? series : [{ name: "Total", colour: 1, values: totals }];
  const top = Math.max(...(stacked || shown.length === 1 ? totals : shown.flatMap(s => s.values)), 0);
  const step = niceStep(top || 1, 3), max = Math.max(step, Math.ceil(top / step) * step);
  const left = 34, bottom = 18, pad = 6, plotW = Math.max(0, width - left - 4), plotH = height - bottom - pad;
  const slot = count ? plotW / count : 0;
  const y = (v: number) => pad + plotH - v / max * plotH;
  const cx = (i: number) => left + slot * (i + .5);
  const every = Math.max(1, Math.ceil(count / Math.max(1, Math.floor(plotW / 44))));
  const ticks: number[] = [];
  for (let v = 0; v <= max + step / 2; v += step) ticks.push(v);
  return <div className="jv-chart">
    <div className="jv-plot" onPointerLeave={() => setAt(null)}
      onPointerMove={e => { const box = e.currentTarget.getBoundingClientRect(); const i = Math.floor((e.clientX - box.left - left) / (slot || 1)); setAt(i >= 0 && i < count ? i : null); }}>
      <ResizeWatch onWidth={setWidth} />
      <svg className="jv-svg" width={width} height={height} role="img" aria-labelledby={id}>
        <title id={id}>{label}</title>
        {ticks.map(v => <g key={v}><line className={v ? "jv-grid" : "jv-base"} x1={left} x2={width - 4} y1={Math.round(y(v)) + .5} y2={Math.round(y(v)) + .5} />
          <text className="jv-tick" x={left - 6} y={y(v) + 4} textAnchor="end">{format(v)}</text></g>)}
        {labels.map((text, i) => i % every === 0 && <text key={i} className="jv-tick" x={cx(i)} y={height - 4} textAnchor="middle">{text}</text>)}
        {at !== null && mark !== "bars" && <line className="jv-cross" x1={cx(at)} x2={cx(at)} y1={pad} y2={pad + plotH} />}
        {mark === "bars" ? labels.map((_, i) => {
          let base = 0;
          const bar = Math.max(2, Math.min(18, slot - 3));
          return <g key={i} opacity={at === null || at === i ? 1 : .55}>{shown.map(s => {
            const v = s.values[i] ?? 0, from = base;
            base += v;
            return v > 0 && <rect key={s.name} x={cx(i) - bar / 2} width={bar} y={y(from + v)} height={Math.max(1, y(from) - y(from + v) - (from ? 1 : 0))} rx={1.5} fill={colour(s.colour)} />;
          })}</g>;
        }) : shown.map((s, index) => {
          const below = stacked ? shown.slice(0, index) : [];
          const value = (i: number) => (s.values[i] ?? 0) + below.reduce((sum, b) => sum + (b.values[i] ?? 0), 0);
          const line = labels.map((_, i) => (i ? "L" : "M") + cx(i).toFixed(1) + " " + y(value(i)).toFixed(1)).join("");
          return <g key={s.name}>
            {mark === "area" && count > 0 && <path d={line + "L" + cx(count - 1).toFixed(1) + " " + y(0) + "L" + cx(0).toFixed(1) + " " + y(0) + "Z"} fill={colour(s.colour)} opacity={stacked ? .3 : .2} />}
            <path d={line} fill="none" stroke={colour(s.colour)} strokeWidth={1.5} strokeLinejoin="round" />
            {at !== null && <circle className="jv-dot-mark" cx={cx(at)} cy={y(value(at))} r={3.5} fill={colour(s.colour)} />}
          </g>;
        })}
      </svg>
      {at !== null && <div className="jv-tip" style={{ opacity: 1, left: Math.min(Math.max(0, cx(at) + 10), Math.max(0, width - 150)), top: 4 }}>
        <div className="jv-tip__x">{labels[at]}</div>
        {shown.map(s => <div key={s.name}><i className="jv-key" style={{ "--c": colour(s.colour) } as React.CSSProperties} /><span>{s.name}</span><b>{format(s.values[at] ?? 0)}</b></div>)}
        {shown.length > 1 && <div className="is-total"><i /><span>Total</span><b>{format(totals[at])} {unit}</b></div>}
      </div>}
    </div>
    {shown.length > 1 && <div className="jv-legend">{shown.map(s => <span key={s.name}><i className="jv-key" style={{ "--c": colour(s.colour) } as React.CSSProperties} />{s.name}</span>)}</div>}
  </div>;
}

function ResizeWatch({ onWidth }: { onWidth: (width: number) => void }) {
  return <span hidden ref={node => {
    const host = node?.parentElement;
    if (!host) return;
    const observer = new ResizeObserver(() => onWidth(host.clientWidth));
    observer.observe(host);
    return () => observer.disconnect();
  }} />;
}
