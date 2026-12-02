import { ChatCircle, Check, Circle, NotePencil } from "@phosphor-icons/react";

type Action = "notes" | "tasks" | "chat" | "more";

/** Shared navigation artwork; CSS responds to its button's hover and focus. */
export function WidgetActionIcon({ action }: { action: Action }) {
  return (
    <span className={`action-icon action-icon-${action}`} aria-hidden="true">
      {action === "notes" && (
        <>
          <NotePencil size={22} className="note-pencil" />
          <svg className="note-ink" viewBox="0 0 256 256" focusable="false">
            <path
              d="M76 186 H140"
              pathLength="1"
              fill="none"
              stroke="currentColor"
              strokeWidth="14"
              strokeLinecap="round"
            />
          </svg>
        </>
      )}
      {action === "tasks" && (
        <>
          <Circle size={22} />
          <Check size={12} weight="bold" className="task-check" />
        </>
      )}
      {action === "chat" && <ChatCircle size={22} />}
      {(action === "chat" || action === "more") && (
        <span className="action-dots">
          {[0, 1, 2].map((index) => (
            <Circle
              key={index}
              size={action === "chat" ? 3 : 4}
              weight="fill"
              style={{ animationDelay: `${index * 65}ms` }}
            />
          ))}
        </span>
      )}
    </span>
  );
}
