import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { still } from "../design/motion";
import { Palette } from "@phosphor-icons/react";
import { Menu, MenuRow } from "../design/Menu";
import { themeChange, themeInUse, themeList, type Theme } from "../design/themes.mjs";
import { useThemes } from "../design/useThemes";
import type { AppearanceController } from "../ui/useAppearance";

const same = (a: unknown, b: unknown) => (typeof a === "string" ? a.toUpperCase() : a ?? null) === (typeof b === "string" ? b.toUpperCase() : b ?? null);

/** Quick choice of theme on Home: the designed themes and the owner's own, the same list as in Appearance. */
export function ThemeButton({ controller: c, onError }: { controller: AppearanceController; onError: (text: string) => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { saved, store } = useThemes(c);
  const profile = c.profile;
  if (!profile) return null;
  const inUse = themeInUse(saved, profile.effective.accent);
  async function pick(theme: Theme) {
    setOpen(false); onError("");
    // Only what differs from the look in use is sent. The change starts from what the account holds now, so it is not taken for a clash with another device.
    const values = Object.fromEntries(Object.entries(themeChange(theme.values, profile!.options.fields))
      .filter(([name, value]) => value === null ? profile!.appearance[name] != null : !same(value, profile!.effective[name])));
    for (const name of Object.keys(values)) c.baseline[name] = profile!.appearance[name] ?? null;
    try {
      // The new theme opens from the button: the page is changed inside a view transition, and polish.css draws the opening circle.
      let done: Promise<unknown> | undefined;
      // The look and the theme in use are saved together.
      const change = () => { done = store({ ...saved, "theme-id": theme.id }, values, true); };
      const box = button.current?.getBoundingClientRect();
      if (box && !still() && typeof document.startViewTransition === "function") {
        document.documentElement.style.setProperty("--jv-vx", Math.round(box.left + box.width / 2) + "px");
        document.documentElement.style.setProperty("--jv-vy", Math.round(box.top + box.height / 2) + "px");
        await document.startViewTransition(() => flushSync(change)).updateCallbackDone;
      } else change();
      await done;
    } catch (reason) { onError(reason instanceof Error ? reason.message : "Could not change the theme."); }
  }
  const dot = (colour: unknown) => <span className="jv-themedot" style={{ background: String(colour) }} aria-hidden="true" />;
  return <>
    <button ref={button} type="button" className="jv-btn" aria-haspopup="menu" aria-expanded={open} disabled={c.saving} onClick={() => setOpen(!open)}><Palette size={15} aria-hidden="true" />{c.saving ? "Saving theme…" : "Theme"}</button>
    {open && button.current && <Menu anchor={button.current} label="Theme" width={184} onClose={() => setOpen(false)}>
      <div className="jv-menu-head">Theme</div>
      {themeList(saved).map(theme => <MenuRow key={theme.id} icon={dot(theme.values.accent)} checked={theme.id === inUse} onSelect={() => void pick(theme)}>{theme.name}</MenuRow>)}
    </Menu>}
  </>;
}
