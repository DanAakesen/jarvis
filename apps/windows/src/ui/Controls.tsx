import { MagnifyingGlass, Plus } from "@phosphor-icons/react";
import { useLayoutEffect, useRef } from "react";
import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import "./controls.css";

type Variant =
  | "action"
  | "primary"
  | "icon"
  | "square"
  | "pill"
  | "row"
  | "ring"
  | "quiet";
type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
  ref?: Ref<HTMLButtonElement>;
};

export function Button({
  variant = "action",
  className = "",
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={`ui-button ui-${variant} ${className}`}
      {...props}
    />
  );
}

export function IconButton({
  label,
  children,
  title = label,
  ...props
}: ButtonProps & { label: string; children: ReactNode }) {
  return (
    <Button variant="icon" aria-label={label} title={title} {...props}>
      {children}
    </Button>
  );
}

// The picker lives in the viewport's top layer. Use the trigger's viewport
// coordinates even when its widget is translated inside the browser preview.
function positionPicker(field: HTMLSelectElement) {
  const surface = field.closest(".widget, .full-chat-app");
  if (!surface) return;
  const bounds = surface.getBoundingClientRect();
  const trigger = field.getBoundingClientRect();
  const below = Math.min(bounds.bottom, window.innerHeight) - trigger.bottom - 12;
  const above = trigger.top - Math.max(bounds.top, 0) - 12;
  const styles = getComputedStyle(field);
  const rowHeight = parseFloat(styles.getPropertyValue("--picker-row-height"));
  const maxHeight = parseFloat(styles.getPropertyValue("--picker-max-height"));
  const desired = Math.min(maxHeight, field.options.length * rowHeight + 10);
  const useAbove = below < desired && above > below;
  field.dataset.placement = useAbove ? "above" : "below";
  field.style.setProperty("--picker-left", `${trigger.left}px`);
  field.style.setProperty("--picker-width", `${trigger.width}px`);
  field.style.setProperty("--picker-top", `${trigger.bottom}px`);
  field.style.setProperty("--picker-bottom", `${window.innerHeight - trigger.top}px`);
  field.style.setProperty(
    "--picker-room", `${Math.max(0, Math.floor(useAbove ? above : below))}px`,
  );
}

export function SelectField({ label, value, onChange, children }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  const fieldRef = useRef<HTMLSelectElement>(null);
  const frame = useRef(0);

  function trackPicker(field: HTMLSelectElement) {
    positionPicker(field);
    cancelAnimationFrame(frame.current);
    // Keep the menu attached through widget transforms, scrolling and resizing.
    function follow() {
      if (!field.matches(":open")) return;
      positionPicker(field);
      frame.current = requestAnimationFrame(follow);
    }
    frame.current = requestAnimationFrame(follow);
  }

  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    positionPicker(field);
    return () => cancelAnimationFrame(frame.current);
  }, []);

  return (
    <label>
      {label}
      <select
        className="ui-field ui-select"
        ref={fieldRef}
        data-interactive
        value={value}
        onChange={event => onChange(event.currentTarget.value)}
        onFocus={event => trackPicker(event.currentTarget)}
        onPointerDown={event => trackPicker(event.currentTarget)}
        onClick={event => trackPicker(event.currentTarget)}
        onKeyDown={event => {
          if (event.currentTarget.matches(":open")) {
            // Escape dismisses the picker before the widget's Escape shortcut.
            event.stopPropagation();
          } else {
            trackPicker(event.currentTarget);
          }
        }}
      >
        {children}
      </select>
    </label>
  );
}

export function SearchDock({
  label,
  query,
  onChange,
  createLabel,
  onCreate,
}: {
  label: string;
  query: string;
  onChange: (query: string) => void;
  createLabel: string;
  onCreate: () => void;
}) {
  return (
    <div className="ui-search-dock">
      <label className="ui-search">
        <MagnifyingGlass size={18} aria-hidden="true" />
        <input
          type="search"
          aria-label={label}
          placeholder={label}
          value={query}
          onChange={(e) => onChange(e.target.value)}
        />
      </label>
      <IconButton label={createLabel} variant="square" onClick={onCreate}>
        <Plus size={23} />
      </IconButton>
    </div>
  );
}
