import { useEffect, useState } from "react";
import { CheckCircle, X } from "@phosphor-icons/react";
import type { Library } from "../library/useLibrary";

type Notice = {
  message: string;
  undo?: () => void;
  task?: { id: string; done: boolean; version?: string };
};
const notices = new EventTarget();

/** Announce confirmed changes only. No record contents go into the message. */
export function notify(message: string, options: Omit<Notice, "message"> = {}) {
  notices.dispatchEvent(new CustomEvent("saved", { detail: { message, ...options } }));
}

export function Feedback({ library }: { library: Library }) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [hovering, hover] = useState(false), [focused, focus] = useState(false);
  useEffect(() => {
    const show = (event: Event) => setNotice((event as CustomEvent<Notice>).detail);
    notices.addEventListener("saved", show);
    return () => notices.removeEventListener("saved", show);
  }, []);
  useEffect(() => {
    if (!notice || hovering || focused) return;
    const timer = window.setTimeout(() => setNotice(null), notice.task || notice.undo ? 8000 : 2400);
    return () => clearTimeout(timer);
  }, [notice, hovering, focused]);
  if (!notice) return null;
  const dismiss = () => { setNotice(null); hover(false); focus(false); };
  // Wait for the refreshed version. A different, removed or already reverted task cannot be toggled.
  const expected = notice.task;
  const task = expected && library.tasks.items.find(t => t.id === expected.id && t.done === expected.done && t.version === expected.version);
  const canToggle = task && !library.saving && !library.tasks.edits.has(task.id);
  return <div className="jv jv-toast jv-feedback" onPointerEnter={() => hover(true)} onPointerLeave={() => hover(false)}
    onFocus={() => focus(true)} onBlur={() => focus(false)}>
    <CheckCircle size={18} aria-hidden="true"/><span role="status">{notice.message}</span>
    {(notice.undo || canToggle) && <button className="jv-btn jv-btn--sm" type="button" onClick={() => {
      dismiss();
      if (canToggle) library.toggleTask(task.id);
      else notice.undo?.();
    }}>Undo</button>}
    <button className="jv-icon-btn jv-icon-btn--sm" aria-label="Dismiss confirmation" type="button" onClick={dismiss}><X size={14}/></button>
  </div>;
}
