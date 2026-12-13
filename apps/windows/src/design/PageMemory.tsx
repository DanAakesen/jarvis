import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { motion } from "motion/react";
import { enterInOrder } from "./enter";

type Position = { top: number; left: number };
type Visit = { values: Map<string, unknown>; scroll: Map<string, Position> };
type Scope = { visit: Visit; describe: (text: string) => void };
const Page = createContext<Scope | null>(null);

/** Only the shell owns this history. A different account or closing the desktop drops it. */
export function usePageHistory(account: string | null) {
  return useMemo(() => new Map<string, Visit>(), [account]);
}

/** Keep choices, never server snapshots, dialogs, or pending writes. An explicit link wins on entry. */
export function usePageState<T>(key: string, initial: T, linked = false) {
  const values = useContext(Page)?.visit.values;
  const [value, setValue] = useState<T>(() => !linked && values?.has(key) ? values.get(key) as T : initial);
  useLayoutEffect(() => { values?.set(key, value); }, [values, key, value]);
  return [value, setValue] as const;
}

/** A short description supplied by the page. It stays local until explicitly added to the draft. */
export function usePageTopic(text: string | null) {
  const describe = useContext(Page)?.describe;
  useLayoutEffect(() => {
    if (text === null) return;
    describe?.(text);
    return () => describe?.("");
  }, [describe, text]);
}

// Give each scrolling region an identity independent of its position on a rearranged dashboard.
const regions = ".jv-page__body,.jv-home,.jv-scroll,.jv-cal__scroll,.jv-calside,.jv-floorview,.jv-relview,.jv-kb,.jv-kb__list,.jv-graph__results,.jv-graph__chosen,.jv-settings__nav,.jv-settings__pane,.jv-setpane,.jv-lib-sheet textarea,.jv-usage-kpis,[data-layout-panel] > .jv-panel__body,.jv-widget > .jv-panel__body";
function scrollRegions(root: HTMLElement) {
  const entries = new Map<string, HTMLElement>();
  for (const element of root.querySelectorAll<HTMLElement>(regions)) {
    const panel = element.closest<HTMLElement>("[data-layout-panel],[data-widget],[data-stage],[data-scroll-place]");
    const id = panel?.dataset.layoutPanel ?? panel?.dataset.widget ?? panel?.dataset.stage ?? panel?.dataset.scrollPlace ?? "";
    const key = id + "/" + (element.classList[0] ?? element.tagName);
    let i = 0;
    while (entries.has(key + i)) i++;
    entries.set(key + i, element);
  }
  return entries;
}

function rememberScroll(root: HTMLElement, saved: Visit["scroll"], linked: boolean) {
  const pending = new Map(linked ? [] : saved);
  let frame = 0;
  // Slow reads replace outlines with content. Retry only until everything fits or the user takes over.
  const observer = new MutationObserver(() => { if (!frame) frame = requestAnimationFrame(restore); });
  const stop = () => { observer.disconnect(); cancelAnimationFrame(frame); };
  function restore() {
    frame = 0;
    for (const [id, element] of scrollRegions(root)) {
      const point = pending.get(id);
      if (!point) continue;
      element.scrollTo({ ...point, behavior: "instant" });
      if (Math.abs(element.scrollTop - point.top) < 1 && Math.abs(element.scrollLeft - point.left) < 1) pending.delete(id);
    }
    if (!pending.size) stop();
  }
  const input = new AbortController();
  if (pending.size) {
    for (const name of ["pointerdown", "wheel", "keydown"]) root.addEventListener(name, () => { pending.clear(); stop(); }, { capture: true, signal: input.signal });
    observer.observe(root, { subtree: true, childList: true });
    frame = requestAnimationFrame(restore);
  }
  return () => {
    stop();
    input.abort();
    // A strict-mode remount or an interrupted read can leave the destination unmeasured.
    saved.clear();
    pending.forEach((point, id) => saved.set(id, point));
    for (const [id, el] of scrollRegions(root)) {
      if (!pending.has(id) && (el.scrollTop || el.scrollLeft || el.classList.contains("jv-cal__scroll"))) saved.set(id, { top: el.scrollTop, left: el.scrollLeft });
    }
  };
}

export function PageView({ name, history, describe, linked, reduced, children }: {
  name: string; history: Map<string, Visit>; describe: Scope["describe"]; linked: boolean; reduced: boolean; children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [visit] = useState<Visit>(() => history.get(name) ?? { values: new Map(), scroll: new Map() });
  const [returning] = useState(() => history.has(name));
  const [direct] = useState(linked);
  useLayoutEffect(() => {
    history.set(name, visit);
    return rememberScroll(root.current!, visit.scroll, direct);
  }, [name, history, visit, direct]);
  useLayoutEffect(() => returning || reduced ? undefined : enterInOrder(root.current!), [returning, reduced]);
  return <Page.Provider value={{ visit, describe }}>
    <motion.div ref={root} className="desktop-page-content" data-destination={name} data-returning={returning}
      initial={reduced ? false : { opacity: returning ? .7 : 0, y: returning ? 0 : 8 }} animate={{ opacity: 1, y: 0 }}
      transition={{ duration: reduced ? 0 : returning ? .15 : .28, ease: [.16, 1, .3, 1] }}>
      {children}
    </motion.div>
  </Page.Provider>;
}
