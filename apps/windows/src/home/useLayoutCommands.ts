import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useControl, useControlPart, type ControlItem } from "../control/useWorkspaceControl";
import type { Layout as HomeLayout } from "./home-layout.mjs";
import {
  buildLayoutCommands,
  documentLayoutEnv,
  findRemovableWidgets,
  findRestorableWidgets,
  findVisibleEditableWidgets,
  isSupportedHomeLayout,
  LAYOUT_COMMANDS_PART,
  layoutRevisionSignature,
  layoutSignature,
  rotateLayoutToken,
  type LayoutCommandsState,
} from "./layout-commands.mjs";

export type UseLayoutCommandsOptions = {
  /** Ref to the Home page root element (`.jv-home-page`). */
  page: RefObject<HTMLElement | null>;
  /** Optional ref to the explicit "Save layout" button (discovered in `.jv-pagehead` if omitted). */
  saveButton?: RefObject<HTMLButtonElement | null>;
  /** Optional ref to the native "Add widget" button (discovered in `.jv-pagehead` if omitted). */
  addButton?: RefObject<HTMLButtonElement | null>;
  /** Optional ref to the native "Edit Home" button (discovered in `.jv-pagehead` if omitted). */
  editButton?: RefObject<HTMLButtonElement | null>;
  /** Current persisted Home layout. */
  saved: HomeLayout;
  /** Active Home edit draft layout, or null outside edit mode. */
  draft: HomeLayout | null;
  /** Current save error message shown on Home (empty string when none). */
  saveError: string;
  /** Updates the active edit draft without persisting it. */
  setDraft: (next: HomeLayout) => void;
  /**
   * Explicitly persists the provided draft layout and exits edit mode on success.
   * Returns true on persisted success, or false on persistence failure.
   */
  saveLayout: (next: HomeLayout) => boolean | Promise<boolean>;
};

type Snapshot = {
  items: ControlItem[];
  state: LayoutCommandsState;
  fingerprint: string;
};

/**
 * Publishes native Home layout edit-draft commands (`grow`, `shrink`, `move-before`, `move-after`,
 * draft-only widget remove/restore via `activate`, and explicit `save`)
 * through `useControlPart(useControl(), "layoutCommands", items, state)`.
 */
export function useLayoutCommands({
  page,
  saveButton,
  addButton,
  editButton,
  saved,
  draft,
  saveError,
  setDraft,
  saveLayout,
}: UseLayoutCommandsOptions) {
  const control = useControl();
  const editing = !!draft;

  const saveErrorTickRef = useRef(0);
  const prevSaveErrorRef = useRef(saveError);
  if (saveError && saveError !== prevSaveErrorRef.current) {
    saveErrorTickRef.current += 1;
  }
  prevSaveErrorRef.current = saveError;

  const revisionRef = useRef<{ token: number; signature: string }>({ token: 0, signature: "" });
  const liveRef = useRef({
    editing,
    saved,
    draft,
    saveError,
    saveErrorTick: saveErrorTickRef.current,
    token: revisionRef.current.token,
    setDraft,
    saveLayout,
  });
  liveRef.current = {
    editing,
    saved,
    draft,
    saveError,
    saveErrorTick: saveErrorTickRef.current,
    token: revisionRef.current.token,
    setDraft,
    saveLayout,
  };

  const env = useMemo(
    () => documentLayoutEnv(
      document,
      () => page.current,
      saveButton ? () => saveButton.current : undefined,
      addButton ? () => addButton.current : undefined,
      editButton ? () => editButton.current : undefined,
    ),
    [page, saveButton, addButton, editButton],
  );

  const [snapshot, setSnapshot] = useState<Snapshot>(() => ({
    items: [],
    state: {
      editing,
      supported: isSupportedHomeLayout(draft ?? saved),
      grid: (draft ?? saved)?.grid ?? null,
      token: revisionRef.current.token,
      draftSignature: draft ? layoutSignature(draft) : "",
      savedSignature: layoutSignature(saved),
      order: [],
      hidden: [],
      boxes: {},
      overlap: false,
      saveError,
      saveErrorTick: saveErrorTickRef.current,
    },
    fingerprint: "",
  }));

  const scan = useCallback(() => {
    if (!control) return;
    const current = liveRef.current;
    const inEdit = Boolean(current.editing && current.draft);
    const activeLayout = inEdit ? current.draft : current.saved;
    const ready = Boolean(activeLayout && isSupportedHomeLayout(activeLayout) && !env.modalOpen());
    const visibleIds = inEdit && ready ? findVisibleEditableWidgets(env, current.draft!).map(entry => entry.item.id) : [];
    const removableIds = ready ? findRemovableWidgets(env, activeLayout!, { editing: inEdit }).map(entry => entry.item.id) : [];
    const restorableIds = ready ? findRestorableWidgets(env, activeLayout!, { editing: inEdit }).map(entry => entry.item.id) : [];
    const nextRevSig = layoutRevisionSignature(inEdit, activeLayout, visibleIds, { removableIds, restorableIds });
    revisionRef.current = rotateLayoutToken(revisionRef.current, nextRevSig);
    liveRef.current.token = revisionRef.current.token;

    const next = buildLayoutCommands({
      env,
      saved: current.saved,
      draft: current.draft,
      editing: current.editing,
      saveError: current.saveError,
      saveErrorTick: saveErrorTickRef.current,
      token: revisionRef.current.token,
      getLive: () => ({
        editing: liveRef.current.editing,
        saved: liveRef.current.saved,
        draft: liveRef.current.draft,
        saveError: liveRef.current.saveError,
        saveErrorTick: saveErrorTickRef.current,
        token: revisionRef.current.token,
      }),
      setDraft: nextLayout => {
        liveRef.current = { ...liveRef.current, draft: nextLayout, editing: true };
        liveRef.current.setDraft(nextLayout);
      },
      saveLayout: nextLayout => liveRef.current.saveLayout(nextLayout),
      onSaveFailed: () => {
        saveErrorTickRef.current += 1;
        liveRef.current.saveErrorTick = saveErrorTickRef.current;
        scan();
      },
    });
    setSnapshot(previous => (previous.fingerprint === next.fingerprint ? previous : {
      items: next.items,
      state: next.state,
      fingerprint: next.fingerprint,
    }));
  }, [control, env]);

  useLayoutEffect(() => { scan(); }, [scan, editing, draft, saved, saveError]);

  useEffect(() => {
    if (!control || !page.current) return;
    const root = page.current;
    let quickTimer = 0;
    let moveTimer = 0;
    const soon = () => {
      if (quickTimer) return;
      quickTimer = window.setTimeout(() => {
        quickTimer = 0;
        scan();
      }, 0);
    };
    const onMove = () => {
      window.clearTimeout(moveTimer);
      moveTimer = window.setTimeout(scan, 90);
    };
    const observer = new MutationObserver(soon);
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["class", "disabled", "hidden", "inert", "aria-hidden", "aria-disabled", "data-widget"],
    });
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(onMove) : null;
    resize?.observe(root);
    window.addEventListener("scroll", onMove, { capture: true, passive: true });
    window.addEventListener("resize", onMove);
    return () => {
      window.clearTimeout(quickTimer);
      window.clearTimeout(moveTimer);
      observer.disconnect();
      resize?.disconnect();
      window.removeEventListener("scroll", onMove, { capture: true });
      window.removeEventListener("resize", onMove);
    };
  }, [control, page, scan]);

  useControlPart(control, LAYOUT_COMMANDS_PART, snapshot.items, snapshot.state);
}
