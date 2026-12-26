import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { Plus } from "@phosphor-icons/react";
import { isInTable, selectedRect } from "prosemirror-tables";
import { insertColumnAt, insertRowAt } from "./note-doc/commands.mjs";
import { schema } from "./note-doc/index.mjs";
import type { NoteEditorApi } from "./NoteEditor";

type Bar = {
  key: string;
  kind: "column" | "row";
  /** Position of the table in the document, and where the new row or column goes. */
  pos: number;
  index: number;
  x: number;
  y: number;
  /** How far the guide runs across the table. */
  span: number;
  label: string;
};
type Measured = { pos: number; bars: Bar[]; left: number; top: number; right: number; bottom: number; headerBottom: number; firstRight: number };

const reach = 12;
const margin = 16;

const cellText = (cell: Element | undefined) => (cell?.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);

/** Reads where every table sits inside the editor, and one insert point for each boundary that may take a new row or column. */
function measure(api: NoteEditorApi): Measured[] {
  const { view, host } = api;
  const base = host.getBoundingClientRect();
  const found: Measured[] = [];
  view.state.doc.descendants((node, pos) => {
    if (node.type !== schema.nodes.table) return true;
    const wrap = view.nodeDOM(pos) as HTMLElement | null;
    const table = wrap?.querySelector("table");
    if (!wrap || !table || !table.rows.length) return false;
    const frame = wrap.getBoundingClientRect(), box = table.getBoundingClientRect();
    const rows = Array.from(table.rows), head = Array.from(rows[0].cells);
    const left = Math.max(box.left, frame.left) - base.left, right = Math.min(box.right, frame.right) - base.left;
    const top = box.top - base.top, bottom = box.bottom - base.top;
    const bars: Bar[] = [];
    // The header stays the first row, so the first insert point for a row is under it.
    head.forEach((cell, column) => {
      const edges = column === head.length - 1 ? [cell.getBoundingClientRect().left, cell.getBoundingClientRect().right] : [cell.getBoundingClientRect().left];
      edges.forEach((edge, step) => {
        const x = edge - base.left, index = column + step;
        if (x < left - 1 || x > right + 1) return;
        const name = cellText(head[Math.min(index, head.length - 1)]);
        const label = index < head.length
          ? `Insert column before ${name ? `“${name}”` : `column ${index + 1}`}`
          : `Insert column after ${name ? `“${name}”` : `column ${head.length}`}`;
        bars.push({ key: `${pos}:c${index}`, kind: "column", pos, index, x, y: top, span: bottom - top, label });
      });
    });
    rows.forEach((row, index) => {
      const next = index + 1, y = row.getBoundingClientRect().bottom - base.top;
      const first = cellText(row.cells[0]);
      const label = index === 0 ? "Insert row under the header" : `Insert row after row ${index}${first ? ` (“${first}”)` : ""}`;
      bars.push({ key: `${pos}:r${next}`, kind: "row", pos, index: next, x: left, y, span: right - left, label });
    });
    found.push({
      pos, bars, left, top, right, bottom,
      headerBottom: rows[0].getBoundingClientRect().bottom - base.top,
      firstRight: head[0].getBoundingClientRect().right - base.left,
    });
    return false;
  });
  return found;
}

/** The insert point the pointer is closest to, if it is at one. Where a row's and a column's reach overlap, the one whose + is nearer the pointer wins. */
function hotBar(table: Measured, x: number, y: number) {
  let best: Bar | undefined, distance = Infinity;
  for (const bar of table.bars) {
    const across = bar.kind === "column" ? Math.abs(x - bar.x) : Math.abs(y - bar.y);
    const along = bar.kind === "column"
      ? y >= table.top - margin && y <= table.headerBottom
      : x >= table.left - margin && x <= table.firstRight;
    if (!along || across > reach) continue;
    const button = bar.kind === "column" ? Math.hypot(x - bar.x, y - table.top) : Math.hypot(x - table.left, y - bar.y);
    if (button < distance) { best = bar; distance = button; }
  }
  return best;
}

/** Small + controls that show where a row or column would go, so a table grows without leaving the keyboard or the page. */
export function TableControls({ api }: { api: NoteEditorApi }) {
  const [tick, bump] = useReducer((n: number) => n + 1, 0);
  const [tables, setTables] = useState<Measured[]>([]);
  const [pointer, setPointer] = useState<{ x: number; y: number } | null>(null);
  const [inside, setInside] = useState(false);
  const watcher = useRef<ResizeObserver | null>(null);

  useEffect(() => api.subscribe(bump), [api]);

  useLayoutEffect(() => {
    setTables(measure(api));
    api.host.querySelectorAll(".jv-grid-wrap").forEach(wrap => watcher.current?.observe(wrap));
  }, [api, tick]);

  useEffect(() => {
    const host = api.host;
    const watch = new ResizeObserver(() => bump());
    watcher.current = watch;
    watch.observe(host);
    let frame = 0, latest: PointerEvent | null = null;
    const move = (event: PointerEvent) => {
      latest = event;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!latest) return;
        const base = host.getBoundingClientRect();
        const x = latest.clientX - base.left, y = latest.clientY - base.top;
        setPointer(before => before && Math.abs(before.x - x) < 1 && Math.abs(before.y - y) < 1 ? before : { x, y });
      });
    };
    const leave = () => { latest = null; setPointer(null); };
    const focus = () => setInside(host.contains(document.activeElement));
    const blur = () => setTimeout(focus, 0);
    const scrolled = () => bump();
    host.addEventListener("pointermove", move);
    host.addEventListener("pointerleave", leave);
    host.addEventListener("focusin", focus);
    host.addEventListener("focusout", blur);
    host.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", scrolled);
    return () => {
      cancelAnimationFrame(frame);
      watch.disconnect();
      watcher.current = null;
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerleave", leave);
      host.removeEventListener("focusin", focus);
      host.removeEventListener("focusout", blur);
      host.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", scrolled);
    };
  }, [api]);

  const { state } = api.view;
  const selected = inside && isInTable(state) ? selectedRect(state).tableStart - 1 : -1;
  const hovered = pointer ? tables.find(table => pointer.x >= table.left - margin && pointer.x <= table.right + margin && pointer.y >= table.top - margin && pointer.y <= table.bottom + margin) : undefined;
  const hot = hovered && pointer ? hotBar(hovered, pointer.x, pointer.y) : undefined;
  const shown = tables.filter(table => table === hovered || table.pos === selected);
  if (!shown.length) return null;

  const insert = (bar: Bar) => {
    const run = bar.kind === "column" ? insertColumnAt(bar.pos, bar.index) : insertRowAt(bar.pos, bar.index);
    run(api.view.state, api.view.dispatch);
    api.view.focus();
  };

  return <div className="jv-grid-adds" role="group" aria-label="Table controls">
    {shown.flatMap(table => table.bars.map(bar => <span key={bar.key} className={`jv-grid-add jv-grid-add--${bar.kind}${hot?.key === bar.key ? " is-hot" : ""}`} style={{ left: bar.x, top: bar.y }}>
      <span className="jv-grid-add__guide" style={bar.kind === "column" ? { height: bar.span } : { width: bar.span }} aria-hidden="true" />
      <button type="button" className="jv-grid-add__btn" aria-label={bar.label} title={bar.label}
        tabIndex={table.pos === selected ? 0 : -1}
        onMouseDown={event => event.preventDefault()}
        onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); api.view.focus(); } }}
        onClick={() => insert(bar)}>
        <span className="jv-grid-add__dot"><Plus size={11} weight="bold" aria-hidden="true" /></span>
      </button>
    </span>))}
  </div>;
}
