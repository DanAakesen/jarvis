// The five colours of a Factory status. Dan picks them in Settings → Appearance → Factory; they are shared Appearance
// fields, so they follow him to other devices, and they are apart from the accent and the themes.
import { fitBoth, isColour, surfaces } from "./own-theme.mjs";

export const factoryColours = [
  { key: "factory-decision", name: "decision", label: "Decision", value: "#EF5356" },
  { key: "factory-test", name: "test", label: "Awaiting test", value: "#59A6F8" },
  { key: "factory-working", name: "working", label: "Working", value: "#E4B21A" },
  { key: "factory-queued", name: "queued", label: "Queued", value: "#9099A6" },
  { key: "factory-done", name: "done", label: "Done", value: "#21AD73" },
];

/** The saved colour of a status, or its default where none (or no valid one) is saved.
 * @param {Record<string, unknown> | undefined} values @param {string} key @returns {string} */
export function factoryColour(values, key) {
  const saved = values?.[key];
  return isColour(saved) ? saved.toUpperCase() : factoryColours.find(colour => colour.key === key)?.value ?? "";
}

/** The CSS properties for one display mode: a mark at 3:1 and its text at 4.6:1. A colour that already reads stays as picked.
 * @param {Record<string, unknown> | undefined} values @param {"dark"|"light"} mode @returns {Record<string, string>} */
export function factoryTokens(values, mode) {
  return Object.fromEntries(factoryColours.flatMap(({ key, name }) => {
    const picked = factoryColour(values, key).toLowerCase();
    return [["--factory-" + name, fitBoth(picked, surfaces[mode], 3)], ["--factory-" + name + "-ink", fitBoth(picked, surfaces[mode], 4.6)]];
  }));
}
