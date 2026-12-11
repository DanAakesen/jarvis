import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { ArrowClockwise, ArrowsOutSimple, Check, DotsSix, DotsThree, PencilSimple, WarningCircle, X } from "@phosphor-icons/react";
import { Menu, MenuRow } from "./Menu";
import { Swatches } from "./charts";

export type WidgetControls = {
  editing: boolean;
  /** Text for the size badge, columns × rows. */
  size: string;
  title: string;
  defaultTitle: string;
  charts: { id: string; name: string; icon: ReactNode }[];
  chart: string;
  /** Chart types of single charts in the widget that have their own, by the name in their `data-chart`. */
  parts: Record<string, string>;
  /** The colour slot of single charts that were given their own, by the name in their `data-chart`. */
  colours: Record<string, number>;
  /** The parts that are not shown. */
  off: string[];
  setColour: (part: string, slot: number) => void;
  /** The parts of the widget the user can show or leave out, such as the Activity tiles. At least one stays shown. */
  pieces: { id: string; name: string; on: boolean }[];
  togglePiece: (id: string) => void;
  /** Every part can be off: the rows keep their title. */
  bare?: boolean;
  resizable: boolean;
  rename: (title: string) => void;
  /** Sets the type of one chart (`part`), or of the whole widget, which drops the single ones. */
  setChart: (chart: string, part?: string) => void;
  remove: () => void;
  edit: () => void;
  grip: (event: React.PointerEvent<HTMLElement>) => void;
  /** Starts a resize from one corner; the opposite corner is the fixed point. */
  corner: (event: React.PointerEvent<HTMLElement>, corner: Corner) => void;
  /** Moves the widget one step: columns sideways, rows up or down. */
  nudge: (columns: -1 | 0 | 1, rows: -1 | 0 | 1) => void;
  /** Adds columns and rows at one corner; the opposite corner is the fixed point. */
  grow: (columns: number, rows: number, corner: Corner) => void;
};
export type Corner = "nw" | "ne" | "sw" | "se";
const corners: { id: Corner; name: string }[] = [{ id: "nw", name: "top left" }, { id: "ne", name: "top right" }, { id: "sw", name: "bottom left" }, { id: "se", name: "bottom right" }];
export const WidgetContext = createContext<WidgetControls | null>(null);

/** A panel the user owns: rename, options, and in edit mode move, resize and remove. */
export function Widget({ sub, count, fresh, controls, footer, flush, children }: {
  sub?: ReactNode; count?: number; fresh?: ReactNode; controls?: ReactNode; footer?: ReactNode; flush?: boolean; children: ReactNode;
}) {
  const widget = useContext(WidgetContext)!;
  const [renaming, setRenaming] = useState(false), [menu, setMenu] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  // Edit mode: the chart type button in the header, or any chart in the widget, opens the choice of chart type there.
  // A chart inside an element with `data-chart` has its own type; the header button sets the type of the whole widget.
  const [chartAt, setChartAt] = useState<{ anchor: HTMLElement; part?: string } | null>(null);
  const closeChart = useCallback(() => setChartAt(null), []);
  const current = widget.charts.find(chart => chart.id === widget.chart);
  const chartRows = (part?: string) => {
    const now = part ? widget.parts[part] ?? widget.chart : widget.chart;
    // A single chart can be drawn another way, not replaced by numbers or a table: that is a choice for the whole widget.
    return widget.charts.filter(chart => !part || chart.id !== "numbers" && chart.id !== "table").map(chart =>
      <MenuRow key={chart.id} icon={chart.icon} checked={chart.id === now} onSelect={() => { widget.setChart(chart.id, part); setMenu(false); setChartAt(null); }}>
        {chart.name}{chart.id === now && <><span className="jv-grow" /><Check size={14} weight="bold" aria-hidden="true" /></>}</MenuRow>);
  };
  const shownPieces = widget.pieces.filter(piece => piece.on).length;
  // The menu stays open while parts are ticked on and off.
  const pieceRows = widget.pieces.length > 0 && <><div className="jv-menu-head">Show</div>
    {widget.pieces.map(piece => <MenuRow key={piece.id} checked={piece.on} disabled={!widget.bare && piece.on && shownPieces === 1} onSelect={() => widget.togglePiece(piece.id)}>
      {piece.name}{piece.on && <><span className="jv-grow" /><Check size={14} weight="bold" aria-hidden="true" /></>}</MenuRow>)}</>;
  const done = useRef(false);
  function finish(text: string | null) {
    if (done.current) return;
    done.current = true;
    if (text !== null) widget.rename(text.trim() === widget.defaultTitle ? "" : text.trim());
    setRenaming(false);
  }
  const startRename = () => { done.current = false; setRenaming(true); };
  return <>
    <header className="jv-panel__head">
      <button type="button" className="jv-widget__grip" aria-label={"Move " + widget.title} title={widget.editing ? "Drag to move, or use the arrow keys" : "Move"}
        onPointerDown={widget.grip}
        onKeyDown={e => {
          const by = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, [-1 | 0 | 1, -1 | 0 | 1]>)[e.key];
          if (by) { e.preventDefault(); widget.nudge(by[0], by[1]); }
        }}>
        <DotsSix size={16} weight="bold" aria-hidden="true" /></button>
      {renaming
        ? <input className="jv-widget__name" aria-label="Widget title" defaultValue={widget.title} maxLength={60} autoFocus onFocus={e => e.currentTarget.select()}
            onBlur={e => finish(e.currentTarget.value)}
            onKeyDown={e => { e.stopPropagation(); if (e.key === "Enter") finish(e.currentTarget.value); if (e.key === "Escape") finish(null); }} />
        : <h3 onDoubleClick={startRename} title="Double-click to rename">{widget.title}</h3>}
      {!renaming && <button type="button" className="jv-icon-btn jv-icon-btn--sm jv-widget__edit" aria-label={"Rename " + widget.title} onClick={startRename}><PencilSimple size={13} aria-hidden="true" /></button>}
      {widget.editing && <span className="jv-widget__dim">{widget.size}</span>}
      {sub && <span className="jv-sub">{sub}</span>}
      {count !== undefined && <span className="jv-count">{count}</span>}
      <span className="jv-grow" />
      {fresh}
      {controls}
      {widget.editing && current && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Chart type for " + widget.title + ": " + current.name} data-tip="Chart type"
        aria-haspopup="menu" aria-expanded={!!chartAt} onClick={e => setChartAt(chartAt ? null : { anchor: e.currentTarget })}>{current.icon}</button>}
      {widget.editing
        ? <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Remove " + widget.title + " from Home"} data-tip="Remove" onClick={widget.remove}><X size={15} aria-hidden="true" /></button>
        : <button ref={more} type="button" className="jv-icon-btn jv-icon-btn--sm jv-widget__more" aria-label={widget.title + " options"} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}><DotsThree size={18} weight="bold" aria-hidden="true" /></button>}
    </header>
    {children && <div className={"jv-panel__body" + (flush ? " jv-panel__body--flush" : "")}
      onClickCapture={widget.editing && current ? e => {
        const chart = (e.target as HTMLElement).closest<HTMLElement>(".jv-svg, .jv-chart, .jv-split, .jv-heat");
        if (chart) { e.preventDefault(); e.stopPropagation(); setChartAt({ anchor: chart, part: chart.closest<HTMLElement>("[data-chart]")?.dataset.chart }); }
      } : undefined}>{children}</div>}
    {footer && <footer className="jv-panel__foot">{footer}</footer>}
    {widget.editing && widget.resizable && corners.map(({ id, name }) => <button type="button" key={id} className="jv-widget__size" data-corner={id}
      aria-label={"Resize " + widget.title + " from the " + name + " corner, " + widget.size} title="Drag to resize, or use the arrow keys"
      onPointerDown={event => widget.corner(event, id)}
      onKeyDown={e => {
        // An arrow that points away from the widget makes it larger.
        const x = id.endsWith("w") ? -1 : 1, y = id.startsWith("n") ? -1 : 1;
        const by = ({ ArrowLeft: [-x, 0], ArrowRight: [x, 0], ArrowUp: [0, -y], ArrowDown: [0, y] } as Record<string, [number, number]>)[e.key];
        if (by) { e.preventDefault(); widget.grow(by[0], by[1], id); }
      }} />)}
    {menu && more.current && <Menu anchor={more.current} label={widget.title + " options"} onClose={() => setMenu(false)}>
      {widget.charts.length > 0 && <div className="jv-menu-head">Chart type</div>}
      {chartRows()}
      {pieceRows}
      <div className="jv-menu-head">Widget</div>
      <MenuRow icon={<PencilSimple size={16} aria-hidden="true" />} onSelect={() => { setMenu(false); startRename(); }}>Rename</MenuRow>
      <MenuRow icon={<ArrowsOutSimple size={16} aria-hidden="true" />} onSelect={() => { setMenu(false); widget.edit(); }}>Resize and move</MenuRow>
      <MenuRow icon={<X size={16} aria-hidden="true" />} onSelect={() => { setMenu(false); widget.remove(); }}>Remove from Home</MenuRow>
    </Menu>}
    {chartAt && <Menu anchor={chartAt.anchor} label={"Chart type for " + widget.title} onClose={closeChart}>
      <div className="jv-menu-head">{chartAt.part ? "Chart type" : "Chart type, whole widget"}</div>
      {chartRows(chartAt.part)}
      {chartAt.part && <Swatches now={widget.colours[chartAt.part] ?? 1} onPick={slot => { widget.setColour(chartAt.part!, slot); setChartAt(null); }} />}
      {!chartAt.part && pieceRows}
    </Menu>}
  </>;
}

/** How fresh and how complete a read is. Always words, never the dot alone. */
export function Fresh({ state, children }: { state?: "partial" | "stale" | "failed"; children: ReactNode }) {
  return <span className={"jv-fresh" + (state ? " is-" + state : "")}>{children}</span>;
}

export const clock = (value: string | number | Date) => new Date(value).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** The three states every read has. Loading keeps the panel's shape; empty and error say why and offer the next step. */
export function Loading({ rows = 3 }: { rows?: number }) {
  return <div className="jv-loading" role="status" aria-label="Loading">
    {Array.from({ length: rows }, (_, i) => <div key={i} className="jv-skel" style={{ height: i === 1 ? 44 : 14, width: i === 0 ? "40%" : i === rows - 1 ? "70%" : "100%" }} />)}
  </div>;
}
export function Empty({ icon, title, children, action }: { icon: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="jv-empty">{icon}<strong>{title}</strong>{children && <span>{children}</span>}{action}</div>;
}
export function Failed({ what, error, retry }: { what: string; error: string; retry: () => void }) {
  return <div className="jv-empty" role="alert"><WarningCircle size={24} className="is-critical" aria-hidden="true" /><strong>Couldn't load {what}</strong><span>{error}</span>
    <button type="button" className="jv-btn jv-btn--sm" onClick={retry}><ArrowClockwise size={14} aria-hidden="true" />Try again</button></div>;
}
