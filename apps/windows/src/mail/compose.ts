import { htmlFrom, htmlToText, originalIn, originalInHtml, spellOutLinks, textToHtml } from "./format.ts";
import { proposeShorter, type ShortenProposal } from "./shorten.ts";
import { MailError, draftGone, type Address, type Attachment, type AttachmentRef, type Draft, type DraftCreate, type DraftMode, type DraftPatch, type MailAdapter, type Receipt, type Selection } from "./mail-types.ts";
import type { Sends, Submitted } from "./sends.ts";

/**
 * One open draft. The service holds the draft and decides who a reply goes to; this only edits it.
 * Rules that matter:
 *  - A save is a sparse PATCH of the fields the person changed. A late answer never overwrites newer typing.
 *  - The saved draft's `mailSelection` is the only Mail context an assist turn may use, and it is cleared the moment the
 *    draft is dirty, stale or replaced. It is never rebuilt from the source message, the draft id or the thread revision.
 *  - `recipientReviewRequired` keeps the To list empty with a hint until a returned draft no longer carries it.
 */
export const attachmentLimit = 10 * 1048576;
export const attachmentTotalLimit = 18 * 1048576;

type Fields = { to: Address[]; cc: Address[]; bcc: Address[]; subject: string; text: string; html: string | null };
type Edit = Partial<Fields>;
export type Held = Attachment & { ref: AttachmentRef };
export type ComposeState = {
  phase: "idle" | "creating" | "ready" | "failed" | "queued";
  draft: Draft | null;
  fields: Fields;
  attachments: Held[];
  uploading: string[];
  dirty: boolean;
  saving: boolean;
  saveError: string;
  /** A save found the draft changed elsewhere, or an attachment gone; the person's text was kept. */
  notice: string;
  error: string;
  /** Inferred recipients were withheld: show the hint; the list stays whatever the person types. */
  recipientHint: boolean;
  sending: boolean;
  receipt: Receipt | null;
  /** Safe to hand to an assist turn: the saved draft, unchanged since the last save. */
  selection: Selection | null;
  /** The saved draft behind `selection`, as Windows submitted it: its id and `MailDraft.revision` (not the message revision). */
  target: { draftId: string; revision: string } | null;
  /** Jarvis is writing a suggested body for the exact message this reply answers. The person can keep typing meanwhile. */
  suggesting: boolean;
  /** Why no suggestion arrived. The reply stays as it is, open for writing by hand. */
  suggestError: string;
  /** The service refused because the message is not whole. It answers the same way for this revision, so no Try again is offered. */
  suggestFinal: boolean;
  /** Gmail asked for a pause: no new request for a suggestion goes out before this time (ms since the epoch); 0 when there is no wait. */
  suggestRetryAt: number;
  /**
   * The service cannot read this stored draft whole and refuses it the same way every time (422, not retryable), on open, save or send.
   * Nothing here retries or autosaves it again; the person's edits stay in this window and the original stays untouched in Gmail.
   */
  final: boolean;
  /** The draft was discarded in another app while this window still held changes. Nothing is saved until the person makes a new one. */
  removed: boolean;
  /** Counts the suggestions put into the body, so the editor knows to show the new text. */
  suggested: number;
  /** A suggestion that arrived after the person had started writing. It waits here, for this draft only, until they use or dismiss it. */
  alternative: string;
  /** The body was just rewritten by Shorten or an alternative, and Undo rewrite can bring the previous text back. */
  rewritable: boolean;
  /** Shorten found lines it can remove safely. They wait here, whole and unchanged, until the person applies or dismisses them. */
  shortening: ShortenProposal | null;
  /** The message exactly as the person was shown it before Send. Send is bound to it: any change after it (a save, a file, a late suggestion landing) withdraws it. */
  reviewing: Reviewed | null;
};
/** What the review screen shows and what Send is bound to: this draft, this saved revision, these fields. */
export type Reviewed = {
  draftId: string; revision: string;
  to: Address[]; cc: Address[]; bcc: Address[]; subject: string; text: string;
  files: { id: string; name: string; size: number }[];
  warnings: string[];
  /** Everything that would go out, including formatting; compared with the draft as it is at the moment of Send. */
  print: string;
};
export const emptyCompose = (): ComposeState => ({
  phase: "idle", draft: null, fields: { to: [], cc: [], bcc: [], subject: "", text: "", html: null }, attachments: [], uploading: [],
  dirty: false, saving: false, saveError: "", notice: "", error: "", recipientHint: false, sending: false, receipt: null, selection: null, target: null,
  suggesting: false, suggestError: "", suggestFinal: false, suggestRetryAt: 0, suggested: 0, alternative: "", rewritable: false, shortening: null, reviewing: null, final: false, removed: false,
});
/** Where a draft Mail cannot read is recovered. Gmail opens the account the browser is signed in to; no per-draft link exists in the contract. */
export const gmailDrafts = "https://mail.google.com/mail/#drafts";
export const draftUnreadable = {
  open: "Jarvis can’t read all of this draft, so it was not opened. The original is unchanged in Gmail.",
  save: "Gmail can’t read all of this draft, so nothing was saved. The original is unchanged in Gmail and your edits are kept in this window.",
  send: "Gmail can’t read all of this draft, so it was not sent. The original is unchanged in Gmail and your edits are kept in this window.",
  discard: "Gmail can’t read all of this draft, so it can’t be discarded from here. Open it in Gmail to remove it.",
};
const draftRemoved = "This draft was removed in another app. Your text is still here: save it as a new draft to keep it.";
export const draftNotOpened = "That draft could not be opened. It is still saved.";
export const draftKeepsContent = "This draft has links or pictures that saving here would remove, so nothing was changed. Make the change in Gmail; your text is still here to copy.";
/** Said only for a draft the provider confirmed is missing. */
export const draftSentOrRemoved = "That draft was sent or removed. Check Sent.";
/** Refusals that write nothing and that the person can put right in the editor, by the service's reason. */
const saveRefusals: Record<string, string> = {
  plain_text_differs_from_formatted_text: "Mail could not save this formatting and its words together, so nothing was changed. Your text is still here; change it and try again.",
  write_the_link_address_in_the_text: "Mail can’t save a link hidden behind words, so nothing was changed. Write its address in the text, then try again.",
  remove_pictures_or_custom_list_numbers: "Mail can’t save pictures or lists that start at another number, so nothing was changed. Remove or retype them, then try again.",
};
const printOf = (s: Pick<ComposeState, "fields" | "attachments">) => JSON.stringify([s.fields.to, s.fields.cc, s.fields.bcc, s.fields.subject, s.fields.text, s.fields.html, s.attachments.map(a => a.id)]);

const held = (list: Attachment[]): Held[] => list.map(a => ({ ...a, ref: { attachmentId: a.id } }));
const same = (a: Address[], b: Address[]) => a.length === b.length && a.every((x, i) => x.email.toLowerCase() === b[i].email.toLowerCase());
const fieldsOf = (d: Draft): Fields => ({ to: d.to, cc: d.cc, bcc: d.bcc, subject: d.subject, text: d.text, html: d.html ?? null });
const message = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback;
/** What the person reads when no suggestion came. Each ends in what they can do: write it themselves. */
function whyNoSuggestion(error: unknown): string {
  const code = error instanceof MailError ? error.code : "";
  if (code === "unavailable" && error instanceof MailError && [404, 405, 501].includes(error.status)) return "Jarvis can’t suggest a reply on this server yet. Write it yourself.";
  if (code === "content") return "Part of that message could not be read, so Jarvis can’t suggest a reply. The reply is addressed from the message’s headers; write it yourself.";
  if (code === "conflict") return "That message changed, so Jarvis didn’t suggest a reply. Write it yourself or try again.";
  if (code === "throttled") return "Gmail is limiting requests, so Jarvis couldn’t suggest a reply. Write it yourself or try again shortly.";
  if (code === "auth" || code === "reconnect" || code === "scope") return error instanceof Error ? error.message : "Jarvis couldn’t suggest a reply.";
  return "Jarvis couldn’t suggest a reply. Write it yourself or try again.";
}

export type Composer = ReturnType<typeof createComposer>;
const staleReply = "The original message changed or is unavailable. Reopen it before replying.";
export function createComposer(options: {
  adapter: MailAdapter; accountId: string; sends: Sends; uuid?: () => string; now?: () => number;
  currentSource?: (source: Omit<Selection, "accountId">) => boolean;
  /** Debounced autosave; omit in tests and call `flush`. */
  schedule?: (fn: () => void, ms: number) => () => void;
  autosaveMs?: number;
}) {
  const { adapter, accountId, sends } = options;
  const uuid = options.uuid ?? (() => crypto.randomUUID());
  const now = options.now ?? Date.now;
  /** The key of a suggestion request whose outcome is not settled (a lost answer or a Gmail pause), so asking again is the same request. */
  let suggestKey: { id: string; tag: string } | null = null;
  /** The request keys of an unsettled Save as new draft, for the removed draft it recovers. */
  let recovery: { draftId: string; keys: [string, string]; asked: boolean } | null = null;
  let state = emptyCompose();
  let pending: Edit = {};
  let pendingAttachments = false;
  let queue: Promise<void> = Promise.resolve();
  /** The person has typed in this draft's body: a suggestion never goes on top of it. */
  let written = false;
  /** The body before the last Shorten or alternative, for Undo rewrite. */
  let rewound: { text: string; html: string | null } | null = null;
  /** This composer made the draft just now (a new reply), so nothing in its body is anyone's but the service's quoted history. */
  let fresh = false;
  let disposed = false, cancelTimer: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const set = (patch: Partial<ComposeState>) => {
    state = { ...state, ...patch };
    // A review is valid only for the exact draft, revision and content it showed. Anything else that changes them, whoever caused it, withdraws it.
    const seen = state.reviewing;
    if (seen && !("reviewing" in patch)) {
      const d0 = state.draft;
      if (state.phase !== "ready" || d0?.draftId !== seen.draftId || d0.revision !== seen.revision || printOf(state) !== seen.print)
        state = { ...state, reviewing: null, notice: "The message changed after you reviewed it, so nothing was sent. Review it again." };
    }
    const d = state.draft;
    state.selection = state.phase === "ready" && !state.dirty && !state.saving && !state.saveError && d?.mailSelection?.accountId === accountId ? d.mailSelection : null;
    state.target = state.selection && d ? { draftId: d.draftId, revision: d.revision } : null;
    for (const l of [...listeners]) l();
  };
  const has = () => Object.keys(pending).length > 0 || pendingAttachments;
  // A draft the service refuses as unreadable is never saved again by itself: no timer, however much more is typed.
  const arm = () => { cancelTimer?.(); cancelTimer = !state.final && options.schedule ? options.schedule(() => void api.flush(), options.autosaveMs ?? 900) : null; };

  /** Takes the service's draft, keeping the person's newer edits on top of it. */
  function adopt(draft: Draft) {
    const own = pending, f = fieldsOf(draft);
    const body = "text" in own || "html" in own;
    const fields: Fields = {
      to: "to" in own ? state.fields.to : f.to, cc: "cc" in own ? state.fields.cc : f.cc, bcc: "bcc" in own ? state.fields.bcc : f.bcc,
      subject: "subject" in own ? state.fields.subject : f.subject,
      text: body ? state.fields.text : f.text, html: body ? state.fields.html : f.html,
    };
    set({ draft, fields, attachments: pendingAttachments ? state.attachments : held(draft.attachments), recipientHint: draft.recipientReviewRequired === true });
  }

  async function save(): Promise<void> {
    if (disposed || state.phase !== "ready" || !state.draft) return;
    if (!has()) { set({ dirty: false }); return; }
    if (state.final) return;
    const draftId = state.draft.draftId;
    set({ saving: true, saveError: "" });
    for (let attempt = 0; attempt < 2; attempt++) {
      const sent = pending, sentAttachments = pendingAttachments;
      const patch: DraftPatch = {};
      for (const k of Object.keys(sent) as (keyof Fields)[]) (patch as Record<string, unknown>)[k] = sent[k];
      if (sentAttachments) patch.attachments = state.attachments.map(a => a.ref);
      pending = {}; pendingAttachments = false;
      const restore = () => { pending = { ...sent, ...pending }; pendingAttachments = pendingAttachments || sentAttachments; };
      try {
        const draft = await adapter.patchDraft(draftId, state.draft!.revision, patch, uuid());
        if (disposed) return;
        adopt(draft);
        set({ saving: false, dirty: has(), saveError: "" });
        return;
      } catch (error) {
        restore();
        const code = error instanceof MailError ? error.code : "";
        if (code === "conflict" && attempt === 0) {
          // Changed elsewhere, or an attachment went stale: take the service's draft, keep the person's text, try once more.
          try {
            const latest = await adapter.getDraft(draftId);
            const gone = sentAttachments && state.attachments.some(a => "attachmentId" in a.ref && !latest.attachments.some(x => x.id === (a.ref as { attachmentId: string }).attachmentId));
            if (gone) pendingAttachments = false;
            adopt(latest);
            set({ notice: gone ? "An attachment changed, so the attachment list was reloaded. Check it before sending." : "This draft changed somewhere else. Your edits were kept." });
            continue;
          } catch (inner) { error = inner; }
        }
        if (error instanceof MailError && error.code === "content") {
          // Refused before anything was written, and it will be refused again: not an unknown outcome, not a pause. The edits stay in `pending`.
          set({ saving: false, dirty: true, final: true, saveError: draftUnreadable.save });
          return;
        }
        if (code === "not-found" && sentAttachments && /attachment|upload/i.test(String((error as Error).message))) {
          pendingAttachments = false;
          try { adopt(await adapter.getDraft(draftId)); } catch { /* the next save reads it again */ }
          set({ saving: false, dirty: has(), notice: "An attachment is no longer available. Add it again." });
          return;
        }
        if (error instanceof MailError && error.code === "not-found" && await adapter.getDraft(draftId, { fresh: true }).then(() => false, draftGone)) {
          set({ saving: false, dirty: true, final: true, removed: true, saveError: draftRemoved });
          return;
        }
        if (error instanceof MailError && error.reason === "edit_in_gmail_to_keep_links_and_images") {
          // The stored draft stays as it is: the edits stay here, to copy or to make again in Gmail.
          set({ saving: false, dirty: true, final: true, saveError: draftKeepsContent });
          return;
        }
        const refusal = error instanceof MailError && error.reason ? saveRefusals[error.reason] : undefined;
        if (refusal) {
          set({ saving: false, dirty: true, saveError: refusal });
          return;
        }
        if (error instanceof MailError && error.outcomeUnknown) {
          // The change may have landed: read the real revision so the repeat starts from it.
          try { const latest = await adapter.getDraft(draftId); if (state.draft) set({ draft: { ...state.draft, revision: latest.revision, mailSelection: undefined } }); } catch { /* the next save retries */ }
        }
        set({ saving: false, dirty: true, saveError: message(error, "The draft could not be saved.") });
        return;
      }
    }
    set({ saving: false, dirty: has() });
  }
  const run = (fn: () => Promise<void>) => { queue = queue.then(fn, fn); return queue; };
  // Retry belongs to this editor. An open is never turned into a create, and a create
  // keeps its original request key even if its acknowledgement was lost.
  let retry: (() => Promise<void>) | undefined;

  const api = {
    get state() { return state; },
    get resumed() { return !!state.draft && !fresh; },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    dispose() { disposed = true; cancelTimer?.(); listeners.clear(); },
    hasUnsaved: () => state.phase === "ready" && (state.dirty || has() || state.saving),

    async retry() {
      if (!disposed && state.phase === "failed" && !state.final) await retry?.();
    },
    /** A reply, reply-all or forward names only its source message. The service derives the rest. */
    async create(input: { mode: DraftMode; threadId?: string; messageId?: string; revision?: string; to?: Address[]; subject?: string; signature?: string; suggest?: boolean }) {
      pending = {}; pendingAttachments = false; written = false; fresh = false;
      const body: DraftCreate = { mode: input.mode };
      if (input.threadId) body.threadId = input.threadId;
      if (input.messageId) body.messageId = input.messageId;
      if (input.mode === "compose") { if (input.to) body.to = input.to; if (input.subject) body.subject = input.subject; }
      const key = uuid(), { threadId, messageId, revision, signature, suggest } = input;
      const source = threadId && messageId && revision ? { threadId, messageId, revision } : null;
      let receipt: Draft | undefined;
      const attempt = async (again: boolean) => {
        set({ ...emptyCompose(), phase: "creating" });
        try {
          if (again && body.mode !== "compose") {
            if (!source || options.currentSource?.(source) === false) throw new Error(staleReply);
            const detail = await adapter.detail(source.threadId, source.messageId);
            if (disposed) return;
            if (!detail.messages.some(m => m.threadId === source.threadId && m.messageId === source.messageId && m.revision === source.revision)
                || options.currentSource?.(source) === false) throw new Error(staleReply);
          }
          // POST with the same key returns the original receipt. Read that exact draft
          // again before editing it, since another window may already have written in it.
          receipt ??= await adapter.createDraft(body, key, again ? { replay: true } : undefined);
          if (disposed) return;
          const draft = again ? await adapter.getDraft(receipt.draftId, { fresh: true }) : receipt;
          if (disposed) return;
          if (draft.draftId !== receipt.draftId || draft.mode !== body.mode ||
              (source && (draft.threadId !== source.threadId || draft.messageId !== source.messageId)) ||
              (draft.mailSelection && draft.mailSelection.accountId !== accountId)) throw new Error(staleReply);
          fresh = draft.revision === receipt.revision;
          set({ phase: "ready", draft, fields: fieldsOf(draft), attachments: held(draft.attachments), recipientHint: draft.recipientReviewRequired === true });
          if (fresh && signature) insertSignature(draft, signature);
          if (suggest && source) void api.suggest(source);
        } catch (error) {
          set({ phase: "failed", error: message(error, "The draft could not be created.") });
        }
      };
      retry = () => attempt(true);
      await attempt(false);
      function insertSignature(draft: Draft, signature: string) {
        // The signature is local, per account. It goes above any quoted history the service added, once, and then autosaves.
        const text = "\n\n-- \n" + signature + (draft.text ? "\n\n" + draft.text : "");
        if (draft.html) {
          const sig = signature.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>");
          api.edit({ html: "<div><br></div><div>-- </div><div>" + sig + "</div>" + draft.html, text }, true);
        } else api.edit({ text }, true);
      }
    },
    /** Opens a saved draft: from the Drafts folder, or one recovered after a reload. */
    async open(draftId: string) {
      retry = () => api.open(draftId);
      pending = {}; pendingAttachments = false; written = false; fresh = false;
      set({ ...emptyCompose(), phase: "creating" });
      try {
        const draft = await adapter.getDraft(draftId);
        if (disposed) return;
        set({ phase: "ready", draft, fields: fieldsOf(draft), attachments: held(draft.attachments), recipientHint: draft.recipientReviewRequired === true });
      } catch (error) {
        if (error instanceof MailError && error.code === "content") return set({ phase: "failed", error: draftUnreadable.open, final: true });
        // Only a confirmed missing draft is gone; any other not-found never reads as if it were.
        set({ phase: "failed", removed: draftGone(error), error: draftGone(error) ? draftSentOrRemoved : error instanceof MailError && error.code === "not-found" ? draftNotOpened : message(error, draftNotOpened) });
      }
    },

    /** A change to the draft. A person's change is dirty, withdraws the assist selection and schedules an autosave; `internal` is Jarvis's own (signature, suggestion). */
    edit(change: Edit, internal = false) {
      if (state.phase !== "ready") return;
      const body = change.text !== undefined || change.html !== undefined;
      if (!internal && body) { written = true; rewound = null; }
      const fields = { ...state.fields };
      for (const key of Object.keys(change) as (keyof Fields)[]) {
        const next = change[key];
        if (next === undefined) continue;
        if ((key === "to" || key === "cc" || key === "bcc") && !(key in pending) && same(fields[key], next as Address[])) continue;
        (fields as Record<string, unknown>)[key] = next;
        (pending as Record<string, unknown>)[key] = next;
      }
      // With formatting, the plain text is always read from it, so the two alternatives can never say different things.
      if (typeof change.html === "string") {
        fields.html = pending.html = spellOutLinks(change.html);
        fields.text = pending.text = htmlToText(fields.html);
      }
      // New text with no new HTML: the old HTML no longer matches it. It is never sent (the service drops it and answers without it), here or from an earlier edit still waiting.
      else if (change.text !== undefined && change.html === undefined && change.text !== state.fields.text) { fields.html = null; delete pending.html; }
      if (!has()) return;
      set({ fields, dirty: true, notice: "", saveError: state.final ? state.saveError : "", ...(!internal && body ? { suggestError: "", suggestFinal: false, rewritable: false, shortening: null } : {}) });
      arm();
    },
    /**
     * Asks for a suggested body for one exact message (frozen by the caller: its ids and its own `Message.revision`) and puts it above the
     * quoted history of this fresh reply. Never sends, never replaces: if the person has typed in the body, the draft is not a fresh reply
     * from this composer, the draft changed or the window moved on, the answer is dropped. A failure says so and leaves the reply to write by hand.
     */
    async suggest(source: { threadId: string; messageId: string; revision: string }) {
      if (disposed || state.phase !== "ready" || !state.draft || state.suggesting) return;
      // A reply the person already wrote in (or a resumed draft) never gets Jarvis's text on top of it: the answer waits as an alternative.
      const apart = !fresh || written;
      // Gmail asked for a pause: nothing goes out before it ends, however often this is pressed. Never retried by itself.
      if (state.suggestRetryAt > now()) return;
      const draftId = state.draft.draftId;
      // The same message and revision, with the outcome of the last try still open (lost answer, Gmail pause), is the same request.
      const tag = source.threadId + "|" + source.messageId + "|" + source.revision;
      const key = suggestKey?.tag === tag ? suggestKey.id : uuid();
      suggestKey = { id: key, tag };
      set({ suggesting: true, suggestError: "", suggestFinal: false, suggestRetryAt: 0 });
      let text: string;
      try { text = await adapter.replySuggestion(source, key); }
      catch (error) {
        if (disposed || state.draft?.draftId !== draftId) return;
        const code = error instanceof MailError ? error.code : "";
        const open = code === "throttled" || code === "network" || (error instanceof MailError && error.outcomeUnknown);
        if (!open) suggestKey = null;
        const wait = code === "throttled" ? Math.max(1000, (error instanceof MailError ? error.retryAfterMs : undefined) ?? 30_000) : 0;
        set({ suggesting: false, suggestError: whyNoSuggestion(error), suggestFinal: code === "content", suggestRetryAt: wait ? now() + wait : 0 });
        return;
      }
      suggestKey = null;
      if (disposed || state.draft?.draftId !== draftId) return;
      if (state.phase !== "ready") { set({ suggesting: false }); return; }
      const clean = text.replace(/\r\n?/g, "\n").trim();
      if (!clean) { set({ suggesting: false, suggestError: "Jarvis had no suggestion for this message. Write it yourself." }); return; }
      // The person typed while Jarvis was drafting, or is reading the message before Send: their text stays as it is and the suggestion waits, in this draft only, as an alternative.
      if (apart || written || state.reviewing) { set({ suggesting: false, alternative: clean }); return; }
      const existing = state.fields.text;
      const merged = clean + (existing.startsWith("\n") ? existing : existing ? "\n\n" + existing : "");
      const html = state.fields.html;
      api.edit(html ? { html: textToHtml(clean) + html, text: merged } : { text: merged }, true);
      set({ suggesting: false, suggested: state.suggested + 1 });
    },
    /** Replaces the written text with the waiting alternative, on the person's say-so. The previous body stays one Undo rewrite away. */
    useAlternative() {
      if (state.phase !== "ready" || !state.alternative || state.reviewing) return;
      const before = { text: state.fields.text, html: state.fields.html };
      const clean = state.alternative;
      const existing = state.fields.text;
      const html = state.fields.html;
      const rich = html ? originalInHtml(html) : null, plain = originalIn(existing);
      const found = rich && rich.at >= 0 ? rich : plain;
      // Where the original starts is unclear: nothing changes, so none of it is lost and none of the person's words stay by mistake.
      if (found.doubt) {
        set({ notice: "Jarvis can’t tell where your reply ends and the original starts (“" + found.doubt + "”), so nothing was changed. Delete your old words yourself and paste the suggestion above the original." });
        return;
      }
      // Undo rewrite brings back what was there before the first rewrite since the person last typed.
      rewound = state.rewritable && rewound ? rewound : before;
      // Only what was written is replaced: the original conversation, its attribution included, stays as it is.
      let kept = "";
      if (html) {
        const history = rich!.at >= 0 ? htmlFrom(html, rich!.at) : plain.at >= 0 ? textToHtml(existing.slice(plain.at)) : "";
        kept = htmlToText(history);
        api.edit({ html: textToHtml(clean) + (history ? "<div><br></div>" + history : "") }, true);
      } else {
        kept = plain.at < 0 ? "" : existing.slice(plain.at);
        api.edit({ text: clean + (kept ? "\n\n" + kept : "") }, true);
      }
      written = true;
      // When the start of what was kept is a guess, the person is told, to check it.
      const notice = found.guessed && kept ? "Kept everything from “" + kept.split("\n", 1)[0]!.trim() + "” down as the original. Check it before sending, or use Undo rewrite." : "";
      set({ alternative: "", rewritable: true, suggested: state.suggested + 1, notice });
    },
    dismissAlternative() { if (state.alternative) set({ alternative: "" }); },
    /** Looks for pleasantries Shorten can remove without touching a fact. Nothing changes until the person applies the exact lines shown. */
    shorten() {
      if (state.phase !== "ready") return;
      const proposal = proposeShorter({ text: state.fields.text, html: state.fields.html });
      if (!proposal) { set({ shortening: null, notice: "Nothing here can be shortened safely. Jarvis only removes plain pleasantries, never facts." }); return; }
      set({ shortening: proposal, notice: "" });
    },
    /** Removes exactly the lines that were shown. Void if the body changed since, because then they are not what the person agreed to. */
    applyShorten() {
      const proposal = state.shortening;
      if (state.phase !== "ready" || !proposal) return;
      if (state.fields.text !== proposal.before.text || state.fields.html !== proposal.before.html) { set({ shortening: null, notice: "The reply changed, so Shorten was not applied." }); return; }
      rewound = { ...proposal.before };
      const next = proposal.after;
      api.edit(next.html ? { html: next.html, text: next.text } : { text: next.text }, true);
      written = true;
      set({ rewritable: true, shortening: null, suggested: state.suggested + 1 });
    },
    dismissShorten() { if (state.shortening) set({ shortening: null }); },
    undoRewrite() {
      if (state.phase !== "ready" || !rewound) return;
      const back = rewound;
      rewound = null;
      api.edit(back.html ? { html: back.html, text: back.text } : { text: back.text }, true);
      set({ rewritable: false, suggested: state.suggested + 1 });
    },
    /** Saves now. Serialised, so two saves never overlap. */
    flush(): Promise<void> {
      cancelTimer?.(); cancelTimer = null;
      return run(async () => { while (has() && !disposed && state.phase === "ready") { await save(); if (state.saveError) break; } });
    },

    /**
     * Keeps what is written in a removed draft: a new draft of the same kind, only when the person asks. The old draft's files went with it.
     * A retry repeats the same request keys, so an answer lost on the way back cannot make a second draft.
     */
    saveAsNew(): Promise<void> {
      return run(async () => {
        const old = state.draft;
        if (disposed || !state.removed || !old) return;
        set({ saving: true });
        if (recovery?.draftId !== old.draftId) recovery = { draftId: old.draftId, keys: [uuid(), uuid()], asked: false };
        const { keys, asked } = recovery, replay = asked ? { replay: true as const } : undefined;
        recovery.asked = true;
        const source = old.mode !== "compose" && old.messageId ? { mode: old.mode, ...(old.threadId ? { threadId: old.threadId } : {}), messageId: old.messageId } : null;
        let draft: Draft;
        try {
          const receipt = await adapter.createDraft(source ?? { mode: "compose" }, keys[0], replay).catch(error => {
            // The original went too: what is written is kept as a new message.
            if (source && draftGone(error)) return adapter.createDraft({ mode: "compose" }, keys[1], replay);
            throw error;
          });
          // A repeated key answers with the first receipt, so the draft is read as it is now.
          draft = asked ? await adapter.getDraft(receipt.draftId, { fresh: true }) : receipt;
        } catch (error) {
          if (asked && draftGone(error)) recovery = null;
          set({ saving: false, saveError: message(error, "A new draft could not be created. Your text is still here.") });
          return;
        }
        if (disposed) return;
        recovery = null;
        const files = state.attachments.length > 0;
        // As any other save: with formatting, the plain text is read from it, not taken from what the old draft held.
        const fields = state.fields.html === null ? state.fields : { ...state.fields, text: htmlToText(state.fields.html) };
        pending = { ...fields }; pendingAttachments = false; written = true; fresh = false; rewound = null;
        set({ draft, fields, attachments: held(draft.attachments), removed: false, final: false, saving: false, dirty: true, saveError: "", rewritable: false, notice: files ? "Saved as a new draft. Add any files again." : "" });
        while (has() && !disposed && state.phase === "ready") { await save(); if (state.saveError) break; }
      });
    },

    async attach(file: { name: string; mimeType: string; bytes: ArrayBuffer }): Promise<boolean> {
      if (state.phase !== "ready") return false;
      if (file.bytes.byteLength > attachmentLimit) { set({ notice: file.name + " is over 10 MB." }); return false; }
      if (state.attachments.reduce((n, a) => n + a.size, 0) + file.bytes.byteLength > attachmentTotalLimit) { set({ notice: "Attachments can total 18 MB." }); return false; }
      set({ uploading: [...state.uploading, file.name], notice: "" });
      try {
        const up = await adapter.upload(file, uuid());
        pendingAttachments = true;
        set({ uploading: state.uploading.filter(n => n !== file.name), attachments: [...state.attachments, { ...up, ref: { uploadId: up.id } }], dirty: true });
        arm();
        return true;
      } catch (error) {
        set({ uploading: state.uploading.filter(n => n !== file.name), notice: message(error, "The file could not be added.") });
        return false;
      }
    },
    detach(id: string) {
      if (state.phase !== "ready") return;
      pendingAttachments = true;
      set({ attachments: state.attachments.filter(a => a.id !== id), dirty: true, notice: "" });
      arm();
    },

    /** What the person sees before the service queues the send. */
    review() {
      const f = state.fields, all = [...f.to, ...f.cc, ...f.bcc], warnings: string[] = [];
      if (!all.length) warnings.push(state.recipientHint ? "Choose recipients. Jarvis couldn’t verify the reply addresses." : "There are no recipients.");
      if (!f.subject.trim()) warnings.push("The subject is empty.");
      if (all.length > 20) warnings.push("This goes to " + all.length + " people.");
      const own = f.text.split("\n").filter(l => !l.startsWith(">")).join("\n");
      if (!state.attachments.length && /\b(attached|attachment|enclosed)\b/i.test(own)) warnings.push("The message mentions an attachment, but none is attached.");
      return { recipients: { to: f.to, cc: f.cc, bcc: f.bcc }, subject: f.subject, attachments: state.attachments.length, warnings, blocked: !all.length };
    },

    /**
     * Saves everything, then freezes what the person is about to send: this draft, its saved revision and every field. The review screen
     * shows this snapshot and Send is bound to it. Refuses while a file is uploading or a save failed, so nothing unseen can be in it.
     */
    async startReview(): Promise<boolean> {
      if (state.phase !== "ready" || !state.draft || state.sending) return false;
      if (state.uploading.length) { set({ notice: "Wait for the file to finish uploading, then review." }); return false; }
      await api.flush();
      const draft = state.draft;
      if (state.phase !== "ready" || !draft || state.saveError || has() || state.saving || state.uploading.length) {
        if (!state.saveError && state.phase === "ready") set({ notice: "The message changed while it was being saved. Review it again." });
        return false;
      }
      const seen = api.review();
      set({
        reviewing: {
          draftId: draft.draftId, revision: draft.revision, print: printOf(state),
          to: state.fields.to, cc: state.fields.cc, bcc: state.fields.bcc, subject: state.fields.subject, text: state.fields.text,
          files: state.attachments.map(a => ({ id: a.id, name: a.name, size: a.size })), warnings: seen.warnings,
        },
        notice: "",
      });
      return true;
    },
    cancelReview() { if (state.reviewing) set({ reviewing: null }); },

    /** Queues the saved draft exactly as it was reviewed. The service owns the Undo window; a second call finds the same send. */
    async send(): Promise<Submitted | null> {
      if (state.phase !== "ready" || !state.draft || state.sending || state.final) return null;
      const seen = state.reviewing;
      if (!seen) { set({ saveError: "Review the message before sending it." }); return null; }
      if (api.review().blocked) { set({ saveError: "Add a recipient first." }); return null; }
      set({ sending: true, saveError: "" });
      // Anything still unsaved means the message is no longer the one that was reviewed: the set() guard has already withdrawn the review.
      const draft = state.draft;
      const intact = () => state.reviewing === seen && state.phase === "ready" && draft?.draftId === seen.draftId && state.draft?.revision === seen.revision && !has() && !state.saveError && !state.uploading.length;
      if (!intact()) { set({ sending: false, reviewing: null, notice: "The message changed after you reviewed it, so nothing was sent. Review it again." }); return null; }
      try {
        const result = await sends.submit(seen.draftId, seen.revision);
        if (result.kind === "queued") set({ phase: "queued", sending: false, reviewing: null, receipt: { sendId: result.entry.sendId, status: result.entry.status, cancelUntil: result.entry.cancelUntil, messageId: result.entry.messageId } });
        else set({ sending: false, saveError: result.kind === "unsent" ? "The message was not sent. Try again." : "Jarvis could not confirm the send. Check Sent before trying again." });
        return result;
      } catch (error) {
        // Refused as unreadable before anything was queued, and it will be refused again: said as such, kept apart from "unsent" and "could not confirm".
        if (error instanceof MailError && error.code === "content") { set({ sending: false, reviewing: null, final: true, saveError: draftUnreadable.send }); return null; }
        // A stale draft revision answers 409: reload so the person reviews what the service holds. The review is withdrawn by the changed revision.
        if (error instanceof MailError && error.code === "conflict") { try { adopt(await adapter.getDraft(seen.draftId)); } catch { /* keep the message */ } }
        set({ sending: false, reviewing: null, saveError: message(error, "The message could not be sent.") });
        return null;
      }
    },

    /** Removes the draft from the service. */
    async discard(): Promise<boolean> {
      const draft = state.draft;
      cancelTimer?.(); pending = {}; pendingAttachments = false;
      if (draft) {
        try { await adapter.deleteDraft(draft.draftId, draft.revision, uuid()); }
        catch (error) {
          if (error instanceof MailError && error.code === "conflict") {
            try { const latest = await adapter.getDraft(draft.draftId); await adapter.deleteDraft(latest.draftId, latest.revision, uuid()); }
            catch { set({ saveError: "The draft could not be discarded." }); return false; }
          } else if (error instanceof MailError && error.code === "content") { set({ final: true, saveError: draftUnreadable.discard }); return false; }
          else if (!draftGone(error)) { set({ saveError: message(error, "The draft could not be discarded.") }); return false; }
        }
      }
      set(emptyCompose());
      return true;
    },
    close() { cancelTimer?.(); pending = {}; pendingAttachments = false; written = false; fresh = false; set(emptyCompose()); },
  };
  return api;
}
