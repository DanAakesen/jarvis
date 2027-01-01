import { useCallback, useId, useMemo, useState } from "react";
import { ArrowSquareOut, CaretDown, CaretRight, Kanban } from "@phosphor-icons/react";
import { FactoryState, useFactoryRefresh, useLastAvailable } from "../chat/FactoryReadStatus";
import { refreshDim, refreshLine } from "../design/Loading";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { useFactoryBoard } from "./FactoryIssues";
import {
  areaSourceNames, checkNames, classifyOverview, clockTime, doneWindow, evidenceAge, facts, forDan, freshLabel, freshness, nowLine, priorityNames, progress, rolloutNames, sampleOverview, stepName, stepStateName,
  toneCounts, testsSorted, toneNames, validOverview, type Overview, type ShownItem, type ShownTone,
} from "./overview";

type OverviewRead = ReturnType<typeof useFactoryOverview>;
const labelsLost = "Could not read the issue labels, so tests and decisions are not told apart.";

/** The delivery overview of one project, with tests told apart from decisions by the issue labels of the board. GitHub is the source:
 *  it refreshes when the board changes and at least every 30 seconds while the window is visible. */
export function useFactoryOverview(account: string | null, project: string, enabled = true) {
  const valid = useCallback((value: Overview) => validOverview(value, project), [project]);
  const report = useLastAvailable(useWorkspaceRead<Overview>(account, "factoryOverview", { project }, sampleOverview, valid, enabled));
  const board = useLastAvailable(useFactoryBoard(account, project, 0, enabled));
  useFactoryRefresh(report.refresh);
  // Nothing is drawn until the labels are read or have failed, so a test is never shown red first.
  const data = useMemo(() => {
    if (!report.data || !(board.data || board.error)) return undefined;
    const shown = classifyOverview(report.data, board.data);
    return board.data && board.error ? { ...shown, stale: true } : shown;
  }, [report.data, board.data, board.error]);
  const labels = useMemo(() => new Map(board.data?.columns.flatMap(column => column.cards.map(({ issue }) => [issue.number, issue.labels] as const))), [board.data]);
  return {
    key: report.key, data, labels, board, error: report.error, loading: report.loading || board.loading,
    revalidating: (report.loading || board.loading) && (!report.loading || report.revalidating) && (!board.loading || board.revalidating),
    // A report that has sorted its tests is complete without the labels, so their loss leaves nothing unsorted.
    labelsError: !board.data && board.error && !(report.data && testsSorted(report.data)) ? labelsLost : undefined,
    refresh: () => { report.refresh(); board.refresh(); },
  };
}

const dot = (tone: ShownTone, none?: boolean) => <i className={"jv-dlv__dot is-" + tone + (none ? " is-none" : "")} aria-hidden="true" />;
const statusClass = { needs_dan: "decision", test: "test", needs_you: "idle", working: "working", queued: "queued", done: "done" } as const;
const Tone = ({ tone }: { tone: ShownTone }) => <span className={"jv-status jv-status--" + statusClass[tone]}>{dot(tone)}{toneNames[tone]}</span>;

/** The seven steps as one small track. Done and the step in progress take their Factory colours (hollow for a test),
 *  a step that needs a decision is a diamond. */
function Track({ item }: { item: ShownItem }) {
  if (!item.steps.length) return <span className="jv-dlv__track is-none" aria-hidden="true" />;
  return <span className={"jv-dlv__track is-" + item.tone} role="img" aria-label={progress(item) ?? toneNames[item.tone]}>
    {item.steps.map(step => <i key={step.id} className={"is-" + step.state} title={stepName(step) + ": " + stepStateName(step, item.tone) + (step.detail ? ". " + step.detail : "")} />)}
  </span>;
}

function Facts({ item }: { item: ShownItem }) {
  const { pr, rollout } = item;
  return <div className="jv-dlv__facts">
    <span>Priority</span><b>{item.priority ? priorityNames[item.priority] : "Not set"}</b>
    <span>Area</span><b>{item.area ? item.area.name : "Not set"}</b>{item.area && <small>Read {areaSourceNames[item.area.source]}.</small>}
    {item.milestone && <><span>Milestone</span><b title={item.milestone}>{item.milestone}</b></>}
    <span>Worker</span><b>{item.worker ?? "None assigned"}</b>
    <span>Pull request</span><b>{pr ? "#" + pr.number + (pr.draft ? " · draft" : "") + " · " + checkNames[pr.checks].toLowerCase() : "None yet"}</b>
    <span>Release</span><b>{rollout ? rolloutNames[rollout.status] + (rollout.sha ? " · " + rollout.sha.slice(0, 7) : "") : "Not reached"}</b>
    {rollout && <small>{rollout.detail}</small>}
    <span>Evidence</span><b>{evidenceAge(item)}</b>
    {item.stale && <small>GitHub could not be read again for this item, so this is the last evidence available.</small>}
  </div>;
}

function Detail({ item, id, onOpen, link }: { item: ShownItem; id: string; onOpen: (taskId: string) => void; link: (url: string) => void }) {
  const canLink = !!window.jarvisWindow;
  return <div className="jv-dlv__detail" id={id} role="region" aria-label={"Details of issue " + item.issue.number}>
    {item.steps.length > 0 && <ol className="jv-dlv__steps">{item.steps.map(step => <li key={step.id} className={"is-" + step.state}>
      <i className={"is-" + step.state} aria-hidden="true" /><b>{stepName(step)}</b><span>{stepStateName(step, item.tone)}</span>{step.detail && <small>{step.detail}</small>}</li>)}</ol>}
    <Facts item={item} />
    <div className="jv-dlv__acts">
      {item.taskId && <button type="button" className="jv-btn jv-btn--sm" onClick={() => onOpen(item.taskId!)}>Open task</button>}
      <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" disabled={!canLink} title={canLink ? undefined : "Opens in the desktop app"} onClick={() => link(item.issue.url)}>Issue on GitHub<ArrowSquareOut aria-hidden="true" /></button>
      {item.pr && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" disabled={!canLink} title={canLink ? undefined : "Opens in the desktop app"} onClick={() => link(item.pr!.url)}>Pull request on GitHub<ArrowSquareOut aria-hidden="true" /></button>}
    </div>
  </div>;
}

function Row({ item, open, toggle, onOpen, link }: { item: ShownItem; open: boolean; toggle: () => void; onOpen: (taskId: string) => void; link: (url: string) => void }) {
  const detail = useId(), about = facts(item);
  return <div className={"jv-dlv__item is-" + item.tone + (open ? " is-open" : "")}>
    <button type="button" className="jv-dlv__row" aria-expanded={open} aria-controls={detail}
      aria-label={"#" + item.issue.number + " " + item.issue.title + ", " + toneNames[item.tone] + ", " + item.headline + (item.action ? ", " + item.action : "")} onClick={toggle}>
      <span className="jv-dlv__t"><b><em>#{item.issue.number}</em> {item.issue.title}</b><small title={about.join(" · ")}>{about.length ? about.join(" · ") : "No priority or area yet"}</small></span>
      <Track item={item} />
      <span className="jv-dlv__s"><span className="jv-dlv__tone"><Tone tone={item.tone} />{item.stale && <span className="jv-fac-tag" title="GitHub could not be read again for this item">Stale</span>}</span>
        <b title={item.headline}>{item.headline}</b><small title={nowLine(item)}>{nowLine(item)}</small></span>
      <span className="jv-dlv__caret" aria-hidden="true">{open ? <CaretDown /> : <CaretRight />}</span>
    </button>
    {open && <Detail item={item} id={detail} onOpen={onOpen} link={link} />}
  </div>;
}

/** The delivery overview as a Floor panel: counts that filter, one row per issue with its steps and what it needs, the details one click down. */
export function DeliveryPanel({ read, onOpen }: { read: OverviewRead; onOpen: (taskId: string) => void }) {
  const [chosen, setFilter] = useState<ShownTone | null>(null), [opened, setOpened] = useState<number | null>(null), [linkError, setLinkError] = useState("");
  const overview = read.data, sample = !window.jarvisWindow;
  const link = (url: string) => { setLinkError(""); void window.jarvisWindow?.openWebLink(url).catch(() => setLinkError("Could not open GitHub.")); };
  const counts = overview ? toneCounts(overview) : [];
  // The unread-labels count goes once they are read, and its filter with it.
  const filter = counts.some(count => count.tone === chosen) ? chosen : null;
  const shown = overview ? overview.items.filter(item => !filter || item.tone === filter) : [];
  const problem = read.error ?? read.labelsError;
  return <section className="jv-panel jv-dlvpanel" aria-label="Delivery">
    <header className={"jv-panel__head" + (read.loading && overview ? refreshLine : "")}><h3>Delivery</h3>
      {overview && <span className="jv-sub">{overview.counts.total} issues · finished work stays for {doneWindow(overview.doneWindowHours)}</span>}<span className="jv-grow" />
      {overview && <span className={"jv-fresh" + (freshness(overview, !!read.error) ? " is-stale" : "")} title={overview.reconciledAt ? "Checked against GitHub at " + clockTime(overview.reconciledAt) : "Not checked against GitHub yet"}>
        {freshLabel(overview, !!read.error, sample)}</span>}</header>
    {!overview ? <FactoryState read={read} what="the delivery overview" /> : <>
      {problem && <FactoryState read={{ ...read, error: problem }} what="the delivery overview" />}
      <div className="jv-dlv__counts" role="group" aria-label="Show">
        {counts.map(({ tone, name, count }) => <button type="button" key={tone} className="jv-chip" aria-pressed={filter === tone} onClick={() => setFilter(filter === tone ? null : tone)}>{dot(tone, tone === "needs_dan" && !count)}{name}<b>{count}</b></button>)}
      </div>
      <div className={"jv-dlv__rows jv-scroll" + (read.loading && !read.revalidating ? refreshDim : "")}>
        {shown.map(item => <Row key={item.issue.number} item={item} open={opened === item.issue.number} toggle={() => setOpened(opened === item.issue.number ? null : item.issue.number)} onOpen={onOpen} link={link} />)}
        {!shown.length && <div className="jv-empty"><Kanban aria-hidden="true" /><strong>{!filter ? "Nothing open" : (forDan(filter) ? "Nothing " : "Nothing is ") + toneNames[filter].toLowerCase()}</strong>
          <span>{filter ? "Choose the count again to show everything." : "No issue is open and nothing finished in the last " + doneWindow(overview.doneWindowHours) + "."}</span></div>}
      </div>
      {(overview.truncated || overview.drift.length > 0 || linkError) && <footer className="jv-dlv__foot">
        {linkError && <span className="is-bad" role="alert">{linkError}</span>}
        {overview.truncated && <span>Showing the first {overview.items.length} of {overview.counts.total} issues.</span>}
        {overview.drift.length > 0 && <details><summary>{overview.drift.length} {overview.drift.length === 1 ? "record differs" : "records differ"} from GitHub</summary>
          <ul>{overview.drift.map((entry, index) => <li key={index}>{entry.detail}</li>)}</ul><p>This view follows GitHub.</p></details>}
      </footer>}
    </>}
  </section>;
}
