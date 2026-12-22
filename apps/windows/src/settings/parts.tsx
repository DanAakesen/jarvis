import { createContext, useContext, type CSSProperties, type FormEvent, type InputHTMLAttributes, type ReactNode } from "react";
import { ArrowsClockwise, Desktop } from "@phosphor-icons/react";

/** What the open category says about itself above its lists. A category drawn outside Settings has none. */
export type Head = { title: string; stored?: "synced" | "local"; text: string; navigation?: ReactNode };
export const PaneHead = createContext<Head | null>(null);

/** One settings category: its heading, the lists that scroll, and a footer that stays in view. */
export function Pane({ footer, onSubmit, children }: { footer?: ReactNode; onSubmit?: (event: FormEvent<HTMLFormElement>) => void; children: ReactNode }) {
  const head = useContext(PaneHead);
  const content = <>
    <div className="jv-settings__body">
      {head && <div className="jv-sethead">
        <h2>{head.title}</h2>
        {head.stored && <span className={"jv-tag" + (head.stored === "local" ? " is-local" : "")}>
          {head.stored === "local" ? <Desktop /> : <ArrowsClockwise />}{head.stored === "local" ? "This PC only" : "Synced"}</span>}
        <p>{head.text}</p>
      </div>}
      {head?.navigation}
      {children}
    </div>
    {footer!=null&&<footer className="jv-settings__save">{footer}</footer>}
  </>;
  return onSubmit ? <form className="jv-settings__form" onSubmit={onSubmit}>{content}</form> : <div className="jv-settings__form">{content}</div>;
}

/** A titled group of rows on one raised surface. */
export function Section({ title, note, className = "", children }: { title?: ReactNode; note?: ReactNode; className?: string; children: ReactNode }) {
  return <section className="jv-setsec">
    {title && <h4>{title}</h4>}
    {note && <p>{note}</p>}
    <div className={"jv-setlist " + className}>{children}</div>
  </section>;
}

/** A row: name and help at the left, one control at the right. A stack row puts a wide control under them.
 *  The name is the first child of the label, so a control can be found by the name of its row. */
export function Row({ label, help, dirty, stack, count, plain, className: extra = "", children }: {
  label: ReactNode; help?: ReactNode; dirty?: boolean; stack?: boolean; count?: ReactNode; plain?: boolean; className?: string; children?: ReactNode;
}) {
  const className = "jv-setrow" + (stack ? " is-stack" : "") + (dirty ? " is-dirty" : "") + (extra ? " " + extra : "");
  const content = <><b>{label}</b>{help && <small>{help}</small>}{count != null && <em>{count}</em>}{children != null && <span className="jv-setrow__ctl">{children}</span>}</>;
  // A row of buttons or plain values is not a label: a label would hand its clicks to the first button.
  return plain ? <div className={className}>{content}</div> : <label className={className}>{content}</label>;
}

/** Fixed text the owner reads but cannot edit, one rule to a row. */
export function Rules({ title, note, lines }: { title: ReactNode; note: ReactNode; lines: string[] }) {
  return <Section title={title} note={note}>{lines.map((line, i) => <p key={i} className="jv-setrule">{line}</p>)}</Section>;
}

export function Toggle(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input type="checkbox" role="switch" className="jv-toggle" {...props} />;
}

/** A slider with its filled part and the value beside it. */
export function Range({ value, min, max, suffix = "", displayValue, ...props }: InputHTMLAttributes<HTMLInputElement> & { value: number; min: number; max: number; suffix?: string; displayValue?: ReactNode }) {
  const filled = max > min ? Math.max(0, Math.min(100, 100 * (value - min) / (max - min))) : 0;
  return <>
    <input className="jv-range" type="range" min={min} max={max} value={value} style={{ "--v": filled + "%" } as CSSProperties} {...props} />
    <output className="jv-num">{displayValue ?? <>{value}{suffix}</>}</output>
  </>;
}

const grouped = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
/** "1 to 100", or nothing when the range is not known. */
export const rangeText = (min?: number, max?: number) =>
  min === undefined || max === undefined ? undefined : grouped.format(min) + " to " + grouped.format(max);
export const count = (used: number, limit: number) => grouped.format(used) + " / " + grouped.format(limit);
