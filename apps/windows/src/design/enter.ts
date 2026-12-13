/**
 * The entrance of a page: its panels arrive one after another in reading order, wherever they sit in the layout, and the
 * rows of each list follow their panel from the top down. The style sheet (`polish.css`) reads the place of a panel from
 * `--jv-i` and of a row from `--jv-r`; without them it falls back to the place among the siblings.
 *
 * A page fills in over its first moments (its code and its data arrive), so the count goes on for a short while.
 */
const rowsOf = ":is(.jv-task, .jv-note, .jv-res, .jv-table tbody tr):not([data-enter])";

export function enterInOrder(root: HTMLElement, forMs = 2600) {
  let panels = 0;
  const rows = new WeakMap<Element, number>();
  const mark = () => {
    for (const panel of root.querySelectorAll<HTMLElement>(".jv-panel:not([data-enter])")) {
      panel.dataset.enter = "";
      panel.style.setProperty("--jv-i", String(Math.min(panels++, 9)));
    }
    for (const row of root.querySelectorAll<HTMLElement>(rowsOf)) {
      const list = row.closest(".jv-panel") ?? root, place = rows.get(list) ?? 0;
      rows.set(list, place + 1);
      row.dataset.enter = "";
      row.style.setProperty("--jv-r", String(Math.min(place, 16)));
    }
  };
  mark();
  const observer = new MutationObserver(mark);
  observer.observe(root, { childList: true, subtree: true });
  // A tab switch, filter or scroll during the first wave should reveal the new content immediately.
  const input = new AbortController();
  const finish = () => {
    observer.disconnect();
    input.abort();
    root.dataset.arrived = "";
  };
  for (const event of ["pointerdown", "keydown", "wheel", "click"]) {
    root.addEventListener(event, finish, { capture: true, signal: input.signal });
  }
  const timer = window.setTimeout(finish, forMs);
  return () => { observer.disconnect(); input.abort(); window.clearTimeout(timer); };
}
