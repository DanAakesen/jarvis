import type { BodiesResult, Detail, Message } from "./mail-types.ts";

/** The service re-reads one conversation's truncated bodies at most once a minute; asking sooner changes nothing, so the control waits as long. */
export const RECOVER_COOLDOWN_MS = 60_000;

/**
 * A body the mirror could only read part of because Gmail's answer was cut short. This is the one damage a new read can mend, the same test the service makes.
 * Any other reason (invalid, too large, unsupported encoding, missing) is final for that revision, and so is a body the direct service stated.
 */
export const recoverable = (m: Message) => m.bodyState === "unavailable" && !!m.contentGap?.parts.some(p => p.reason === "incomplete");
export const needsRecovery = (d: Detail | null | undefined) => !!d?.messages.some(recoverable);
/** Damage that no new read will mend: still shown as such, and no control is offered for it. */
export const permanent = (m: Message) => !!m.contentGap && m.contentGap.status !== "alternative" && !recoverable(m);

const readable = (m: Message) => m.text.trim() !== "" || !!m.html?.trim();

/** A new read may mend a truncated body but never makes one worse: where it comes back no more readable than what is on screen, the text on screen stays (under the service's new word on the damage). */
export function settleBodies(shown: Message[], read: Message[]): Message[] {
  const before = new Map(shown.map(m => [m.messageId, m]));
  return read.map((m): Message => {
    const k = before.get(m.messageId);
    if (!k || !recoverable(k) || !readable(k) || readable(m)) return m;
    const { text, html, ...rest } = m;
    void text; void html;
    return { ...rest, text: k.text, ...(k.html !== undefined ? { html: k.html } : {}) };
  });
}

/** What the reader says about truncated messages of the open conversation, or nothing. `ask` shows the one control; `enabled` is false while it waits, with the reason in `text`. */
export type Note = { text: string; ask: boolean; enabled: boolean; phase: string };
/** Where Dan's read-again for one conversation stands. `deferred`: the service did not read Gmail now (busy, paused or not finished) and names when to ask again in `retryMs`. */
export type Recovery = { threadId: string; phase: "running" | "recovered" | "still" | "damaged" | "failed" | "deferred"; error: string; retryMs?: number };
const after = (ms: number) => ms <= 90_000 ? Math.max(1, Math.ceil(ms / 1000)) + " seconds" : Math.ceil(ms / 60_000) + " minutes";
export function recoverNote(detail: Detail, recovery: Recovery | null, waiting: boolean): Note | null {
  const mine = recovery && recovery.threadId === detail.thread.threadId ? recovery : null;
  if (needsRecovery(detail)) {
    if (mine?.phase === "running") return { text: "Reading this message again…", ask: true, enabled: false, phase: "running" };
    if (mine?.phase === "deferred") return { text: "Mail has not finished reading this message." + (waiting ? " You can read it again in " + after(mine.retryMs ?? RECOVER_COOLDOWN_MS) + "." : ""), ask: true, enabled: !waiting, phase: "deferred" };
    const lead = mine?.phase === "failed" ? mine.error : mine?.phase === "still" ? "Gmail still sent only part of this message." : "Only part of this message was saved.";
    return { text: lead + (waiting ? " You can read it again in a minute." : ""), ask: true, enabled: !waiting, phase: mine?.phase ?? "idle" };
  }
  if (mine?.phase === "recovered") return { text: "Read again: the whole message is here now.", ask: false, enabled: false, phase: "recovered" };
  if (mine?.phase === "damaged") return { text: "Part of this message cannot be read, and reading it again will not change that.", ask: false, enabled: false, phase: "damaged" };
  return null;
}

/** What a new read made of the truncated messages: mended, still cut short (ask again after the wait), or damaged beyond a new read. */
export type Outcome = "recovered" | "still" | "damaged";
export function outcomeOf(shown: Detail, read: Detail): Outcome {
  const now = new Map(read.messages.map(m => [m.messageId, m]));
  const asked = shown.messages.filter(recoverable).map(m => now.get(m.messageId));
  if (asked.some(m => m && recoverable(m))) return "still";
  return asked.some(m => m && permanent(m)) ? "damaged" : "recovered";
}

/**
 * What the service's word (`bodies.result`, or `direct` for the one direct read) and the saved conversation together say: the phase shown and how long asking again waits (null: no wait).
 * The saved conversation has the last word on whether something is still cut short. `deferred` waits as long as the service said, never less than a second; where Gmail was read the minute applies, and where it was not
 * (`complete`, `direct`) nothing waits, unless the conversation still claims damage, which then waits like any other so that nothing is asked in a loop.
 */
export function settleRecovery(result: BodiesResult | "direct", outcome: Outcome, retryAfterMs?: number): { phase: Recovery["phase"]; pause: number | null; retryMs?: number } {
  if (outcome === "damaged") return { phase: "damaged", pause: RECOVER_COOLDOWN_MS };
  if (outcome === "recovered") return { phase: "recovered", pause: result === "complete" || result === "direct" ? null : RECOVER_COOLDOWN_MS };
  if (result === "deferred") { const retryMs = Math.max(1000, retryAfterMs ?? RECOVER_COOLDOWN_MS); return { phase: "deferred", pause: retryMs, retryMs }; }
  return { phase: "still", pause: RECOVER_COOLDOWN_MS };
}
