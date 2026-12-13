import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { PencilSimple, Trash } from "@phosphor-icons/react";
import { Menu, MenuRow } from "../design/Menu";
import { deleteQuestion, isMenuKey, menuPoint } from "./note-menu.mjs";
import type { Library } from "./useLibrary";

/** The part of a note the menu needs; a search result or a row of the list is enough. */
export type MenuNote = { id: string; title: string; folder: string };
type Target = { note: MenuNote; anchor: HTMLElement; point: { x: number; y: number } };

/** Opens the menu of a note row with a right click, the context-menu key or Shift+F10, and remembers which notes were deleted so a list built from a search result drops them at once. */
export function useNoteMenu() {
  const [target, setTarget] = useState<Target | null>(null);
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const close = useCallback(() => setTarget(null), []);
  const bind = (note: MenuNote) => ({
    onContextMenu(event: MouseEvent<HTMLElement>) {
      event.preventDefault();
      const anchor = event.currentTarget;
      setTarget({ note, anchor, point: menuPoint(event.nativeEvent, anchor.getBoundingClientRect()) });
    },
    onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (event.nativeEvent.isComposing || !isMenuKey(event.nativeEvent)) return;
      event.preventDefault();
      const anchor = event.currentTarget;
      setTarget({ note, anchor, point: menuPoint({ button: 0 }, anchor.getBoundingClientRect()) });
    },
  });
  /** Search results without the notes deleted here, unless a note with the same path exists again. */
  const visible = <T extends { id: string }>(rows: T[], present: { id: string }[]) =>
    removed.size ? rows.filter(row => !removed.has(row.id) || present.some(note => note.id === row.id)) : rows;
  return { target, close, bind, visible, hide: (id: string) => setRemoved(old => new Set(old).add(id)) };
}

/** The menu of a note row (Edit, Delete) and the confirmation Delete asks first. */
export function NoteContextMenu({ menu, library, onEdit, onDeleted }: {
  menu: ReturnType<typeof useNoteMenu>; library: Library; onEdit: (note: MenuNote) => void; onDeleted?: (note: MenuNote) => void;
}) {
  const { target, close } = menu;
  const [ask, setAsk] = useState<Target | null>(null);
  return <>
    {target && <Menu anchor={target.anchor} point={target.point} width={152} label={"Actions for " + (target.note.title || "Untitled note")} onClose={close}>
      <MenuRow icon={<PencilSimple size={15} aria-hidden="true" />} onSelect={() => { close(); onEdit(target.note); }}>Edit</MenuRow>
      <MenuRow icon={<Trash size={15} aria-hidden="true" />} onSelect={() => { close(); setAsk(target); }}>Delete</MenuRow>
    </Menu>}
    {ask && <ConfirmDelete target={ask} library={library} onCancel={() => setAsk(null)}
      onDone={() => { menu.hide(ask.note.id); setAsk(null); onDeleted?.(ask.note); }} />}
  </>;
}

/** A dialog over the page: it names the note, deletes only on Delete and stays open with the reason when the vault refuses. */
function ConfirmDelete({ target, library, onCancel, onDone }: { target: Target; library: Library; onCancel: () => void; onDone: () => void }) {
  const { note, anchor } = target;
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  const [tried, setTried] = useState(false);
  const host = anchor.closest<HTMLElement>(".jv") ?? document.body;
  const words = deleteQuestion(note.title, library.notes.edits.has(note.id));
  useEffect(() => {
    box.current?.querySelector<HTMLElement>("[data-keep]")?.focus();
    return () => { if (anchor.isConnected) anchor.focus({ preventScroll: true }); };
  }, [anchor]);
  async function remove() {
    setTried(true);
    if (await library.deleteNote(note.id)) onDone();
  }
  function keys(event: KeyboardEvent) {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); if (!library.saving) onCancel(); return; }
    if (event.key !== "Tab") return;
    const buttons = Array.from(box.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []);
    const edge = buttons[event.shiftKey ? 0 : buttons.length - 1];
    if (buttons.length && document.activeElement === edge) { event.preventDefault(); buttons[event.shiftKey ? buttons.length - 1 : 0].focus(); }
  }
  return createPortal(<>
    <div className="jv-lib-scrim" onClick={() => { if (!library.saving) onCancel(); }} />
    <div ref={box} className="jv-float jv-lib-ask" role="alertdialog" aria-modal="true" aria-labelledby={id + "t"} aria-describedby={id + "d"} onKeyDown={keys}>
      <h3 id={id + "t"}>{words.title}</h3>
      <p id={id + "d"}>{words.detail}</p>
      {tried && !library.saving && library.error && <p className="jv-lib-ask__error" role="alert">{library.error}</p>}
      <div className="jv-lib-ask__foot">
        <button type="button" data-keep className="jv-btn jv-btn--sm" disabled={library.saving} onClick={onCancel}>Keep</button>
        <button type="button" className="jv-btn jv-btn--sm jv-btn--danger" disabled={library.saving} onClick={() => void remove()}>{library.saving ? "Deleting…" : "Delete"}</button>
      </div>
    </div>
  </>, host);
}
