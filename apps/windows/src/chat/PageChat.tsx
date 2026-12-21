import { useState, type ComponentProps } from "react";
import { motion } from "motion/react";
import { OpenPanelLink } from "../ui/OpenPanelLink";
import { ChatView } from "./ChatView";
import { PaneResizer, type PaneSize } from "./PaneResizer";
import "./chat-side-panel.css";

type Props = PaneSize & Pick<ComponentProps<typeof ChatView>, "chat" | "account" | "backgroundMotion" | "reduced" | "onNote" | "openReminder" | "openResult"> & {
  context: string; expand: () => void; close: () => void; onLink: (url: string) => boolean;
};

/** A second placement for the same conversation. No separate history or outbound channel. */
export function PageChat({ context, expand, close, onLink, width, setWidth, ...view }: Props) {
  const [target, setTarget] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  return <motion.aside className="jv jv-page-chat chat-side-panel" data-resizing={dragging ? "true" : undefined} aria-label="Chat beside page" style={{ width: width + "%" }}
    initial={view.reduced ? false : { opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }}
    transition={{ duration: view.reduced ? 0 : .18, ease: [.16, 1, .3, 1] }}
    onKeyDown={event => {
      if (event.key === "Escape" && !event.defaultPrevented && !view.chat.state.voice && !event.currentTarget.querySelector('[role="dialog"], [role="menu"]')) {
        event.stopPropagation();
        close();
      }
    }}>
    <PaneResizer label="Resize Chat beside page" width={width} setWidth={setWidth} onDrag={setDragging}/>
    <OpenPanelLink.Provider value={onLink}>
      <ChatView {...view} full beside={{ context, expand, close }} replyTarget={target} clearTarget={setTarget} jump={setTarget}/>
    </OpenPanelLink.Provider>
  </motion.aside>;
}
