import { useLayoutEffect, useRef } from "react";
import { figures, frame } from "./counting.mjs";
import { still } from "./motion";

/** A figure that counts up to its value when it arrives, and from the old value to the new one when it changes.
    The text is the caller's own; with motion off it is simply shown. */
export function Roll({ children }: { children: string | number }) {
  const text = String(children), node = useRef<HTMLSpanElement>(null), last = useRef<number[] | null>(null);
  useLayoutEffect(() => {
    const span = node.current, words = span?.firstChild, from = last.current, to = figures(text);
    if (!span || !words) return;
    words.nodeValue = text;
    if (!to.length || still() || (!from && span.closest("[data-returning=true]")) ||
        (from && from.length === to.length && from.every((value, index) => value === to[index]))) {
      last.current = to;
      return;
    }
    // The place the finished figure takes is kept while it counts, so nothing beside it moves.
    span.style.minWidth = span.getBoundingClientRect().width + "px";
    const began = performance.now(), length = (from ? 320 : 800) * (Number(getComputedStyle(span).getPropertyValue("--jv-motion")) || 1);
    let request = 0;
    const step = (now: number) => {
      const at = Math.min(1, (now - began) / length);
      words.nodeValue = frame(text, at, from);
      last.current = at < 1 ? figures(words.nodeValue) : to;
      if (at < 1) request = requestAnimationFrame(step); else span.style.minWidth = "";
    };
    words.nodeValue = frame(text, 0, from);
    request = requestAnimationFrame(step);
    return () => { cancelAnimationFrame(request); span.style.minWidth = ""; };
  }, [text]);
  return <span ref={node} className="jv-roll">{text}</span>;
}

/** A value that is a figure counts up; anything else (a dash, a mark-up of its own) is shown as it is. */
export const rolled = (value: React.ReactNode) => typeof value === "string" || typeof value === "number" ? <Roll>{value}</Roll> : value;
