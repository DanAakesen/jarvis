import { useState, type CSSProperties } from "react";
import { Legend, Pickable } from "../design/charts";

// The charts themselves are shared: see src/design/charts.tsx. This file holds the parts only Health draws.
export { Chart, Legend, fixed, shade, tone, whole, type Layer } from "../design/charts";

/** One square per day in week columns, Monday at the top. The strength of the colour is the value (0 to 1);
 *  null is a day with nothing to show. Hover or focus a day for its figures; a day can be selected. */
export function DayGrid({ pick = true, ...grid }: Parameters<typeof Days>[0] & { pick?: boolean }) {
  // In edit mode the grid offers its colour, unless the panel around it offers type and colour itself.
  return pick ? <Pickable label={grid.label}>{() => <Days {...grid} />}</Pickable> : <Days {...grid} />;
}
function Days({ days, values, today, selected, onSelect, describe, weeks, label }: {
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
  return <div className="jv-hl-year" style={{ "--cols": columns, maxWidth: columns < 20 ? columns * 24 + 32 : undefined } as CSSProperties} role="group" aria-label={label} onPointerLeave={() => setAt(null)}>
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
    {at !== null && <div className="jv-tip jv-hl-year__tip" style={{ opacity: 1, left: "auto", [column > columns / 2 ? "right" : "left"]: "calc(" + (column > columns / 2 ? columns - column : column + 1) + " * (100% - 34px) / " + columns + " + " + (column > columns / 2 ? 4 : 38) + "px)", top: ((at + offset) % 7) * 12 + 4 } as CSSProperties}>{describe(at)}</div>}
  </div>;
}

/** A value against a scale with reference ticks, such as a lift as a multiple of body weight. */
export function Bullet({ value, max, ticks, label }: { value: number; max: number; ticks: number[]; label: string }) {
  return <span className="jv-hl-bullet" role="img" aria-label={label}><i style={{ width: Math.min(100, value / max * 100) + "%" }} />{ticks.map(t => <u key={t} style={{ left: t / max * 100 + "%" }} />)}</span>;
}

/** A figure on a scale of named levels, the worst at the left and the best at the right. Every level has its status colour;
 *  the one the figure is in is lit and a marker shows how far into it the figure is. Under the bar: where each level starts. */
export function Levels({ names, tones, index, share, cuts, titles, label }: { names: string[]; tones: ("positive" | "caution" | "critical")[]; index: number; share: number; cuts: string[]; titles: string[]; label: string }) {
  return <div className="jv-hl-levels" role="img" aria-label={label}>
    <div className="jv-hl-levels__bar">{names.map((name, i) => <i key={name} className={"is-" + tones[i] + (i === index ? " is-now" : "")} title={titles[i]} />)}<b style={{ left: share * 100 + "%" }} /></div>
    <div className="jv-hl-levels__cuts" aria-hidden="true">{cuts.map((text, i) => <span key={i} style={{ left: (i + 1) / names.length * 100 + "%" }}>{text}</span>)}</div>
  </div>;
}

/** Parts of one whole on a single bar, each with its exact value in the legend beside it. */
export function Split({ parts, label }: { parts: { name: string; colour: string; value: number | null; text: string }[]; label: string }) {
  const known = parts.filter(part => part.value !== null && part.value > 0);
  return <div className="jv-col"><div className="jv-split" role="img" aria-label={label}>{known.map(part => <i key={part.name} style={{ "--v": part.value, "--c": part.colour } as CSSProperties} />)}</div>
    <Legend items={parts.filter(part => part.value !== null).map(part => ({ name: part.name, colour: part.colour, value: part.text }))} /></div>;
}
