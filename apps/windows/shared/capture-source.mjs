// Dan can share two things from the screen: the Jarvis window, matched by its own source id (never by title), or one physical
// display. The main process lists and grants them; the page checks that the track Windows handed back is the one he chose.
const sourceKey = id => typeof id === "string" ? id.split(":").slice(0, 2).join(":") : "";

/** `jarvis` is the app window's `getMediaSourceId()`. Every other window is left out. */
export function captureChoices(sources, { jarvis, displays = [], primary } = {}) {
  const own = sourceKey(jarvis);
  const app = own.startsWith("window:") ? sources.find(source => sourceKey(source.id) === own) : undefined;
  const byId = new Map(displays.map(display => [String(display.id), display]));
  // A screen whose display is no longer connected is not offered. Without a display id the source is kept as listed.
  const screens = sources.filter(source => source.id.startsWith("screen:") && (!source.display_id || !byId.size || byId.has(source.display_id)));
  const at = source => byId.get(source.display_id)?.bounds ?? { x: 0, y: 0 };
  screens.sort((a, b) => at(a).x - at(b).x || at(a).y - at(b).y);
  const name = (source, index) => {
    if (screens.length === 1) return "Entire screen";
    const display = byId.get(source.display_id);
    if (!display) return source.name || "Screen " + (index + 1);
    const size = display.size ?? display.bounds, scale = display.scaleFactor || 1;
    return `Screen ${index + 1} · ${Math.round(size.width * scale)}×${Math.round(size.height * scale)}${display.id === primary ? " · main" : ""}`;
  };
  return [
    ...(app ? [{ kind: "jarvis", id: app.id, name: "Jarvis window", source: app }] : []),
    ...screens.map((source, index) => ({ kind: "screen", id: source.id, name: name(source, index), source })),
  ];
}

/** Electron keeps the chosen source id as the track's device id and calls a display "monitor" and a window "window". */
export function capturedMatches(choice, settings = {}) {
  const { displaySurface: surface, deviceId: device } = settings;
  const expected = choice.kind === "screen" ? "monitor" : "window";
  if (surface !== undefined && surface !== expected) return false;
  const named = typeof device === "string" && /^(screen|window|web-contents-media-stream):/.test(device);
  if (named && sourceKey(device) !== sourceKey(choice.id)) return false;
  return named || surface === expected;
}
