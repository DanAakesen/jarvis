/** Where focus was: the element and, for a field or the editor, its caret or selection. Used to give focus back after a review, a dialog or a menu. */
export type Spot = { el: HTMLElement; range?: Range; from?: number | null; to?: number | null };

/** Focus has nowhere to be: nothing holds it, or what held it was removed or hidden. Only then may code move it on its own. */
export const adrift = (): boolean => {
  const now = document.activeElement;
  return !now || now === document.body || now === document.documentElement || !now.isConnected;
};

export function remember(el: Element | null = document.activeElement): Spot | null {
  if (!(el instanceof HTMLElement) || el === document.body || !el.isConnected) return null;
  if (el.isContentEditable) {
    const s = getSelection(), r = s && s.rangeCount ? s.getRangeAt(0) : null;
    return { el, range: r && el.contains(r.commonAncestorContainer) ? r.cloneRange() : undefined };
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    try { return { el, from: el.selectionStart, to: el.selectionEnd }; } catch { return { el }; }
  }
  return { el };
}

/**
 * Scrolls the reply's own scroll box, and nothing outside it, so the caret or the focused control is in view. Focus is given with preventScroll so the list and the page
 * never jump, which leaves a short box (a narrow window with long addresses) with the caret out of sight below its fields until the first key moves it.
 */
export function reveal(el: HTMLElement | null | undefined): void {
  const box = el?.closest<HTMLElement>(".jv-mail-scroll");
  if (!el || !box || document.activeElement !== el) return;
  let at = el.getBoundingClientRect();
  if (el.isContentEditable) {
    const s = getSelection(), line = s && s.rangeCount ? s.getRangeAt(0).getClientRects()[0] : null;
    if (line && line.height > 0 && el.contains(s!.anchorNode)) at = line;
  }
  const edge = box.getBoundingClientRect();
  if (at.height === 0 || edge.height === 0) return;
  if (at.top < edge.top) box.scrollTop -= edge.top - at.top;
  else if (at.bottom > edge.bottom) box.scrollTop += Math.min(at.bottom - edge.bottom, at.top - edge.top);
}

/** Focuses the spot again with its caret or selection. False when it is gone or cannot take focus, so the caller can choose a fallback. */
export function restore(spot: Spot | null | undefined): boolean {
  const el = spot?.el;
  if (!spot || !el || !el.isConnected || el.hidden || el.closest("[hidden], [inert]")) return false;
  el.focus({ preventScroll: true });
  if (document.activeElement !== el) return false;
  if (el.isContentEditable) {
    const s = getSelection();
    if (!s) return true;
    const r = spot.range;
    if (r && el.contains(r.startContainer) && el.contains(r.endContainer)) { s.removeAllRanges(); s.addRange(r); }
    else { const end = document.createRange(); end.selectNodeContents(el); end.collapse(false); s.removeAllRanges(); s.addRange(end); }
  } else if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && typeof spot.from === "number") {
    try { el.setSelectionRange(spot.from, typeof spot.to === "number" ? spot.to : spot.from); } catch { /* a field type with no selection keeps its default */ }
  }
  reveal(el);
  return true;
}
