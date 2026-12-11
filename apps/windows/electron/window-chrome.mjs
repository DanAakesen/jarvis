const WM_NCLBUTTONDBLCLK = 0x00a3;
const HTCAPTION = 2;

export function setExactBounds(window, target) {
  let requested = { ...target };
  // Frameless transparent windows can round their invisible frame outwards
  // at fractional DPI. Correct the readback once so repeated restores don't grow.
  for (let attempt = 0; attempt < 2; attempt++) {
    window.setBounds(requested, false);
    const actual = window.getBounds();
    if (Object.keys(target).every((key) => actual[key] === target[key])) break;
    requested = Object.fromEntries(
      Object.keys(target).map((key) => [
        key,
        requested[key] + target[key] - actual[key],
      ]),
    );
  }
}

// Transparent Electron windows can fill the work area without acquiring a
// native maximized state or restore bounds. Own both for this single window.
export function createWindowChrome(window, getWorkArea, onMaximized) {
  let maximized = false;
  let restoreBounds;
  const setMaximized = (value, normalBounds) => {
    if (window.isDestroyed() || value === maximized) return maximized;
    if (value) restoreBounds = { ...(normalBounds ?? window.getBounds()) };
    maximized = value;
    if (window.isMaximized()) window.unmaximize();
    window.setResizable(!value);
    setExactBounds(window, value ? getWorkArea() : restoreBounds);
    onMaximized(value);
    return maximized;
  };
  return {
    isMaximized: () => maximized,
    toggle: (normalBounds) => setMaximized(!maximized, normalBounds),
    restore: () => setMaximized(false),
    fit: () => {
      if (maximized && !window.isDestroyed())
        setExactBounds(window, getWorkArea());
    },
  };
}

// Transparent Windows windows can drag normally but omit the caption's
// default double-click action. Keep native dragging and fill that one gap.
export function installTitlebarDoubleClick(window, isFullApp, chrome) {
  window.hookWindowMessage(WM_NCLBUTTONDBLCLK, (hitTest) => {
    if (
      !isFullApp() ||
      hitTest.length < 4 ||
      hitTest.readUInt32LE(0) !== HTCAPTION
    )
      return;
    const normalBounds = window.getBounds();
    setImmediate(() => {
      // Native default handling may change bounds during this message. Keep
      // the pre-click snapshot and ignore work queued before closing/collapse.
      if (!window.isDestroyed() && isFullApp()) chrome.toggle(normalBounds);
    });
  });
}
