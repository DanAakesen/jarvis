import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";

type Props = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "action" | "primary" | "quiet" | "icon"; ref?: Ref<HTMLButtonElement> };

/** The design system's buttons with the call shape of the earlier controls, so a view that moves to the design system
 *  keeps its calls: a plain button, the primary one, a quiet one without a border, and an icon button. */
export function Button({ variant = "action", className = "", type = "button", ...props }: Props) {
  const look = variant === "icon" ? "jv-icon-btn jv-icon-btn--sm" : "jv-btn jv-btn--sm" + (variant === "primary" ? " jv-btn--primary" : variant === "quiet" ? " jv-btn--ghost" : "");
  return <button type={type} className={look + (className ? " " + className : "")} {...props} />;
}
export function IconButton({ label, children, title = label, ...props }: Props & { label: string; children: ReactNode }) {
  return <Button variant="icon" aria-label={label} title={title} {...props}>{children}</Button>;
}
