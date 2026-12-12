import { useCallback, useEffect, useSyncExternalStore } from "react";
import { accountThemes, applyThemeEdits, cleanThemes, readThemes, themesText, watchThemes, writeThemes } from "./themes.mjs";
import type { AppearanceController } from "../ui/useAppearance";

type Saved = ReturnType<typeof readThemes>;
const moved = "jarvis.windows.themes.moved.v1";

/** The owner's themes: on the account when its server keeps them, otherwise on this PC. `store` saves a new list and the
 *  theme in use, together with any other Appearance values, in one save. */
export function useThemes(c: AppearanceController) {
  const local = useSyncExternalStore(watchThemes, readThemes);
  const remote = accountThemes(c.profile);
  const saved: Saved = remote ?? local;

  // A list made on this PC before the account kept themes goes up once, when the account has none yet.
  useEffect(() => {
    if (!remote || remote.themes.length || !local.themes.length || c.saving) return;
    try { if (localStorage.getItem(moved)) return; localStorage.setItem(moved, "1"); } catch { return; }
    c.baseline.themes = c.profile?.appearance.themes ?? null;
    c.baseline["theme-id"] = c.profile?.appearance["theme-id"] ?? null;
    // Tried once: a refused upload is not sent again and again. The list stays on this PC.
    void c.save({ themes: local.themes, ...(remote["theme-id"] ? {} : { "theme-id": local["theme-id"] }) }).catch(() => undefined);
  }, [remote, local, c]);

  const store = useCallback(async (next: Saved, flat: AppearanceValues = {}, showNow = false) => {
    const clean = cleanThemes(next), account = accountThemes(c.profile);
    if (!account) {
      if (Object.keys(flat).length) await c.save(flat, showNow);
      writeThemes(clean);
      return;
    }
    // The edit is kept as steps against the list it was made from (`saved`), and the steps are applied to the account's
    // list as read right before the save, so a theme the phone saved meanwhile is not lost.
    // A value equal to the account's is left out of the save, so both keys can always be given.
    let sent = false;
    const base = saved, rebase = (current: AppearanceValues) => {
      const merged = applyThemeEdits(cleanThemes({ themes: current.themes, "theme-id": current["theme-id"] }), base, clean);
      // Both lists together can pass the limit; then this PC's new theme does not fit.
      const changed = clean.themes.filter(theme => themesText([theme]) !== themesText(base.themes.filter(item => item.id === theme.id)));
      if (changed.some(theme => !merged.themes.some(item => item.id === theme.id))) throw Error("There is room for 24 themes. Delete one first.");
      sent = themesText(merged.themes) !== themesText(current.themes) || merged["theme-id"] !== (current["theme-id"] ?? null);
      return { themes: merged.themes, "theme-id": merged["theme-id"] };
    };
    // The theme chosen is shown at once with the look, when asked.
    const chosen: AppearanceValues = clean["theme-id"] !== account["theme-id"] ? { "theme-id": clean["theme-id"] } : {};
    try { await c.save({ ...flat, ...chosen }, showNow, rebase); }
    catch (e) {
      const said = e instanceof Error ? e.message : "";
      if (!sent || /reach|session|Sign in|Wait for|Choose which/i.test(said)) throw e;
      // Refused (for example the theme was just deleted on the phone): nothing is sent again; the account's list is read
      // afresh so the page shows what is really saved.
      await c.refresh().catch(() => undefined);
      throw Error("Your themes changed on another device, so this was not saved. The list now shows what is saved; try again.");
    }
  }, [c, saved]);

  return { saved, store, onAccount: !!remote };
}
