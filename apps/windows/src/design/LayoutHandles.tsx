import { useEffect, useRef } from "react";
import { DotsSix, X } from "@phosphor-icons/react";
import { columns, snap } from "./panel-layout.mjs";

type Corner = "nw" | "ne" | "sw" | "se";
const corners: [Corner, string][] = [["nw", "top left"], ["ne", "top right"], ["sw", "bottom left"], ["se", "bottom right"]];
const arrows: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

export type LayoutActions = {
  title: string;
  size: string;
  move: (dx: number, dy: number, over?: string) => void;
  grow: (dw: number, dh: number, corner: Corner) => void;
  remove: () => void;
};

/** Keep the grip clear of the panel's own actions. Each pointer gesture uses the layout captured at pickup,
 * so panels that made room return to their old places as soon as the pointer moves on. */
export function LayoutHandles({ page, actions }: { page: string; actions: LayoutActions }) {
  const { title, size, move, grow, remove } = actions;
  const session = useRef<AbortController | null>(null);
  useEffect(() => () => session.current?.abort(), []);
  function adjust(dx: number, dy: number, corner?: Corner) {
    if (corner) grow(corner.endsWith("w") ? -dx : dx, corner.startsWith("n") ? -dy : dy, corner);
    else move(dx, dy);
  }
  function key(event: React.KeyboardEvent, corner?: Corner) {
    const by = arrows[event.key];
    if (by) { event.preventDefault(); adjust(by[0], by[1], corner); }
  }
  function start(event: React.PointerEvent<HTMLButtonElement>, corner?: Corner) {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    const panel = event.currentTarget.closest<HTMLElement>("[data-layout-panel], [data-widget]")!;
    const grid = panel.closest<HTMLElement>(".jv-layout-grid")!;
    const gap = parseFloat(getComputedStyle(grid).columnGap) || 0, column = (grid.clientWidth + gap) / columns - gap;
    const free = /^\d/.test(getComputedStyle(panel).gridRowStart);
    const origin = () => {
      const area = grid.getBoundingClientRect();
      return { x: area.left - grid.scrollLeft, y: area.top - grid.scrollTop };
    };
    const from = origin();
    session.current?.abort();
    const controller = new AbortController(), { signal } = controller;
    session.current = controller;
    panel.classList.add("is-moving");
    signal.addEventListener("abort", () => panel.classList.remove("is-moving"), { once: true });
    const end = () => controller.abort();
    window.addEventListener("pointermove", e => {
      if (e.pointerId !== event.pointerId) return;
      if (!corner && !free) {
        const over = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-layout-panel], [data-widget]");
        if (over && over !== panel && grid.contains(over)) move(0, 0, over.dataset.layoutPanel ?? over.dataset.widget);
        return;
      }
      const at = origin();
      const { dx, dy } = snap({ x: e.clientX - event.clientX + from.x - at.x, y: e.clientY - event.clientY + from.y - at.y, column, gap });
      adjust(dx, dy, corner);
    }, { signal });
    window.addEventListener("pointerup", end, { signal });
    window.addEventListener("pointercancel", end, { signal });
    window.addEventListener("blur", end, { signal });
  }
  return <>
    <div className="jv-panel-tools">
      <span className="jv-widget__dim">{size}</span>
      <button type="button" className="jv-widget__grip" aria-label={"Move " + title} title="Drag to move, or use the arrow keys"
        onPointerDown={event => start(event)} onKeyDown={event => key(event)}><DotsSix size={16} weight="bold" aria-hidden="true" /></button>
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Remove " + title + " from " + page} data-tip="Remove" onClick={remove}><X size={15} aria-hidden="true" /></button>
    </div>
    {corners.map(([id, name]) => <button type="button" key={id} className="jv-widget__size" data-corner={id}
      aria-label={"Resize " + title + " from the " + name + " corner, " + size} title="Drag to resize, or use the arrow keys"
      onPointerDown={event => start(event, id)} onKeyDown={event => key(event, id)} />)}
  </>;
}
