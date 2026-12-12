import { Children, Fragment, cloneElement, isValidElement, useRef, useState, useSyncExternalStore, type CSSProperties, type DragEvent, type MouseEvent, type PointerEvent, type ReactElement, type ReactNode } from "react";
import { chooseDensity, densities, readDensity, watchDensity } from "./density.mjs";
import { Check, Columns as ColumnsIcon } from "@phosphor-icons/react";
import { Menu, MenuRow } from "./Menu";
import { arrange, moveColumn, readColumns, writeColumns, type ColumnChoice } from "./table-columns.mjs";

type Props = Record<string, unknown> & { children?: ReactNode };
type Cell = ReactElement<Props>;
const flat = (children: ReactNode): ReactNode[] => Children.toArray(children).flatMap(child => isValidElement<Props>(child) && child.type === Fragment ? flat(child.props.children) : [child]);
const text = (node: ReactNode): string => node == null || typeof node === "boolean" ? "" : typeof node === "string" || typeof node === "number" ? String(node)
  : Array.isArray(node) ? node.map(text).join("") : isValidElement<Props>(node) ? text(node.props.children) : "";
const cellsOf = (row: Cell) => flat(row.props.children).filter(isValidElement) as Cell[];
const span = (cell: Cell) => Number(cell.props.colSpan ?? 1) || 1;

/** A table whose columns the owner arranges: drag a header's right edge to resize, drag a header onto another to move it, and
 *  pick the columns to show from the menu at the right end of the header row (or a right click on any header). The menu hangs
 *  on the table, not on its button: the button belongs to the last column, which a choice can replace. The choice is kept per table on this PC.
 *  It takes one `<table>` with a header row and rows written as `<tr>` with one cell per column; a row with a single cell
 *  across the table (a group heading) stays as it is. A table it cannot read is shown unchanged. */
export function Columns({ id, children }: { id: string; children: ReactElement<Props> }) {
  const [choice, setChoice] = useState<ColumnChoice>(() => readColumns(id)), [menu, setMenu] = useState<{ x: number; y: number } | null>(null), [over, setOver] = useState("");
  const density = useSyncExternalStore(watchDensity, readDensity);
  const dragged = useRef(""), table = useRef<HTMLTableElement>(null);
  const save = (next: ColumnChoice) => { setChoice(next); writeColumns(id, next); };
  const sections = flat(children.props.children).filter(isValidElement) as Cell[];
  const head = sections.find(part => part.type === "thead"), headRow = head && (flat(head.props.children).filter(isValidElement) as Cell[])[0];
  const heads = headRow ? cellsOf(headRow) : [];
  const rowsOf = (part: Cell) => flat(part.props.children).filter(isValidElement) as Cell[];
  const whole = (row: Cell) => { const cells = cellsOf(row); return cells.length === 1 && span(cells[0]) > 1; };
  const readable = heads.length > 1 && heads.every(cell => cell.type === "th" && span(cell) === 1) && sections.every(part => part === head || part.type !== "tbody" && part.type !== "tfoot"
    || rowsOf(part).every(row => row.type === "tr" && (whole(row) || cellsOf(row).length === heads.length && cellsOf(row).every(cell => span(cell) === 1))));
  if (!readable) return children;

  const seen = new Map<string, number>();
  const keys = heads.map((cell, i) => { const name = text(cell.props.children).trim() || "#" + (i + 1), n = seen.get(name) ?? 0; seen.set(name, n + 1); return n ? name + " " + (n + 1) : name; });
  const names = keys.map((key, i) => key.startsWith("#") ? (i === keys.length - 1 ? "Actions" : "Column " + (i + 1)) : key);
  const shown = arrange(keys, choice), sized = shown.some(key => choice.widths[key] > 0);
  const pick = (cells: Cell[]) => shown.map(key => cells[keys.indexOf(key)]);

  /** Dragging a header's edge: every column takes the width it has now, so only the dragged one changes. */
  function resize(event: PointerEvent<HTMLElement>, key: string) {
    event.preventDefault(); event.stopPropagation();
    const cells = [...(table.current?.querySelectorAll<HTMLElement>("thead th") ?? [])];
    const widths = Object.fromEntries(shown.map((name, i) => [name, Math.round(cells[i]?.getBoundingClientRect().width ?? 80)]));
    const start = event.clientX, from = widths[key], grip = event.currentTarget;
    grip.setPointerCapture(event.pointerId);
    let last = choice;
    const move = (e: globalThis.PointerEvent) => { last = { ...choice, widths: { ...choice.widths, ...widths, [key]: Math.max(40, Math.min(900, from + e.clientX - start)) } }; setChoice(last); };
    const end = () => { grip.removeEventListener("pointermove", move); grip.removeEventListener("pointerup", end); grip.removeEventListener("pointercancel", end); writeColumns(id, last); };
    grip.addEventListener("pointermove", move); grip.addEventListener("pointerup", end); grip.addEventListener("pointercancel", end);
  }
  const header = (cell: Cell, key: string, last: boolean) => cloneElement(cell, {
    draggable: true, "data-col": key, "data-over": over === key && dragged.current !== key ? "" : undefined,
    onDragStart: (event: DragEvent<HTMLElement>) => { if ((event.target as HTMLElement).closest(".jv-col__grip, .jv-col__menu")) { event.preventDefault(); return; } dragged.current = key; event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", key); },
    onDragOver: (event: DragEvent<HTMLElement>) => { if (dragged.current) { event.preventDefault(); if (over !== key) setOver(key); } },
    onDragEnd: () => { dragged.current = ""; setOver(""); },
    onContextMenu: (event: MouseEvent<HTMLElement>) => { event.preventDefault(); setMenu({ x: event.clientX, y: event.clientY }); },
    onDrop: (event: DragEvent<HTMLElement>) => { event.preventDefault(); const from = dragged.current; dragged.current = ""; setOver(""); if (from && from !== key) save(moveColumn(keys, choice, from, key)); },
  }, cell.props.children,
    <span key="grip" className="jv-col__grip" role="separator" aria-orientation="vertical" aria-label={"Resize " + names[keys.indexOf(key)]} onPointerDown={event => resize(event, key)} onClick={event => event.stopPropagation()} />,
    last && <button key="menu" type="button" className="jv-col__menu" aria-label="Choose columns" title="Columns" aria-haspopup="menu" onClick={event => { event.stopPropagation(); const box = event.currentTarget.getBoundingClientRect(); setMenu({ x: box.right - 224, y: box.bottom + 6 }); }}><ColumnsIcon size={14} aria-hidden="true" /></button>);

  const total = sized ? shown.reduce((sum, key) => sum + (choice.widths[key] || 80), 0) : 0;
  const parts = sections.map(part => {
    if (part === head) return cloneElement(part, {}, cloneElement(headRow!, {}, ...shown.map((key, i) => header(heads[keys.indexOf(key)], key, i === shown.length - 1))));
    if (part.type !== "tbody" && part.type !== "tfoot") return part;
    return cloneElement(part, {}, ...rowsOf(part).map(row => whole(row) ? row : cloneElement(row, {}, ...pick(cellsOf(row)))));
  });
  return <>
    {cloneElement(children, { ref: table, className: [children.props.className, "jv-coltable", sized && "is-sized"].filter(Boolean).join(" "),
      style: sized ? { ...(children.props.style as CSSProperties | undefined), tableLayout: "fixed", width: total, minWidth: "100%" } : children.props.style },
      sized && <colgroup key="cols">{shown.map(key => <col key={key} style={{ width: choice.widths[key] || 80 }} />)}</colgroup>, ...parts)}
    {menu && table.current && <Menu anchor={table.current} point={menu} label="Columns" width={224} onClose={() => setMenu(null)}>
      {keys.map((key, i) => { const hidden = choice.hidden.includes(key); return <MenuRow key={key} icon={hidden ? <span style={{ width: 14 }} /> : <Check size={14} aria-hidden="true" />} disabled={!hidden && shown.length === 1}
        onSelect={() => save({ ...choice, hidden: hidden ? choice.hidden.filter(name => name !== key) : [...choice.hidden, key] })}>{names[i]}</MenuRow>; })}
      <MenuRow disabled={!choice.order.length && !choice.hidden.length && !Object.keys(choice.widths).length} onSelect={() => { save({ order: [], hidden: [], widths: {} }); setMenu(null); }}>Reset columns</MenuRow>
      <div className="jv-menu-head">Row height, every table</div>
      {densities.map(([name, text]) => <MenuRow key={name} checked={density === name} onSelect={() => chooseDensity(name)}>{text}</MenuRow>)}
    </Menu>}
  </>;
}
