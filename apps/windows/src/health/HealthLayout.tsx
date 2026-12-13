import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import { DotsSix, X } from "@phosphor-icons/react";
import { columns, emptyTab, normalize, place, put, resize, rowHeight, snap, untouched } from "./health-layout.mjs";

type Box = { x: number; y: number; w: number; h: number };
export type Places = Record<string, Box>;
/** `auto` marks places that were only read from the page's own arrangement: saving them keeps the tab as the page lists it. */
export type TabLayout = { items: Places; hidden: string[]; auto?: boolean };
type All = Record<string, TabLayout>;
type Corner = "nw" | "ne" | "sw" | "se";
type Scope = { editing: boolean; places: Places | null; hidden: string[]; set: (items: Places) => void; hide: (title: string) => void; register: (title: string, w: number) => () => void };
const Context = createContext<Scope | null>(null);
const corners: { id: Corner; name: string }[] = [{ id: "nw", name: "top left" }, { id: "ne", name: "top right" }, { id: "sw", name: "bottom left" }, { id: "se", name: "bottom right" }];
const storage = "jarvis.windows.health-layout.v1";
function stored(): All {
  try { return normalize(JSON.parse(localStorage.getItem(storage) ?? "null")) as All; } catch { return {}; }
}

/** The arrangement of the Health page, kept on this PC. Outside edit mode it is what was saved; in edit mode every change waits for Save layout. */
export function useHealthLayout(tab: string) {
  const [saved, setSaved] = useState(stored), [draft, setDraft] = useState<All | null>(null), [error, setError] = useState("");
  const [seen, setSeen] = useState<{ tab: string; panels: { title: string; w: number }[] }>({ tab, panels: [] });
  const current = useRef(tab);
  current.current = tab;
  const register = useCallback((title: string, w: number) => {
    const from = current.current;
    setSeen(old => old.tab !== from ? { tab: from, panels: [{ title, w }] } : old.panels.some(panel => panel.title === title) ? old : { tab: from, panels: [...old.panels, { title, w }] });
    return () => setSeen(old => old.tab === from ? { tab: from, panels: old.panels.filter(panel => panel.title !== title) } : old);
  }, []);
  const layout = (draft ?? saved)[tab] ?? emptyTab() as TabLayout, panels = seen.tab === tab ? seen.panels : [];
  const placed = Object.keys(layout.items).length > 0;
  const change = useCallback((next: (tab: TabLayout) => TabLayout) => setDraft(old => old && { ...old, [current.current]: next(old[current.current] ?? emptyTab() as TabLayout) }), []);
  const scope = useMemo<Scope>(() => ({
    editing: !!draft, register, hidden: layout.hidden,
    places: placed ? place(layout, panels) as Places : null,
    set: items => change(old => ({ items, hidden: old.hidden })),
    hide: title => change(old => ({ ...old, hidden: [...old.hidden.filter(item => item !== title), title] })),
  }), [draft, layout, panels, placed, register, change]);
  return {
    scope, editing: !!draft, error, custom: placed, saved,
    /** Puts a saved arrangement of every tab in place of the one in use. */
    apply: (all: object) => {
      const next = normalize(all) as All;
      setSaved(next); setDraft(null);
      try { localStorage.setItem(storage, JSON.stringify(next)); setError(""); } catch { setError("Could not save the layout on this PC."); }
    },
    /** Edit mode on a tab without places: the page reads them from the panels as they are drawn and hands them to `adopt`. */
    pending: !!draft && !placed,
    adopt: (items: Places) => change(old => ({ items, hidden: old.hidden, auto: true })),
    hidden: layout.hidden.filter(title => panels.some(panel => panel.title === title)),
    edit: () => setDraft(saved),
    cancel: () => setDraft(null),
    reset: () => change(() => emptyTab() as TabLayout),
    show: (title: string) => change(old => ({ ...old, hidden: old.hidden.filter(item => item !== title) })),
    save: () => {
      if (!draft) return;
      const next = normalize(Object.fromEntries(Object.entries(draft).map(([name, value]) => [name, value.auto ? { items: {}, hidden: value.hidden } : value] as const).filter(([, value]) => !untouched(value)))) as All;
      setSaved(next); setDraft(null);
      try { localStorage.setItem(storage, JSON.stringify(next)); setError(""); } catch { setError("Could not save the layout on this PC."); }
    },
  };
}
export const HealthLayoutScope = Context.Provider;

/** Where one panel stands in the arrangement, and its edit tools: the grip in the middle of the header, the size and
 *  Remove at its end, and the four corner handles, as on Home. Without an arrangement around it (a panel used elsewhere)
 *  it is drawn as the page lists it. */
export function usePanelPlace(title: string, natural: number) {
  const scope = useContext(Context);
  const register = scope?.register;
  useEffect(() => register?.(title, natural), [register, title, natural]);
  const [moving, setMoving] = useState(false);
  const none = { hidden: false, w: natural, style: { "--w": natural } as CSSProperties, moving: false, grip: null as ReactNode, tools: null as ReactNode, corners: null as ReactNode };
  if (!scope) return none;
  if (scope.hidden.includes(title)) return { ...none, hidden: true };
  const { places, editing, set } = scope, box = places?.[title];
  const track = (event: PointerEvent<HTMLElement>, onMove: (e: globalThis.PointerEvent) => void) => {
    if (event.button !== 0) return;
    event.preventDefault();
    setMoving(true);
    const end = () => { window.removeEventListener("pointermove", onMove); window.removeEventListener("pointerup", end); window.removeEventListener("pointercancel", end); setMoving(false); };
    window.addEventListener("pointermove", onMove); window.addEventListener("pointerup", end); window.addEventListener("pointercancel", end);
  };
  const measure = (event: PointerEvent<HTMLElement>) => {
    const panel = event.currentTarget.closest<HTMLElement>("[data-hl-panel]")!, grid = panel.parentElement!, gap = parseFloat(getComputedStyle(grid).columnGap) || 0;
    return { panel, grid, gap, column: (grid.clientWidth - gap * (columns - 1)) / columns, rect: panel.getBoundingClientRect() };
  };
  // Every step of a drag starts from the places as they were when it began, so panels that made room return when the dragged one moves on.
  const grip = editing && places && box && <button type="button" className="jv-widget__grip" aria-label={"Move " + title} title="Drag to move, or use the arrow keys"
    onPointerDown={event => {
      const { panel, grid, gap, column, rect } = measure(event), from = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      // A narrow window stacks the panels, so there are no cells to aim at: the panel takes the place of the one under the pointer.
      const cells = /^\d/.test(getComputedStyle(panel).gridColumnStart);
      track(event, e => {
        if (cells) {
          const area = grid.getBoundingClientRect();
          set(put(places, title, { x: Math.max(1, Math.min(columns - box.w + 1, Math.round((e.clientX - from.x - area.left) / (column + gap)) + 1)), y: Math.max(1, Math.round((e.clientY - from.y - area.top) / (rowHeight + gap)) + 1) }) as Places);
          return;
        }
        const over = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>("[data-hl-panel]")?.dataset.hlPanel;
        if (over && over !== title && places[over]) set(put(places, title, { x: places[over].x, y: places[over].y }) as Places);
      });
    }}
    onKeyDown={event => {
      const by = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, [number, number]>)[event.key];
      if (by) { event.preventDefault(); set(put(places, title, { x: Math.max(1, Math.min(columns - box.w + 1, box.x + by[0])), y: Math.max(1, box.y + by[1]) }) as Places); }
    }}><DotsSix size={16} weight="bold" aria-hidden="true" /></button>;
  const tools = editing && <>
    {box && <span className="jv-widget__dim">{box.w} × {box.h}</span>}
    <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Remove " + title + " from this tab"} data-tip="Remove" onClick={() => scope.hide(title)}><X size={15} aria-hidden="true" /></button>
  </>;
  const handles = editing && places && box && corners.map(({ id, name }) => <button type="button" key={id} className="jv-widget__size" data-corner={id}
    aria-label={"Resize " + title + " from the " + name + " corner, " + box.w + " × " + box.h} title="Drag to resize, or use the arrow keys"
    onPointerDown={event => {
      const { gap, column, rect } = measure(event);
      track(event, e => set(resize(places, title, id, snap({ x: id.endsWith("w") ? rect.right - e.clientX : e.clientX - rect.left, y: id.startsWith("n") ? rect.bottom - e.clientY : e.clientY - rect.top, column, gap })) as Places));
    }}
    onKeyDown={event => {
      // An arrow that points away from the panel makes it larger.
      const x = id.endsWith("w") ? -1 : 1, y = id.startsWith("n") ? -1 : 1;
      const by = ({ ArrowLeft: [-x, 0], ArrowRight: [x, 0], ArrowUp: [0, -y], ArrowDown: [0, y] } as Record<string, [number, number]>)[event.key];
      if (by) { event.preventDefault(); set(resize(places, title, id, { w: box.w + by[0], h: box.h + by[1] }) as Places); }
    }} />);
  const w = box?.w ?? natural;
  return { hidden: false, w, style: (box ? { "--w": w, "--x": box.x, "--y": box.y, "--rows": box.h } : { "--w": natural }) as unknown as CSSProperties, moving, grip: grip as ReactNode, tools: tools as ReactNode, corners: handles as ReactNode };
}
export const sizeOf = (w: number) => w >= 12 ? "xl" : w >= 8 ? "l" : w >= 5 ? "m" : "s";
