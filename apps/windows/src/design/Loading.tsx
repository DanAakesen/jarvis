import { useEffect, useState } from "react";

/**
 * The one way the desktop shows that something is being read.
 *
 * The first time a card or section opens, `Loading` draws the outline of what is coming and lets it breathe. Every later
 * read keeps what is on screen: the caller puts `refreshLine` on the card's header and `refreshDim` on its content. Words
 * come only after five seconds ("Still loading…") or on failure (`Failed` in `Widget.tsx`). No "Loading…" rows.
 */
export type LoadShape = "rows" | "chart" | "tiles" | "table" | "text" | "form" | "graph";

/** The line that runs under a card's title while its content is read again. */
export const refreshLine = " jv-refresh";
/** What is on screen while it is read again: kept, dimmed. */
export const refreshDim = " jv-stale";

const widths = [62, 78, 48, 70, 56, 84, 44, 66];
// The outline of the Graph: a few points and the lines between them.
const points: [number, number, number][] = [[100, 60, 5], [62, 38, 3.5], [140, 34, 3.5], [48, 78, 3], [152, 82, 3.5], [96, 22, 2.5], [118, 96, 3], [26, 50, 2.5], [176, 56, 2.5], [78, 100, 2.5]];
const links = [[0, 1], [0, 2], [0, 4], [0, 6], [1, 3], [1, 5], [2, 5], [2, 8], [3, 7], [3, 9], [6, 9], [4, 8]];
const width = (i: number, by = 1) => ({ width: widths[i % widths.length]! * by + "%" });

/** True once a wait has lasted five seconds. Only then does a load say so in words. */
export function useSlow(waiting = true, after = 5000) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!waiting) return;
    const timer = window.setTimeout(() => setSlow(true), after);
    return () => window.clearTimeout(timer);
  }, [waiting, after]);
  return slow;
}

/** The outline of what is coming. `rows` is the number of rows, tiles or lines; `bare` leaves out the padding where the place has its own. */
export function Loading({ shape = "rows", rows = 3, bare }: { shape?: LoadShape; rows?: number; bare?: boolean }) {
  const slow = useSlow();
  const each = Array.from({ length: Math.max(1, rows) }, (_, i) => i);
  return <div className={"jv-loading jv-loading--" + shape + (bare ? " is-bare" : "")} role="status" aria-label={slow ? "Still loading" : "Loading"}>
    <div className="jv-loading__shape" aria-hidden="true">
      {shape === "chart" && <svg viewBox="0 0 200 80" preserveAspectRatio="none">
        {[8, 30, 52, 74].map(y => <line key={y} x1="0" x2="200" y1={y} y2={y} />)}
        <polyline points="0,58 22,50 44,54 66,36 88,42 110,26 132,34 154,20 176,28 200,14" />
      </svg>}
      {shape === "graph" && <svg viewBox="0 0 200 120">
        {links.map(([a, b]) => <line key={a + "-" + b} x1={points[a]![0]} y1={points[a]![1]} x2={points[b]![0]} y2={points[b]![1]} />)}
        {points.map(([x, y, r]) => <circle key={x + "-" + y} cx={x} cy={y} r={r} />)}
      </svg>}
      {shape === "tiles" && each.map(i => <span key={i} className="jv-ph-tile"><i className="jv-ph" style={{ width: "46%" }} /><i className="jv-ph jv-ph--lg" style={width(i)} /></span>)}
      {shape === "rows" && each.map(i => <span key={i} className="jv-ph-row"><i className="jv-ph jv-ph--dot" /><span><i className="jv-ph" style={width(i)} /><i className="jv-ph jv-ph--sm" style={width(i + 3, .55)} /></span></span>)}
      {shape === "table" && each.map(i => <span key={i} className="jv-ph-cells"><i className="jv-ph" style={width(i)} /><i className="jv-ph" style={width(i + 2, .8)} /><i className="jv-ph" style={width(i + 5, .7)} /><i className="jv-ph" style={width(i + 1, .6)} /></span>)}
      {shape === "text" && each.map(i => <i key={i} className="jv-ph" style={{ width: i === each.length - 1 && each.length > 1 ? "58%" : 100 - (i % 3) * 7 + "%" }} />)}
      {shape === "form" && each.map(i => <span key={i} className="jv-ph-field"><i className="jv-ph" style={width(i, .45)} /><i className="jv-ph jv-ph--control" /></span>)}
    </div>
    {slow && <p className="jv-loading__slow">Still loading…</p>}
  </div>;
}
