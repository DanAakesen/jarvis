import { useEffect, useRef, useState } from "react";
import { Palette } from "@phosphor-icons/react";
import { Menu, MenuRow } from "../design/Menu";
import { customTheme, sameColour } from "../design/theme.mjs";
import type { AppearanceController } from "../ui/useAppearance";

const storage = "jarvis.windows.custom-theme.v1";
type Custom = { accent: string; "accent-secondary": string | null; "app-icon": string };
function stored(): Custom | null {
  try {
    const value = JSON.parse(localStorage.getItem(storage) ?? "null");
    return value && typeof value.accent === "string" && typeof value["app-icon"] === "string" ? value : null;
  } catch { return null; }
}

/** Quick choice of theme on Home: the standard themes of Appearance and the owner's own colours. The account holds one
 * theme, so the custom colours are remembered on this PC while a standard theme is in use. */
export function ThemeButton({ controller: c, onError }: { controller: AppearanceController; onError: (text: string) => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false), [custom, setCustom] = useState(stored);
  const profile = c.profile;
  const mine = profile ? customTheme(profile.effective, profile.appearance, profile.options.orbPresets) as Custom | null : null;
  const key = mine ? JSON.stringify(mine) : "";
  useEffect(() => {
    if (!mine) return;
    setCustom(mine);
    try { localStorage.setItem(storage, key); } catch { /* The custom theme is then offered only while it is in use. */ }
  }, [key]);
  if (!profile) return null;
  const accent = profile.effective.accent;
  async function pick(values: AppearanceValues) {
    setOpen(false); onError("");
    // The change starts from what the account holds now, so it is not taken for a clash with another device.
    for (const name of Object.keys(values)) c.baseline[name] = profile!.appearance[name] ?? null;
    try { await c.save(values, true); } catch (reason) { onError(reason instanceof Error ? reason.message : "Could not change the theme."); }
  }
  const dot = (colour: string) => <span className="jv-themedot" style={{ background: colour }} aria-hidden="true" />;
  return <>
    <button ref={button} type="button" className="jv-btn" aria-haspopup="menu" aria-expanded={open} disabled={c.saving} onClick={() => setOpen(!open)}><Palette size={15} aria-hidden="true" />{c.saving ? "Saving theme…" : "Theme"}</button>
    {open && button.current && <Menu anchor={button.current} label="Theme" width={184} onClose={() => setOpen(false)}>
      <div className="jv-menu-head">Theme</div>
      {profile.options.orbPresets.map(preset => <MenuRow key={preset.id} icon={dot(preset.primary)} checked={!mine && sameColour(accent, preset.primary)}
        onSelect={() => void pick({ "app-icon": preset.id, accent: preset.primary })}>{preset.label}</MenuRow>)}
      {custom && <MenuRow icon={dot(custom.accent)} checked={!!mine} onSelect={() => void pick(custom)}>Custom</MenuRow>}
    </Menu>}
  </>;
}
