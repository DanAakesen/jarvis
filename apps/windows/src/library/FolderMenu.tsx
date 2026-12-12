import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { PencilSimple, Trash } from "@phosphor-icons/react";
import { Menu, MenuRow } from "../design/Menu";
import { folderCounts, folderFixed, folderQuestion, isMenuKey, menuPoint, renamedFolder } from "./note-menu.mjs";
import type { Library } from "./useLibrary";

type Target = { path: string; anchor: HTMLElement; point: { x: number; y: number } };

/** Opens the menu of a folder row with a right click, the context-menu key or Shift+F10. */
export function useFolderMenu() {
  const [target, setTarget] = useState<Target | null>(null);
  const close = useCallback(() => setTarget(null), []);
  const bind = (path: string) => ({
    onContextMenu(event: MouseEvent<HTMLElement>) {
      event.preventDefault();
      const anchor = event.currentTarget;
      setTarget({ path, anchor, point: menuPoint(event.nativeEvent, anchor.getBoundingClientRect()) });
    },
    onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (event.nativeEvent.isComposing || !isMenuKey(event.nativeEvent)) return;
      event.preventDefault();
      const anchor = event.currentTarget;
      setTarget({ path, anchor, point: menuPoint({ button: 0 }, anchor.getBoundingClientRect()) });
    },
  });
  return { target, close, bind };
}

/** The menu of a folder row (Rename, Delete) and the dialog each one opens. A fixed folder shows the rows switched off, with the reason. */
export function FolderContextMenu({ menu, library, notesIn }: { menu: ReturnType<typeof useFolderMenu>; library: Library; notesIn: (path: string) => number }) {
  const { target, close } = menu;
  const [ask, setAsk] = useState<{ kind: "rename" | "delete"; target: Target } | null>(null);
  const fixed = !!target && folderFixed(target.path);
  return <>
    {target && <Menu anchor={target.anchor} point={target.point} width={fixed ? 216 : 152} label={"Actions for folder " + target.path} onClose={close}>
      {fixed && <div className="jv-menu-head">This folder is fixed</div>}
      <MenuRow icon={<PencilSimple size={15} aria-hidden="true" />} disabled={fixed} onSelect={() => { close(); setAsk({ kind: "rename", target }); }}>Rename</MenuRow>
      <MenuRow icon={<Trash size={15} aria-hidden="true" />} disabled={fixed} onSelect={() => { close(); setAsk({ kind: "delete", target }); }}>Delete</MenuRow>
    </Menu>}
    {ask?.kind === "rename" && <RenameFolder target={ask.target} library={library} notes={notesIn(ask.target.path)} onClose={() => setAsk(null)} />}
    {ask?.kind === "delete" && <DeleteFolder target={ask.target} library={library} notes={notesIn(ask.target.path)} onClose={() => setAsk(null)} />}
  </>;
}

/** The dialog both actions share: over the page, closed by Escape or a click outside unless a change is running. */
function Ask({ anchor, busy, title, onCancel, children }: { anchor: HTMLElement; busy: boolean; title: string; onCancel: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  const host = anchor.closest<HTMLElement>(".jv") ?? document.body;
  useEffect(() => {
    box.current?.querySelector<HTMLElement>("[data-first]")?.focus();
    return () => { if (anchor.isConnected) anchor.focus({ preventScroll: true }); };
  }, [anchor]);
  function keys(event: KeyboardEvent) {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); if (!busy) onCancel(); return; }
    if (event.key !== "Tab") return;
    const stops = Array.from(box.current?.querySelectorAll<HTMLElement>("button:not(:disabled), input") ?? []);
    const edge = stops[event.shiftKey ? 0 : stops.length - 1];
    if (stops.length && document.activeElement === edge) { event.preventDefault(); stops[event.shiftKey ? stops.length - 1 : 0].focus(); }
  }
  return createPortal(<>
    <div className="jv-lib-scrim" onClick={() => { if (!busy) onCancel(); }} />
    <div ref={box} className="jv-float jv-lib-ask" role="alertdialog" aria-modal="true" aria-labelledby={id} onKeyDown={keys}>
      <h3 id={id}>{title}</h3>
      {children}
    </div>
  </>, host);
}

function RenameFolder({ target, library, notes, onClose }: { target: Target; library: Library; notes: number; onClose: () => void }) {
  const { path, anchor } = target;
  const [name, setName] = useState(path.split("/").at(-1)!), [busy, setBusy] = useState(false), [error, setError] = useState("");
  async function rename() {
    const next = renamedFolder(path, name);
    if (!next.path) { setError(next.error ?? ""); return; }
    setBusy(true); setError("");
    let result = await library.changeFolder(path, next.path, notes, 1);
    // A rename loses nothing, so a note count that moved on is sent again once with the count the vault named.
    const counted = result.ok ? undefined : folderCounts(result.message).noteCount;
    if (counted !== undefined) result = await library.changeFolder(path, next.path, counted, 1);
    setBusy(false);
    if (result.ok) onClose(); else setError(result.message);
  }
  return <Ask anchor={anchor} busy={busy} title={"Rename folder “" + path.split("/").at(-1) + "”"} onCancel={onClose}>
    <form onSubmit={event => { event.preventDefault(); void rename(); }}>
      <label className="jv-field"><input data-first aria-label="Folder name" required maxLength={150} value={name} disabled={busy} onChange={event => setName(event.target.value)} onFocus={event => event.target.select()} /></label>
      <p>The notes in the folder move with it.</p>
      {error && <p className="jv-lib-ask__error" role="alert">{error}</p>}
      <div className="jv-lib-ask__foot">
        <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="submit" className="jv-btn jv-btn--sm jv-btn--primary" disabled={busy || !name.trim()}>{busy ? "Renaming…" : "Rename"}</button>
      </div>
    </form>
  </Ask>;
}

function DeleteFolder({ target, library, notes, onClose }: { target: Target; library: Library; notes: number; onClose: () => void }) {
  const { path, anchor } = target;
  // What the dialog shows is what Delete sends. When the vault counts something else, the dialog shows the vault's counts and asks again.
  const [counts, setCounts] = useState({ notes, files: Math.max(1, notes) });
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const words = folderQuestion(path, counts.notes, counts.files);
  async function remove() {
    setBusy(true); setError("");
    const result = await library.changeFolder(path, null, counts.notes, counts.files);
    setBusy(false);
    if (result.ok) { onClose(); return; }
    const found = folderCounts(result.message);
    if (found.noteCount === undefined && found.fileCount === undefined) { setError(result.message); return; }
    setCounts(old => ({ notes: found.noteCount ?? old.notes, files: Math.max(found.fileCount ?? old.files, found.noteCount ?? old.notes, 1) }));
    setError("The vault counted the folder again. Check the numbers above and press Delete again.");
  }
  return <Ask anchor={anchor} busy={busy} title={words.title} onCancel={onClose}>
    <p>{words.detail}</p>
    {error && <p className="jv-lib-ask__error" role="alert">{error}</p>}
    <div className="jv-lib-ask__foot">
      <button type="button" data-first className="jv-btn jv-btn--sm" disabled={busy} onClick={onClose}>Keep</button>
      <button type="button" className="jv-btn jv-btn--sm jv-btn--danger" disabled={busy} onClick={() => void remove()}>{busy ? "Deleting…" : "Delete"}</button>
    </div>
  </Ask>;
}
