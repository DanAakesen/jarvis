import { useCallback, useId, useState } from "react";
import { ArrowSquareOut, CaretDown, CaretRight, Kanban } from "@phosphor-icons/react";
import { FactoryState, useFactoryRefresh, useLastAvailable } from "../chat/FactoryReadStatus";
import { refreshDim, refreshLine } from "../design/Loading";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import {
  areaSourceNames, checkNames, clockTime, decisionCount, decisionWords, doneWindow, evidenceAge, facts, freshLabel, freshness, look, needsTone, nowLine, priorityNames, progress, rolloutNames,
  sampleOverview, stepName, stepStateName, testCount, testWords, toneCounts, toneLabel, toneNames, validOverview, type Overview, type OverviewItem, type OverviewTone,
} from "./overview";

type OverviewRead = ReturnType<typeof useFactoryOverview>;

/** The delivery overview of one project. GitHub is the source: it refreshes when the board changes and at least every 30 seconds while the window is visible. */
export function useFactoryOverview(account: string | null, project: string, enabled = true) {
  const valid = useCallback((value: Overview) => validOverview(value, project), [project]);
  const read = useLastAvailable(useWorkspaceRead<Overview>(account, "factoryOverview", { project }, sampleOverview, valid, enabled));
  useFactoryRefresh(read.refresh);
  return read;
}

const dot = (tone: OverviewTone | "test") => <i className={"jv-dlv__dot is-" + tone} aria-hidden="true" />;
const statusClass = { needs_dan: "critical", test: "info", working: "caution", queued: "idle", done: "positive" } as const;
const Tone = ({ item }: { item: OverviewItem }) => <span className={"jv-status jv-status--" + statusClass[look(item)]}>{dot(look(item))}{toneLabel(item)}</span>;

/** The seven steps as one small track. Done is green, the step in progress takes the colour of the item, a step that needs Dan is red with a diamond. */
function Track({ item }: { item: OverviewItem }) {
  if (!item.steps.length) return <span className="jv-dlv__track is-none" aria-hidden="true" />;
  return <span className={"jv-dlv__track is-" + look(item)} role="img" aria-label={progress(item) ?? toneLabel(item)}>
    {item.steps.map(step => <i key={step.id} className={"is-" + step.state} title={stepName(step) + ": " + stepStateName(step, item.tone) + (step.detail ? ". " + step.detail : "")} />)}
  </span>;
}

function Facts({ item }: { item: OverviewItem }) {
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

function Detail({ item, id, onOpen, link }: { item: OverviewItem; id: string; onOpen: (taskId: string) => void; link: (url: string) => void }) {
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

function Row({ item, open, toggle, onOpen, link }: { item: OverviewItem; open: boolean; toggle: () => void; onOpen: (taskId: string) => void; link: (url: string) => void }) {
  const detail = useId(), about = facts(item);
  return <div className={"jv-dlv__item is-" + look(item) + (open ? " is-open" : "")}>
    <button type="button" className="jv-dlv__row" aria-expanded={open} aria-controls={detail}
      aria-label={"#" + item.issue.number + " " + item.issue.title + ", " + toneLabel(item) + ", " + item.headline + (item.action ? ", " + item.action : "")} onClick={toggle}>
      <span className="jv-dlv__t"><b><em>#{item.issue.number}</em> {item.issue.title}</b><small title={about.join(" · ")}>{about.length ? about.join(" · ") : "No priority or area yet"}</small></span>
      <Track item={item} />
      <span className="jv-dlv__s"><span className="jv-dlv__tone"><Tone item={item} />{item.stale && <span className="jv-fac-tag" title="GitHub could not be read again for this item">Stale</span>}</span>
        <b title={item.headline}>{item.headline}</b><small title={nowLine(item)}>{nowLine(item)}</small></span>
      <span className="jv-dlv__caret" aria-hidden="true">{open ? <CaretDown /> : <CaretRight />}</span>
    </button>
    {open && <Detail item={item} id={detail} onOpen={onOpen} link={link} />}
  </div>;
}

/** The delivery overview as a Floor panel: counts that filter, one row per issue with its steps and what it needs, the details one click down. */
export function DeliveryPanel({ read, onOpen }: { read: OverviewRead; onOpen: (taskId: string) => void }) {
  const [filter, setFilter] = useState<OverviewTone | null>(null), [opened, setOpened] = useState<number | null>(null), [linkError, setLinkError] = useState("");
  const overview = read.data, sample = !window.jarvisWindow;
  const link = (url: string) => { setLinkError(""); void window.jarvisWindow?.openWebLink(url).catch(() => setLinkError("Could not open GitHub.")); };
  const shown = overview ? overview.items.filter(item => !filter || item.tone === filter) : [];
  const tests = overview ? testCount(overview) : 0, decisions = overview ? decisionCount(overview) : 0;
  const chipDot = (tone: OverviewTone) => dot(tone === "needs_dan" && overview && needsTone(overview) === "info" ? "test" : tone);
  return <section className="jv-panel jv-dlvpanel" aria-label="Delivery">
    <header className={"jv-panel__head" + (read.loading && overview ? refreshLine : "")}><h3>Delivery</h3>
      {overview && <span className="jv-sub">{overview.counts.total} issues · finished work stays for {doneWindow(overview.doneWindowHours)}</span>}<span className="jv-grow" />
      {overview && <span className={"jv-fresh" + (freshness(overview, !!read.error) ? " is-stale" : "")} title={overview.reconciledAt ? "Checked against GitHub at " + clockTime(overview.reconciledAt) : "Not checked against GitHub yet"}>
        {freshLabel(overview, !!read.error, sample)}</span>}</header>
    {!overview ? <FactoryState read={read} what="the delivery overview" /> : <>
      {read.error && <FactoryState read={read} what="the delivery overview" />}
      <div className="jv-dlv__counts" role="group" aria-label="Show">
        {toneCounts(overview).map(({ tone, name, count }) => <button type="button" key={tone} className="jv-chip" aria-pressed={filter === tone} onClick={() => setFilter(filter === tone ? null : tone)}>{chipDot(tone)}{name}<b>{count}</b></button>)}
        {tests > 0 && <span className="jv-dlv__split"><span className="jv-status jv-status--info">{dot("test")}{testWords(tests)}</span>
          {decisions > 0 && <span className="jv-status jv-status--critical">{dot("needs_dan")}{decisionWords(decisions)}</span>}</span>}
      </div>
      <div className={"jv-dlv__rows jv-scroll" + (read.loading ? refreshDim : "")}>
        {shown.map(item => <Row key={item.issue.number} item={item} open={opened === item.issue.number} toggle={() => setOpened(opened === item.issue.number ? null : item.issue.number)} onOpen={onOpen} link={link} />)}
        {!shown.length && <div className="jv-empty"><Kanban aria-hidden="true" /><strong>{filter ? "Nothing is " + toneNames[filter].toLowerCase() : "Nothing open"}</strong>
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
