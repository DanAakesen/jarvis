/** Small moving parts of the design system that need a line of script: whether motion is wanted at all, the light that
    follows the pointer across a panel, and the moment a task is completed. The styles are in design/polish.css. */

/** True when the owner or Windows asks for no motion. */
export const still = () => document.documentElement.dataset.motion === "reduced" || matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The light that follows the pointer across a panel. It writes where the pointer is, inside the panel under it, as
    --mx and --my; components.css draws the light there and fades it in and out with :hover. One listener for the window. */
export function followPointer() {
  let request = 0, last: PointerEvent | null = null;
  const place = () => {
    request = 0;
    const panel = last?.target instanceof Element ? last.target.closest<HTMLElement>(".jv-panel") : null;
    if (!panel || !last) return;
    const box = panel.getBoundingClientRect();
    panel.style.setProperty("--mx", Math.round(last.clientX - box.left) + "px");
    panel.style.setProperty("--my", Math.round(last.clientY - box.top) + "px");
  };
  window.addEventListener("pointermove", event => {
    if (event.pointerType === "touch") return;
    last = event;
    request ||= requestAnimationFrame(place);
  }, { passive: true });
}

/** Completing a task is shown before the list changes: the box fills, the tick is drawn and a line runs through the
    title, and only then `done` runs. Reopening a task, and motion off, run it at once. */
export function tick(box: HTMLElement, completing: boolean, done: () => void) {
  const row = box.closest<HTMLElement>(".jv-task");
  if (row?.classList.contains("is-ticking")) return;
  if (!completing || !row || still()) { done(); return; }
  row.classList.add("is-ticking");
  const length = 390 * (Number(getComputedStyle(row).getPropertyValue("--jv-motion")) || 1);
  window.setTimeout(() => {
    done();
    window.setTimeout(() => row.classList.remove("is-ticking"), 450);
  }, length);
}
