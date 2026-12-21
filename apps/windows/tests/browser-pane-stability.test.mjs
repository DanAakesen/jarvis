import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const browserPane = readFileSync(new URL("../src/chat/BrowserPane.tsx", import.meta.url), "utf8");
const host = readFileSync(new URL("../browser-host/Program.cs", import.meta.url), "utf8");

test("BrowserPane keeps WebView2 viewport geometry invariant during tool activity and filters scroll events", () => {
  // An in-flow status row above .browser-frame shifts and resizes the native WebView2 HWND on every Voice scroll.
  assert.doesNotMatch(browserPane, /className="jv-browser-state"/);
  assert.match(browserPane, /role="status"/);
  // Capture-phase scroll listener must ignore unrelated scroll containers such as the Voice transcript.
  assert.match(browserPane, /target\.contains\(element\)/);
  assert.match(browserPane, /document\.addEventListener\("scroll",\s*followScroll,\s*true\)/);
});

test("native browser host avoids redundant HWND mutations and background erase flashes", () => {
  const showMatch = host.match(/public void Show\(int x, int y, int width, int height\)[\s\S]*?\n    \}\n\n    public void Hide\(\)/);
  assert.ok(showMatch, "Tab.Show should be defined");
  const showBody = showMatch[0];

  // Already-visible updates must not re-assert Z-order or SWP_SHOWWINDOW, and still notify parent moves.
  assert.match(showBody, /if \(_visible\)/);
  assert.match(showBody, /Native\.NoZOrder/);
  assert.match(showBody, /Controller\.NotifyParentWindowPositionChanged\(\);/);

  // Showing from hidden must size and enable WebView2 before revealing the native child window.
  const isVisibleAt = showBody.indexOf("Controller.IsVisible = true;");
  const showFlagAt = showBody.indexOf("Native.ShowWindowFlag");
  assert.ok(isVisibleAt > 0 && showFlagAt > isVisibleAt, "Controller.IsVisible must be set before SWP_SHOWWINDOW");

  // ChildWindow must suppress WM_ERASEBKGND to prevent Win32 background flashes during show/resize.
  assert.match(host, /WM_ERASEBKGND\s*=\s*0x14/);
  assert.match(host, /if \(m\.Msg == WM_ERASEBKGND\)\s*\{\s*m\.Result\s*=\s*\(IntPtr\)1;\s*return;\s*\}/);
});
