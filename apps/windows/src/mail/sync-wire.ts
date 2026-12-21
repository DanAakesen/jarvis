/**
 * The strict decoders for the Mail mirror (`/mail/sync/*`), the sync-specific parsers of the agreed additive contract
 * (`mailSyncStateSchema`, `mailSyncPageSchema`, `mailSyncDetailSchema`, `mailSyncChangesSchema`, `mailSyncLabelsSchema`).
 * An answer that does not match exactly is refused as a whole (`server`, status 0) and never stored: nothing is repaired or invented, and
 * a body the mirror has not read stays empty with its state. The direct `/mail` parsers in `adapter.ts` stay loose and are not used here.
 */
import { decodeEntities } from "./format.ts";
import { MailError, type BodiesResult, type ContentGap, type Detail, type Label, type Message, type Page, type Sender, type SyncChanges, type SyncPhase, type SyncState, type Thread } from "./mail-types.ts";

const id = /^[\w-]{1,1024}$/u;
// eslint-disable-next-line no-control-regex
const header = /^[^\u0000-\u001f\u007f-\u009f]*$/u;
const stampPattern = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/u;
const phases: readonly SyncPhase[] = ["idle", "recent", "history", "recovering", "paused", "reconnect", "error"];
const reasons = ["incomplete", "invalid", "unsupported_encoding", "too_large", "missing"];

/** A decode failure: the mirror answered with something outside the contract. */
export const unexpected = () => new MailError("server", "Mail returned something unexpected.", { status: 0 });
/** Whether an error is that decode failure, as opposed to the service saying no or the network failing. */
export const isUnexpected = (error: unknown) => error instanceof MailError && error.code === "server" && error.status === 0;

const bad: () => never = () => { throw unexpected(); };
const record = (value: unknown, required: string[], optional: string[] = []): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return bad();
  const o = value as Record<string, unknown>;
  for (const key of Object.keys(o)) if (!required.includes(key) && !optional.includes(key)) bad();
  for (const key of required) if (!(key in o)) bad();
  return o;
};
const array = (value: unknown, max = 100_000): unknown[] => Array.isArray(value) && value.length <= max ? value : bad();
const text = (value: unknown, max = 1_000_000): string => typeof value === "string" && value.length <= max ? value : bad();
const line = (value: unknown, max: number): string => { const v = text(value, max); return header.test(v) ? v : bad(); };
const ident = (value: unknown): string => typeof value === "string" && id.test(value) ? value : bad();
const flag = (value: unknown): boolean => typeof value === "boolean" ? value : bad();
const count = (value: unknown): number => Number.isInteger(value) && (value as number) >= 0 ? value as number : bad();
const stamp = (value: unknown): string => typeof value === "string" && stampPattern.test(value) && Number.isFinite(Date.parse(value)) ? value : bad();
const maybe = <T>(value: unknown, read: (v: unknown) => T): T | null => value === null ? null : read(value);
const name = (value: unknown): string => { const v = line(value, 255); return v.trim() ? v : bad(); };
const optional = <T>(o: Record<string, unknown>, key: string, read: (v: unknown) => T): { [k: string]: T } | Record<string, never> => o[key] === undefined ? {} : { [key]: read(o[key]) };

const address = (value: unknown) => {
  const o = record(value, ["email"], ["name"]);
  const email = line(o.email, 254);
  if (!email.includes("@")) bad();
  return { email, ...optional(o, "name", name) } as { email: string; name?: string };
};
/** An address, or a sender the service could not verify (`{unknown: true, name?}`, or an empty address). The name of an unknown sender is text and nothing else. */
export function decodeSender(value: unknown): Sender {
  if (value && typeof value === "object" && !Array.isArray(value) && "unknown" in value) {
    const o = record(value, ["unknown"], ["name"]);
    if (o.unknown !== true) bad();
    return { unknown: true, ...optional(o, "name", name) } as Sender;
  }
  if (value && typeof value === "object" && !Array.isArray(value) && (value as { email?: unknown }).email === "") {
    const o = record(value, ["email"], ["name"]);
    return { unknown: true, ...optional(o, "name", name) } as Sender;
  }
  return address(value);
}
const addresses = (value: unknown) => array(value, 1000).map(address);

function thread(value: unknown): Thread {
  const o = record(value, ["threadId", "messageId", "revision", "subject", "from", "at", "labelIds", "unread", "starred", "important", "snippet", "hasAttachments", "count"], ["draftId"]);
  if (!Number.isInteger(o.count) || (o.count as number) < 1) bad();
  return {
    threadId: ident(o.threadId), messageId: ident(o.messageId), revision: ident(o.revision), subject: text(o.subject, 10_000), from: decodeSender(o.from), at: stamp(o.at),
    labelIds: array(o.labelIds, 1000).map(ident), unread: flag(o.unread), starred: flag(o.starred), important: flag(o.important),
    // Gmail escapes snippets as HTML; they are drawn as plain text, so the entities are decoded once, here.
    snippet: decodeEntities(text(o.snippet, 100_000)), hasAttachments: flag(o.hasAttachments), count: o.count as number,
    ...optional(o, "draftId", ident),
  };
}
export function decodeGap(value: unknown): ContentGap {
  const o = record(value, ["status", "parts"]);
  if (o.status !== "alternative" && o.status !== "partial" && o.status !== "unavailable") bad();
  const parts = array(o.parts, 8).map(p => {
    const part = record(p, ["part", "reason"]);
    if ((part.part !== "text" && part.part !== "html") || typeof part.reason !== "string" || !reasons.includes(part.reason)) bad();
    return { part: part.part as "text" | "html", reason: part.reason as ContentGap["parts"][number]["reason"] };
  });
  if (!parts.length) bad();
  return { status: o.status as ContentGap["status"], parts };
}
const attachment = (value: unknown) => {
  const o = record(value, ["id", "name", "mimeType", "size"]);
  if (typeof o.mimeType !== "string" || o.mimeType.length > 127 || !/^[\w.+-]+\/[\w.+-]+$/u.test(o.mimeType)) bad();
  return { id: ident(o.id), name: name(o.name), mimeType: o.mimeType, size: count(o.size) };
};
function message(value: unknown): Message {
  const o = record(value, ["threadId", "messageId", "revision", "subject", "from", "at", "labelIds", "to", "cc", "text", "attachments", "replyTo"], ["html", "contentGap"]);
  return {
    threadId: ident(o.threadId), messageId: ident(o.messageId), revision: ident(o.revision), subject: text(o.subject, 10_000), from: decodeSender(o.from), at: stamp(o.at),
    labelIds: array(o.labelIds, 1000).map(ident), to: addresses(o.to), cc: addresses(o.cc), replyTo: addresses(o.replyTo), text: text(o.text), ...optional(o, "html", v => text(v, 5_000_000)),
    attachments: array(o.attachments, 1000).map(attachment), ...optional(o, "contentGap", decodeGap),
  };
}

const fresh = (o: Record<string, unknown>) => {
  if (o.source !== "mirror") bad();
  const unsupported = array(o.unsupported, 16).map(v => line(v, 128));
  return { complete: flag(o.complete), unsupported };
};
export function decodeSyncPage(value: unknown): Page {
  const o = record(value, ["items", "nextCursor", "syncCursor", "stale", "fetchedAt", "source", "complete", "unsupported"]);
  return {
    items: array(o.items, 1000).map(thread), nextCursor: maybe(o.nextCursor, ident), syncCursor: maybe(o.syncCursor, ident), stale: flag(o.stale), fetchedAt: stamp(o.fetchedAt), ...fresh(o),
  };
}

/** What a message's state is when the mirror names none: whole (or whole in its other format) is ready, anything that lost content is unavailable. */
export const stateOf = (m: Pick<Message, "contentGap">): "ready" | "unavailable" => !m.contentGap || m.contentGap.status === "alternative" ? "ready" : "unavailable";

export function decodeSyncDetail(value: unknown): Detail {
  const o = record(value, ["thread", "messages", "source", "fetchedAt", "bodyStates"]);
  if (o.source !== "mirror") bad();
  stamp(o.fetchedAt);
  const messages = array(o.messages, 1000).map(message);
  if (!messages.length) bad();
  const states = new Map<string, "ready" | "pending" | "unavailable">();
  for (const entry of array(o.bodyStates, 1000)) {
    const s = record(entry, ["messageId", "state"]);
    const target = messages.find(m => m.messageId === s.messageId);
    if (!target || states.has(target.messageId) || (s.state !== "ready" && s.state !== "pending" && s.state !== "unavailable")) bad();
    const state = s.state as "ready" | "pending" | "unavailable";
    // The contract's own rules: a pending body has no content and no gap, and a body that lost content is unavailable.
    if (state === "pending" && (target.contentGap || target.text || target.html)) bad();
    if (state !== "unavailable" && target.contentGap && target.contentGap.status !== "alternative") bad();
    states.set(target.messageId, state);
  }
  return { thread: thread(o.thread), messages: messages.map(m => ({ ...m, bodyState: states.get(m.messageId) ?? stateOf(m) })) };
}

export function decodeSyncChanges(value: unknown): SyncChanges {
  const o = record(value, ["changedThreadIds", "removedThreadIds", "syncCursor", "resetRequired", "hasMore", "phase"]);
  if (typeof o.phase !== "string" || !phases.includes(o.phase as SyncPhase)) bad();
  return {
    changedThreadIds: array(o.changedThreadIds, 5000).map(ident), removedThreadIds: array(o.removedThreadIds, 5000).map(ident),
    syncCursor: ident(o.syncCursor), resetRequired: flag(o.resetRequired), hasMore: flag(o.hasMore), phase: o.phase as SyncPhase,
  };
}

export function decodeSyncLabels(value: unknown): Label[] {
  const o = record(value, ["labels", "fetchedAt"]);
  stamp(o.fetchedAt);
  return array(o.labels, 10_000).map(entry => {
    const l = record(entry, ["id", "name", "type", "unread", "revision"]);
    if (l.type !== "system" && l.type !== "user") bad();
    return { id: ident(l.id), name: line(l.name, 255), type: l.type as "system" | "user", unread: maybe(l.unread, count), revision: ident(l.revision) };
  });
}

const bodyResults: readonly BodiesResult[] = ["refreshed", "still_incomplete", "deferred", "complete"];
/** The answer to a targeted bodies refresh (`bodies` of the 200 body): the result is the word, never the HTTP status. `retryAfterMs` comes from `retryAfterSeconds`. */
export function decodeBodies(value: unknown, threadId: string): { result: BodiesResult; retryAfterMs?: number } {
  const o = record(value, ["threadId", "result"], ["retryAfterSeconds"]);
  if (o.threadId !== threadId || typeof o.result !== "string" || !bodyResults.includes(o.result as BodiesResult)) bad();
  const s = o.retryAfterSeconds;
  if (s !== undefined && !(Number.isInteger(s) && (s as number) >= 1 && (s as number) <= 3600)) bad();
  return { result: o.result as BodiesResult, ...(s === undefined ? {} : { retryAfterMs: (s as number) * 1000 }) };
}

export function decodeSyncState(value: unknown): SyncState {
  const o = record(value, ["accountId", "phase", "recentReady", "historyComplete", "counts", "syncCursor", "lastSyncedAt", "nextAttemptAt", "notifications", "error"]);
  if (typeof o.phase !== "string" || !phases.includes(o.phase as SyncPhase)) bad();
  const c = record(o.counts, ["threads", "messages", "bodiesPending", "bodiesUnavailable", "files"]);
  const n = record(o.notifications, ["state", "expiresAt"]);
  if (n.state !== "off" && n.state !== "watching" && n.state !== "expired") bad();
  return {
    accountId: ident(o.accountId), phase: o.phase as SyncPhase, recentReady: flag(o.recentReady), historyComplete: flag(o.historyComplete),
    counts: { threads: count(c.threads), messages: count(c.messages), bodiesPending: count(c.bodiesPending), bodiesUnavailable: count(c.bodiesUnavailable), files: count(c.files) },
    syncCursor: maybe(o.syncCursor, ident), lastSyncedAt: maybe(o.lastSyncedAt, stamp), nextAttemptAt: maybe(o.nextAttemptAt, stamp),
    notifications: { state: n.state, expiresAt: maybe(n.expiresAt, stamp) }, error: maybe(o.error, v => text(v, 1000)),
  };
}
