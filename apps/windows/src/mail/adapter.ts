import { mailReceipt } from "../../shared/mail-routes.mjs";
import { decodeEntities } from "./format.ts";
import { decodeBodies, decodeSyncChanges, decodeSyncDetail, decodeSyncLabels, decodeSyncPage, decodeSyncState } from "./sync-wire.ts";
import { MailError, type ActionItem, type ActionKind, type ActionResult, type Changes, type Detail, type Draft, type DraftCreate, type DraftPatch, type HomeFilter, type Label, type MailAdapter, type Page, type Receipt, type Status, type ThreadsQuery, type Attachment } from "./mail-types.ts";

export type Reply = { status: number; body?: unknown; bytes?: ArrayBuffer | Uint8Array; mimeType?: string };
/** Carries one Mail operation to the owner service. In the app it is `window.jarvisWindow.mail`; the fixtures answer it too. */
export type Transport = (operation: string, input: Record<string, unknown>) => Promise<Reply>;

const fail = () => new MailError("server", "Mail returned something unexpected.");
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : (() => { throw fail(); })();
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : (() => { throw fail(); })();
const str = (value: unknown) => typeof value === "string" ? value : (() => { throw fail(); })();

function problem(reply: Reply): MailError {
  const body = reply.body && typeof reply.body === "object" ? reply.body as { error?: unknown; message?: unknown; retryAfterSeconds?: unknown; outcomeUnknown?: unknown; retryable?: unknown } : {};
  const message = typeof body.message === "string" && body.message.length < 300 ? body.message : "";
  const retryAfterMs = typeof body.retryAfterSeconds === "number" && body.retryAfterSeconds > 0 ? Math.min(3600, body.retryAfterSeconds) * 1000 : undefined;
  const reason = typeof body.error === "string" && /^[a-z_]{1,64}$/.test(body.error) ? body.error : undefined;
  const opts = { retryAfterMs, outcomeUnknown: body.outcomeUnknown === true, status: reply.status, ...(reason ? { reason } : {}), ...(body.retryable === false ? { retryable: false as const } : {}) };
  switch (reply.status) {
    case 401: return new MailError("auth", message || "Sign in to Jarvis again.", opts);
    // Gmail access that has expired is a 403 `reconnect`; any other 403 is a permission Google or the service refused. Neither is a Jarvis sign-in problem.
    case 403: return body.error === "reconnect" ? new MailError("reconnect", message || "Reconnect Gmail to keep using Mail.", opts) : new MailError("scope", message || "Google has not allowed this.", opts);
    case 404: return new MailError("not-found", message || "That is no longer there.", opts);
    case 409: return new MailError("conflict", message || "This changed somewhere else.", opts);
    case 413: return new MailError("too-large", message || "That is too large to send.", opts);
    case 429: return new MailError("throttled", message || "Gmail is limiting requests.", opts);
    case 400: case 422: return new MailError("invalid", message || "Mail refused that request.", opts);
    case 502: case 503: case 504: return new MailError("unavailable", message || "Mail is unavailable right now.", opts);
    default: return new MailError("server", message || "Mail returned HTTP " + reply.status + ".", opts);
  }
}
/** The service's words for a message it read but cannot show whole. They repeat on every read of the same conversation, so none of them is a pause. */
const CONTENT = new Set(["incomplete_content", "invalid_content", "unsupported_encoding", "invalid_sender", "too_large"]);
/** A read that failed with one of those words is a `content` failure, not "unavailable". Only reads are told apart: a write that fails stays as it was. */
function readFailure(error: unknown): unknown {
  // A 422 `retryable: false` is the service saying the same read fails the same way, whatever word it gives.
  if (error instanceof MailError && error.status === 422 && error.retryable === false) return new MailError("content", error.message || "A part of this conversation cannot be shown in full.", { status: 422, reason: error.reason, retryable: false });
  if (error instanceof MailError && error.reason && CONTENT.has(error.reason) && (error.status === 503 || error.status === 413 || error.status === 422)) return new MailError("content", error.message || "A part of this conversation cannot be shown in full.", { status: error.status, reason: error.reason });
  return error;
}
/** A stored draft the service cannot read whole answers 422 `incomplete_content` with `retryable: false` on open, save, send and delete, and will every time: a typed content error, never retried. */
function draftFailure(error: unknown): unknown {
  if (error instanceof MailError && error.status === 422 && (error.retryable === false || error.reason === "incomplete_content"))
    return new MailError("content", error.message || "This draft cannot be read in full.", { status: 422, reason: error.reason, retryable: false });
  return error;
}
/** What the owner service throws when it could not get an answer at all. A write that got none may or may not have happened. */
function lost(error: unknown): MailError {
  if (error instanceof MailError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/session has expired|sign in/i.test(message)) return new MailError("auth", "Sign in to Jarvis again.");
  // The owner service's own hold on its reads ("Try again in 29 seconds."): the same waiting as a 429, not a lost connection.
  const held = /limiting requests.*?(\d+) seconds/i.exec(message);
  if (held) return new MailError("throttled", "Gmail is limiting requests.", { retryAfterMs: Math.min(3600, Number(held[1])) * 1000, status: 429 });
  return new MailError("network", /offline/i.test(message) ? "Jarvis is offline." : "Jarvis could not reach the server.", { outcomeUnknown: /could not confirm/i.test(message) });
}

export function toBase64(bytes: ArrayBuffer) {
  const view = new Uint8Array(bytes);
  let text = "";
  for (let i = 0; i < view.length; i += 0x8000) text += String.fromCharCode(...view.subarray(i, i + 0x8000));
  return btoa(text);
}

/** The Mail adapter over the owner service. `account()` is the account id `GET /mail/status` returned; every other call names it. */
export function createAdapter(transport: Transport, account: () => string | null): MailAdapter {
  const call = async (operation: string, input: Record<string, unknown> = {}, expect: number[] = [200]) => {
    let reply: Reply;
    try { reply = await transport(operation, operation === "mailStatus" ? input : { ...input, account: account() ?? undefined }); }
    catch (error) { throw lost(error); }
    if (!expect.includes(reply.status)) throw problem(reply);
    return reply;
  };
  const json = async (operation: string, input?: Record<string, unknown>, expect?: number[]) => (await call(operation, input, expect)).body;
  const needAccount = () => { if (!account()) throw new MailError("unavailable", "Mail is not connected."); };
  const refreshThread = async (threadId: string) => {
    needAccount();
    const body = object(await json("mailSyncRefresh", { scope: "bodies", threadId }));
    return decodeBodies(body.bodies, threadId);
  };
  const page = (value: unknown): Page => {
    const p = object(value);
    // Gmail escapes snippets as HTML; they are shown as plain text, so the entities are decoded once here, for every list and widget.
    const items = list(p.items).map(item => item && typeof item === "object" && typeof (item as { snippet?: unknown }).snippet === "string" ? { ...item, snippet: decodeEntities((item as { snippet: string }).snippet) } : item);
    return { items: items as Page["items"], nextCursor: (p.nextCursor ?? null) as string | null, syncCursor: (p.syncCursor ?? null) as string | null, stale: p.stale === true, fetchedAt: str(p.fetchedAt) };
  };
  const draft = (value: unknown): Draft => { const d = object(value); str(d.draftId); str(d.revision); list(d.to); list(d.cc); list(d.bcc); list(d.attachments); return d as unknown as Draft; };
  // One `MailReceipt` exactly as the pinned schema has it (shared with the event feed). An answer that does not match is not trusted: for a
  // send or Undo it is an uncertain outcome, so the key is kept and the service is asked again, never a repeat send or a made-up cancel.
  const receipt = (value: unknown, sendId?: string): Receipt => {
    const r = mailReceipt(value) as Receipt | null;
    if (!r || (sendId !== undefined && r.sendId !== sendId)) throw new MailError("server", "Mail returned something unexpected.", { outcomeUnknown: true });
    return r;
  };
  const wrapper = (value: unknown, key: string) => {
    const o = object(value);
    if (Object.keys(o).some(k => k !== key) || !(key in o)) throw fail();
    return o[key];
  };
  const label = (value: unknown): Label => { const l = object(value); str(l.id); str(l.name); return l as unknown as Label; };
  const direct = async (threadId: string, messageId?: string) => {
    needAccount();
    const d = object(await json("mailDetail", { threadId, messageId }).catch(e => { throw readFailure(e); }));
    object(d.thread); list(d.messages);
    return d as unknown as Detail;
  };
  return {
    async status() {
      const s = object(await json("mailStatus"));
      const caps = object(s.capabilities);
      return {
        accountId: typeof s.accountId === "string" ? s.accountId : null,
        state: (["ready", "reconnect", "unavailable", "not_connected"].includes(s.state as string) ? s.state : "unavailable") as Status["state"],
        capabilities: { read: caps.read === true, modify: caps.modify === true, labels: caps.labels === true, drafts: caps.drafts === true, send: caps.send === true, attachments: caps.attachments === true, assist: caps.assist === true },
        undoSeconds: typeof s.undoSeconds === "number" ? s.undoSeconds : 10,
        syncCursor: typeof s.syncCursor === "string" ? s.syncCursor : null,
      };
    },
    async labels() { needAccount(); return list(object(await json("mailLabels")).labels).map(label); },
    async createLabel(name) { needAccount(); return label(await json("mailLabelCreate", { name, key: crypto.randomUUID() }, [200, 201])); },
    async renameLabel(id, revision, name) { needAccount(); return label(await json("mailLabelRename", { id, revision, name, key: crypto.randomUUID() })); },
    async deleteLabel(id, revision) { needAccount(); await call("mailLabelDelete", { id, revision, key: crypto.randomUUID() }); },
    async threads(q: ThreadsQuery) { needAccount(); return page(await json("mailThreads", { ...q }).catch(e => { throw readFailure(e); })); },
    async drafts(cursor) { needAccount(); return page(await json("mailThreads", { folder: "drafts", limit: 50, ...(cursor ? { cursor } : {}) }).catch(e => { throw readFailure(e); })); },
    async home(filter: HomeFilter, limit: number) { needAccount(); return page(await json("mailHome", { filter, limit }).catch(e => { throw readFailure(e); })); },
    async detail(threadId, messageId) { return direct(threadId, messageId); },
    async presentation(threadId, messageId) {
      needAccount();
      const o = object(await json("mailPresentation", { threadId, messageId }));
      // Only the answer for the message that was asked may be shown under it. The service's own ceiling is 8 MiB.
      if (o.messageId !== messageId || o.threadId !== threadId || (o.html !== null && typeof o.html !== "string") || (typeof o.html === "string" && o.html.length > 8 * 1024 * 1024)) throw fail();
      return o.html as string | null;
    },
    async changes(cursor) {
      needAccount();
      const c = object(await json("mailChanges", { cursor }));
      return { changedThreadIds: list(c.changedThreadIds) as string[], removedThreadIds: list(c.removedThreadIds) as string[], syncCursor: str(c.syncCursor), resetRequired: c.resetRequired === true } satisfies Changes;
    },
    async recover(threadId) {
      let asked;
      try { asked = await refreshThread(threadId); }
      catch (error) {
        // The mirror does not hold the conversation: one direct read, nothing was refreshed.
        if (error instanceof MailError && error.code === "not-found" && error.reason === "not_synced") return { detail: await direct(threadId), result: "direct" };
        throw error;
      }
      return { detail: decodeSyncDetail(await json("mailSyncDetail", { threadId })), ...asked };
    },
    async settle(threadId) { needAccount(); return decodeSyncDetail(await json("mailSyncDetail", { threadId })); },
    mirror: {
      async state() { needAccount(); return decodeSyncState(await json("mailSyncState")); },
      async threads(q: ThreadsQuery) { needAccount(); return decodeSyncPage(await json("mailSyncThreads", { ...q })); },
      async home(filter: HomeFilter, limit: number) { needAccount(); return decodeSyncPage(await json("mailSyncHome", { filter, limit })); },
      async detail(threadId) { needAccount(); return decodeSyncDetail(await json("mailSyncDetail", { threadId })); },
      async changes(cursor, limit) { needAccount(); return decodeSyncChanges(await json("mailSyncChanges", { cursor, limit })); },
      async labels() { needAccount(); return decodeSyncLabels(await json("mailSyncLabels")); },
      refreshThread,
      async download(messageId, attachmentId) {
        needAccount();
        const reply = await call("mailSyncAttachment", { messageId, attachmentId });
        if (!reply.bytes) throw fail();
        const copy = new Uint8Array(reply.bytes).slice();
        return { mimeType: reply.mimeType ?? "application/octet-stream", bytes: copy.buffer };
      },
    },
    async act(items: ActionItem[], action: ActionKind, labelId?: string) {
      needAccount();
      // One key per call: a repeat of the same call after a lost answer is safe, a new call is a new decision.
      // A server failure or an answer that cannot be read says nothing about what Gmail did, so neither is reported as a refusal.
      const body = await json("mailActions", { items, action, labelId, key: crypto.randomUUID() }).catch(error => {
        if (error instanceof MailError && error.status >= 500) error.outcomeUnknown = true;
        throw error;
      });
      const results = (body as { results?: unknown } | null)?.results;
      if (!Array.isArray(results) || !results.every(r => r && typeof r === "object")) throw new MailError("server", "Mail returned something unexpected.", { outcomeUnknown: true });
      return results as ActionResult[];
    },
    async createDraft(input: DraftCreate, key) { needAccount(); return draft(await json("mailDraftCreate", { ...input, key }, [200, 201])); },
    async getDraft(id) { needAccount(); return draft(await json("mailDraftGet", { id }).catch(e => { throw draftFailure(e); })); },
    async patchDraft(id, revision, patch: DraftPatch, key) { needAccount(); return draft(await json("mailDraftPatch", { id, revision, ...patch, key }).catch(e => { throw draftFailure(e); })); },
    async deleteDraft(id, revision, key) { needAccount(); await call("mailDraftDelete", { id, revision, key }).catch(e => { throw draftFailure(e); }); },
    async upload(file, key) {
      needAccount();
      const a = object(await json("mailUpload", { name: file.name, mimeType: file.mimeType, base64: toBase64(file.bytes), key }, [200, 201]));
      str(a.id);
      return a as unknown as Attachment;
    },
    async download(messageId, attachmentId) {
      needAccount();
      const reply = await call("mailAttachment", { messageId, attachmentId });
      if (!reply.bytes) throw fail();
      const copy = new Uint8Array(reply.bytes).slice();
      return { mimeType: reply.mimeType ?? "application/octet-stream", bytes: copy.buffer };
    },
    async send(draftId, revision, key) { needAccount(); return receipt(await json("mailSend", { draftId, revision, key }, [200, 202]).catch(e => { throw draftFailure(e); })); },
    async receipt(sendId) { needAccount(); return receipt(await json("mailReceipt", { sendId }), sendId); },
    async cancel(sendId, key) { needAccount(); return receipt(await json("mailCancel", { sendId, key }), sendId); },
    async receiptByKey(key) { needAccount(); return receipt(await json("mailReceiptByKey", { key })); },
    async queued() { needAccount(); return list(wrapper(await json("mailQueued"), "receipts")).map(r => receipt(r)); },
    async sendLookup(draftId, revision) { needAccount(); const r = wrapper(await json("mailSendLookup", { draftId, revision }), "receipt"); return r === null ? null : receipt(r); },
    async replySuggestion(source, key) {
      needAccount();
      let reply: Reply;
      try { reply = await transport("mailReplySuggestion", { threadId: source.threadId, messageId: source.messageId, expectedRevision: source.revision, key, account: account() ?? undefined }); }
      catch (error) { throw lost(error); }
      // A server that has no such route answers 404, 405 or 501: that is "not offered here", never a missing message to retry.
      if ([404, 405, 501].includes(reply.status)) throw new MailError("unavailable", "Jarvis can’t suggest a reply on this server yet.", { status: reply.status });
      // The service refuses a source that is not whole the same way every time for that revision: a typed content error, not a failure to retry.
      if (reply.status !== 200) throw readFailure(problem(reply));
      const o = object(reply.body);
      if (Object.keys(o).some(k => k !== "text") || typeof o.text !== "string" || o.text.length > 20000) throw fail();
      return o.text;
    },
  };
}
