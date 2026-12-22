import type { Message } from "./mail-types.ts";

/**
 * What one message's body is, from what the service (or the mirror) said about it. Nothing here reads or invents text.
 * - `whole`: the body is complete (no gap, or a complete alternative format was shown instead of the damaged one).
 * - `partial`: verified text is shown with a notice that the rest is missing. Final for this revision.
 * - `unavailable`: there is no verified text. Final for this revision, so no Retry and no countdown.
 * - `pending`: the mirror has not loaded this body yet. It is transient and shows nothing.
 */
export type BodyKind = "whole" | "partial" | "unavailable" | "pending";
export type Body = { kind: BodyKind; /** Whether the text and html the message carries may be shown. */ show: boolean; note: string | null };

const reasons: Record<string, string> = { incomplete: "arrived incomplete", invalid: "is damaged", missing: "is missing", unsupported_encoding: "uses an encoding Jarvis cannot read", too_large: "is too large" };

export function bodyOf(message: Pick<Message, "text" | "html" | "contentGap" | "bodyState">): Body {
  const gap = message.contentGap;
  if (message.bodyState === "pending") return { kind: "pending", show: false, note: "This message is still being loaded." };
  const carries = !!(message.text || message.html);
  // A blank alternative is no alternative: the damaged body has nothing complete to stand in for it.
  if (gap?.status === "unavailable" || (gap?.status === "alternative" && !carries) || (message.bodyState === "unavailable" && !carries)) return { kind: "unavailable", show: false, note: "The text of this message could not be read." + why(gap) };
  if (gap?.status === "partial" || message.bodyState === "unavailable") return { kind: "partial", show: carries, note: "Only part of this message could be read, so what is shown is incomplete." + why(gap) };
  return { kind: "whole", show: true, note: null };
}

function why(gap: Message["contentGap"]) {
  const parts = [...new Set((gap?.parts ?? []).map(p => (p.part === "html" ? "The formatted part " : "The plain-text part ") + (reasons[p.reason] ?? "could not be read")))];
  return parts.length ? " " + parts.map(p => p + ".").join(" ") : "";
}

/** Reply with Jarvis and Forward are refused by the service for a body that is not whole, so they wait for a whole one. Summarize needs only shown text (`bodyOf(...).show`); Reply and Reply all name the exact message and need no body. */
export const readsBody = (message: Parameters<typeof bodyOf>[0]) => bodyOf(message).kind === "whole";
