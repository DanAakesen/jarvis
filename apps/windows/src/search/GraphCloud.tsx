import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { mountCloud, type Cloud, type CloudData } from "./graph-cloud";

export type GraphCloudHandle = { turnTo(id: string): void; zoomBy(factor: number): void; home(): void };

/** The graph cloud on a canvas that fills its parent. The drawing is `graph-cloud.ts`; this keeps it in step with the page. */
export const GraphCloud = forwardRef<GraphCloudHandle, {
  data: CloudData; matches: Set<string> | null; hidden: Set<number>; selected: string; still: boolean; label: string; onPick(id: string | null): void;
}>(function GraphCloud({ data, matches, hidden, selected, still, label, onPick }, ref) {
  const canvas = useRef<HTMLCanvasElement>(null), cloud = useRef<Cloud | null>(null), pick = useRef(onPick);
  pick.current = onPick;
  const state = useRef({ matches, hidden, selected });
  state.current = { matches, hidden, selected };
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const made = mountCloud(el, data, { still, onPick: id => pick.current(id) });
    cloud.current = made;
    made.setHidden(state.current.hidden); made.setMatches(state.current.matches); made.select(state.current.selected);
    // The labels are drawn in the ink of the theme.
    const tone = () => { const ink = getComputedStyle(el).color.match(/\d+/g)?.map(Number) ?? [255, 255, 255]; el.toggleAttribute("data-light", ink[0] * .3 + ink[1] * .59 + ink[2] * .11 < 128); };
    tone();
    const theme = new MutationObserver(tone);
    theme.observe(document.documentElement, { attributes: true });
    return () => { theme.disconnect(); made.destroy(); cloud.current = null; };
  }, [data, still]);
  useEffect(() => { cloud.current?.setHidden(hidden); cloud.current?.setMatches(matches); }, [matches, hidden]);
  useEffect(() => { cloud.current?.select(selected); }, [selected]);
  useImperativeHandle(ref, () => ({
    turnTo: id => cloud.current?.select(id, true),
    zoomBy: factor => cloud.current?.zoomBy(factor),
    home: () => cloud.current?.home(),
  }), []);
  return <canvas ref={canvas} className="jv-graph__canvas" role="img" aria-label={label} />;
});
