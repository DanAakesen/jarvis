import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";

type Props = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "action" | "primary" | "quiet" | "icon"; ref?: Ref<HTMLButtonElement> };

/** The design system's buttons as components: a plain button, the primary one, a quiet one without a border, and an
 *  icon button. A view passes its own class for where the button sits, never for how it looks. */
export function Button({ variant = "action", className = "", type = "button", ...props }: Props) {
  const look = variant === "icon" ? "jv-icon-btn jv-icon-btn--sm" : "jv-btn jv-btn--sm" + (variant === "primary" ? " jv-btn--primary" : variant === "quiet" ? " jv-btn--ghost" : "");
  return <button type={type} className={look + (className ? " " + className : "")} {...props} />;
}
export function IconButton({ label, children, title = label, ...props }: Props & { label: string; children: ReactNode }) {
  return <Button variant="icon" aria-label={label} title={title} {...props}>{children}</Button>;
}

/** A dropdown with its name in front. The list of choices is drawn by components.css, like every dropdown of the design system. */
export function SelectField({ label, value, onChange, children }: { label: string; value: string; onChange: (value: string) => void; children: ReactNode }) {
  return <label className="jv-selectfield">{label}
    <select className="jv-select" data-interactive value={value} onChange={event => onChange(event.currentTarget.value)}
      // Escape closes the open list before it reaches the shortcut of the window around it.
      onKeyDown={event => { if (event.currentTarget.matches(":open")) event.stopPropagation(); }}>{children}</select>
  </label>;
}
