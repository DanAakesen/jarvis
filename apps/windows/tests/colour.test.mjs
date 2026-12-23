import assert from "node:assert/strict";
import test from "node:test";
import { colours, hexToHsb, hsbToHex, neutrals, normaliseHex } from "../src/design/colour.mjs";

const hex = (r, g, b) => "#" + [r, g, b].map(v => v.toString(16).padStart(2, "0")).join("").toUpperCase();

test("every stored colour survives the picker unchanged", () => {
  const levels = [1, 254, ...Array.from({ length: 52 }, (_, i) => i * 5)];
  const wrong = [];
  for (const r of levels) for (const g of levels) for (const b of levels) {
    const value = hex(r, g, b);
    if (hsbToHex(hexToHsb(value)) !== value) wrong.push(value);
  }
  for (let grey = 0; grey <= 255; grey++) {
    const value = hex(grey, grey, grey);
    if (hsbToHex(hexToHsb(value)) !== value) wrong.push(value);
  }
  assert.deepEqual(wrong.slice(0, 5), []);
  for (const { hex: value } of [...neutrals, ...colours]) assert.equal(hsbToHex(hexToHsb(value)), value);
});

test("the sliders reach black, white and grey with no floor", () => {
  assert.equal(hsbToHex({ h: 200, s: 100, b: 0 }), "#000000");
  assert.equal(hsbToHex({ h: 200, s: 0, b: 100 }), "#FFFFFF");
  assert.equal(hsbToHex({ h: 200, s: 0, b: 20 }), "#333333");
  assert.equal(hsbToHex({ h: 360, s: 100, b: 100 }), "#FF0000");
});

test("a typed colour is exactly six digits", () => {
  assert.equal(normaliseHex(" 0a0b0c "), "#0A0B0C");
  assert.equal(normaliseHex("#ffffff"), "#FFFFFF");
  for (const text of ["", "#FFF", "#FFFFFF00", "##000000", "#GGGGGG", "black"]) assert.equal(normaliseHex(text), null, text);
});
