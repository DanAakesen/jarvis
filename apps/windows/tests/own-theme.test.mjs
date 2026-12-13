import test from "node:test";
import assert from "node:assert/strict";
import { contrast, designed, fit, hexOf, oklch, ownTheme } from "../src/design/own-theme.mjs";

const token = (sheet, name) => new RegExp(name + ": (#[0-9a-f]{6,8});").exec(sheet)?.[1];

test("a colour survives the trip through OKLCH and is moved only as far as contrast needs", () => {
  for (const hex of ["#ffb45c", "#14cba5", "#000000", "#ffffff", "#7a3fd1"]) assert.equal(hexOf(oklch(hex)), hex);
  assert.equal(fit("#ffb45c", "#1d1b19", 4.5), "#ffb45c");
  const onWhite = fit("#ffb45c", "#ffffff", 4.6);
  assert.ok(contrast(onWhite, "#ffffff") >= 4.6 && contrast(onWhite, "#ffffff") < 4.8, onWhite);
  // A mid-tone surface: whichever way reaches the contrast.
  assert.ok(contrast(fit("#808080", "#777777", 4.5), "#777777") >= 4.5);
});

test("a designed theme left alone adds nothing; any colour of the owner's gets every token at AA", () => {
  assert.equal(ownTheme({ accent: null, second: null, mode: "dark" }), "");
  for (const mode of ["dark", "light"]) for (const accent of ["#FF0000", "#AA65F4", "#FFFF00", "#000080", "#FFFFFF", "#000000", ...Object.values(designed).map(pair => pair[0])]) {
    const sheet = ownTheme({ accent, second: "#52DCFA", mode });
    const [surface, page] = mode === "dark" ? ["#1d1b19", "#141211"] : ["#ffffff", "#f7f5f4"];
    for (const n of ["", "-2"]) {
      const ink = token(sheet, "--accent" + n + "-ink");
      assert.ok(contrast(token(sheet, "--accent" + n), surface) >= 3, mode + accent + " accent" + n);
      assert.ok(contrast(ink, surface) >= 4.5 && contrast(ink, page) >= 4.5, mode + accent + " ink" + n);
      assert.ok(contrast(token(sheet, "--on-accent" + n), token(sheet, "--accent" + n)) >= 4.5, mode + accent + " on accent" + n);
      assert.ok(contrast(token(sheet, "--data-" + (n ? 2 : 1)), surface) >= 3, mode + accent + " data" + n);
    }
  }
  // On dark an accent that already reads is used exactly as chosen, and a second colour alone leaves the accent to the theme.
  assert.equal(token(ownTheme({ accent: "#FF0000", second: null, mode: "dark" }), "--accent"), "#ff0000");
  assert.equal(token(ownTheme({ accent: null, second: "#52DCFA", mode: "dark" }), "--accent"), undefined);
});
