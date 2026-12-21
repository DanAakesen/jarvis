// Pure geometry for the shared side-panel resizer: fractional drag without initial jump,
// symmetric pointer proximity on both sides of the divider seam, and keyboard stepping.

export const MIN_PANE_WIDTH = 28;
export const MAX_PANE_WIDTH = 65;
export const DEFAULT_PANE_WIDTH = 40;
export const KEY_STEP = 2;
export const KEY_STEP_FAST = 5;
export const PROXIMITY_RADIUS = 56;

const roundHundredth = (/** @type {number} */ value) => Math.round(value * 100) / 100;

/** Clamp a pane width percentage to [min, max] with sub-pixel fractional precision.
 * @param {number} value @param {number} [min] @param {number} [max] */
export function clampPaneWidth(value, min = MIN_PANE_WIDTH, max = MAX_PANE_WIDTH) {
  if (!Number.isFinite(value)) return DEFAULT_PANE_WIDTH;
  return roundHundredth(Math.min(max, Math.max(min, value)));
}

/** Capture where the pointer grabbed relative to the panel's visual left edge so drag starts with zero jump.
 * @param {{ clientX: number, panelLeft: number }} start */
export function startPaneDrag({ clientX, panelLeft }) {
  return { grabOffset: clientX - panelLeft };
}

/** Compute the next fractional pane width percentage during a drag.
 * Returns null when the container has no usable width or an input is non-finite.
 * @param {{ clientX: number, grabOffset: number, containerRight: number, containerWidth: number, min?: number, max?: number }} input */
export function dragPaneWidth({
  clientX,
  grabOffset,
  containerRight,
  containerWidth,
  min = MIN_PANE_WIDTH,
  max = MAX_PANE_WIDTH,
}) {
  if (!(containerWidth > 0) || !Number.isFinite(clientX) || !Number.isFinite(grabOffset) || !Number.isFinite(containerRight)) {
    return null;
  }
  const seamX = clientX - grabOffset;
  return clampPaneWidth(((containerRight - seamX) / containerWidth) * 100, min, max);
}

/** Keyboard adjustment for a vertical separator controlling a right-hand pane.
 * Returns null for unhandled keys.
 * @param {number} width @param {string} key @param {boolean} [shiftKey] @param {number} [min] @param {number} [max] */
export function stepPaneWidth(width, key, shiftKey = false, min = MIN_PANE_WIDTH, max = MAX_PANE_WIDTH) {
  const step = shiftKey ? KEY_STEP_FAST : KEY_STEP;
  if (key === "ArrowLeft") return clampPaneWidth(width + step, min, max);
  if (key === "ArrowRight") return clampPaneWidth(width - step, min, max);
  if (key === "Home") return clampPaneWidth(min, min, max);
  if (key === "End") return clampPaneWidth(max, min, max);
  return null;
}

/** Smooth 0..1 proximity intensity as the pointer approaches the divider seam from either side.
 * Returns 0 outside the radius or when the divider is collapsed/hidden.
 * @param {{ clientX: number, clientY: number, seamX: number, top: number, bottom: number, radius?: number }} input */
export function resizerProximity({ clientX, clientY, seamX, top, bottom, radius = PROXIMITY_RADIUS }) {
  if (
    !(bottom > top)
    || !(radius > 0)
    || !Number.isFinite(clientX)
    || !Number.isFinite(clientY)
    || !Number.isFinite(seamX)
    || !Number.isFinite(top)
    || !Number.isFinite(bottom)
  ) {
    return 0;
  }
  const dx = Math.abs(clientX - seamX);
  const dy = clientY < top ? top - clientY : clientY > bottom ? clientY - bottom : 0;
  const distance = Math.hypot(dx, dy);
  if (distance >= radius) return 0;
  const t = 1 - distance / radius;
  const smooth = t * t * (3 - 2 * t);
  return Math.round(smooth * 1000) / 1000;
}
