import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ArrowUpRight, Stop, X } from "@phosphor-icons/react";
import { Activity } from "./ChatView";
import { Button, IconButton } from "../ui/Controls";
import type { PreviewChat } from "./usePreviewChat";
import { visibleReplyRows } from "../../shared/chat.mjs";
export function OrbReply({
  chat,
  layout,
  reduced,
  onOpen,
}: {
  chat: PreviewChat;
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
  const remaining = useRef(5000);
  const { busy, dispatch, state } = chat;
  useEffect(() => {
    remaining.current = 5000;
  }, [state.request, busy]);
  useEffect(() => {
    if (busy || hovered || focused) return;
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
  }, [busy, state.request, hovered, focused, dispatch]);
  const rows = visibleReplyRows(chat.state);
  const footerStatus =
    rows.some((row: { kind: string }) => row.kind === "reply") &&
    (chat.busy || chat.state.phase === "stopped");
  return (
    <motion.aside
      className="orb-reply"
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
      <div className="orb-reply-actions">
        {footerStatus ? (
          <Activity chat={chat} />
        ) : (
          <>
            <Button variant="quiet" onClick={()=>onOpen()}>
              Open chat
              <ArrowUpRight size={14} />
            </Button>
            <span className="reply-preview">Preview</span>
          </>
        )}
        <span className="orb-reply-controls">
          {chat.busy && (
            <IconButton
              label="Stop reply"
              onClick={() => chat.dispatch({ type: "stop" })}
            >
              <Stop size={15} />
            </IconButton>
          )}
          <IconButton
            label="Dismiss reply rows"
            onClick={() => chat.dispatch({ type: "dismiss-reply" })}
          >
            <X size={15} />
          </IconButton>
        </span>
      </div>
    </motion.aside>
  );
}
