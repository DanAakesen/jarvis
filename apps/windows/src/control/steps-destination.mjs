import { normalize, shownItems } from "../home/home-layout.mjs";
import { normalize as panels } from "../design/panel-layout.mjs";

/** @param {Pick<Storage,"getItem">} storage @returns {"home"|"health"|null} */
export function stepsDestination(storage) {
  try {
    const home = normalize(JSON.parse(storage.getItem("jarvis.windows.home.v1") ?? "null"));
    if (shownItems(home).some(item => item.id === "activity" && !item.off.includes("steps"))) return "home";
    const health = panels(JSON.parse(storage.getItem("jarvis.windows.health-layout.v1") ?? "null"));
    return health.steps?.hidden.includes("Every day") ? null : "health";
  } catch { return null; }
}
