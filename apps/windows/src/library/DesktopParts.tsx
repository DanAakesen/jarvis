import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Loading, type LoadShape } from "../design/Loading";
import { ArrowDown, ArrowUp, PushPin, Trash, WarningCircle } from "@phosphor-icons/react";
import type { Library, Task } from "./useLibrary";

/** A pinned or unpinned row moves to another group and is drawn anew. This puts the keyboard back on its pin. */
export function usePinFocus(root: RefObject<HTMLElement | null>, pins: string[]) {
  const wanted = useRef("");
  useLayoutEffect(() => {
    const id = wanted.current;
    wanted.current = "";
    if (id && document.activeElement === document.body) root.current?.querySelector<HTMLElement>(`[data-pin="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
  }, [pins]);
  return (id: string) => { wanted.current = id; };
}

/** Pins or unpins the task on its own row, without opening or completing it. */
export function PinTaskButton({ library, task, onPin }: { library: Library; task: Task; onPin: (id: string) => void }) {
  // A completed task cannot be pinned; the empty place keeps its row in line with the others.
  if (task.done) return <span className="jv-icon-btn jv-icon-btn--sm" style={{ visibility: "hidden" }} aria-hidden="true" />;
  const pinned = library.taskPinned(task);
  return <button type="button" className={"jv-icon-btn jv-icon-btn--sm" + (pinned ? " is-on" : "")} data-pin={task.id} aria-pressed={pinned}
    aria-label={(pinned ? "Unpin task: " : "Pin task: ") + task.title} title={pinned ? "Unpin task" : "Pin task"}
    onClick={() => { onPin(task.id); library.pinTask(task); }}>
    <PushPin size={13} weight={pinned ? "fill" : "regular"} aria-hidden="true" /></button>;
}

/** The freshness mark in the page header of Notes and Tasks: where the records come from and how current they are. */
export function VaultFresh({ library }: { library: Library }) {
  const [at, setAt] = useState<Date | null>(null);
  const was = useRef(library.loading);
  useEffect(() => {
    if (was.current && !library.loading && !library.error) setAt(new Date());
    was.current = library.loading;
  }, [library.loading, library.error]);
  if (!library.remote) return <span className="jv-fresh is-stale">Sample vault</span>;
  if (library.loading) return null;
  if (library.error) return <span className="jv-fresh is-failed" title={library.error}>Vault not updated</span>;
  if (!library.connected) return <span className="jv-fresh is-stale">Offline{library.queued ? " · " + library.queued + " pending" : ""}</span>;
  return <span className="jv-fresh">Vault{at ? " " + at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : ""}</span>;
}

/** Set when the record is shown in the pane beside a page and not on its own page: where Back leads (when it differs from closing), the record's own page, and closing the pane. */
export type RecordPane = { back?: { label: string; go: () => void }; open: { label: string; go: () => void }; close: () => void };

/**
 * A segmented choice. The value is always one of the options, so it has no empty state. `control` offers the options to
 * Voice and Chat; set it only where a choice changes what is shown, never a record or a saved preference.
 */
export function Seg<T extends string>({ label, value, options, onChange, control }: { label: string; value: T; options: readonly (T | [T, string])[]; onChange: (value: T) => void; control?: boolean }) {
  return <div className="jv-seg" role="group" aria-label={label} data-control={control ? "choice" : undefined}>
    {options.map(option => {
      const [id, text] = typeof option === "string" ? [option, option] : option;
      return <button type="button" key={id} aria-pressed={value === id} onClick={() => onChange(id)}>{text}</button>;
    })}
  </div>;
}

/** Delete asks once in place before it removes the open record. */
export function DeleteRecord({ kind, title, library }: { kind: "note" | "task"; title: string; library: Library }) {
  const [confirm, setConfirm] = useState(false);
  // Keep returns the keyboard to the delete button, so it does not fall back to the page.
  const trash = useRef<HTMLButtonElement>(null), asked = useRef(false);
  useEffect(() => { if (confirm) asked.current = true; else if (asked.current) { asked.current = false; trash.current?.focus({ preventScroll: true }); } }, [confirm]);
  if (!confirm) return <button ref={trash} type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Delete " + kind} title={"Delete " + kind} onClick={() => setConfirm(true)}><Trash size={14} aria-hidden="true" /></button>;
  // Escape answers Keep, so it never closes the dialog or pane around the question.
  return <div className="jv-lib-confirm" role="group" aria-label={"Delete " + kind + " confirmation"}
    onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setConfirm(false); } }}>
    <span className="jv-trunc">Delete “{title || "this " + kind}”?</span>
    <button type="button" className="jv-btn jv-btn--sm jv-btn--danger" disabled={library.saving} onClick={() => void library.deleteRecord(kind)}>Delete</button>
    <button type="button" className="jv-btn jv-btn--sm" autoFocus onClick={() => setConfirm(false)}>Keep</button>
  </div>;
}

/** Up and down buttons for one row of a manually ordered list. */
export function MoveButtons({ name, ids, index, disabled, onChange }: { name: string; ids: string[]; index: number; disabled: boolean; onChange: (ids: string[]) => void }) {
  function move(direction: number) {
    const ordered = ids.slice();
    [ordered[index], ordered[index + direction]] = [ordered[index + direction], ordered[index]];
    onChange(ordered);
  }
  return <span className="jv-lib-move">
    <button type="button" className="jv-icon-btn jv-icon-btn--sm" disabled={disabled || index <= 0} aria-label={"Move " + name + " up"} onClick={() => move(-1)}><ArrowUp size={13} aria-hidden="true" /></button>
    <button type="button" className="jv-icon-btn jv-icon-btn--sm" disabled={disabled || index < 0 || index >= ids.length - 1} aria-label={"Move " + name + " down"} onClick={() => move(1)}><ArrowDown size={13} aria-hidden="true" /></button>
  </span>;
}

/** Runs one ordering or folder change at a time and keeps its failure for the page to show. */
export function useChange() {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  async function perform(run: () => Promise<unknown>) {
    if (busy) return false;
    setBusy(true); setError("");
    try { await run(); return true; }
    catch (reason) { setError(reason instanceof Error ? reason.message : "The change could not be saved."); return false; }
    finally { setBusy(false); }
  }
  return { busy, error, perform, clear: () => setError("") };
}

/** What a list shows instead of rows while the library loads or after it failed. */
export function ListState({ library, shape = "rows", rows = 6, children }: { library: Library; shape?: LoadShape; rows?: number; children: ReactNode }) {
  if (library.loading) return <Loading shape={shape} rows={rows} />;
  if (library.error) return <div className="jv-empty"><WarningCircle className="is-critical" aria-hidden="true" /><strong>The vault could not be read</strong><span>{library.error}</span>
    <button type="button" className="jv-btn jv-btn--sm" onClick={library.refresh}>Retry</button></div>;
  return <>{children}</>;
}
