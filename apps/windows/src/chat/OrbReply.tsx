import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Check, Stop, X } from "@phosphor-icons/react";
import { Activity } from "./ChatView";
import { write } from "../ui/CopyAction";
import type { PreviewChat } from "./usePreviewChat";
/** What Jarvis says while the widget is folded: one card with the newest replies, beside the orb or under the mini bar. */
export function OrbReply({
  chat,
  rows,
  layout,
  reduced,
  onOpen,
  bar,
}: {
  /** Under the mini bar, which has its own field to answer in. */
  bar: boolean;
  chat: PreviewChat;
  rows: {id:string;kind:string;text:string}[];
  layout: {
    x: number;
    y: number;
    width: number;
    height: number;
    above: boolean;
  };
  reduced: boolean;
  onOpen: (id?:string) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [copied, setCopied] = useState("");
  const newest = rows.filter(row => row.kind === "reply" && row.id !== "streaming").at(-1);
  const remaining = useRef(5000);
  const { busy, dispatch, state } = chat;
  useEffect(() => {
    remaining.current = 5000;
  }, [state.request, busy]);
  useEffect(() => {
    // Under the mini bar the reply stays until it is dismissed or answered; beside the orb it folds away by itself.
    if (bar || busy || hovered || focused) return;
    const started = performance.now();
    const timer = window.setTimeout(
      () => dispatch({ type: "dismiss-reply", request: state.request }),
      remaining.current,
    );
    return () => {
      clearTimeout(timer);
      remaining.current = Math.max(
        0,
        remaining.current - (performance.now() - started),
      );
    };
  }, [bar, busy, state.request, hovered, focused, dispatch]);
  const footerStatus =
    rows.some((row: { kind: string }) => row.kind === "reply") &&
    (chat.busy || chat.state.phase === "stopped");
  return (
    <motion.aside
      className="jv jv-wpop orb-reply"
      data-interactive
      data-above={layout.above}
      aria-label="Jarvis replies"
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          setFocused(false);
      }}
      initial={{
        opacity: 0,
        y: reduced ? 0 : layout.above ? 10 : -10,
        scale: reduced ? 1 : 0.97,
      }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{
        opacity: 0,
        y: reduced ? 0 : -5,
        transition: { duration: reduced ? 0 : 0.24, ease: "easeOut" },
      }}
      transition={
        reduced
          ? { duration: 0 }
          : { type: "spring", stiffness: 430, damping: 35 }
      }
      style={{
        left: layout.x,
        top: layout.above ? layout.y + layout.height : layout.y,
        width: layout.width,
        maxHeight: layout.height,
        transformOrigin: layout.above ? "bottom center" : "top center",
      }}
    >
      <ol
        className="orb-reply-list"
        aria-label="Recent Jarvis replies"
        aria-live="polite"
        aria-relevant="additions text"
      >
        <AnimatePresence initial={false} mode="popLayout">
          {rows.map((row: { id: string; kind: string; text: string }) => (
            <motion.li
              key={row.id}
              layout={reduced ? false : "position"}
              initial={{ opacity: 0, y: reduced ? 0 : 16 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: reduced ? 0 : -16 }}
              transition={
                reduced
                  ? { duration: 0 }
                  : {
                      type: "spring",
                      stiffness: 440,
                      damping: 34,
                      opacity: { duration: 0.16 },
                    }
              }
            >
              <button
                className="orb-reply-row"
                onClick={()=>onOpen(row.kind==="reply"&&row.id!=="streaming"?row.id:undefined)}
                title="Open the full reply in Chat"
              >
                {row.kind === "status" ? (
                  <Activity chat={chat} />
                ) : (
                  <span className="orb-reply-text">{row.text||"Open result in Chat"}</span>
                )}
              </button>
            </motion.li>
          ))}
        </AnimatePresence>
      </ol>
      <div className="jv-wpop__row">
        {footerStatus ? (
          <Activity chat={chat} />
        ) : (
          <>
            <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => onOpen(newest?.id)}>Open chat</button>
            {bar
              ? <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" disabled={!newest?.text} title={copied === "failed" ? "Copy failed. Open the chat and select the text." : undefined}
                  onClick={() => { void write(newest!.text).then(() => "done", () => "failed").then(mark => { setCopied(mark); window.setTimeout(() => setCopied(""), 2400); }); }}>
                  {copied === "done" && <Check size={13} aria-hidden="true" />}{copied === "done" ? "Copied" : copied === "failed" ? "Copy failed" : "Copy"}</button>
              : <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => onOpen()}>Reply</button>}
            {!chat.live && <span className="jv-faint">Preview</span>}
          </>
        )}
        <span className="jv-grow" />
        {chat.turnBusy && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Stop reply" title="Stop reply" onClick={() => chat.dispatch({ type: "stop" })}><Stop size={14} aria-hidden="true" /></button>}
        <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Dismiss reply rows" title="Dismiss" onClick={() => chat.dispatch({ type: "dismiss-reply" })}><X size={14} aria-hidden="true" /></button>
      </div>
    </motion.aside>
  );
}
