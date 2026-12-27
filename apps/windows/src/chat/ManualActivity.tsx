import { useEffect, useState } from "react";
import { CaretRight, Check, WarningCircle } from "@phosphor-icons/react";
import { failedCount, unsettledReceipt, type InsightEntry } from "./chat-insights";
import { BeatIcon, statusMeta } from "./InsightsTimeline";

/**
 * Manual mode's compact Activity summary: count, Live state and the latest real progress line, expandable to every
 * update of the turn. It reads the same per-turn updates as Interactive Insights, so nothing is simulated.
 */
export function ManualActivity({ items, active }: { items: InsightEntry[]; active: boolean }) {
  const [open, setOpen] = useState(false);
  const failed = failedCount(items);
  const unsettled = unsettledReceipt(items);
  const uncertain = items.some(item => item.status === "unverified");
  const latest = items.at(-1);
  const running = active ? [...items].reverse().find(item => item.status === "running") : undefined;
  const headline = running ?? (active ? latest : undefined);
  useEffect(() => { if (active) setOpen(false); }, [active]);
  if (!items.length) return null;
  return <section className={"jv-activity" + (open ? " is-open" : "") + (active ? " is-live" : "")} aria-label="Activity" data-activity-live={active}>
    <button type="button" className="jv-activity__toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <CaretRight className="jv-activity__caret" size={13} aria-hidden="true"/>
      <span className="jv-activity__title">Activity</span>
      <span className="jv-activity__count">{items.length === 1 ? "1 update" : items.length + " updates"}</span>
      {active && <span className="jv-activity__live" role="status"><i className="jv-ic-beacon" aria-hidden="true"/>Live</span>}
      {failed > 0 && <span className="jv-activity__warn"><WarningCircle size={13} aria-hidden="true"/>{failed} failed</span>}
      {unsettled && <span className="jv-activity__unsure">{statusMeta(unsettled)?.label}</span>}
      {!failed && !unsettled && uncertain && <span className="jv-activity__unsure">Opened · unverified</span>}
    </button>
    {!open && headline && <p className="jv-activity__latest" aria-live="polite">{headline.text}</p>}
    {open && <ol className="jv-activity__list">{items.map(item => {
      const meta = statusMeta(item);
      return <li key={item.id} data-insight-status={item.status} className={item.status === "error" || item.status === "refused" ? "is-error" : item.status === "running" ? "is-running" : undefined}>
        <span className="jv-activity__icon"><BeatIcon icon={item.icon}/></span>
        <span className="jv-activity__text">{item.text}</span>
        {meta && <span className={"jv-activity__meta is-" + meta.kind}>{meta.kind === "ok" && <Check size={11} weight="bold" aria-hidden="true"/>}{meta.label}</span>}
      </li>;
    })}</ol>}
  </section>;
}
