// The `/mail` routes the Windows app may call. The renderer names a domain action; the paths, verbs and headers belong to main.
// Shared by main (to build the request) and by the synthetic Mail server (to answer it), so the fixtures exercise the real routes.
const id = /^[\w-]{1,1024}$/u;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const folders = new Set(["inbox", "starred", "sent", "drafts", "archive", "spam", "trash", "label", "needs_reply", "waiting"]);
const filters = new Set(["needs_reply", "all", "unread", "waiting"]);
const actions = new Set(["read", "unread", "star", "unstar", "important", "unimportant", "archive", "inbox", "spam", "unspam", "trash", "restore", "add_label", "remove_label"]);
const modes = new Set(["compose", "reply", "reply_all", "forward"]);
// eslint-disable-next-line no-control-regex
const header = /^[^\u0000-\u001f\u007f]*$/u;
export const mailUploadLimit = 15 * 1024 * 1024;
export const mailDownloadLimit = 30 * 1024 * 1024;

const bad = what => { throw new Error("Invalid Mail " + what + "."); };
const need = (value, what) => (typeof value === "string" && id.test(value) ? value : bad(what));
/** As the contract's `mailDraftIdSchema`: Gmail draft ids are opaque and some hold a colon (`s:-123`). Only draft ids may; paths encode them. */
export const isDraftId = value => typeof value === "string" && /^[\w:-]{1,1024}$/u.test(value);
const draftPath = (value, what = "draft") => "/mail/drafts/" + (isDraftId(value) ? encodeURIComponent(value) : bad(what));
const maybe = (value, what) => (value == null || value === "" ? undefined : need(value, what));
const key = value => (typeof value === "string" && uuid.test(value) ? value : bad("request key"));
const record = value => (value && typeof value === "object" && !Array.isArray(value) ? value : bad("body"));
const text = (value, what, max) => (typeof value === "string" && value.length <= max && header.test(value) ? value : bad(what));
const strong = revision => '"' + need(revision, "revision") + '"';
const query = (path, params) => {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) if (value !== undefined) search.set(name, String(value));
  return search.size ? path + "?" + search : path;
};
const limit = value => (value == null ? undefined : Number.isInteger(value) && value >= 1 && value <= 100 ? value : bad("limit"));
const addresses = (list, what) => {
  if (!Array.isArray(list) || list.length > 100) bad(what);
  return list.map(a => { record(a); return { email: text(a.email, what, 254), ...(a.name == null ? {} : { name: text(a.name, what, 255) }) }; });
};
const refs = list => {
  if (!Array.isArray(list) || list.length > 100) bad("attachments");
  return list.map(r => { record(r); return r.uploadId !== undefined ? { uploadId: need(r.uploadId, "attachment") } : { attachmentId: need(r.attachmentId, "attachment") }; });
};
/** Only the editable draft fields pass; a missing one stays missing, which is what keeps a newer edit on the server. */
function draftFields(input, patch) {
  const out = {};
  for (const name of ["to", "cc", "bcc"]) if (input[name] !== undefined) out[name] = addresses(input[name], name);
  if (input.subject !== undefined) out.subject = text(input.subject, "subject", 500);
  if (input.text !== undefined) out.text = text0(input.text);
  if (input.html !== undefined) out.html = input.html === null && patch ? null : text0(input.html);
  if (input.attachments !== undefined) out.attachments = refs(input.attachments);
  return out;
}
const text0 = value => (typeof value === "string" && value.length <= 500000 ? value : bad("body text"));

/** `{method, path, body?, headers?, binary?}` for one Mail operation, or an error for anything that is not on the list. */
export function mailRoute(operation, input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) bad("input");
  if (operation === "mailStatus") return { method: "GET", path: "/mail/status" };
  const account = { "x-jarvis-mail-account": need(input.account, "account") };
  const write = (extra = {}) => ({ "Idempotency-Key": key(input.key), ...extra });
  const get = (path, binary) => ({ method: "GET", path, headers: account, ...(binary ? { binary: true } : {}) });
  const send = (method, path, body, headers) => ({ method, path, ...(body === undefined ? {} : { body }), headers: { ...account, ...headers } });
  switch (operation) {
    case "mailLabels": return get("/mail/labels");
    case "mailLabelCreate": return send("POST", "/mail/labels", { name: text(record(input).name, "label name", 255) }, write());
    case "mailLabelRename": return send("PATCH", "/mail/labels/" + need(input.id, "label"), { name: text(input.name, "label name", 255) }, write({ "If-Match": strong(input.revision) }));
    case "mailLabelDelete": return send("DELETE", "/mail/labels/" + need(input.id, "label"), undefined, write({ "If-Match": strong(input.revision) }));
    case "mailThreads": {
      const folder = folders.has(input.folder) ? input.folder : bad("folder");
      const labelId = maybe(input.labelId, "label");
      if ((folder === "label") !== !!labelId) bad("folder");
      return get(query("/mail/threads", { folder, labelId, q: input.q ? text(input.q, "search", 1024) : undefined, cursor: maybe(input.cursor, "cursor"), limit: limit(input.limit) }));
    }
    case "mailHome": return get(query("/mail/home", { filter: filters.has(input.filter) ? input.filter : bad("filter"), limit: limit(input.limit) }));
    case "mailDetail": return get(query("/mail/threads/" + need(input.threadId, "thread"), { messageId: maybe(input.messageId, "message") }));
    // The formatted HTML of one message the reader shows expanded, for display only.
    case "mailPresentation": return get(query("/mail/messages/" + need(input.messageId, "message") + "/presentation", { threadId: need(input.threadId, "thread") }));
    case "mailChanges": return get(query("/mail/changes", { cursor: need(input.cursor, "cursor") }));
    // The shared Mail mirror (additive `/mail/sync/*` reads, same account header). Cursors are the mirror's own and opaque. Writes stay on `/mail/*`.
    case "mailSyncState": return get("/mail/sync/state");
    case "mailSyncThreads": {
      const folder = folders.has(input.folder) ? input.folder : bad("folder");
      const labelId = maybe(input.labelId, "label");
      if ((folder === "label") !== !!labelId) bad("folder");
      return get(query("/mail/sync/threads", { folder, labelId, q: input.q ? text(input.q, "search", 1024) : undefined, cursor: maybe(input.cursor, "cursor"), limit: limit(input.limit) }));
    }
    case "mailSyncHome": return get(query("/mail/sync/home", { filter: filters.has(input.filter) ? input.filter : bad("filter"), limit: limit(input.limit) }));
    case "mailSyncDetail": return get("/mail/sync/threads/" + need(input.threadId, "thread"));
    case "mailSyncChanges": return get(query("/mail/sync/changes", { cursor: need(input.cursor, "cursor"), limit: input.limit == null ? undefined : Number.isInteger(input.limit) && input.limit >= 1 && input.limit <= 500 ? input.limit : bad("limit") }));
    // The one write on the mirror's routes: Dan's explicit request to read truncated bodies again, for one conversation of any age when `threadId` is given. Only that scope is offered; the service bounds and rate-limits it.
    case "mailSyncRefresh": return send("POST", "/mail/sync/refresh", { scope: input.scope === "bodies" ? "bodies" : bad("scope"), ...(input.threadId == null ? {} : { threadId: need(input.threadId, "thread") }) });
    case "mailSyncAttachment": return get("/mail/sync/messages/" + need(input.messageId, "message") + "/attachments/" + need(input.attachmentId, "attachment"), true);
    case "mailActions": {
      const items = input.items;
      if (!Array.isArray(items) || !items.length || items.length > 100) bad("items");
      const action = actions.has(input.action) ? input.action : bad("action");
      const labelId = maybe(input.labelId, "label");
      if (action.endsWith("_label") !== !!labelId) bad("action");
      return send("POST", "/mail/actions", {
        items: items.map(i => { record(i); return { threadId: need(i.threadId, "thread"), ...(i.messageId ? { messageId: need(i.messageId, "message") } : {}), expectedRevision: need(i.expectedRevision, "revision") }; }),
        action, ...(labelId ? { labelId } : {}),
      }, write());
    }
    case "mailDraftCreate": {
      const mode = modes.has(input.mode) ? input.mode : bad("mode");
      const threadId = maybe(input.threadId, "thread"), messageId = maybe(input.messageId, "message");
      if (mode === "compose" ? threadId || messageId : !messageId) bad("draft source");
      return send("POST", "/mail/drafts", { mode, ...(threadId ? { threadId } : {}), ...(messageId ? { messageId } : {}), ...draftFields(input, false) }, write());
    }
    case "mailDraftGet": return get(draftPath(input.id));
    case "mailDraftPatch": {
      const body = draftFields(input, true);
      return Object.keys(body).length ? send("PATCH", draftPath(input.id), body, write({ "If-Match": strong(input.revision) })) : bad("draft change");
    }
    case "mailDraftDelete": return send("DELETE", draftPath(input.id), undefined, write({ "If-Match": strong(input.revision) }));
    case "mailUpload": {
      const mimeType = typeof input.mimeType === "string" && input.mimeType.length <= 127 && /^[\w.+-]+\/[\w.+-]+$/u.test(input.mimeType) ? input.mimeType : bad("attachment type");
      const base64 = typeof input.base64 === "string" && input.base64.length <= Math.ceil(mailUploadLimit * 4 / 3) + 8 && /^[A-Za-z0-9+/]*={0,2}$/u.test(input.base64) ? input.base64 : bad("attachment");
      const name = text(input.name, "attachment name", 255);
      if (!name || /[/\\]/u.test(name)) bad("attachment name");
      return send("POST", "/mail/attachments", { name, mimeType, base64 }, write());
    }
    case "mailAttachment": return get("/mail/messages/" + need(input.messageId, "message") + "/attachments/" + need(input.attachmentId, "attachment"), true);
    case "mailSend": return send("POST", draftPath(input.draftId) + "/send", undefined, write({ "If-Match": strong(input.revision) }));
    case "mailReceipt": return get("/mail/sends/" + need(input.sendId, "send"));
    case "mailCancel": return send("POST", "/mail/sends/" + need(input.sendId, "send") + "/cancel", undefined, write());
    case "mailReceiptByKey": return get("/mail/sends/by-key/" + key(input.key));
    // The cancellable sends on startup or reconnect, and the one send of a draft revision a Chat or Voice turn captured.
    case "mailQueued": return get("/mail/sends?status=queued");
    case "mailSendLookup": return get(query("/mail/sends", { draftId: isDraftId(input.draftId) ? input.draftId : bad("draft"), revision: need(input.revision, "revision") }));
    // The suggested body for one exact message. The service has no Chat turn or history here, and nothing is sent or saved by it.
    case "mailReplySuggestion": return send("POST", "/mail/reply-suggestion", { threadId: need(input.threadId, "thread"), messageId: need(input.messageId, "message"), expectedRevision: need(input.expectedRevision, "revision") }, write());
    default: return bad("operation");
  }
}
export const isMailOperation = operation => typeof operation === "string" && operation.startsWith("mail");

const statuses = new Set(["queued", "cancelled", "sending", "sent", "failed", "uncertain"]);
const exact = (value, keys) => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k));
const mailId = value => typeof value === "string" && id.test(value);
// The pinned `z.iso.datetime()`: UTC, with a `Z`. A bare number or a local time is not a deadline.
const stamp = value => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/u.test(value) && Number.isFinite(Date.parse(value));
/** One `MailReceipt` as the pinned `mailReceiptSchema` has it: string ids, a known status and a canonical deadline, no other key. */
export function mailReceipt(r) {
  if (!exact(r, ["sendId", "status", "cancelUntil", "messageId"]) || !mailId(r.sendId) || !statuses.has(r.status) || !stamp(r.cancelUntil)) return null;
  if (r.messageId !== undefined && !mailId(r.messageId)) return null;
  return { sendId: r.sendId, status: r.status, cancelUntil: r.cancelUntil, ...(r.messageId === undefined ? {} : { messageId: r.messageId }) };
}
/** The `mail_send_receipt` event: `{accountId, receipt}` and nothing else, so no mail content can pass. Null when it does not match the pinned `mailSendEventSchema`. */
export function mailSendEvent(data) {
  if (!exact(data, ["accountId", "receipt"]) || !mailId(data.accountId)) return null;
  const receipt = mailReceipt(data.receipt);
  return receipt ? { accountId: data.accountId, receipt } : null;
}
/** The one message an assist turn is bound to: ids and the saved message revision, nothing else. */
export const validMailSelection = value => exact(value, ["accountId", "threadId", "messageId", "revision"]) && ["accountId", "threadId", "messageId"].every(k => typeof value[k] === "string" && id.test(value[k])) && typeof value.revision === "string" && value.revision.length > 0 && value.revision.length <= 1024 && header.test(value.revision);

/**
 * A finished `mail_send` tool call on the `/now/events` activity stream, from Chat or Voice. It is only a prompt to ask the service:
 * the source, an opaque activity id and the outcome are all that cross to the page; a refused call (nothing was sent), any other tool
 * and any other source are dropped, and nothing else in the event, receipt or identifier included, is read.
 */
export function mailToolEvent(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (data.type !== "tool-call-finished" || data.toolName !== "mail_send") return null;
  if (data.source !== "chat" && data.source !== "voice") return null;
  if (data.outcome !== "ok" && data.outcome !== "error") return null;
  if (data.activityId !== undefined && !(typeof data.activityId === "string" && /^[^\s]{1,200}$/u.test(data.activityId))) return null;
  return { source: data.source, outcome: data.outcome, ...(data.activityId === undefined ? {} : { activityId: data.activityId }) };
}
