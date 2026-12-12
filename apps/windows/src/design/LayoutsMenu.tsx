import { useRef, useState, type FormEvent } from "react";
import { FloppyDisk, Layout, SquaresFour, Trash } from "@phosphor-icons/react";
import { Menu, MenuRow } from "./Menu";
import { layoutName, readLayouts, withLayout, withoutLayout, writeLayouts } from "./saved-layouts.mjs";

/** Named arrangements of a page: keep the one in use under a name, switch to another, remove one. They are kept on this PC.
 *  `current` is the arrangement in use and `apply` puts a saved one in its place. */
export function LayoutsMenu({ storageKey, what, current, apply, compact }: { storageKey: string; what: string; current: object; apply: (layout: object) => void; compact?: boolean }) {
  const [list, setList] = useState(() => readLayouts(storageKey)), [open, setOpen] = useState(false), [naming, setNaming] = useState(false), [name, setName] = useState(""), [error, setError] = useState("");
  const button = useRef<HTMLButtonElement>(null);
  const now = JSON.stringify(current);
  function keep(next: typeof list) { setList(next); setError(writeLayouts(storageKey, next) ? "" : "Could not save on this PC."); }
  function save(event: FormEvent) {
    event.preventDefault();
    if (!layoutName(name)) return;
    keep(withLayout(list, name, current)); setNaming(false); setName("");
  }
  const close = () => { setOpen(false); setNaming(false); setName(""); };
  return <>
    <button ref={button} type="button" className={compact ? "jv-icon-btn jv-icon-btn--fill" : "jv-btn"} aria-label={compact ? what + " layouts" : undefined} title={compact ? "Layouts" : undefined} aria-haspopup="menu" aria-expanded={open}
      onClick={() => open ? close() : setOpen(true)}><Layout size={15} aria-hidden="true" />{!compact && "Layouts"}</button>
    {open && button.current && <Menu anchor={button.current} label={what + " layouts"} width={248} onClose={close}>
      <div className="jv-menu-head">{list.length ? "Saved layouts" : "No saved layouts yet"}</div>
      {list.map(entry => <MenuRow key={entry.name} icon={<SquaresFour size={16} aria-hidden="true" />} checked={JSON.stringify(entry.layout) === now} onSelect={() => { apply(entry.layout); close(); }}>{entry.name}</MenuRow>)}
      <div className="jv-menu-head">The layout in use</div>
      {naming ? <form className="jv-menu-form" onSubmit={save}>
          <input className="jv-field" autoFocus aria-label="Name of the layout" placeholder="Name, such as Training" maxLength={40} value={name} onChange={event => setName(event.target.value)} />
          <button type="submit" className="jv-btn jv-btn--sm jv-btn--primary" disabled={!layoutName(name)}>Save</button></form>
        : <MenuRow icon={<FloppyDisk size={16} aria-hidden="true" />} onSelect={() => setNaming(true)}>Save as…</MenuRow>}
      {error && <div className="jv-menu-head" role="alert">{error}</div>}
      {list.length > 0 && <><div className="jv-menu-head">Remove</div>
        {list.map(entry => <MenuRow key={entry.name} icon={<Trash size={16} aria-hidden="true" />} onSelect={() => keep(withoutLayout(list, entry.name))}>{entry.name}</MenuRow>)}</>}
    </Menu>}
  </>;
}
