import { useEffect, useId, useRef } from "react";
import { notify, withdraw } from "../design/Feedback";
import { Fresh, clock } from "../design/Widget";
import { dayLabel, type Bill } from "./azure-bill";
import { announce, chipText, failureMessage, postingFlags, postingNote, staleLine, type Stale, type StalePart } from "./azure-status";

const tag = "azure-stale";
/** What the person has already been told, per account, so a failure that lasts is told once even when the page is left and opened again. */
const told = new Map<string, readonly StalePart[]>();

/** One nonblocking notice for every part that could not refresh, with Refresh on it. Polling and redraws never repeat it, and it goes away when the failure does. */
export function useStaleNotice(account: string | null, parts: readonly Stale[], loading: boolean, refresh: () => void) {
  const latest = useRef(refresh);
  latest.current = refresh;
  const names = parts.map(p => p.part).join();
  useEffect(() => {
    // A read in flight clears the page's own error for a moment. That is no recovery, so nothing is decided until it ends.
    if (loading || !account) return;
    const verdict = announce(told, account, parts);
    if (verdict === "notify") notify(failureMessage(parts), { error: true, tag, action: { label: "Refresh", run: () => latest.current() } });
    else if (verdict === "clear") withdraw(tag);
  }, [account, loading, names]);
  // The Refresh on the notice belongs to this page.
  useEffect(() => () => withdraw(tag), []);
}

/** The status in the page header: the read time and billed-through day, plus stale, partial or delayed first. Stale or partial opens the details, which float and take no room. */
export function StatusChip({ bill, parts, loading, refresh }: { bill: Bill | undefined; parts: readonly Stale[]; loading: boolean; refresh: () => void }) {
  const id = useId(), pop = useRef<HTMLDivElement>(null);
  const flags = bill ? postingFlags(bill) : [];
  if (!bill && !parts.length) return null;
  const text = chipText(bill, parts.length > 0, clock, dayLabel), state = parts.length ? "stale" : flags.length ? "partial" : undefined;
  if (!state) return <Fresh>{text}</Fresh>;
  return <>
    <button type="button" className={"jv-fresh is-" + state} popoverTarget={id} title="Details of this read">{text}</button>
    <div id={id} ref={pop} popover="auto" className="jv-float jv-datepop jv-statuspop" role="dialog" aria-label="Azure read status">
      {parts.map(item => <p key={item.part}>{staleLine(item, clock)}</p>)}
      {flags.map(flag => <p key={flag}>{postingNote[flag]}</p>)}
      {parts.length > 0 && <footer><button type="button" className="jv-btn jv-btn--sm" disabled={loading} onClick={() => { pop.current?.hidePopover(); refresh(); }}>Refresh</button></footer>}
    </div>
  </>;
}
