export const EDGES = ["left", "right", "top", "bottom"];
export const ORB_SIZE = 56;
export const HEADER_HEIGHT = 64;
export const ROW_WIDTH = 412;
export const CHAT_ROW_WIDTH = 484;
export const PANEL_HEIGHT = 248;
export const CHAT_PANEL_HEIGHT = 414;
export const REST_RETRACTION = 32;
export function headerOffsets(height, edge) {
  const bodyHeight = Math.max(0, height - HEADER_HEIGHT);
  return {
    orbTop: edge === "bottom" ? height - HEADER_HEIGHT : 0,
    rowTop: edge === "bottom" ? height - HEADER_HEIGHT : 0,
    bodyTop: edge === "bottom" ? 0 : HEADER_HEIGHT,
    bodyHeight,
  };
}
export function dockTranslation(edge, retraction) {
  return {
    x: edge === "left" ? -retraction : edge === "right" ? retraction : 0,
    y: edge === "top" ? -retraction : edge === "bottom" ? retraction : 0,
  };
}
// Retain 72px of tangential clearance for placement and interrupted transitions.
export const DOCK_REACH = 72;
const DOCK_CLEARANCE = DOCK_REACH + 8;
export const clamp = (value, min, max) =>
  Math.max(min, Math.min(Math.max(min, max), value));
export function nearestDock(point, area) {
  const distances = [
    Math.abs(point.x - area.x),
    Math.abs(point.x - area.x - area.width),
    Math.abs(point.y - area.y),
    Math.abs(point.y - area.y - area.height),
  ];
  const edge = EDGES[distances.indexOf(Math.min(...distances))];
  const ratio =
    edge === "left" || edge === "right"
      ? (point.y - area.y) / area.height
      : (point.x - area.x) / area.width;
  return { edge, ratio: clamp(ratio, 0, 1) };
}
export function anchorFor(area, edge, ratio = 0.5) {
  const inset = HEADER_HEIGHT / 2 + 8;
  // Four 44px targets, central orb, gaps and padding remain usable at corners.
  const rowClearance = Math.min(184, area.width / 2);
  return {
    x:
      edge === "left"
        ? area.x + inset
        : edge === "right"
          ? area.x + area.width - inset
          : area.x +
            clamp(area.width * ratio, rowClearance, area.width - rowClearance),
    y:
      edge === "top"
        ? area.y + inset
        : edge === "bottom"
          ? area.y + area.height - inset
          : area.y +
            clamp(
              area.height * ratio,
              DOCK_CLEARANCE,
              area.height - DOCK_CLEARANCE,
            ),
  };
}
export function nativeEnvelope(area, edge, ratio, size) {
  const anchor = anchorFor(area, edge, ratio);
  const width = Math.min(
    Math.max(CHAT_ROW_WIDTH, size?.width ?? 0) + 96,
    area.width,
  );
  const height = Math.min(
    Math.max(CHAT_PANEL_HEIGHT + HEADER_HEIGHT, size?.height ?? 0) + 96,
    area.height,
  );
  const side =
    edge === "left" || ((edge === "top" || edge === "bottom") && ratio < 0.5)
      ? "left"
      : "right";
  const horizontalClearance =
    edge === "left" || edge === "right" ? 40 : DOCK_CLEARANCE;
  const x = Math.round(
    clamp(
      anchor.x -
        (edge === "top" || edge === "bottom"
          ? width / 2
          : side === "left"
            ? horizontalClearance
            : width - horizontalClearance),
      area.x,
      area.x + area.width - width,
    ),
  );
  const y = Math.round(
    clamp(anchor.y - DOCK_CLEARANCE, area.y, area.y + area.height - height),
  );
  return {
    bounds: { x, y, width, height },
    anchor: { x: anchor.x - x, y: anchor.y - y },
    side,
    edge,
  };
}
export function widgetLayout(
  viewport,
  anchor,
  side,
  mode,
  edge,
  panelHeight = PANEL_HEIGHT,
  rowWidth = ROW_WIDTH,
) {
  if (edge === "top" || edge === "bottom") {
    const width =
      mode === "rest"
        ? HEADER_HEIGHT
        : Math.min(
            rowWidth,
            viewport.width - 16,
            2 * Math.min(anchor.x - 8, viewport.width - anchor.x - 8),
          );
    const height =
      HEADER_HEIGHT +
      (mode === "open"
        ? Math.min(panelHeight, viewport.height - HEADER_HEIGHT - 16)
        : 0);
    return {
      x: anchor.x - width / 2,
      y:
        edge === "top"
          ? anchor.y - HEADER_HEIGHT / 2
          : anchor.y + HEADER_HEIGHT / 2 - height,
      width,
      height,
    };
  }
  const room =
    side === "left"
      ? viewport.width - anchor.x + HEADER_HEIGHT / 2 - 8
      : anchor.x + HEADER_HEIGHT / 2 - 8;
  const width =
    mode === "rest"
      ? HEADER_HEIGHT
      : Math.min(rowWidth, viewport.width - 16, room);
  const height =
    HEADER_HEIGHT +
    (mode === "open"
      ? // Keep enough space above a side header for its resting dock anchor.
        Math.min(panelHeight, viewport.height - HEADER_HEIGHT - 56)
      : 0);
  return {
    x: clamp(
      anchor.x -
        (side === "left" ? HEADER_HEIGHT / 2 : width - HEADER_HEIGHT / 2),
      8,
      viewport.width - width - 8,
    ),
    y: clamp(anchor.y - HEADER_HEIGHT / 2, 8, viewport.height - height - 8),
    width,
    height,
  };
}

export function fullAppBounds(area) {
  const width = Math.min(1120, area.width - 32);
  const height = Math.min(820, area.height - 32);
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height,
  };
}

export function replyLayout(viewport, anchor, edge, header, mini = false) {
  const width = Math.min(304, viewport.width - 24);
  const height = Math.min(210, viewport.height - 24);
  const x =
    edge === "left"
      ? 12
      : edge === "right"
        ? viewport.width - width - 12
        : clamp(anchor.x - width / 2, 12, viewport.width - width - 12);
  const headerBottom = mini ? header.y + header.height : anchor.y + 32;
  const below = edge === "top" && !mini ? anchor.y + 8 : headerBottom + 12;
  const above = edge === "bottom" || below + height > viewport.height - 12;
  return {
    x,
    y: clamp(
      above ? (mini ? header.y : anchor.y - 32) - height - 12 : below,
      12,
      viewport.height - height - 12,
    ),
    width,
    height,
    above,
  };
}
