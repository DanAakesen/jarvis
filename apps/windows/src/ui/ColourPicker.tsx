import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { CaretDown } from "@phosphor-icons/react";
import { colours, hexToHsb, hsbToHex, neutrals, normaliseHex } from "../design/colour.mjs";

type Hsb = ReturnType<typeof hexToHsb>;
export type DrawnColour = { mode: "Dark" | "Light"; hex: string };

const groups = [["Black, white and greys", neutrals], ["Colours", colours]] as const;
const rainbow = "linear-gradient(90deg, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)";

/** One colour, as a row that opens its picker in place, so the page it colours stays in view.
 *  `value` is the stored choice; `drawn` says what a readability rule draws instead, without changing it.
 *  `onPick` follows the picker and `onDone` is the choice made (a click, a slider released, a value entered). */
export function ColourPicker({ label, name, value, unset, help, dirty, disabled, leading, drawn, className = "", children, onPick, onDone }: {
  label: ReactNode; name: string; value: string; unset?: boolean; help?: ReactNode; dirty?: boolean; disabled?: boolean; leading?: ReactNode;
  drawn?: (hex: string) => DrawnColour[]; className?: string; children?: ReactNode; onPick: (hex: string) => void; onDone?: () => void;
}) {
  const current = value.toUpperCase();
  const [open, setOpen] = useState(false);
  // The hue and saturation are held while the value is this picker's own, so black, white and grey do not reset them.
  const [held, setHeld] = useState(() => ({ hex: current, hsb: hexToHsb(current) }));
  const [typed, setTyped] = useState<string | null>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const id = useId();
  const hsb = held.hex === current ? held.hsb : hexToHsb(current);
  const expanded = open && !disabled;

  const timer = useRef<number | undefined>(undefined);
  const done = useRef(onDone); done.current = onDone;
  const finish = () => { window.clearTimeout(timer.current); done.current?.(); };
  // Held arrow keys are one choice, not one per step.
  const settle = () => { window.clearTimeout(timer.current); timer.current = window.setTimeout(finish, 700); };
  useEffect(() => finish, []);

  function follow(hex: string, next: Hsb) { setHeld({ hex, hsb: next }); onPick(hex); }
  function choose(hex: string) { setTyped(null); follow(hex, hexToHsb(hex)); finish(); }
  function commitTyped() { setTyped(null); finish(); }
  function keys(event: KeyboardEvent) {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    commitTyped(); setOpen(false); toggle.current?.focus();
  }

  const sliders: { part: keyof Hsb; title: string; max: number; unit: string; track: string }[] = [
    { part: "h", title: "Hue", max: 360, unit: "°", track: rainbow },
    { part: "s", title: "Saturation", max: 100, unit: "%", track: `linear-gradient(90deg, ${hsbToHex({ ...hsb, s: 0 })}, ${hsbToHex({ ...hsb, s: 100 })})` },
    { part: "b", title: "Brightness", max: 100, unit: "%", track: `linear-gradient(90deg, #000, ${hsbToHex({ ...hsb, b: 100 })})` },
  ];
  const adjusted = expanded ? (drawn?.(current) ?? []).filter(item => item.hex.toUpperCase() !== current) : [];

  return <div className={("jv-colourfield " + className).trim()}>
    <div className={"jv-setrow" + (dirty ? " is-dirty" : "")}>
      <b>{label}</b>{help && !expanded && <small>{help}</small>}
      <span className="jv-setrow__ctl">
        {leading}
        <button ref={toggle} type="button" className="jv-colourbtn" disabled={disabled} aria-expanded={expanded} aria-controls={expanded ? id : undefined}
          aria-label={name + " " + (unset ? "Default" : current)} data-colour={name} data-value={current}
          onClick={() => { if (expanded) finish(); setTyped(null); setOpen(!expanded); }}>
          <i className={"jv-colour" + (unset ? " is-default" : "")} style={{ "--swatch": current } as CSSProperties} aria-hidden="true" />
          <span className={unset ? undefined : "jv-mono"}>{unset ? "Default" : current}</span>
          <CaretDown aria-hidden="true" />
        </button>
        {children}
      </span>
    </div>
    {expanded && <div className="jv-picker" id={id} role="group" aria-label={name + " picker"} onKeyDown={keys}>
      <div className="jv-picker__picks">
        {groups.map(([title, swatches]) => <div key={title} className="jv-picker__swatches" role="group" aria-label={title}>
          {swatches.map(swatch => <button type="button" key={swatch.hex} aria-label={swatch.name} title={swatch.name + " " + swatch.hex}
            aria-pressed={!unset && swatch.hex === current} style={{ "--swatch": swatch.hex } as CSSProperties} onClick={() => choose(swatch.hex)} />)}
        </div>)}
      </div>
      {sliders.map(({ part, title, max, unit, track }) => <label key={part} className="jv-picker__line">
        <span>{title}</span>
        <input type="range" aria-label={name + " " + title.toLowerCase()} min={0} max={max} step={1} value={hsb[part]} style={{ "--track-fill": track } as CSSProperties}
          onChange={e => { const next = { ...hsb, [part]: e.target.valueAsNumber }; setTyped(null); follow(hsbToHex(next), next); }}
          onPointerUp={finish} onPointerCancel={finish} onKeyDown={() => window.clearTimeout(timer.current)} onKeyUp={settle} onBlur={finish} />
        <output>{Math.round(hsb[part])}{unit}</output>
      </label>)}
      <label className="jv-picker__line">
        <span>Hex</span>
        <span className="jv-field jv-mono"><input aria-label={name + " hex"} value={typed ?? (unset ? "" : current)} placeholder={unset ? "Default" : undefined} maxLength={7} spellCheck={false} autoComplete="off"
          aria-invalid={typed !== null && !normaliseHex(typed)}
          onChange={e => { setTyped(e.target.value); const hex = normaliseHex(e.target.value); if (hex) follow(hex, hexToHsb(hex)); }}
          onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); commitTyped(); } }} onBlur={commitTyped} /></span>
      </label>
      {adjusted.length > 0 && <div className="jv-picker__drawn">
        <p>Adjusted to stay readable. Your colour is kept as picked.</p>
        {adjusted.map(item => <span key={item.mode}><i style={{ "--swatch": item.hex } as CSSProperties} aria-hidden="true" />{item.mode} shows <b className="jv-mono">{item.hex}</b></span>)}
      </div>}
    </div>}
  </div>;
}
