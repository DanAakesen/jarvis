import { createContext, useContext, useEffect, useState, type RefObject } from "react";
import { screenPart, type ControlItem, type createWorkspaceControl } from "./workspace-control.mjs";
import { documentScreen, overlayOpen, screenControlItems } from "./screen-controls.mjs";
import type { Library } from "../library/useLibrary";

export type WorkspaceControl = ReturnType<typeof createWorkspaceControl>;
export type { ControlItem };
export const ControlScope = createContext<WorkspaceControl | null>(null);
export const useControl = () => useContext(ControlScope);

/** Offers a page's items, with their handlers and the state they produce, after each render and while the page is mounted. */
export function useControlPart(control: WorkspaceControl | null, name: string, items: ControlItem[], state: unknown) {
  useEffect(() => { control?.publish(name, items, state); });
  useEffect(() => control ? () => control.remove(name) : undefined, [control, name]);
}

/** The `data-control-key` rows at least half inside the scrolled box, in the order drawn. `order` changes when the rows do. */
export function useVisibleKeys(box: RefObject<HTMLElement | null>, order: string) {
  const [keys, setKeys] = useState("");
  useEffect(() => {
    const area = box.current;
    if (!area) return;
    let timer = 0;
    const measure = () => {
      const frame = area.getBoundingClientRect(), seen: string[] = [];
      for (const row of area.querySelectorAll<HTMLElement>("[data-control-key]")) {
        const rect = row.getBoundingClientRect();
        if (rect.height > 0 && Math.min(rect.bottom, frame.bottom) - Math.max(rect.top, frame.top) >= rect.height / 2) seen.push(row.dataset.controlKey!);
      }
      const next = seen.join("\n");
      setKeys(previous => previous === next ? previous : next);
    };
    const later = () => { clearTimeout(timer); timer = window.setTimeout(measure, 90); };
    measure();
    area.addEventListener("scroll", later, { passive: true });
    const resize = new ResizeObserver(later);
    resize.observe(area);
    return () => { clearTimeout(timer); area.removeEventListener("scroll", later); resize.disconnect(); };
  }, [box, order]);
  return new Set(keys ? keys.split("\n") : []);
}

/** The notes this account edited last, offered from any page to pick up again with the draft as it was left. */
export function useNoteRecents(control: WorkspaceControl, library: Library, navigate: (page: "notes") => void) {
  const { notes } = library;
  const found = library.recentEdits.flatMap(id => {
    const edit = notes.edits.get(id), note = edit?.draft ?? notes.items.find(item => item.id === id);
    return note ? [{ id, note, unsaved: !!edit }] : [];
  });
  const items: ControlItem[] = found.map(({ id, note, unsaved }, index) => ({
    key: "note:" + id, action: "resume",
    label: (index ? "Edited" : "Last edited") + (unsaved ? ", unsaved" : "") + " · " + (note.title || "Untitled note"),
    // The same steps as opening a note from Chat: its folder, the note (an unsaved draft comes back from its edits), then the page.
    run: () => { library.clearNoteTrail(); library.setFolder(note.folder); void notes.open(id); navigate("notes"); },
    check: (state, before) => state.surface === "notes" && state.parts.notes?.selected === id ? true
      : state.parts.recent?.error && state.parts.recent.error !== before.parts.recent?.error ? "The note could not be opened." : false,
  }));
  useControlPart(control, "recent", items, { error: library.error });
}

/** Attributes whose change can add, remove or name a control on screen; style and class churn with every animation frame. */
const watched = ["aria-expanded", "aria-selected", "aria-pressed", "aria-modal", "aria-hidden", "aria-disabled", "aria-label", "disabled", "hidden", "inert", "open", "data-control"];
/**
 * Offers the app controls found on screen (tabs, menus and sections that open, registered view choices) for the signed-in
 * account. It looks again only when the page changes, scrolls or resizes, at most every quarter second, and offers
 * them again only when what is offered changes; while nothing moves it does no work.
 */
export function useScreenControls(control: WorkspaceControl, account: string | null, surface: string) {
  useEffect(() => {
    if (!account) return;
    const screen = documentScreen(document);
    let timer = 0, last = 0;
    const look = () => {
      timer = 0; last = performance.now();
      const { modal, items } = screenControlItems(screen);
      control.publish(screenPart, items, { modal });
    };
    const later = () => { if (!timer) timer = window.setTimeout(look, Math.max(0, 250 - (performance.now() - last))); };
    // A command that arrives between an overlay opening and the next look is refused, not run behind the overlay.
    control.setOverlayProbe(() => overlayOpen(screen));
    const changes = new MutationObserver(later);
    changes.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: watched });
    window.addEventListener("scroll", later, { capture: true, passive: true });
    window.addEventListener("resize", later);
    later();
    return () => {
      clearTimeout(timer); changes.disconnect(); control.setOverlayProbe(null);
      window.removeEventListener("scroll", later, { capture: true });
      window.removeEventListener("resize", later);
      control.remove(screenPart);
    };
  }, [control, account, surface]);
}
