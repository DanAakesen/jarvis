import { useReflow } from "./useReflow";
import { notify } from "./Feedback";
import { LayoutHandles } from "./LayoutHandles";
import { Menu, MenuRow } from "./Menu";
import { LayoutsMenu } from "./LayoutsMenu";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Check, PencilSimple, Plus, SquaresFour } from "@phosphor-icons/react";
import { columns, emptyTab, fromFlow, normalize, place, put, resize, untouched } from "./panel-layout.mjs";

type Box = { x: number; y: number; w: number; h: number };
export type Places = Record<string, Box>;
/** `auto` marks places that were only read from the page's own arrangement: saving them keeps the tab as the page lists it. */
export type TabLayout = { columns: number; items: Places; hidden: string[]; auto?: boolean };
// Saved layouts are keyed by title, so a reworded panel keeps its key and only shows the new name.
const names: Record<string, string> = { Energy: "Calories", "Energy budget": "Calorie budget", Shipped: "Merged" };
export const panelName = (title: string) => names[title] ?? title;
type All = Record<string, TabLayout>;
type Scope = { page: string; editing: boolean; places: Places | null; hidden: string[]; set: (items: Places) => void; hide: (title: string) => void; register: (title: string, w: number) => () => void };
const Context = createContext<Scope | null>(null);
function stored(storage: string): All {
  try { return normalize(JSON.parse(localStorage.getItem(storage) ?? "null")) as All; } catch { return {}; }
}

/** Each page owns its layouts, kept on this PC. Outside edit mode it is what was saved; in edit mode every change waits for Save layout. */
export function usePageLayout(page: string, tab = "main") {
  const prefix = "jarvis.windows." + page.toLowerCase().replaceAll(" ", "-") + "-layout";
  const storage = prefix + ".v1";
  const [saved, setSaved] = useState(() => stored(storage)), [draft, setDraft] = useState<All | null>(null), [error, setError] = useState("");
  const [seen, setSeen] = useState<{ tab: string; panels: { title: string; w: number }[] }>({ tab, panels: [] });
  const register = useCallback((title: string, w: number) => {
    const from = tab;
    setSeen(old => old.tab !== from ? { tab: from, panels: [{ title, w }] } : old.panels.some(panel => panel.title === title) ? old : { tab: from, panels: [...old.panels, { title, w }] });
    return () => setSeen(old => old.tab === from ? { tab: from, panels: old.panels.filter(panel => panel.title !== title) } : old);
  }, [tab]);
  const layout = (draft ?? saved)[tab] ?? emptyTab() as TabLayout, panels = seen.tab === tab ? seen.panels : [];
  const placed = Object.keys(layout.items).length > 0;
  const change = useCallback((next: (tab: TabLayout) => TabLayout) => setDraft(old => old && { ...old, [tab]: next(old[tab] ?? emptyTab() as TabLayout) }), [tab]);
  const scope = useMemo<Scope>(() => ({
    page, editing: !!draft && placed, register, hidden: layout.hidden,
    // Editing shows the saved rows as they are, so saving never rewrites the places of panels that are not drawn.
    places: placed ? place(layout, panels, !draft) as Places : null,
    set: items => change(old => ({ columns, items: { ...old.items, ...items }, hidden: old.hidden })),
    hide: title => change(old => ({ ...old, auto: false, hidden: [...old.hidden.filter(item => item !== title), title] })),
  }), [page, draft, layout, panels, placed, register, change]);
  function apply(all: object) {
    const next = normalize(all) as All;
    try {
      localStorage.setItem(storage, JSON.stringify(next));
      setSaved(next); setDraft(null); setError(""); notify("Layout saved");
    } catch { setError("Could not save the layout on this PC."); }
  }
  return {
    scope, page, tab, presets: prefix + "s.v1", empty: panels.length > 0 && panels.every(p => layout.hidden.includes(p.title)), editing: !!draft, error, custom: placed, saved,
    apply,
    /** Edit mode on a tab without places: the page reads them from the panels as they are drawn and hands them to `adopt`. */
    pending: !!draft && !placed,
    adopt: (items: Places) => change(old => ({ columns, items, hidden: old.hidden, auto: true })),
    hidden: layout.hidden.filter(title => panels.some(panel => panel.title === title)),
    edit: () => setDraft(saved),
    cancel: () => { setError(""); setDraft(null); },
    reset: () => change(() => emptyTab() as TabLayout),
    show: (title: string) => change(old => ({ ...old, hidden: old.hidden.filter(item => item !== title) })),
    save: () => {
      if (!draft) return;
      const entries = Object.entries(draft).map(([name, value]) => [name, value.auto ? { ...emptyTab(), hidden: value.hidden } : value] as const);
      apply(Object.fromEntries(entries.filter(([, value]) => !untouched(value))));
    },
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key === "Escape" && draft && !event.defaultPrevented && !(event.target as HTMLElement).closest("input, textarea, select, [role=menu], [role=dialog]")) {
        event.preventDefault(); event.stopPropagation(); setDraft(null); setError("");
      }
    },
  };
}

export type PageLayout = ReturnType<typeof usePageLayout>;

/** The same commands on every dashboard. Only Save commits the draft, including edits made across tabs. */
export function LayoutTools({ layout, beforeEdit }: { layout: PageLayout; beforeEdit?: () => void }) {
  const [adding, setAdding] = useState(false), add = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setAdding(false), []);
  useEffect(close, [layout.tab, layout.editing, close]);
  if (!layout.editing) return <div className="jv-row">
    <LayoutsMenu compact storageKey={layout.presets} what={layout.page} current={layout.saved} normalize={normalize} apply={layout.apply} />
    <button type="button" className="jv-btn" onClick={() => { beforeEdit?.(); layout.edit(); }}><PencilSimple size={15} aria-hidden="true" />Edit {layout.page}</button>
  </div>;
  return <>
    <span className="jv-sub jv-hint">Drag to move · corner to resize{layout.page === "Health" && " · click a chart for its type"}</span>
    <button ref={add} type="button" className="jv-btn" aria-haspopup="menu" aria-expanded={adding} onClick={() => setAdding(!adding)}><Plus size={15} aria-hidden="true" />Add panel</button>
    <button type="button" className="jv-btn" onClick={layout.reset}>{layout.tab === "main" ? "Reset" : "Reset tab"}</button>
    <button type="button" className="jv-btn" onClick={layout.cancel}>Cancel</button>
    <button type="button" className="jv-btn jv-btn--primary" onClick={layout.save}><Check size={15} weight="bold" aria-hidden="true" />Save layout</button>
    {adding && add.current && <Menu anchor={add.current} label="Add a panel" width={240} onClose={close}>
      <div className="jv-menu-head">{layout.hidden.length ? "Removed panels" : "Every panel is visible"}</div>
      {layout.hidden.map(title => <MenuRow key={title} icon={<Plus size={15} aria-hidden="true" />} onSelect={() => { layout.show(title); close(); }}>{panelName(title)}</MenuRow>)}
    </Menu>}
  </>;
}

/** Keep the original, responsive composition until the owner actually moves or resizes a panel. */
export function PanelGrid({ layout, className, label, children }: { layout: PageLayout; className: string; label?: string; children: ReactNode }) {
  const grid = useReflow<HTMLDivElement>(layout.editing && layout.scope.places);
  useLayoutEffect(() => {
    if (!layout.pending || !grid.current) return;
    const panels = [...grid.current.querySelectorAll<HTMLElement>("[data-layout-panel]")].map(panel => ({
      title: panel.dataset.layoutPanel!, w: Number(panel.dataset.w) * 2,
      height: (panel.offsetHeight || (panel.firstElementChild as HTMLElement | null)?.offsetHeight || 0),
    }));
    if (panels.length) layout.adopt(fromFlow(panels, parseFloat(getComputedStyle(grid.current).rowGap) || 0) as Places);
  });
  return <Context.Provider value={layout.scope}>
    {layout.error && <p className="jv-sub" role="alert">{layout.error}</p>}
    {layout.empty && <div className="jv-empty"><SquaresFour aria-hidden="true" /><strong>No panels shown</strong>
      {layout.editing ? <button className="jv-btn" type="button" onClick={layout.reset}>Restore default panels</button>
        : <button className="jv-btn" type="button" onClick={layout.edit}>Choose panels</button>}</div>}
    <div ref={grid} data-layout-draft={layout.editing || undefined} className={className + (layout.editing ? " is-editing" : "") + (layout.custom ? " jv-layout-grid is-custom" : "")} aria-label={label}>
      {children}
    </div>
  </Context.Provider>;
}

/** A slot preserves the page's original panel and its actions. The edit tools appear only while arranging. */
export function PanelSlot({ title, w, children }: { title: string; w: number; children: ReactNode }) {
  const slot = usePanelPlace(title, w);
  if (slot.hidden) return null;
  return <div className="jv-panel-slot" data-layout-panel={title} data-w={w} style={slot.style}>
    {slot.handles}
    {children}
  </div>;
}

/** Natural widths come from the original twelve-part designs. Saved positions use the finer grid. */
export function usePanelPlace(title: string, natural: number, available = true) {
  const scope = useContext(Context), register = scope?.register;
  useLayoutEffect(() => available ? register?.(title, natural * 2) : undefined, [register, title, natural, available]);
  const places = scope?.places, box = places?.[title];
  const handles = scope?.editing && places && box && <LayoutHandles page={scope.page} actions={{
    title: panelName(title), size: box.w + " × " + box.h,
    remove: () => scope.hide(title),
    grow: (dw, dh, corner) => scope.set(resize(places, title, corner, { w: box.w + dw, h: box.h + dh }) as Places),
    move: (dx, dy, over) => {
      const target = over ? places[over] : null;
      const x = Math.max(1, Math.min(columns - box.w + 1, target?.x ?? box.x + dx));
      const y = Math.max(1, target?.y ?? box.y + dy);
      scope.set(put(places, title, { x, y }) as Places);
    },
  }} />;
  const style = box ? { "--w": box.w, "--x": box.x, "--y": box.y, "--rows": box.h, order: box.y * columns + box.x } : { "--w": natural };
  return { hidden: scope?.hidden.includes(title), w: box ? box.w / 2 : natural, style: style as CSSProperties, handles };
}
export const sizeOf = (w: number) => w >= 12 ? "xl" : w >= 8 ? "l" : w >= 5 ? "m" : "s";
