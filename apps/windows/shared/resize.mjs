import { clamp } from "./geometry.mjs";

export const resizeEdges = {
  left: ["e", "s", "se"],
  right: ["w", "s", "sw"],
  top: ["w", "e", "s", "sw", "se"],
  bottom: ["w", "e", "n", "nw", "ne"],
};
export function validWidgetSize(value) {
  return (
    value &&
    [value.width, value.height].every(
      (n) => Number.isFinite(n) && n > 0 && n <= 32768,
    )
  );
}
export function resizeLimits(frame, area, edge) {
  const center = frame.x + frame.width / 2;
  const maxWidth = Math.max(
    64,
    edge === "top" || edge === "bottom"
      ? 2 * Math.min(center - area.x - 8, area.x + area.width - center - 8)
      : edge === "left"
        ? area.x + area.width - frame.x - 8
        : frame.x + frame.width - area.x - 8,
  );
  const maxHeight = Math.max(
    64,
    edge === "bottom"
      ? frame.y + frame.height - area.y - 8
      : area.y + area.height - frame.y - 8,
  );
  return {
    minWidth: Math.min(360, maxWidth),
    minHeight: Math.min(320, maxHeight),
    maxWidth,
    maxHeight,
  };
}
export function resizedWidget(start, handle, delta, edge, limits) {
  const symmetric = edge === "top" || edge === "bottom" ? 2 : 1;
  const dx = handle.includes("w")
    ? -delta.x
    : handle.includes("e")
      ? delta.x
      : 0;
  const dy = handle.includes("n")
    ? -delta.y
    : handle.includes("s")
      ? delta.y
      : 0;
  return {
    width: Math.round(
      clamp(start.width + dx * symmetric, limits.minWidth, limits.maxWidth),
    ),
    height: Math.round(
      clamp(start.height + dy, limits.minHeight, limits.maxHeight),
    ),
  };
}
