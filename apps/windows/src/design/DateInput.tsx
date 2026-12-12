import { useId, useRef, useState, type InputHTMLAttributes } from "react";
import { CalendarBlank, CaretLeft, CaretRight, Clock } from "@phosphor-icons/react";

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

const hours = Array.from({ length: 24 }, (_, i) => pad(i)), minutes = Array.from({ length: 12 }, (_, i) => pad(i * 5));
/** A time field whose picker is drawn by the app, like the date's: the time can still be typed, and the button opens the
 * hours and the minutes to pick from. Picking a minute closes it, so a time is two presses. It renders the button, the
 * input and the picker side by side, so it goes inside a `.jv-field` or stands on its own. */
export function TimeInput({ value, onChange, required, ...rest }: { value: string; onChange: (time: string) => void; required?: boolean }
  & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type">) {
  const id = useId(), pop = useRef<HTMLDivElement>(null);
  const hour = value.slice(0, 2), minute = value.slice(3, 5);
  const now = () => { const d = new Date(); return pad(d.getHours()) + ":" + pad(d.getMinutes()); };
  return <>
    <button type="button" className="jv-datebtn" aria-label={(rest["aria-label"] ?? "Time") + ": open the hours and minutes"} popoverTarget={id} disabled={rest.disabled}><Clock size={14} aria-hidden="true" /></button>
    <input {...rest} type="time" value={value} required={required} onChange={event => onChange(event.target.value)} />
    <div id={id} ref={pop} popover="auto" className="jv-float jv-datepop jv-timepop" role="dialog" aria-label="Choose a time">
      <header><b>{value || "No time"}</b></header>
      <div className="jv-timepop__grid" role="group" aria-label="Hour"><b>Hour</b>
        {hours.map(h => <button type="button" key={h} aria-pressed={h === hour} aria-label={h + " hours"} onClick={() => onChange(h + ":" + (minute || "00"))}>{h}</button>)}</div>
      <div className="jv-timepop__grid" role="group" aria-label="Minute"><b>Minute</b>
        {minutes.map(m => <button type="button" key={m} aria-pressed={m === minute} aria-label={m + " minutes"} onClick={() => { onChange((hour || now().slice(0, 2)) + ":" + m); pop.current?.hidePopover(); }}>{m}</button>)}</div>
      <footer>
        {!required && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" disabled={!value} onClick={() => { onChange(""); pop.current?.hidePopover(); }}>Clear</button>}
        <span className="jv-grow" />
        <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => { onChange(now()); pop.current?.hidePopover(); }}>Now</button>
      </footer>
    </div>
  </>;
}

/** A day and a time of day as one value ("YYYY-MM-DDTHH:MM"), in one field: the date with its calendar, then the time with its picker. */
export function DateTimeInput({ value, onChange, label, disabled }: { value: string; onChange: (value: string) => void; label: string; disabled?: boolean }) {
  const day = value.slice(0, 10), time = value.slice(11, 16);
  return <>
    <DateInput required disabled={disabled} aria-label={label + ", date"} value={day} onChange={next => { if (next) onChange(next + "T" + (time || "00:00")); }} />
    <TimeInput required disabled={disabled} aria-label={label + ", time"} value={time} onChange={next => { if (next) onChange(day + "T" + next); }} />
  </>;
}
