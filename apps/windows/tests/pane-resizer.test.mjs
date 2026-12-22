import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DEFAULT_PANE_WIDTH,
  MAX_PANE_WIDTH,
  MIN_PANE_WIDTH,
  PROXIMITY_RADIUS,
  clampPaneWidth,
  dragPaneWidth,
  resizerProximity,
  startPaneDrag,
  stepPaneWidth,
} from "../src/chat/pane-resize.mjs";

const read = relative => readFileSync(new URL(relative, import.meta.url), "utf8");

test("fractional drag preserves grab offset with zero initial jump and smooth sub-percent movement", () => {
  // 1400px container [60..1460], panel visually 36% = 504px (left seam at 956px).
  const containerRight = 1460;
  const containerWidth = 1400;
  const panelLeft = 956;

  // User grabs 12px inside the panel's generous hit target (x = 968).
  const { grabOffset } = startPaneDrag({ clientX: 968, panelLeft });
  assert.equal(grabOffset, 12);

  // Zero jump on initial position.
  assert.equal(
    dragPaneWidth({ clientX: 968, grabOffset, containerRight, containerWidth }),
    36,
  );

  // Moving 1px left widens by 1/1400 (~0.07%), never snapping to whole 1% jumps or shrinking.
  const onePxLeft = dragPaneWidth({ clientX: 967, grabOffset, containerRight, containerWidth });
  assert.equal(onePxLeft, 36.07);
  assert.ok(onePxLeft > 36 && onePxLeft < 37, "sub-percent fractional step");

  // Moving 7px right narrows smoothly without integer quantization.
  const sevenPxRight = dragPaneWidth({ clientX: 975, grabOffset, containerRight, containerWidth });
  assert.equal(sevenPxRight, 35.5);

  // Clamped at min/max bounds and safe against zero/non-finite widths.
  assert.equal(dragPaneWidth({ clientX: 1400, grabOffset, containerRight, containerWidth }), MIN_PANE_WIDTH);
  assert.equal(dragPaneWidth({ clientX: 100, grabOffset, containerRight, containerWidth }), MAX_PANE_WIDTH);
  assert.equal(dragPaneWidth({ clientX: 968, grabOffset, containerRight, containerWidth: 0 }), null);
  assert.equal(clampPaneWidth(Number.NaN), DEFAULT_PANE_WIDTH);
});

test("drag from a CSS min-width clamped panel widens immediately with no dead zone", () => {
  // 800px container [0..800], stored state might be 36% (288px) while CSS min-width holds it at 360px (left = 440px, 45%).
  const { grabOffset } = startPaneDrag({ clientX: 450, panelLeft: 440 });
  assert.equal(dragPaneWidth({ clientX: 450, grabOffset, containerRight: 800, containerWidth: 800 }), 45);
  assert.equal(dragPaneWidth({ clientX: 446, grabOffset, containerRight: 800, containerWidth: 800 }), 45.5);
});

test("proximity glow approaches smoothly from either side, exceeds hit zone, and has zero idle glow", () => {
  const seam = { seamX: 900, top: 40, bottom: 840 };

  // Zero idle glow at or beyond proximity radius on both sides.
  assert.equal(resizerProximity({ ...seam, clientX: 900 - PROXIMITY_RADIUS, clientY: 300 }), 0);
  assert.equal(resizerProximity({ ...seam, clientX: 900 + PROXIMITY_RADIUS, clientY: 300 }), 0);
  assert.equal(resizerProximity({ ...seam, clientX: 400, clientY: 300 }), 0);

  // Symmetric from left (underlying page) and right (side panel) well outside the ~16-20px hit zone.
  assert.ok(PROXIMITY_RADIUS > 24, "proximity corridor is larger than the hit zone on both sides");
  const farLeft = resizerProximity({ ...seam, clientX: 900 - 36, clientY: 300 });
  const farRight = resizerProximity({ ...seam, clientX: 900 + 36, clientY: 300 });
  assert.equal(farLeft, farRight);
  assert.ok(farLeft > 0 && farLeft < 0.5, "gentle approach glow outside hit zone");

  const nearLeft = resizerProximity({ ...seam, clientX: 900 - 12, clientY: 300 });
  const nearRight = resizerProximity({ ...seam, clientX: 900 + 12, clientY: 300 });
  assert.equal(nearLeft, nearRight);
  assert.ok(nearLeft > farLeft && nearLeft < 1, "monotonic ramp toward the seam");
  assert.equal(resizerProximity({ ...seam, clientX: 900, clientY: 300 }), 1);

  // Outside vertical span fades out; collapsed/hidden resizer (narrow overlay) returns 0.
  assert.equal(resizerProximity({ ...seam, clientX: 900, clientY: 40 - PROXIMITY_RADIUS }), 0);
  assert.equal(resizerProximity({ seamX: 900, top: 0, bottom: 0, clientX: 900, clientY: 0 }), 0);
});

test("keyboard stepping adjusts right-hand pane width and preserves double-click default", () => {
  assert.equal(DEFAULT_PANE_WIDTH, 40);
  assert.equal(stepPaneWidth(36.25, "ArrowLeft"), 38.25);
  assert.equal(stepPaneWidth(36.25, "ArrowRight"), 34.25);
  assert.equal(stepPaneWidth(36, "ArrowLeft", true), 41);
  assert.equal(stepPaneWidth(36, "ArrowRight", true), 31);
  assert.equal(stepPaneWidth(64.5, "ArrowLeft"), MAX_PANE_WIDTH);
  assert.equal(stepPaneWidth(28.5, "ArrowRight"), MIN_PANE_WIDTH);
  assert.equal(stepPaneWidth(40, "Home"), MIN_PANE_WIDTH);
  assert.equal(stepPaneWidth(40, "End"), MAX_PANE_WIDTH);
  assert.equal(stepPaneWidth(40, "Enter"), null);
});

test("PageChat uses continuous transparent backdrop on desktop and opaque themed surface in narrow overlay", () => {
  const designChat = read("../src/design/chat.css");
  assert.match(designChat, /\.jv\.jv-page-chat\s*\{[^}]*background:\s*transparent;/);
  assert.doesNotMatch(designChat, /\.jv\.jv-page-chat\s*\{[^}]*background:\s*var\(--surface-sunken\)/);
  assert.match(designChat, /@container\s*\(max-width:\s*620px\)\s*\{\s*\.jv\.jv-page-chat\s*\{[^}]*background:\s*var\(--page\);/);
});

test("9px-inside-edge grab with 95px grow then 95px shrink stays within 1px of exact pointer travel", () => {
  const containerRight = 1280;
  const containerWidth = 1280;
  const startPx = containerWidth * 0.36; // 460.8px
  const startLeft = containerRight - startPx;

  // Grab 9 CSS px inside panel left edge, drag 95px left to grow.
  const growGrab = startPaneDrag({ clientX: startLeft + 9, panelLeft: startLeft });
  const grownPct = dragPaneWidth({ clientX: startLeft + 9 - 95, grabOffset: growGrab.grabOffset, containerRight, containerWidth });
  const grownPx = containerWidth * (grownPct / 100);
  assert.ok(Math.abs((grownPx - startPx) - 95) <= 1, `expected +95px growth, got ${grownPx - startPx}`);

  // Start a second drag 9 CSS px inside the new left edge, drag 95px right to shrink back.
  const grownLeft = containerRight - grownPx;
  const shrinkGrab = startPaneDrag({ clientX: grownLeft + 9, panelLeft: grownLeft });
  const shrunkPct = dragPaneWidth({ clientX: grownLeft + 9 + 95, grabOffset: shrinkGrab.grabOffset, containerRight, containerWidth });
  const shrunkPx = containerWidth * (shrunkPct / 100);
  assert.ok(Math.abs((grownPx - shrunkPx) - 95) <= 1, `expected -95px shrink, got ${grownPx - shrunkPx}`);
});

test("PaneResizer CSS provides generous non-scrollbar-stealing hit zone, zero idle glow, and reduced-motion rules", () => {
  const css = read("../src/chat/chat-side-panel.css");
  assert.match(css, /--resizer-out:\s*3px;/);
  assert.match(css, /--resizer-in:\s*16px;/);
  assert.match(css, /--resizer-proximity:\s*0;/);
  assert.match(css, /--resizer-color:\s*var\(--accent,\s*var\(--amber\)\);/);
  assert.match(css, /\.jv-ctx\s*>\s*\.side-panel-resizer\s*\{[^}]*--resizer-in:\s*10px;/);
  assert.match(css, /\.search-panel\s*>\s*\.side-panel-resizer\s*\{[^}]*--resizer-in:\s*14px;/);
  assert.match(css, /\.side-panel-resizer:is\(\[data-dragging="true"\],:focus-visible\)::before/);
  assert.match(css, /html\[data-motion=reduced\]\s+\.side-panel-resizer::before\s*\{\s*transition:\s*none;\s*\}/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.side-panel-resizer::before\s*\{\s*transition:\s*none;\s*\}\s*\}/);
});
