import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import {
  DEFAULT_PANE_WIDTH,
  MAX_PANE_WIDTH,
  MIN_PANE_WIDTH,
  dragPaneWidth,
  resizerProximity,
  startPaneDrag,
  stepPaneWidth,
} from "./pane-resize.mjs";

export type PaneSize = { width: number; setWidth: Dispatch<SetStateAction<number>> };

export function PaneResizer({ width, setWidth, label, onDrag }: PaneSize & { label: string; onDrag?: (dragging: boolean) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; grabOffset: number; startX: number; moved: boolean; lastWidth: number } | null>(null);
  const proximity = useRef(0);
  const onDragRef = useRef(onDrag);
  onDragRef.current = onDrag;
  const [dragging, setDragging] = useState(false);

  const setProximity = useCallback((value: number) => {
    if (proximity.current === value) return;
    proximity.current = value;
    ref.current?.style.setProperty("--resizer-proximity", String(value));
  }, []);

  const endDrag = useCallback(() => {
    if (!drag.current) return;
    drag.current = null;
    setDragging(false);
    onDragRef.current?.(false);
  }, []);

  useEffect(() => {
    const node = ref.current;
    const host = node?.closest(".desktop-columns");
    if (!node || !host) return;
    const clear = () => setProximity(0);
    const onMove = (event: Event) => {
      const e = event as PointerEvent;
      if (e.pointerType === "touch") return;
      const panel = node.parentElement;
      if (!panel) { clear(); return; }
      const rect = node.getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      setProximity(resizerProximity({
        clientX: e.clientX,
        clientY: e.clientY,
        seamX: panelRect.left,
        top: rect.top,
        bottom: rect.bottom,
      }));
    };
    host.addEventListener("pointermove", onMove, { passive: true });
    host.addEventListener("pointerleave", clear);
    window.addEventListener("blur", clear);
    return () => {
      host.removeEventListener("pointermove", onMove);
      host.removeEventListener("pointerleave", clear);
      window.removeEventListener("blur", clear);
      endDrag();
    };
  }, [endDrag, setProximity]);

  return <div
    ref={ref}
    role="separator"
    aria-label={label}
    tabIndex={0}
    aria-orientation="vertical"
    aria-valuenow={Math.round(width)}
    aria-valuemin={MIN_PANE_WIDTH}
    aria-valuemax={MAX_PANE_WIDTH}
    data-dragging={dragging ? "true" : undefined}
    className="side-panel-resizer"
    onPointerDown={e => {
      if (drag.current || (e.pointerType === "mouse" && e.button !== 0)) return;
      const panel = e.currentTarget.parentElement;
      if (!panel || !e.currentTarget.closest(".desktop-columns")) return;
      e.preventDefault();
      const { grabOffset } = startPaneDrag({ clientX: e.clientX, panelLeft: panel.getBoundingClientRect().left });
      drag.current = { pointerId: e.pointerId, grabOffset, startX: e.clientX, moved: false, lastWidth: width };
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* Synthetic events may lack an active pointer. */ }
      setDragging(true);
      onDragRef.current?.(true);
    }}
    onPointerMove={e => {
      const active = drag.current;
      if (!active || active.pointerId !== e.pointerId) return;
      if (!active.moved && e.clientX === active.startX) return;
      active.moved = true;
      const host = e.currentTarget.closest(".desktop-columns");
      if (!host) return;
      const bounds = host.getBoundingClientRect();
      const next = dragPaneWidth({
        clientX: e.clientX,
        grabOffset: active.grabOffset,
        containerRight: bounds.right,
        containerWidth: bounds.width,
      });
      if (next !== null && next !== active.lastWidth) {
        active.lastWidth = next;
        setWidth(next);
      }
    }}
    onPointerUp={e => {
      if (drag.current?.pointerId !== e.pointerId) return;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
      endDrag();
    }}
    onPointerCancel={e => {
      if (drag.current?.pointerId !== e.pointerId) return;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
      endDrag();
    }}
    onLostPointerCapture={endDrag}
    onDoubleClick={() => setWidth(DEFAULT_PANE_WIDTH)}
    onKeyDown={e => {
      const next = stepPaneWidth(width, e.key, e.shiftKey);
      if (next === null) return;
      e.preventDefault();
      if (next !== width) setWidth(current => stepPaneWidth(current, e.key, e.shiftKey) ?? current);
    }}
  />;
}
