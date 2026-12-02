import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { EDGES } from "../shared/geometry.mjs";
import { validWidgetSize } from "../shared/resize.mjs";

function valid(value) {
  return (
    value?.version === 1 &&
    Number.isSafeInteger(value.displayId) &&
    EDGES.includes(value.edge) &&
    Number.isFinite(value.ratio) &&
    value.ratio >= 0 &&
    value.ratio <= 1
  );
}

export function readDockPreference(file) {
  try {
    if (statSync(file).size > 4096) return null;
    const value = JSON.parse(readFileSync(file, "utf8"));
    return valid(value) ? value : null;
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

export function restoreDock(preference, displays, primaryDisplayId) {
  const saved = valid(preference) ? preference : null;
  return {
    displayId: displays.some((display) => display.id === saved?.displayId)
      ? saved.displayId
      : primaryDisplayId,
    edge: saved?.edge ?? "right",
    ratio: saved?.ratio ?? 0.42,
    ...(validWidgetSize(saved?.size) ? { size: saved.size } : {}),
  };
}

export function saveDockPreference(file, { displayId, edge, ratio, size }) {
  const value = { version: 1, displayId, edge, ratio };
  if (!valid(value)) throw new Error("Invalid dock preference");
  if (size != null) {
    if (!validWidgetSize(size)) throw new Error("Invalid widget size");
    value.size = { width: size.width, height: size.height };
  }
  mkdirSync(dirname(file), { recursive: true });
  // A complete replacement keeps an interrupted write from corrupting the last position.
  writeFileSync(`${file}.tmp`, JSON.stringify(value), "utf8");
  renameSync(`${file}.tmp`, file);
}
