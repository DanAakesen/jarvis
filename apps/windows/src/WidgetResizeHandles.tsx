import { useEffect, useRef } from "react";
import { resizeEdges, resizedWidget, resizeLimits } from "../shared/resize.mjs";

type Size = { width: number; height: number };
type Context = {
  frame: Size & { x: number; y: number };
  area: Size & { x: number; y: number };
};
const names: Record<string, string> = {
  w: "left edge",
  e: "right edge",
  n: "top edge",
  s: "bottom edge",
  nw: "top left corner",
  ne: "top right corner",
  sw: "bottom left corner",
  se: "bottom right corner",
};

export function WidgetResizeHandles({
  edge,
  getContext,
  onChange,
}: {
  edge: Edge;
  getContext: () => Context;
  onChange: (size: Size, active: boolean) => void;
}) {
  const change = useRef(onChange);
  change.current = onChange;
  const session = useRef<{
    start: Size;
    current: Size;
    handle: string;
    x: number;
    y: number;
    limits: ReturnType<typeof resizeLimits>;
  } | null>(null);
  const finish = (cancel = false) => {
    const drag = session.current;
    if (!drag) return;
    session.current = null;
    change.current(cancel ? drag.start : drag.current, false);
  };
  useEffect(() => {
    const blur = () => finish();
    const escape = (event: KeyboardEvent) => {
      if (session.current && event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        finish(true);
      }
    };
    window.addEventListener("blur", blur);
    window.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("blur", blur);
      window.removeEventListener("keydown", escape, true);
      finish();
    };
  }, []);
  return (
    <>
      {resizeEdges[edge].map((handle: string) => (
        <button
          key={handle}
          type="button"
          className={`widget-resize resize-${handle}`}
          data-interactive
          aria-label={`Resize widget ${names[handle]}`}
          title="Drag to resize. Arrow keys adjust size; Shift takes larger steps."
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();
            const { frame, area } = getContext();
            const start = { width: frame.width, height: frame.height };
            session.current = {
              start,
              current: start,
              handle,
              x: event.screenX,
              y: event.screenY,
              limits: resizeLimits(frame, area, edge),
            };
            event.currentTarget.setPointerCapture(event.pointerId);
            change.current(start, true);
          }}
          onPointerMove={(event) => {
            const drag = session.current;
            if (!drag) return;
            drag.current = resizedWidget(
              drag.start,
              drag.handle,
              { x: event.screenX - drag.x, y: event.screenY - drag.y },
              edge,
              drag.limits,
            );
            change.current(drag.current, true);
          }}
          onPointerUp={(event) => {
            finish();
            if (event.currentTarget.hasPointerCapture(event.pointerId))
              event.currentTarget.releasePointerCapture(event.pointerId);
          }}
          onPointerCancel={() => finish()}
          onLostPointerCapture={() => finish()}
          onKeyDown={(event) => {
            if (!event.key.startsWith("Arrow")) return;
            event.preventDefault();
            event.stopPropagation();
            const { frame, area } = getContext();
            const amount = event.shiftKey ? 32 : 8;
            const delta = {
              x:
                event.key === "ArrowLeft"
                  ? -amount
                  : event.key === "ArrowRight"
                    ? amount
                    : 0,
              y:
                event.key === "ArrowUp"
                  ? -amount
                  : event.key === "ArrowDown"
                    ? amount
                    : 0,
            };
            change.current({ width: frame.width, height: frame.height }, true);
            change.current(
              resizedWidget(
                frame,
                handle,
                delta,
                edge,
                resizeLimits(frame, area, edge),
              ),
              false,
            );
          }}
        />
      ))}
    </>
  );
}
