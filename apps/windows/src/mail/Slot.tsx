import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { still } from "../design/motion";

/**
 * A box whose height is the only thing that moves. The height itself is a CSS transition on the Jarvis motion tokens, so a new
 * target (a step, Fit, Restore, a close) starts from wherever the box is now and a reversal never waits. With motion reduced
 * there is no transition and the height is simply set. `onShut` is called once the box has closed, or at once when it cannot animate.
 *
 * The first opening waits two animation frames, so what the row mounts (its content, laid out at its final size behind the closed
 * box) is painted before the clock of the slide starts; otherwise a slow first frame is spent inside the slide and the row jumps.
 * A close during that wait takes over at once.
 */
export function Slot({ height, closing = false, dragging = false, onShut, className = "", children, ...rest }: {
  height: number; closing?: boolean; dragging?: boolean; onShut?: () => void; className?: string; children: ReactNode;
} & Omit<React.HTMLAttributes<HTMLDivElement>, "children">) {
  const box = useRef<HTMLDivElement>(null);
  const started = useRef(false);
  const shut = useRef(onShut);
  shut.current = onShut;
  const closed = useRef(closing);
  closed.current = closing;
  const wanted = useRef(height);
  wanted.current = height;
  const frames = useRef<number[]>([]);
  const holding = useRef(false);
  const release = () => { frames.current.forEach(cancelAnimationFrame); frames.current = []; holding.current = false; };

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.setProperty("--mail-h", height + "px");
    if (!started.current) {
      started.current = true; el.style.height = "0px"; el.getBoundingClientRect();
      if (!closing && !still()) {
        holding.current = true;
        frames.current = [requestAnimationFrame(() => { frames.current = [requestAnimationFrame(() => { holding.current = false; frames.current = []; el.style.height = (closed.current ? 0 : wanted.current) + "px"; })]; })];
        return;
      }
    }
    if (holding.current && !closing) return;
    release();
    el.style.height = (closing ? 0 : height) + "px";
    if (closing && (still() || el.getBoundingClientRect().height === 0)) queueMicrotask(() => { if (closed.current) shut.current?.(); });
  }, [height, closing]);
  useEffect(() => release, []);

  return <div ref={box} className={"jv-mail-slot" + (dragging ? " is-dragging" : "") + (className ? " " + className : "")} {...rest}
    onTransitionEnd={event => { if (event.target === box.current && event.propertyName === "height" && closed.current) shut.current?.(); }}>{children}</div>;
}
