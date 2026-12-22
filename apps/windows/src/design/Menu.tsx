import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { menuPlace } from "../library/note-menu.mjs";

/** A floating menu anchored under its trigger, or opened at a point (a context menu: the anchor is then the row it belongs to). It is drawn at the top of the design-system scope so a panel never clips it. */
export function Menu({ anchor, point, label, width = 216, onClose, children }: { anchor: HTMLElement; point?: { x: number; y: number }; label: string; width?: number; onClose: () => void; children: ReactNode }) {
  const menu = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number }>();
  const host = anchor.closest<HTMLElement>(".jv") ?? document.body;
  useLayoutEffect(() => {
    const box = anchor.getBoundingClientRect(), frame = host.getBoundingClientRect();
    const height = menu.current?.offsetHeight ?? 0;
    if (point) { setPlace(menuPlace(point, { width, height }, frame)); return; }
    const below = box.bottom + 6 + height <= frame.bottom - 8;
    setPlace({
      left: Math.max(8, Math.min(box.right - width - frame.left, frame.width - width - 8)),
      top: (below ? box.bottom + 6 : Math.max(8, box.top - 6 - height)) - frame.top,
    });
  }, [anchor, host, width, point?.x, point?.y]);
  // A hidden menu cannot take focus, so the first row is focused once the menu is placed and shown, and not again when the parent redraws.
  const placed = !!place;
  useEffect(() => {
    if (placed) menu.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
  }, [placed]);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      // A context menu is not toggled by its row: a click on the row closes it like any other outside click.
      if (!menu.current?.contains(target) && (point || !anchor.contains(target))) onClose();
    };
    window.addEventListener("pointerdown", outside, true);
    return () => window.removeEventListener("pointerdown", outside, true);
  }, [anchor, onClose]);
  function keys(event: React.KeyboardEvent) {
    const rows = Array.from(menu.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []);
    const index = rows.indexOf(document.activeElement as HTMLElement);
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); anchor.focus(); }
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      rows[(index + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length]?.focus();
    } else if (event.key === "Tab") { onClose(); anchor.focus(); }
  }
  return createPortal(<div ref={menu} className="jv-float jv-menu jv-menu--placed" role="menu" aria-label={label} onKeyDown={keys}
    style={{ width, left: place?.left, top: place?.top, visibility: place ? "visible" : "hidden" }}>{children}</div>, host);
}

export function MenuRow({ icon, children, checked, onSelect, disabled }: { icon?: ReactNode; children: ReactNode; checked?: boolean; onSelect: () => void; disabled?: boolean }) {
  return <button type="button" className={"jv-menu-row" + (checked ? " is-active" : "")} role={checked === undefined ? "menuitem" : "menuitemradio"}
    aria-checked={checked} disabled={disabled} onClick={onSelect}>{icon}{children}</button>;
}
