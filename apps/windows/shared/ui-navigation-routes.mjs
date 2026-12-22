/** The contract routes Windows can apply and verify on screen. A route outside this list is refused with a receipt, never guessed. */
export const windowsUiRoutes = Object.freeze([
  "home", "chat", "notes", "tasks", "calendar", "health", "factory", "status", "settings", "usage/azure", "usage/github",
]);

const plain = new Set(windowsUiRoutes.filter(route => !route.includes("/")));

/** The contract route for what the app shows now, or null for a page the contract has no route for (the app then reports itself as not navigable). */
export function uiRouteForPage(page, usageView) {
  if (page === "usage") return usageView === "azure" || usageView === "github" ? "usage/" + usageView : null;
  return plain.has(page) ? page : null;
}

/** What to open for a supported route. */
export function uiTargetForRoute(route) {
  if (!windowsUiRoutes.includes(route)) return null;
  return route.startsWith("usage/") ? { page: "usage", usage: route.slice(6) } : { page: route };
}
