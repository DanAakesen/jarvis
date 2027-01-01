import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, ListBullets, Paperclip, Sparkle, TextB, TextItalic, TextUnderline, Trash, WarningCircle, X } from "@phosphor-icons/react";
import { Button, IconButton } from "../design/Buttons";
import { notify } from "../design/Feedback";
import { Empty, Failed, Loading } from "../design/Widget";
import type { Composer, ComposeState } from "./compose.ts";
import { gmailDrafts } from "./compose.ts";
import { adrift, remember, restore, type Spot } from "./focus.ts";
import { fileName, fullAddresses, parseAddresses, plain, size, textToHtml } from "./format.ts";
import { safeLink, sanitizeHtml } from "./sanitize.ts";
import { useSecondsLeft } from "./MailBusy.tsx";
import { OverflowBar, type Fold } from "./OverflowBar.tsx";
import type { Address } from "./mail-types.ts";
import type { Submitted } from "./sends.ts";

type SendEntry = Extract<Submitted, { kind: "queued" }>["entry"];

/** Asking again is a click, never automatic; while Gmail's pause lasts it waits, and the count is for the eye only. */
function RetrySuggestion({ until, onRetry }: { until: number; onRetry: () => void }) {
  const left = useSecondsLeft(until > 0 ? until : null);
  const waiting = left !== null && left > 0;
  return <Button variant="quiet" disabled={waiting} onClick={onRetry}>
    Try again{waiting && <> <span aria-hidden="true">in {left}&nbsp;s</span><span className="jv-sr"> after a short wait</span></>}
  </Button>;
}

type Part = "to" | "cc" | "bcc";
const text = (list: Address[]) => list.map(a => a.name ? a.name + " <" + a.email + ">" : a.email).join(", ");

/**
 * The writing area, for a new message, a draft opened from Drafts, or a reply under a conversation.
 * Recipients of a reply come from the service; when it held them back, the To field stays empty with a hint.
 * The Send button opens a review (recipients, subject, attachments, warnings); the service then queues the send and the
 * Undo bar of the app window takes over.
 */
export function MailCompose({ composer, state, page, touch, sent, close, retry, assist, suggest, openLink }: {
  composer: Composer; state: ComposeState; page: boolean; touch: () => void; sent: (entry: SendEntry, draftId: string) => void; close: () => void; retry: () => void;
  /** Sends a request about this saved draft to Chat. Offered only while the draft is saved and unchanged. */
  assist?: (text: string) => void;
  /** Asks again for a suggested body, for the same message. Offered only after a suggestion failed. */
  suggest?: () => void;
  /** Opens a web address in the person's browser: where a draft Mail cannot read is recovered. */
  openLink?: (url: string) => void;
}) {
  const [typing, setTyping] = useState<Partial<Record<Part, string>>>({});
  const [bad, setBad] = useState<Partial<Record<Part, string>>>({});
  const [more, setMore] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const editor = useRef<HTMLDivElement>(null);
  const range = useRef<Range | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // The field or the editor that held the caret last, with its caret or selection: Keep editing puts it back exactly.
  const last = useRef<Spot | null>(null);
  const track = (el: Element | null) => { if (el instanceof HTMLElement && el.closest(".jv-mail-edit") && !el.matches("[type=file]") && (el.isContentEditable || el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) last.current = remember(el); };
  const draftId = state.draft?.draftId;
  const inReview = !!state.reviewing;

  // The body is set once per draft. Later typing belongs to the page, so a save never moves the cursor.
  useEffect(() => {
    const area = editor.current;
    if (!area || !state.draft) return;
    const html = state.fields.html ?? textToHtml(state.fields.text);
    area.innerHTML = sanitizeHtml(html).html;
    setTyping({}); setBad({});
  }, [draftId]);

  // A suggestion is the one change that comes from outside the page: show the new body, leave the focus and the cursor with the person.
  useEffect(() => {
    const area = editor.current;
    if (!area || !state.suggested) return;
    area.innerHTML = sanitizeHtml(state.fields.html ?? textToHtml(state.fields.text)).html;
    area.classList.remove("is-arrived"); void area.offsetWidth; area.classList.add("is-arrived");
  }, [state.suggested]);

  // The review replaces the writing area, which is hidden, so focus goes to the review's heading and back to the caret when the review ends.
  // Focus is moved only when it is in this area or nowhere; a person who went elsewhere is left there. A send that was queued is the row's to follow.
  const wasReviewing = useRef(false);
  useLayoutEffect(() => {
    if (wasReviewing.current === inReview) return;
    wasReviewing.current = inReview;
    if (!root.current?.contains(document.activeElement) && !adrift()) return;
    if (inReview) heading.current?.focus({ preventScroll: true });
    else if (state.phase === "ready" && !restore(last.current)) restore({ el: editor.current as HTMLElement });
  }, [inReview]);

  if (state.phase === "creating" || state.phase === "idle") return <div className={"jv-mail-write" + (page ? " is-page" : "")}><Loading shape="form" rows={4} bare /></div>;
  if (state.phase === "failed" && state.final) return <div className={"jv-mail-write" + (page ? " is-page" : "")}>
    <Empty icon={<WarningCircle size={24} className="is-critical" aria-hidden="true" />} title="This draft can’t be opened here">{state.error}</Empty>
    <div className="jv-mail-altacts">{openLink && <Button onClick={() => openLink(gmailDrafts)}>Open Gmail drafts</Button>}<Button variant="quiet" onClick={close}>Close</Button></div></div>;
  if (state.phase === "failed") return <div className={"jv-mail-write" + (page ? " is-page" : "")}>
    <Failed what="the draft" error={state.error} retry={retry} /><Button onClick={close}>Close</Button></div>;

  const commit = (part: Part): boolean => {
    const raw = typing[part];
    if (raw === undefined) return true;
    const parsed = parseAddresses(raw);
    if (parsed.bad.length) { setBad(b => ({ ...b, [part]: parsed.bad.length === 1 ? parsed.bad[0] + " is not an email address." : parsed.bad.length + " entries are not email addresses." })); return false; }
    setBad(b => ({ ...b, [part]: undefined }));
    setTyping(t => { const next = { ...t }; delete next[part]; return next; });
    touch(); composer.edit({ [part]: parsed.ok });
    return true;
  };
  const commitAll = () => (["to", "cc", "bcc"] as Part[]).map(commit).every(Boolean);
  const body = () => { const area = editor.current; if (!area) return; touch(); composer.edit({ html: sanitizeHtml(area.innerHTML).html }); };
  const run = (command: string, value?: string) => { editor.current?.focus(); document.execCommand(command, false, value); body(); };
  const addFiles = async (list: FileList | File[]) => {
    for (const f of Array.from(list)) { touch(); await composer.attach({ name: fileName(f.name), mimeType: f.type || "application/octet-stream", bytes: await f.arrayBuffer() }); }
  };
  const askSend = () => {
    if (state.reviewing || state.sending) return;
    track(document.activeElement);
    if (commitAll()) void composer.startReview();
  };

  // Addresses are written in a field that grows to show all of them: a long one wraps instead of scrolling out of sight, and Enter still commits.
  const field = (part: Part, label: string) => <div className="jv-mail-field" key={part}>
    <label htmlFor={"mail-" + part}>{label}</label>
    <textarea id={"mail-" + part} rows={1} autoComplete="off" spellCheck={false} aria-invalid={!!bad[part]} aria-describedby={bad[part] || (part === "to" && state.recipientHint) ? "mail-" + part + "-note" : undefined}
      value={typing[part] ?? text(state.fields[part])}
      onChange={event => setTyping(t => ({ ...t, [part]: event.currentTarget.value }))}
      onBlur={() => commit(part)}
      onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); commit(part); } }} />
    {part === "to" && !more && <Button variant="quiet" onClick={() => setMore(true)}>Cc Bcc</Button>}
    {part === "to" && more && <span />}
    {bad[part] ? <small id={"mail-" + part + "-note"} className="is-bad" role="alert">{bad[part]}</small> :
      part === "to" && state.recipientHint ? <small id="mail-to-note">Choose recipients. Jarvis couldn’t verify the reply addresses.</small> : null}
  </div>;

  const reviewing = state.reviewing;
  const total = state.attachments.reduce((n, a) => n + a.size, 0);
  // Standalone compose keeps its wrapping footer. Inside a conversation the footer is one line: what does not fit moves into More.
  const foot = (lead: ReactNode, name: string, items: Fold[]) => page
    ? <div className="jv-mail-footer">{lead}<span className="jv-grow" />{items.map(item => <Fragment key={item.key}>{item.node}</Fragment>)}</div>
    : <OverflowBar className="jv-mail-footer" label={name} lead={lead} reserve={88} items={[{ key: "space", rank: 0, spacer: true }, ...items]} />;

  // Inside a conversation the writing area scrolls and the footer does not: at the lowest reader height, with long addresses, Send and Keep editing stay in view.
  const scroll = (kids: ReactNode) => page ? kids : <div className="jv-mail-scroll">{kids}</div>;

  return <div ref={root} className={"jv-mail-write" + (page ? " is-page" : "")} data-control="skip" onDragOver={event => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setOver(true); } }}
    onDragLeave={() => setOver(false)} onDrop={event => { setOver(false); if (event.dataTransfer.files.length) { event.preventDefault(); void addFiles(event.dataTransfer.files); } }}
    onBlurCapture={event => { if (!state.reviewing) track(event.target as Element); }}
    onKeyDown={event => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); askSend(); }
      // Escape leaves the review for the writing area, the same as Keep editing. It never sends and it is not taken while a send is under way.
      else if (event.key === "Escape" && state.reviewing && !state.sending && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); composer.cancelReview(); }
    }}>
    {state.notice && <p className="jv-mail-warn" role="status">{state.notice}</p>}
    {state.final && <div className="jv-mail-alt" role="alert">
      <p>{state.saveError}</p>
      <div className="jv-mail-altacts">
        {state.removed ? <Button onClick={() => { touch(); void composer.saveAsNew(); }}>Save as new draft</Button>
          : openLink && <Button onClick={() => openLink(gmailDrafts)}>Open Gmail drafts</Button>}
        <Button variant="quiet" onClick={() => {
          const f = composer.state.fields;
          const copy = navigator.clipboard?.writeText([f.subject, f.text].filter(Boolean).join("\n\n"));
          if (copy) void copy.then(() => notify("Your text was copied."), () => notify("Your text could not be copied. Select it in the message and copy it.", { error: true }));
          else notify("Your text could not be copied. Select it in the message and copy it.", { error: true });
        }}>Copy my text</Button>
      </div>
    </div>}
    {state.suggesting && <p className="jv-mail-note jv-mail-drafting" role="status"><span className="jv-mail-pulse" aria-hidden="true" />Jarvis is drafting a reply from this message. You can keep writing.</p>}
    {state.suggestError && <p className="jv-mail-warn" role="alert">{state.suggestError}{suggest && !state.suggestFinal && <> <RetrySuggestion until={state.suggestRetryAt} onRetry={suggest} /></>}</p>}
    {state.alternative && !state.reviewing && <div className="jv-mail-alt" role="status">
      <p>Your text is unchanged. Jarvis also wrote a reply to the same message.</p>
      <blockquote tabIndex={0} aria-label="Jarvis's other reply">{state.alternative}</blockquote>
      <div className="jv-mail-altacts"><Button onClick={() => composer.useAlternative()}>Use this instead</Button><Button variant="quiet" onClick={() => composer.dismissAlternative()}>Dismiss</Button></div>
    </div>}
    {state.shortening && !state.reviewing && <div className="jv-mail-alt" role="status">
      <p>Shorten would remove only these lines. Everything else stays exactly as written.</p>
      <ul className="jv-mail-cuts" aria-label="Lines Shorten would remove">{state.shortening.lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
      <div className="jv-mail-altacts"><Button onClick={() => { touch(); composer.applyShorten(); }}>Remove these lines</Button><Button variant="quiet" onClick={() => composer.dismissShorten()}>Keep them</Button></div>
    </div>}
    {reviewing && <div className="jv-mail-step" key="review">
      {scroll(<>
      <h3 className="jv-sub" ref={heading} tabIndex={-1}>Review before sending</h3>
      <ul className="jv-mail-review">
        <li><span>To</span><span>{reviewing.to.length ? fullAddresses(reviewing.to) : "No one"}</span></li>
        {!!reviewing.cc.length && <li><span>Cc</span><span>{fullAddresses(reviewing.cc)}</span></li>}
        {!!reviewing.bcc.length && <li><span>Bcc</span><span>{fullAddresses(reviewing.bcc)}</span></li>}
        <li><span>Subject</span><span>{plain(reviewing.subject) || "(no subject)"}</span></li>
        <li><span>Files</span><span>{reviewing.files.length ? reviewing.files.map(f => plain(f.name) + " (" + size(f.size) + ")").join(", ") : "None"}</span></li>
      </ul>
      <pre className="jv-mail-reviewbody" tabIndex={0} aria-label="The message as it will be sent">{reviewing.text.trim() || "(empty message)"}</pre>
      {(state.alternative || state.suggesting) && <p className="jv-mail-note" role="status">{state.alternative ? "Jarvis wrote another reply. It is not part of this message and waits until you keep editing." : "Jarvis is still drafting a reply. It will not change this message."}</p>}
      {reviewing.warnings.map(w => <p className="jv-mail-warn" key={w}>{w}</p>)}
      </>)}
      {foot(<span className="jv-mail-state" role={state.saveError ? "alert" : "status"} title={state.saveError || undefined}>{state.saveError || (state.sending ? "Sending" : "You can undo for a few seconds after you send.")}</span>, "Review actions", [
        { key: "keep", rank: 1, node: <Button onClick={() => composer.cancelReview()} disabled={state.sending}>Keep editing</Button>, menu: { label: "Keep editing", onSelect: () => composer.cancelReview(), disabled: state.sending } },
        { key: "send", rank: 0, node: <Button variant="primary" disabled={state.sending || !!state.uploading.length || !(reviewing.to.length + reviewing.cc.length + reviewing.bcc.length)}
          onClick={() => { const id = reviewing.draftId; void composer.send().then(result => { if (result?.kind === "queued") sent(result.entry, id); }); }}>Send</Button> },
      ])}
    </div>}
    {/* The editor stays mounted behind the review, so Keep editing returns to the same text. */}
    <div className="jv-mail-edit" hidden={!!reviewing}>
      {scroll(<>
      {field("to", "To")}
      {(more || state.fields.cc.length > 0 || state.fields.bcc.length > 0) && <>{field("cc", "Cc")}{field("bcc", "Bcc")}</>}
      {page && <div className="jv-mail-field"><label htmlFor="mail-subject">Subject</label>
        <input id="mail-subject" type="text" autoComplete="off" value={state.fields.subject} onChange={event => { touch(); composer.edit({ subject: event.currentTarget.value }); }} /><span /></div>}
      <div className="jv-mail-fmt" role="group" aria-label="Formatting">
        <IconButton label="Bold" onMouseDown={event => event.preventDefault()} onClick={() => run("bold")}><TextB size={15} /></IconButton>
        <IconButton label="Italic" onMouseDown={event => event.preventDefault()} onClick={() => run("italic")}><TextItalic size={15} /></IconButton>
        <IconButton label="Underline" onMouseDown={event => event.preventDefault()} onClick={() => run("underline")}><TextUnderline size={15} /></IconButton>
        <IconButton label="Bulleted list" onMouseDown={event => event.preventDefault()} onClick={() => run("insertUnorderedList")}><ListBullets size={15} /></IconButton>
        <IconButton label="Add link" onMouseDown={event => event.preventDefault()} onClick={() => { const s = getSelection(); range.current = s && s.rangeCount ? s.getRangeAt(0).cloneRange() : null; setLink(""); }}><Link size={15} /></IconButton>
        <IconButton label="Attach files" onClick={() => file.current?.click()}><Paperclip size={15} /></IconButton>
        <input ref={file} type="file" multiple hidden onChange={event => { const list = event.currentTarget.files; if (list) void addFiles(list); event.currentTarget.value = ""; }} />
      </div>
      {link !== null && <form className="jv-mail-field" style={{ gridTemplateColumns: "52px minmax(0,1fr) auto" }} onSubmit={event => {
        event.preventDefault();
        const safe = safeLink(link);
        if (!safe) return;
        const s = getSelection();
        if (range.current && s) { s.removeAllRanges(); s.addRange(range.current); }
        run("createLink", safe); setLink(null);
      }}>
        <label htmlFor="mail-link">Link</label>
        <input id="mail-link" type="url" placeholder="https://" value={link} autoFocus onChange={event => setLink(event.currentTarget.value)} onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setLink(null); restore({ el: editor.current as HTMLElement, range: range.current ?? undefined }); } }} />
        <Button type="submit" disabled={!safeLink(link)}>Add</Button>
      </form>}
      <div ref={editor} className="jv-mail-editor" contentEditable role="textbox" aria-multiline="true" aria-label="Message" data-placeholder="Write your message" suppressContentEditableWarning
        onInput={body} onPaste={event => { event.preventDefault(); document.execCommand("insertText", false, event.clipboardData.getData("text/plain")); }} />
      {(!!state.attachments.length || !!state.uploading.length) && <div className="jv-mail-files" aria-label="Attachments">
        {state.attachments.map(a => <span className="jv-mail-file" key={a.id}><Paperclip size={13} aria-hidden="true" /><span>{plain(a.name)}</span><small>{size(a.size)}</small>
          <IconButton label={"Remove " + a.name} onClick={() => { touch(); composer.detach(a.id); }}><X size={12} /></IconButton></span>)}
        {state.uploading.map(name => <span className="jv-mail-file" key={"up-" + name}><span>{plain(name)}</span><small>Adding</small></span>)}
        <span className="jv-mail-note">{size(total)} of 18 MB</span>
      </div>}
      {over && <p className="jv-mail-note" role="status">Drop files to attach them.</p>}
      </>)}
      {foot(<span className="jv-mail-state" role={state.saveError && !state.final ? "alert" : "status"} title={state.saveError || undefined}>{state.final ? "Not saved" : state.saveError || (state.saving ? "Saving" : state.dirty ? "Unsaved changes" : "Saved to Drafts")}</span>, "Reply actions", [
        ...(assist ? [{ key: "improve", rank: 3, node: <Button variant="quiet" disabled={!state.selection} title={state.selection ? undefined : "Available once the draft is saved"} onClick={() => assist("Improve the wording of this draft.")}><Sparkle size={14} aria-hidden="true" />Improve with Jarvis</Button>,
          menu: { label: "Improve with Jarvis", icon: <Sparkle size={14} />, disabled: !state.selection, onSelect: () => assist("Improve the wording of this draft.") } }] : []),
        state.rewritable
          ? { key: "rewrite", rank: 2, node: <Button variant="quiet" onClick={() => { touch(); composer.undoRewrite(); }}>Undo rewrite</Button>, menu: { label: "Undo rewrite", onSelect: () => { touch(); composer.undoRewrite(); } } }
          : { key: "rewrite", rank: 2, node: <Button variant="quiet" onClick={() => { touch(); composer.shorten(); }}>Shorten</Button>, menu: { label: "Shorten", onSelect: () => { touch(); composer.shorten(); } } },
        { key: "close", rank: 1, node: <Button onClick={close} aria-label="Close and keep the draft">Close</Button>, menu: { label: "Close and keep the draft", onSelect: close } },
        { key: "discard", rank: 4, node: <IconButton label="Discard draft" onClick={() => { void composer.discard().then(ok => { if (ok) close(); }); }}><Trash size={15} /></IconButton>,
          menu: { label: "Discard draft", icon: <Trash size={14} />, onSelect: () => { void composer.discard().then(ok => { if (ok) close(); }); } } },
        { key: "send", rank: 0, node: <Button variant="primary" onClick={askSend} disabled={state.sending || !!state.uploading.length || state.final}>{page ? "Send" : "Review and send"}</Button> },
      ])}
    </div>
  </div>;
}
