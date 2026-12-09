import { useEffect } from "react";
import { nearestTheme } from "./theme.mjs";

/** Keeps html[data-jv-theme] on the design theme nearest to the accent chosen in Appearance. */
export function useDesignTheme() {
  useEffect(() => {
    const root = document.documentElement;
    const apply = () => { root.dataset.jvTheme = nearestTheme(getComputedStyle(root).getPropertyValue("--amber")); };
    apply();
    const watch = new MutationObserver(apply);
    watch.observe(root, { attributes: true, attributeFilter: ["style", "data-theme"] });
    return () => watch.disconnect();
  }, []);
}
