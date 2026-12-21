import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { DotsThree } from "@phosphor-icons/react";
import { IconButton } from "../design/Buttons";
import { Menu, MenuRow } from "../design/Menu";
import { adrift } from "./focus.ts";

/** One action of a bar. A lower rank stays visible longer; a folded action moves into the More menu, so the bar never wraps. */
export type Fold = {
  key: string;
  /** Rank 0 never folds. */
  rank: number;
  node?: ReactNode;
  /** The action as a menu row, shown once the bar has folded it. `checked` marks the mode in use (a radio row), and `note` says so in More's name; `saved` counts a saved reply. */
  menu?: { label: string; icon?: ReactNode; onSelect: (anchor: HTMLElement) => void; disabled?: boolean; checked?: boolean; note?: string; saved?: boolean };
  /** Takes the free room, pushing what follows to the far edge. */
  spacer?: boolean;
};

/**
 * A single-line row of actions. Every action is rendered and measured; those that do not fit are hidden (not focusable, not
 * announced) and offered in an accessible More menu in the order of the bar. The folded ones stay mounted so their state and
 * focus targets are not lost, and the choice is recomputed whenever the room, the labels or the set of actions changes.
 * More carries what it holds: a dot and its name say when a folded action is the reply in use or a saved reply, and an open menu is
 * rebuilt (and its first row focused) whenever its rows change, or closed with focus handed to the action that took the place of
 * the menu when a wider bar unfolds them all.
 */
export function OverflowBar({ items, className, label, lead, reserve = 0 }: {
  items: Fold[]; className: string; label: string;
  /** Text at the start of the bar: it shrinks with an ellipsis before an action folds. */
  lead?: ReactNode;
  /** Width kept free for `lead`. */
  reserve?: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [folded, setFolded] = useState<string[]>([]);
  const [open, setOpen] = useState<HTMLElement | null>(null);
  const close = useCallback(() => setOpen(null), []);
  const signature = items.map(i => i.key).join("|");

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      if (!el.clientWidth) return;
      const style = getComputedStyle(el);
      const gap = parseFloat(style.columnGap) || 0;
      const room = el.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0) - reserve;
      const cells = Array.from(el.querySelectorAll<HTMLElement>(":scope > [data-fold]"));
      const more = el.querySelector<HTMLElement>(":scope > [data-more]");
      const sized = cells.map(cell => ({ key: cell.dataset.fold!, rank: Number(cell.dataset.rank), width: cell.offsetWidth }));
      const need = (list: typeof sized) => list.reduce((sum, c) => sum + c.width + gap, 0);
      let next: string[] = [];
      if (need(sized) > room) {
        const left = room - (more?.offsetWidth || 28) - gap;
        let used = 0, blocked = false;
        const keep = new Set<string>();
        for (const c of [...sized].sort((a, b) => a.rank - b.rank)) {
          if (!blocked && (c.rank === 0 || used + c.width + gap <= left)) { keep.add(c.key); used += c.width + gap; } else blocked = true;
        }
        next = sized.filter(c => !keep.has(c.key)).map(c => c.key);
      }
      setFolded(old => old.length === next.length && old.every((k, i) => k === next[i]) ? old : next);
    };
    measure();
    let frame = 0;
    const observer = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(measure); });
    observer.observe(el);
    el.querySelectorAll(":scope > [data-fold]").forEach(cell => observer.observe(cell));
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [signature, reserve, items.map(i => (typeof i.menu?.label === "string" ? i.menu.label : "")).join("|")]);

  const gone = items.filter(i => !i.spacer && folded.includes(i.key) && i.menu);
  const rows = gone.map(i => i.key).join("|");
  const more = useRef<HTMLButtonElement>(null);
  const shown = (): HTMLElement[] => Array.from(box.current?.querySelectorAll<HTMLElement>(":scope > [data-fold]:not(.is-folded)") ?? []);
  const reachable = () => !!more.current?.isConnected && !more.current.closest(".is-folded, [inert], [hidden]");
  // An action that folds away while it holds focus hands focus to More, which now holds it.
  useLayoutEffect(() => {
    const now = document.activeElement;
    if (now && box.current?.contains(now) && now.closest(".jv-mail-fold.is-folded")) more.current?.focus({ preventScroll: true });
  }, [folded]);
  // The rows an open menu showed last, so that when the bar widens and the menu empties, focus goes to the first of those actions that is now in the bar.
  const asked = useRef<string[]>([]);
  const swept = useRef<string[] | null>(null);
  useLayoutEffect(() => {
    if (open && gone.length) asked.current = gone.map(i => i.key);
    else if (open) { swept.current = asked.current; setOpen(null); }
  }, [open, rows]);
  useLayoutEffect(() => {
    const keys = swept.current;
    if (open || !keys) return;
    swept.current = null;
    if (!adrift()) return;
    const cells = shown();
    (keys.map(key => cells.find(cell => cell.dataset.fold === key)).find(Boolean) ?? cells[0])?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }, [open]);
  // A row chosen in the menu closes it, and focus is lost with it. Focus goes back to More before the action runs, so an action that takes the row away (Archive, Trash, Spam) finds
  // focus in its own row and carries it to the next one, and a question asked first returns to More. When the action left focus nowhere it stays on More (else the bar); when it moved
  // it (a dialog, the editor), it stays there.
  const chosen = (item: Fold, anchor: HTMLElement) => {
    close();
    if (reachable()) more.current!.focus({ preventScroll: true });
    item.menu!.onSelect(anchor);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!adrift()) return;
      if (reachable()) more.current!.focus({ preventScroll: true });
      else shown()[0]?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    }));
  };
  const saved = gone.filter(i => i.menu!.saved).length;
  const name = ["More actions", saved ? saved + " saved " + (saved === 1 ? "reply" : "replies") : "", ...gone.filter(i => i.menu!.note).map(i => i.menu!.label + " " + i.menu!.note)].filter(Boolean).join(", ");
  const marked = gone.some(i => i.menu!.checked || i.menu!.saved);
  return <div ref={box} className={className} role="group" aria-label={label}>
    {lead}
    {items.map(item => item.spacer ? <span key={item.key} className="jv-grow" data-spacer="" /> :
      <span key={item.key} className={"jv-mail-fold" + (folded.includes(item.key) ? " is-folded" : "")} data-fold={item.key} data-rank={item.rank}>{item.node}</span>)}
    <span className={"jv-mail-fold" + (gone.length ? "" : " is-folded")} data-more="" data-marked={marked ? "" : undefined}>
      <IconButton ref={more} label={name} aria-haspopup="menu" aria-expanded={!!open} onClick={event => setOpen(open ? null : event.currentTarget)}><DotsThree size={18} weight="bold" /></IconButton>
    </span>
    {open && gone.length > 0 && <Menu key={rows} anchor={open} label="More actions" onClose={close}>
      {gone.map(item => <MenuRow key={item.key} icon={item.menu!.icon} checked={item.menu!.checked} disabled={item.menu!.disabled} onSelect={() => chosen(item, open)}>{item.menu!.label}</MenuRow>)}
    </Menu>}
  </div>;
}
