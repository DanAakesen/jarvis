import test from "node:test";
import assert from "node:assert/strict";
import { backdropContrast, backdropToneGrid, backdropVeil, contrastRatio, backdropPalettes } from "@jarvis/contracts";
import { adjustedBackdropColor, backdropFrameColors, backdropLook, backdropMeanColor, backdropMeasureSize, backdropVeilPixels, displayMode, pictureLook } from "../src/design/backdrop.mjs";
import { lookKeys } from "../src/design/themes.mjs";

const revision = "0123456789abcdef0123456789abcdef";

test("the display mode follows the choice, and the system when the choice is System", () => {
  assert.equal(displayMode("light", false), "light");
  assert.equal(displayMode("dark", true), "dark");
  assert.equal(displayMode("system", true), "light");
  assert.equal(displayMode("system", false), "dark");
  assert.equal(displayMode(undefined, true), "dark");
});

test("Dots is the designed page, and a choice without what it needs is Dots as well", () => {
  const dots = { kind: "dots", color: null, revision: null, scrim: 0 };
  assert.deepEqual(backdropLook({ backdrop: "dots", "backdrop-color": "#336699", "backdrop-image": revision }, "dark"), dots);
  assert.deepEqual(backdropLook({}, "dark"), dots);
  assert.deepEqual(backdropLook({ backdrop: "color", "backdrop-color": null }, "dark"), dots);
  assert.deepEqual(backdropLook({ backdrop: "color", "backdrop-color": "blue" }, "dark"), dots);
  assert.deepEqual(backdropLook({ backdrop: "image", "backdrop-image": null }, "dark"), dots);
  assert.deepEqual(backdropLook({ backdrop: "image", "backdrop-image": "../escape" }, "dark"), dots);
});

test("the app's surfaces over a backdrop are shades of its colour that text can still be read on", () => {
  for (const mode of ["dark", "light"]) {
    const palette = backdropPalettes[mode];
    for (const tint of [null, "#000000", "#FFFFFF", "#3D1C17", "#14CBA5", "#B0602E", "#808080"]) {
      const colours = backdropFrameColors(tint, mode);
      for (const [name, colour] of Object.entries(colours)) {
        assert.ok(contrastRatio(colour, palette.muted) >= backdropContrast.muted && contrastRatio(colour, palette.faint) >= backdropContrast.faint, `${name} of ${tint} in ${mode}: ${colour}`);
      }
      assert.notEqual(colours.sunken, colours.raised, `${tint} in ${mode} has no depth`);
    }
  }
  assert.equal(backdropFrameColors("#3D1C17", "dark").base, "#3D1C17");
  assert.equal(backdropFrameColors(null, "dark").base, backdropPalettes.dark.page.toUpperCase());
});

test("a picture's surfaces follow its mean colour", () => {
  assert.equal(backdropMeanColor(new Uint8ClampedArray([10, 20, 30, 255, 30, 40, 50, 255])), "#141E28");
});

test("a colour is shown only as strong as lets quiet text be read on it, in both display modes", () => {
  for (const mode of ["dark", "light"]) {
    const palette = backdropPalettes[mode];
    for (const chosen of ["#FFFFFF", "#000000", "#FFB45C", "#14CBA5", "#336699"]) {
      const look = backdropLook({ backdrop: "color", "backdrop-color": chosen }, mode);
      assert.equal(look.kind, "color");
      assert.ok(contrastRatio(palette.muted, look.color) >= backdropContrast.muted, `${chosen} ${mode} muted`);
      assert.ok(contrastRatio(palette.faint, look.color) >= backdropContrast.faint, `${chosen} ${mode} faint`);
    }
  }
  // A colour that already reads well is used as chosen, and says nothing about being adjusted.
  assert.equal(adjustedBackdropColor("#2A2523", "dark"), null);
  assert.match(adjustedBackdropColor("#FFFFFF", "dark") ?? "", /^#[0-9A-F]{6}$/);
});

test("a picture that cannot be measured is drawn under the uniform cover that is safe for any picture", () => {
  for (const mode of ["dark", "light"]) {
    const look = backdropLook({ backdrop: "image", "backdrop-image": revision }, mode);
    assert.equal(look.kind, "image");
    assert.equal(look.revision, revision);
    assert.ok(look.scrim > 0.5 && look.scrim < 1, `scrim ${look.scrim}`);
    // A picture being previewed is not saved yet, and is covered the same way until it is measured.
    assert.deepEqual(pictureLook(mode), { kind: "image", color: null, revision: null, scrim: look.scrim });
  }
});

test("a picture is measured at the shared grid's size and never enlarged", () => {
  assert.deepEqual(backdropMeasureSize(2880, 1620), { width: 256, height: 144 });
  assert.deepEqual(backdropMeasureSize(1620, 2880), { width: 144, height: 256 });
  assert.deepEqual(backdropMeasureSize(100, 50), { width: 100, height: 50 });
  assert.deepEqual(backdropMeasureSize(8000, 10), { width: 256, height: 1 });
  assert.throws(() => backdropMeasureSize(0, 10), TypeError);
});

test("the veil becomes a mask that holds each cell's strength in its alpha and nothing else", () => {
  const dark = { columns: 2, rows: 1, alpha: Uint8Array.from([0, 203]) };
  const mask = backdropVeilPixels(dark);
  assert.deepEqual([...mask], [0, 0, 0, 0, 0, 0, 0, 203]);
  // A bright picture in the dark mode is covered where it is bright, and a dark one is left as it is.
  const bright = backdropVeil(backdropToneGrid(new Uint8Array(16 * 16 * 4).fill(255), 16, 16), "dark");
  const night = backdropVeil(backdropToneGrid(Uint8Array.from({ length: 16 * 16 * 4 }, (_, i) => (i % 4 === 3 ? 255 : 12)), 16, 16), "dark");
  assert.ok(bright.alpha.every(alpha => alpha > 150), "bright photo is covered");
  assert.ok(night.alpha.every(alpha => alpha === 0), "dark photo is left as it is");
});

test("the backdrop stays out of saved themes", () => {
  for (const key of ["backdrop", "backdrop-color", "backdrop-image"]) assert.ok(!lookKeys.includes(key), key);
});
