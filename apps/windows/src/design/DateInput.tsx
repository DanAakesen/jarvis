import { useId, useRef, useState, type InputHTMLAttributes } from "react";
import { CalendarBlank, CaretLeft, CaretRight } from "@phosphor-icons/react";

const pad = (n: number) => String(n).padStart(2, "0");
const key = (date: Date) => date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate());
const at = (day: string) => { const [y, m, d] = day.split("-").map(Number); return new Date(y, m - 1, d || 1); };
/** The six weeks, Monday first, that show the month (YYYY-MM). */
function weeks(month: string) {
  const first = at(month + "-01");
  first.setDate(1 - (first.getDay() + 6) % 7);
  return Array.from({ length: 42 }, (_, i) => key(new Date(first.getFullYear(), first.getMonth(), first.getDate() + i)));
}

/** A date field whose calendar is drawn by the app. The date can still be typed; the button opens a month to pick from.
 * It renders the button, the input and the calendar side by side, so it goes inside a `.jv-field` or stands on its own. */
export function DateInput({ value, onChange, min, required, ...rest }: { value: string; onChange: (day: string) => void; min?: string; required?: boolean }
  & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "min" | "type">) {
  const id = useId(), pop = useRef<HTMLDivElement>(null);
  const today = key(new Date());
  const [month, setMonth] = useState((value || today).slice(0, 7));
  const shift = (by: number) => { const d = at(month + "-01"); setMonth(key(new Date(d.getFullYear(), d.getMonth() + by, 1)).slice(0, 7)); };
  const pick = (day: string) => { onChange(day); pop.current?.hidePopover(); };
  const days = weeks(month);
  return <>
    <button type="button" className="jv-datebtn" aria-label={(rest["aria-label"] ?? "Date") + ": open the calendar"} popoverTarget={id} disabled={rest.disabled}><CalendarBlank size={14} aria-hidden="true" /></button>
    <input {...rest} type="date" value={value} min={min} required={required} onChange={event => onChange(event.target.value)} />
    <div id={id} ref={pop} popover="auto" className="jv-float jv-datepop" role="dialog" aria-label="Choose a date"
      onToggle={event => { if (event.newState === "open") setMonth((value || today).slice(0, 7)); }}>
      <header><b>{at(month + "-01").toLocaleDateString(undefined, { month: "long", year: "numeric" })}</b><span className="jv-grow" />
        <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Previous month" onClick={() => shift(-1)}><CaretLeft size={14} aria-hidden="true" /></button>
        <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Next month" onClick={() => shift(1)}><CaretRight size={14} aria-hidden="true" /></button>
      </header>
      <div className="jv-datepop__grid">
        {days.slice(0, 7).map(day => <b key={day}>{at(day).toLocaleDateString(undefined, { weekday: "narrow" })}</b>)}
        {days.map(day => <button type="button" key={day} aria-label={at(day).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" })} aria-pressed={day === value}
          disabled={!!min && day < min} className={(day.slice(0, 7) === month ? "" : "is-out") + (day === today ? " is-today" : "")} onClick={() => pick(day)}>{at(day).getDate()}</button>)}
      </div>
      <footer>
        {!required && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" disabled={!value} onClick={() => pick("")}>Clear</button>}
        <span className="jv-grow" />
        <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" disabled={!!min && today < min} onClick={() => pick(today)}>Today</button>
      </footer>
    </div>
  </>;
}
