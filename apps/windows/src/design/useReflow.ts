import { useLayoutEffect, useRef } from "react";
import { still } from "./motion";

type Place = { x: number; y: number; motion?: Animation };

/** Let the grid or list settle immediately for hit testing. Only the neighbours travel to their new places. */
export function useReflow<T extends HTMLElement>(content: unknown, selector = "[data-widget], [data-layout-panel]") {
  const root = useRef<T>(null);
  const previous = useRef(new Map<HTMLElement, Place>());
  useLayoutEffect(() => {
    const grid = root.current;
    const before = previous.current, after = new Map<HTMLElement, Place>();
    previous.current = after;
    if (!content || !grid || still()) {
      before.forEach(item => item.motion?.cancel());
      return;
    }
    const style = getComputedStyle(grid);
    const duration = 170 * (Number(style.getPropertyValue("--jv-motion")) || 1);
    const easing = style.getPropertyValue("--jv-ease").trim() || "ease-out";
    for (const el of grid.querySelectorAll<HTMLElement>(selector)) {
      after.set(el, { x: el.offsetLeft, y: el.offsetTop });
    }
    after.forEach((place, el) => {
      const was = before.get(el);
      if (!was) return;
      if (el.classList.contains("is-moving")) { was.motion?.cancel(); return; }
      if (was.x === place.x && was.y === place.y) { place.motion = was.motion; return; }
      // A quick second nudge starts where the previous animation has reached.
      const [x, y] = was.motion?.playState === "running" ? getComputedStyle(el).translate.split(" ").map(parseFloat) : [];
      was.motion?.cancel();
      const translate = (was.x - place.x + (x || 0)) + "px " + (was.y - place.y + (y || 0)) + "px";
      place.motion = el.animate([{ translate }, { translate: "0px 0px" }], { duration, easing });
    });
  }, [selector, content]);
  return root;
}
