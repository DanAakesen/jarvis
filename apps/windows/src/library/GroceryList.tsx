import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowClockwise, Check, CheckCircle, Clock, Plus, ShoppingCart, WarningCircle } from "@phosphor-icons/react";
import { Loading } from "../design/Loading";
import { tick } from "../design/motion";
import { Pane, Row, Section } from "../settings/parts";
import { useOnline } from "../ui/connectivity";
import { editOutdated, groceryView } from "./grocery-store.mjs";
import type { GroceryEntry, GroceryKind, GrocerySnapshot } from "./grocery-types";
import { doneShown } from "./task-list.mjs";
import type { Groceries } from "./useGroceries";
import "../design/groceries.css";

const chooseOnIphone = "On your iPhone, open Settings > Apple Reminders > Grocery list.";
// Apple keeps blank reminders; only the screen names them.
const named = (title: string) => title.trim() ? title : "Untitled";
const phaseText: Record<GroceryEntry["phase"] | "pending", string> = {
  pending: "Waiting for iPhone", waiting: "Not sent yet", sending: "Sending…", unconfirmed: "Not confirmed, retrying", refused: "Not saved",
};
const kindText = (kind: GroceryKind, title: string) => ({ add: "Add", rename: "Rename to", complete: "Check off", reopen: "Uncheck" })[kind] + " “" + title + "”";
function at(value: string | number) {
  const date = new Date(value), time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === new Date().toDateString() ? time : date.toLocaleDateString(undefined, { day: "numeric", month: "short" }) + " " + time;
}

function useGrocerySnapshot(groceries: Groceries): GrocerySnapshot {
  const state = useSyncExternalStore(groceries.subscribe, groceries.snapshot);
  useEffect(() => groceries.watch(), [groceries]);
  return state;
}

function Freshness({ state }: { state: GrocerySnapshot }) {
  const link = state.data?.link;
  if (!link) return null;
  if (state.saved) return <span className="jv-fresh is-stale">As of {at(state.readAt)}</span>;
  if (state.error) return <span className="jv-fresh is-failed">Not updated</span>;
  if (link.status !== "linked") return <span className="jv-fresh is-failed">{link.status === "needsAccess" ? "Needs access" : "List not found"}</span>;
  return link.syncedAt ? <span className="jv-fresh">Synced {at(link.syncedAt)}</span> : <span className="jv-fresh is-stale">Not synced yet</span>;
}

/** The linked Apple Reminders list. `compact` is the widget's Tasks page. */
export function GroceryList({ groceries, compact = false }: { groceries: Groceries; compact?: boolean }) {
  const state = useGrocerySnapshot(groceries);
  const online = useOnline();
  const [allDone, setAllDone] = useState(false);
  const root = useRef<HTMLElement>(null);
  const { data, edit } = state;
  const link = data?.link ?? null;
  const view = groceryView(state);
  const editable = state.loaded && link?.status === "linked" && !state.unsupported;
  const outdated = editOutdated(state);
  const orphan = edit && data && ![...view.open, ...view.done].some(row => row.id === edit.itemId) ? edit : null;
  // The iPhone sends no rows for a list it cannot read, so waiting changes are counted instead.
  const unreadable = !!link && link.status !== "linked";
  const stillWaiting = view.waiting ? " " + view.waiting + (view.waiting === 1 ? " change is" : " changes are") + " still waiting." : "";
  const blocked = state.outbox.find(entry => entry.phase === "waiting" && entry.reason)?.reason;

  // Saving or cancelling a rename returns the keyboard to its row.
  const edited = useRef(edit?.itemId);
  useLayoutEffect(() => {
    const before = edited.current;
    edited.current = edit?.itemId;
    if (before && !edit && document.activeElement === document.body) root.current?.querySelector<HTMLElement>(`[data-grocery="${CSS.escape(before)}"]`)?.focus({ preventScroll: true });
  }, [edit]);

  function row(item: (typeof view.open)[number]) {
    const change = item.change, label = named(item.shownTitle), meta = "grocery-" + item.id;
    const editing = edit?.itemId === item.id ? edit : null;
    return <div className={"jv-task" + (item.checking ? " is-pending" : "")} key={item.id} data-done={item.shownDone}>
      <button type="button" className="jv-check" role="checkbox" aria-checked={item.shownDone} disabled={!editable} aria-describedby={change ? meta : undefined}
        aria-label={(item.shownDone ? "Uncheck " : "Check off ") + label} onClick={event => tick(event.currentTarget, !item.shownDone, () => { groceries.toggle(item.id); })}>
        <Check weight="bold" aria-hidden="true" /></button>
      {editing ? <form className="jv-grocery__edit" onSubmit={event => { event.preventDefault(); groceries.saveEdit(outdated); }}
        onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); groceries.cancelEdit(); } }}>
        <label className="jv-field jv-grow"><textarea autoFocus rows={1} aria-label={"New name for " + label} value={editing.text} onChange={event => groceries.setEditText(event.target.value)}
          onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} /></label>
        {outdated && <span className="jv-grocery__why" role="status">{item.shownTitle !== editing.title ? "Now “" + named(item.shownTitle) + "”." : "Changed meanwhile."}</span>}
        <button type="submit" className="jv-btn jv-btn--sm jv-btn--primary" disabled={!editable || !editing.text.trim()}>{outdated ? "Replace" : "Save"}</button>
        <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => groceries.cancelEdit()}>Cancel</button>
      </form> : <button type="button" className="jv-task__open" data-grocery={item.id} disabled={!editable} aria-label={"Rename " + label} title="Rename" onClick={() => groceries.startEdit(item.id)}>
        <span className="jv-task__title">{label}</span>
        {item.shownTitle !== item.title && <span className="jv-grocery__why">Apple has “{named(item.title)}”</span>}
      </button>}
      {change && !editing && <span className="jv-task__meta" id={meta}><Clock aria-hidden="true" />{phaseText[change.phase as keyof typeof phaseText]}</span>}
    </div>;
  }

  const refresh = <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Refresh grocery list" title="Refresh from the iPhone"
    disabled={!state.available || state.refreshing} onClick={() => void groceries.refresh()}><ArrowClockwise size={14} aria-hidden="true" /></button>;
  const title = link?.name ?? "Groceries";
  const list = <>
    {!state.available && <p className="jv-grocery__banner">Sign in from the Windows app to see your grocery list.</p>}
    {state.unsupported && <p className="jv-grocery__banner" role="status">This Jarvis server does not offer Apple Reminders yet.</p>}
    {link?.status === "needsAccess" && <p className="jv-grocery__banner" role="status"><WarningCircle aria-hidden="true" /><span>The iPhone cannot read Reminders. {chooseOnIphone} Editing is off until then.{stillWaiting}</span></p>}
    {link?.status === "missing" && <p className="jv-grocery__banner" role="status"><WarningCircle aria-hidden="true" /><span>“{link.name}” is no longer in Apple Reminders. {chooseOnIphone} Editing is off until then.{stillWaiting}</span></p>}
    {blocked && <p className="jv-grocery__banner" role="status"><Clock aria-hidden="true" /><span>{blocked}</span></p>}
    {state.error ? <div className="jv-grocery__banner" role="alert"><WarningCircle aria-hidden="true" /><span>{state.error}{state.saved ? " Showing the list as of " + at(state.readAt) + "." : ""}</span>
      <button type="button" className="jv-btn jv-btn--sm" disabled={state.reading} onClick={() => void groceries.read()}>Retry</button></div>
      : !online && state.available && <p className="jv-grocery__banner" role="status">Offline. Changes stay on this PC and are sent when you reconnect.</p>}
    {state.unkept && !!groceries.unsent() && <p className="jv-grocery__banner" role="alert">Changes could not be saved on this PC. Keep Jarvis open until they are sent.</p>}
    {orphan && <div className="jv-grocery__banner" role="status"><span>{orphan.linkId !== link?.id ? "The linked list changed, so “" + named(orphan.title) + "” was not renamed." : unreadable ? "“" + named(orphan.title) + "” cannot be renamed until the list can be read." : "“" + named(orphan.title) + "” is no longer on the list."} You typed “{orphan.text}”.</span>
      {orphan.linkId === link?.id && !unreadable && <button type="button" className="jv-btn jv-btn--sm" disabled={!editable} onClick={() => groceries.addEdit()}>Add as new item</button>}
      <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => groceries.cancelEdit()}>Cancel</button></div>}
    {!!view.problems.length && <div role="group" aria-label="Not saved"><div className="jv-ghead"><span>Not saved</span><span className="jv-count">{view.problems.length}</span></div>
      {view.problems.map(problem => <div className="jv-task jv-grocery__problem" key={problem.requestId}>
        <WarningCircle aria-hidden="true" />
        <span className="jv-grocery__text"><span className="jv-task__title">{kindText(problem.kind, named(problem.title))}</span>
          <span className="jv-grocery__why">{problem.message}{"list" in problem && problem.list ? " It was for “" + problem.list + "”." : ""}</span></span>
        {problem.retry && <button type="button" className="jv-btn jv-btn--sm" onClick={() => groceries.retry(problem.requestId)}>{problem.kind === "add" ? "Add again" : "Apply again"}</button>}
        <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => groceries.dismiss(problem.requestId)}>Dismiss</button>
      </div>)}</div>}
    {view.adds.map(change => <div className="jv-task is-pending" key={change.requestId}>
      <span className="jv-grocery__slot" aria-hidden="true"><Plus size={12} /></span>
      <span className="jv-task__open"><span className="jv-task__title">{named(change.title ?? "")}</span></span>
      <span className="jv-task__meta"><Clock aria-hidden="true" />{phaseText[change.phase as keyof typeof phaseText]}</span>
    </div>)}
    {view.open.map(row)}
    {!!view.done.length && <div role="group" aria-label="Checked"><div className="jv-ghead"><span>Checked</span><span className="jv-count">{view.done.length}</span><span className="jv-grow" />
      {view.done.length > doneShown && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" aria-expanded={allDone} onClick={() => setAllDone(!allDone)}>{allDone ? "Show fewer" : "Show all " + view.done.length}</button>}</div>
      {(allDone ? view.done : view.done.slice(0, doneShown)).map(row)}</div>}
    {!state.loaded || !data && state.reading ? <Loading rows={4} />
      : data && !link ? <div className="jv-empty"><ShoppingCart aria-hidden="true" /><strong>No grocery list linked</strong><span>{chooseOnIphone}</span></div>
      : link?.status === "linked" && !view.open.length && !view.done.length && !view.adds.length && <div className="jv-empty"><CheckCircle aria-hidden="true" /><strong>Nothing on the list</strong></div>}
  </>;
  const moved = !!state.addText && !!link && state.addLinkId !== link.id;
  const canAdd = editable && !!state.addText.trim();
  const input = <input placeholder={link ? "Add to " + link.name : "Add an item"} aria-label="New grocery item" disabled={!editable}
    value={state.addText} onChange={event => groceries.setAddText(event.target.value)} />;
  const add = link && <>
    {moved && <p className="jv-lib-note" role="status">You typed this while another list was linked. Add puts it on “{link.name}”.</p>}
    <form className={compact ? "jv-wg__quick" : "jv-panel__foot jv-lib-add"} onSubmit={event => { event.preventDefault(); groceries.add(); }}>
      {compact ? <><Plus size={16} aria-hidden="true" />{input}<button type="submit" className="jv-icon-btn" aria-label="Add item" disabled={!canAdd}><Plus size={15} weight="bold" aria-hidden="true" /></button></>
        : <><label className="jv-field jv-grow"><Plus size={14} aria-hidden="true" />{input}</label><button type="submit" className="jv-btn jv-btn--primary" disabled={!canAdd}>Add</button></>}
    </form>
  </>;

  if (compact) return <section ref={root} className="jv-grocery is-compact" aria-label={title}>
    <div className="jv-wg__grp"><strong className="jv-trunc">{title}</strong><Freshness state={state} /><span className="jv-grow" />{refresh}</div>
    <div className="jv-wg__scroll">{list}</div>
    {add}
  </section>;
  return <section ref={root} className="jv-panel jv-grocery" aria-label={title}>
    <header className="jv-panel__head"><h3 className="jv-trunc">{title}</h3><Freshness state={state} /><span className="jv-grow" />{refresh}</header>
    <div className="jv-panel__body jv-panel__body--flush jv-scroll">{list}</div>
    {add}
  </section>;
}

function connection(state: GrocerySnapshot): { text: string; help?: string; ok?: boolean } {
  const link = state.data?.link;
  if (state.unsupported) return { text: "Not offered by this server" };
  if (state.error) return { text: "Cannot reach Jarvis", help: state.error };
  if (!state.data) return { text: state.available ? "Checking…" : "Sign in to check" };
  if (!link) return { text: "Not linked", help: chooseOnIphone };
  if (link.status === "needsAccess") return { text: "Needs Reminders access", help: "Allow access. " + chooseOnIphone };
  if (link.status === "missing") return { text: "List not found", help: "Choose it again. " + chooseOnIphone };
  return { text: "Connected", ok: true };
}

/** Settings: what the iPhone linked, how fresh it is and the way to the list. */
export function GrocerySettings({ groceries, open }: { groceries: Groceries; open?: () => void }) {
  const state = useGrocerySnapshot(groceries);
  const link = state.data?.link ?? null, view = groceryView(state), status = connection(state);
  return <Pane footer={<span className="jv-sub">Nothing to save on this page.</span>}>
    <Section title="Grocery list">
      <Row plain label="Linked list" help="Choose or change it on your iPhone: Settings > Apple Reminders > Grocery list.">{link?.name ?? (state.data ? "None" : "–")}</Row>
      <Row plain label="Connection" help={status.help}>
        <span className={"jv-status " + (status.ok ? "jv-status--positive" : state.data || state.error ? "jv-status--caution" : "jv-status--idle")}>
          {status.ok ? <CheckCircle weight="fill" aria-hidden="true" /> : <WarningCircle aria-hidden="true" />}{status.text}</span></Row>
      <Row plain label="Last synced with Apple">{link?.syncedAt ? at(link.syncedAt) : "–"}</Row>
      {!!view.waiting && <Row plain label="Waiting for iPhone">{view.waiting}</Row>}
      {!!view.problems.length && <Row plain label="Not saved" help="Open Groceries to apply or dismiss them.">{view.problems.length}</Row>}
      <Row plain label="Groceries in Tasks">
        <button type="button" className="jv-btn jv-btn--sm" disabled={!state.available || state.refreshing} onClick={() => void groceries.refresh()}><ArrowClockwise aria-hidden="true" />Refresh</button>
        {open && <button type="button" className="jv-btn jv-btn--sm jv-btn--primary" onClick={open}>Open Groceries</button>}
      </Row>
    </Section>
  </Pane>;
}
