const text = value => typeof value === "string" && /^[^\s]{1,200}$/u.test(value);

/**
 * A tool step on the `/now/events` activity stream, for the Chat's sources and actions. Only the tool, identity, outcome and bounded
 * result names cross to the page. Never forward arguments, raw results, work targets or private receipts. Null for anything else.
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
    ...(type === "tool-call-finished" ? resultEvidence(data) : {}),
    ...(type === "failed" ? {} : { toolName }),
    ...(messageId === undefined ? {} : { messageId }),
    ...(type === "tool-call-finished" && ["ok", "refused", "error"].includes(outcome) ? { outcome } : {}),
    ...(type === "tool-call-finished" && ["opened_unverified", "partial", "not_completed"].includes(status) ? { status } : {}),
    ...(type === "tool-call-finished" && outcomeUnknown === true ? { outcomeUnknown } : {}),
  };
}

/** Shared projection for owner activity, typed SSE and the saved receipt. Names never come from the request. */
export function resultEvidence(data) {
  if (!text(data.activityId) || !text(data.messageId)) return {};
  if (data.outcome !== "ok" && data.status !== "partial") return {};
  const names = Array.isArray(data.itemNames) ? data.itemNames : [];
  const itemNames = names.slice(0, 3).filter(name =>
    typeof name === "string" && name.length <= 100 && name.trim() && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(name));
  return {
    ...(itemNames.length ? { itemNames } : {}),
    ...(data.incomplete === true || names.length > 3 ? { incomplete: true } : {}),
  };
}
