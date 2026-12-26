const text = value => typeof value === "string" && /^[^\s]{1,200}$/u.test(value);

/**
 * A tool step on the `/now/events` activity stream, for the Chat's sources and actions. Only which tool ran, for which message and
 * how it ended cross to the page: arguments, results, receipts and every other field are never read. Null for anything else.
 */
export function toolStepEvent(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const { type, activityId, toolName, source, messageId, outcome, status, outcomeUnknown } = data;
  if (type !== "tool-call-started" && type !== "tool-call-finished" && type !== "failed") return null;
  if (!text(activityId) || (source !== "chat" && source !== "voice")) return null;
  if (type !== "failed" && !(typeof toolName === "string" && /^[a-z0-9_]{1,80}$/u.test(toolName))) return null;
  if (messageId !== undefined && !text(messageId)) return null;
  return {
    step: type, activityId, source,
    ...(type === "failed" ? {} : { toolName }),
    ...(messageId === undefined ? {} : { messageId }),
    ...(type === "tool-call-finished" && ["ok", "refused", "error"].includes(outcome) ? { outcome } : {}),
    ...(type === "tool-call-finished" && ["opened_unverified", "partial", "not_completed"].includes(status) ? { status } : {}),
    ...(type === "tool-call-finished" && outcomeUnknown === true ? { outcomeUnknown } : {}),
  };
}

/**
 * The item the backend names while a spoken step runs: a note path or what is being searched for. Only that short label crosses
 * to the page, which keeps it in memory and never stores or logs it. Typed Chat has no such event. Null for anything else.
 */
export function workItemEvent(data) {
  if (!data || typeof data !== "object" || data.type !== "work-started" || !text(data.activityId)) return null;
  const label = data.target?.label;
  if (typeof label !== "string" || !label.trim() || label.length > 80) return null;
  return { activityId: data.activityId, label: label.trim() };
}
