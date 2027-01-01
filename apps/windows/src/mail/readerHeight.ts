import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

/**
 * How tall the open message is. Until the person sizes it, a letter opens at the height of its own content (never below a comfortable
 * floor, never above `HEIGHT_DEFAULT`), measured once when it is first shown and left alone by a reply, a review, an attachment or a
 * restored draft. A height the person chose is kept on this PC and wins; what is shown is held to the room the list has.
 */
export const heightKey = "jarvis.windows.mail.reader-height";
export const HEIGHT_DEFAULT = 480;
export const HEIGHT_STEP = 80;
const FLOOR = 180, COMFORT = 300, ROW = 56, GAP = 6;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const local = (): Store | null => { try { return localStorage; } catch { return null; } };

/** The height the person chose, or null when they never did (an unreadable value counts as never). */
export function readPreferred(store: Store | null = local()): number | null {
  try {
    const raw = store?.getItem(heightKey);
    if (raw === null || raw === undefined) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= FLOOR && n <= 4000 ? Math.round(n) : null;
  } catch { return null; }
}
/** Keeps a chosen height; null forgets it, so the letter is sized by its content again. */
export function savePreferred(value: number | null, store: Store | null = local()) {
  try { if (value === null) store?.removeItem(heightKey); else store?.setItem(heightKey, String(Math.round(value))); } catch { /* the height then lasts for this window */ }
}

/** The most the open message can take: the list's visible height less its own row, never below a readable floor. */
export const roomFor = (viewport: number, row = ROW) => Math.max(FLOOR, Math.round(viewport - row - GAP));
export const lowest = (room: number) => Math.min(COMFORT, room);

/** The height a letter opens at: its content, between the comfortable floor and the default. Unknown content opens at the default. */
export const opening = (content: number | null) => content === null ? HEIGHT_DEFAULT : clamp(Math.round(content), COMFORT, HEIGHT_DEFAULT);

/** The height to show. A drag in progress is followed exactly; Fit takes all the room; otherwise the chosen height, else the opening height, held to the room. */
export function usable(input: { preferred: number | null; content?: number | null; fit: boolean; room: number; drag: number | null }): number {
  const { preferred, content = null, fit, room, drag } = input;
  if (drag !== null) return clamp(Math.round(drag), lowest(room), room);
  return fit ? room : clamp(preferred ?? opening(content), lowest(room), room);
}
/** One − or + step from the height now shown. */
export const stepped = (shown: number, direction: 1 | -1, room: number) => clamp(shown + direction * HEIGHT_STEP, lowest(room), room);

const scrolls = new Map<string, number>();
/** Where each message was last read, for this window: coming back to a row puts the letter where it was. */
export const rememberScroll = (id: string, top: number) => { scrolls.set(id, top); };
export const recallScroll = (id: string) => scrolls.get(id) ?? 0;

/**
 * The open message's height for a list: measured against the list's own box, so it follows the window. `drag` is the bottom edge:
 * `begin`, `move` and `end` follow the pointer exactly, and only `end` is kept.
 */
export function useReaderHeight(box: RefObject<HTMLElement | null>, openId: string | null) {
  const [preferred, setPreferred] = useState(() => readPreferred());
  const [fit, setFit] = useState(false);
  const [room, setRoom] = useState(() => roomFor(600));
  const [drag, setDrag] = useState<number | null>(null);
  // What the open letter measured when it was first shown (null: it could not be measured, so it opens at the default). One measure per opened conversation,
  // and one more (`again`) when a formatted view that was still on its way has landed.
  const [measured, setMeasured] = useState<{ id: string; px: number | null; again?: boolean } | null>(null);
  const content = measured && measured.id === openId ? measured.px : null;
  const shown = usable({ preferred, content, fit, room, drag });
  const live = useRef({ shown, room });
  live.current = { shown, room };
  const origin = useRef<{ y: number; height: number; last: number } | null>(null);

  useEffect(() => {
    const area = box.current;
    if (!area) return;
    const measure = () => {
      const row = area.querySelector<HTMLElement>(".jv-mail-row.is-open")?.offsetHeight;
      setRoom(roomFor(area.clientHeight, row || ROW));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => observer.disconnect();
  }, [box, openId]);

  useEffect(() => { setFit(false); }, [openId]);

  const keep = (value: number | null) => { setPreferred(value); savePreferred(value); };
  const measure = useCallback((id: string, px: number | null, again = false) => setMeasured(old => old && old.id === id && !again ? old : { id, px, again }), []);
  const step = useCallback((direction: 1 | -1) => { const next = stepped(live.current.shown, direction, live.current.room); setFit(false); setPreferred(next); savePreferred(next); }, []);
  return {
    shown, room, fit, preferred, dragging: drag !== null,
    canShrink: shown > lowest(room), canGrow: shown < room,
    /** The conversation whose height was taken again once its formatted view landed. */
    settled: measured?.again && measured.id === openId ? openId : null,
    /** The letter's content height when it was first shown (null: it could not be measured). A reply, a review, an attachment or a restored draft never moves it;
     * only a formatted view that was still on its way measures once more (`again`). */
    measure,
    step,
    reset: () => { setFit(false); keep(null); },
    toggleFit: () => setFit(value => !value),
    begin: (y: number) => { origin.current = { y, height: live.current.shown, last: live.current.shown }; setDrag(live.current.shown); },
    move: (y: number) => { if (origin.current) { origin.current.last = origin.current.height + y - origin.current.y; setDrag(origin.current.last); } },
    end: () => {
      if (!origin.current) return;
      const final = usable({ preferred, fit, room: live.current.room, drag: origin.current.last });
      origin.current = null; setDrag(null); setFit(false); keep(final);
    },
  };
}
export type ReaderHeight = ReturnType<typeof useReaderHeight>;
