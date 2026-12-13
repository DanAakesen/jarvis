/**
 * How a tool's own result becomes a receipt for something Jarvis did on its own. Every tool that can make a durable change declares
 * this next to its definition (`JarvisTool.receipt`). A tool without a declaration produces no "I did X" claim at all, and a result
 * only counts as a change when the declaration finds a positive sign of one in it. This module names no tool.
 */
export interface ToolReceipt {
  /** A short phrase that completes "I tried to …". It is used when the outcome could not be confirmed, so it never claims success. */
  readonly intent: (input: Record<string, unknown>) => string;
  /**
   * A plain-language sentence that says what was done and to what, written for the owner and in the first person. Return undefined
   * unless the result shows that something actually changed. It must not name a tool or an internal identifier.
   */
  readonly changed: (result: Record<string, unknown>, input: Record<string, unknown>) => string | undefined;
}

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Shortens text to at most `max` visible characters. It cuts between grapheme clusters, so an emoji or surrogate pair is never split. */
export function clipGraphemes(text: string, max: number): string {
  const parts = Array.from(graphemes.segment(text), ({ segment }) => segment);
  return parts.length <= max ? text : `${parts.slice(0, Math.max(0, max - 1)).join('').trimEnd()}…`;
}

/** A value as one clean line for a sentence, or undefined when it is missing, redacted or empty. */
export function receiptName(value: unknown, max = 80): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  return clean && clean !== '[redacted]' ? clipGraphemes(clean, max) : undefined;
}

/** `the event "Planning"` when the name is known, otherwise `an event`. */
export function about(noun: string, value: unknown, max = 80): string {
  const name = receiptName(value, max);
  return name === undefined ? `${/^[aeiou]/iu.test(noun) ? 'an' : 'a'} ${noun}` : `the ${noun} "${name}"`;
}

/** What Jarvis says when it attempted a change and cannot say whether it went through. */
export function unconfirmedText(intent: string): string {
  return `I tried to ${intent}, but I could not confirm that it went through. It may have happened, so please check.`;
}

/** What Jarvis says when a wake action returned a failure instead of succeeding. */
export function failedText(intent: string, reason?: unknown): string {
  const detail = receiptName(reason, 180);
  if (!detail) return `I tried to ${intent}, but it reported an error.`;
  return /[.!?]$/u.test(detail)
    ? `I tried to ${intent}, but it reported an error: ${detail}`
    : `I tried to ${intent}, but it reported an error: ${detail}.`;
}

/** The declared intent for arguments the tool has not validated yet; a declaration that cannot read them falls back to a generic phrase. */
export function intentOf(receipt: ToolReceipt, input: unknown): string {
  try {
    const phrase = receipt.intent(isRecord(input) ? input : {}).replace(/\s+/gu, ' ').trim();
    if (phrase) return clipGraphemes(phrase, 160);
  } catch { /* fall through to the generic phrase */ }
  return 'make a change for you';
}
