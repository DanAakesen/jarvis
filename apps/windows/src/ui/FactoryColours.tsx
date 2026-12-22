import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ArrowCounterClockwise, CheckCircle, Circle, CircleHalf, TestTube, WarningCircle } from "@phosphor-icons/react";
import { factoryColour, factoryColours, factoryTokens } from "../design/factory-colours.mjs";
import { toneNames } from "../factory/overview";
import { Row, Section } from "../settings/parts";
import { conflictMessage, type AppearanceController } from "./useAppearance";

// The same icon and word the status has on the pages, so two identical colours still read apart.
const statuses: Record<string, ReactNode> = {
  decision: <><WarningCircle weight="fill" aria-hidden="true" />{toneNames.needs_dan}</>,
  test: <><TestTube weight="fill" aria-hidden="true" />{toneNames.test}</>,
  working: <><CircleHalf aria-hidden="true" />{toneNames.working}</>,
  queued: <><Circle aria-hidden="true" />{toneNames.queued}</>,
  done: <><CheckCircle weight="fill" aria-hidden="true" />{toneNames.done}</>,
};

/** One status colour: how it looks, its value and the picker. `onPick` follows the picker, `onDone` is the choice made. */
function ColourRow({ label, name, hex, preview, disabled, onPick, onDone }: {
  label: string; name: string; hex: string; preview?: CSSProperties; disabled: boolean; onPick: (hex: string) => void; onDone: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(onDone); done.current = onDone;
  // React's onChange follows the picker while it is dragged. The browser's change event fires once, when it closes.
  useEffect(() => {
    const element = input.current, changed = () => done.current();
    element?.addEventListener("change", changed);
    return () => element?.removeEventListener("change", changed);
  }, []);
  return <Row plain label={label}>
    <span className={"jv-status jv-status--" + name} style={preview}>{statuses[name]}</span>
    <span className="jv-sub jv-mono">{hex}</span>
    <span className="jv-colour" style={{ "--swatch": hex } as CSSProperties}>
      <input ref={input} type="color" aria-label={label + " colour"} disabled={disabled} value={hex.toLowerCase()}
        onChange={e => onPick(e.target.value.toUpperCase())} onBlur={() => done.current()} />
    </span>
  </Row>;
}

/** Settings → Appearance → Factory. Each choice goes to the shared account at once, apart from the themes, the accent
 *  and the other changes waiting for Save. */
export function FactoryColours({ controller: c }: { controller: AppearanceController }) {
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState("");
  const picking = useRef<Record<string, string>>({});
  const profile = c.profile;
  if (!profile) return null;
  const stored = factoryColours.every(({ key }) => profile.options.fields[key]);
  const custom = factoryColours.some(({ key }) => profile.appearance[key] != null);
  const mode = document.documentElement.dataset.theme === "light" ? "light" : "dark";

  function forget(keys: string[]) {
    for (const key of keys) delete c.baseline[key];
    setPicked(before => Object.fromEntries(Object.entries(before).filter(([key]) => !keys.includes(key))));
  }
  async function store(changes: AppearanceValues) {
    setProblem("");
    try { await c.save(changes, true); }
    catch (e) {
      setProblem(e instanceof Error && e.message === conflictMessage
        ? "Changed on another device. The shared colour is shown; pick again to replace it."
        : "Not saved: Jarvis could not confirm the change. The shared colour is shown.");
      void c.refresh();
    }
    finally { forget(Object.keys(changes)); }
  }
  function pick(key: string, hex: string) {
    if (!(key in picking.current)) c.baseline[key] = profile!.appearance[key] ?? null;
    picking.current[key] = hex;
    setPicked(before => ({ ...before, [key]: hex }));
  }
  function done(key: string) {
    const hex = picking.current[key];
    if (hex === undefined) return;
    delete picking.current[key];
    if (hex === factoryColour(profile!.effective, key)) forget([key]);
    else void store({ [key]: hex });
  }
  function reset() {
    const changes: AppearanceValues = {};
    for (const { key } of factoryColours) { c.baseline[key] = profile!.appearance[key] ?? null; changes[key] = null; }
    void store(changes);
  }

  return <>
    <Section title="Factory" note={stored ? "Saved as soon as you pick one and shared with your other devices. Themes leave these alone."
      : "Your Jarvis server cannot save these colours yet, so the standard ones are used."}>
      {factoryColours.map(({ key, name, label }) => <ColourRow key={key} name={name} label={label} disabled={!stored}
        hex={picked[key] ?? factoryColour(profile.effective, key)}
        preview={picked[key] ? factoryTokens(picked, mode) as CSSProperties : undefined}
        onPick={hex => pick(key, hex)} onDone={() => done(key)} />)}
      <Row plain label="Standard colours" help="Resets these five only.">
        <button type="button" className="jv-btn jv-btn--sm" disabled={!stored || !custom} onClick={reset}><ArrowCounterClockwise aria-hidden="true" />Reset to defaults</button>
      </Row>
    </Section>
    {problem && <p className="jv-setalert" role="alert"><WarningCircle aria-hidden="true" />{problem}</p>}
  </>;
}
