// The colour maths and quick picks of the colour picker. The iPhone has the same picks and the same rounding
// (JarvisColourChoice.swift), so a colour chosen on one reads back unchanged on the other.

export const neutrals = [
  { name: "Black", hex: "#000000" }, { name: "Dark grey", hex: "#333333" }, { name: "Grey", hex: "#808080" },
  { name: "Light grey", hex: "#CCCCCC" }, { name: "White", hex: "#FFFFFF" },
];

export const colours = [
  { name: "Red", hex: "#EF5356" }, { name: "Orange", hex: "#FFB45C" }, { name: "Yellow", hex: "#E4B21A" },
  { name: "Green", hex: "#21AD73" }, { name: "Teal", hex: "#14CBA5" }, { name: "Blue", hex: "#629DFD" },
];

/** `#RRGGBB` from typed text, with or without the `#`; null for anything else. @param {string} text */
export function normaliseHex(text) {
  const match = /^#?([0-9a-f]{6})$/i.exec(text.trim());
  return match?.[1] ? "#" + match[1].toUpperCase() : null;
}

/** Hue in degrees, saturation and brightness in percent, unrounded so the colour survives the way back.
 * @param {string} hex @returns {{ h: number, s: number, b: number }} */
export function hexToHsb(hex) {
  const value = parseInt((normaliseHex(hex) ?? "#000000").slice(1), 16);
  const r = (value >> 16) / 255, g = (value >> 8 & 255) / 255, blue = (value & 255) / 255;
  const peak = Math.max(r, g, blue), span = peak - Math.min(r, g, blue);
  const turn = span === 0 ? 0 : peak === r ? ((g - blue) / span) % 6 : peak === g ? (blue - r) / span + 2 : (r - g) / span + 4;
  return { h: (turn * 60 + 360) % 360, s: peak > 0 ? span / peak * 100 : 0, b: peak * 100 };
}

/** @param {{ h: number, s: number, b: number }} colour */
export function hsbToHex({ h, s, b }) {
  const value = b / 100, chroma = value * s / 100;
  const channel = (/** @type {number} */ offset) => {
    const k = (offset + h / 60) % 6;
    return Math.round((value - chroma * Math.max(0, Math.min(k, 4 - k, 1))) * 255).toString(16).padStart(2, "0");
  };
  return ("#" + channel(5) + channel(3) + channel(1)).toUpperCase();
}
