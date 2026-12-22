import { CopyAction } from "../ui/CopyAction";
import { copyOverview, IssueLabels } from "../factory/FactoryIssues";
import { useFactoryOverview } from "../factory/DeliveryOverview";
import { ago, evidenceAge, failedTestNote, forDan, freshLabel, freshness, openItems, openSummary, openTarget, toneCounts, toneNames, waitingCount, type ShownItem, type ShownTone } from "../factory/overview";
import { Columns } from "../design/Columns";
import { Fragment, useContext, useState } from "react";
import { CheckCircle, Circle, CircleHalf, CircleNotch, Clock, Kanban, Question, TestTube, WarningCircle, XCircle } from "@phosphor-icons/react";
import { Empty, Failed, Fresh, Loading, Widget, WidgetContext } from "../design/Widget";
import { sampleProjects, type Project } from "../chat/factory-data";
import type { FactoryLocation } from "../chat/factory-navigation";
import { useHomeRead } from "./useHomeRead";

const validProjects = (value: Project[]) => Array.isArray(value) && value.every(project => typeof project?.id === "string");
const toneColours: Record<ShownTone, string> = { needs_dan: "var(--factory-decision)", test: "var(--factory-test)", needs_you: "var(--ink-muted)", working: "var(--factory-working)", queued: "var(--factory-queued)", done: "var(--factory-done)" };

/** Work only spins while a task is running: a claim on its own is not a running agent. */
function State({ item }: { item: ShownItem }) {
  const { tone } = item;
  const [status, icon] = tone === "needs_dan" ? ["decision", <WarningCircle weight="fill" aria-hidden="true" />]
    : tone === "test" ? ["test", <TestTube weight="fill" aria-hidden="true" />]
    : tone === "needs_you" ? ["idle", <Question aria-hidden="true" />]
    : tone === "working" ? item.running ? ["working jv-status--live", <CircleNotch aria-hidden="true" />] : ["working", <CircleHalf aria-hidden="true" />]
    : tone === "done" ? ["done", <CheckCircle weight="fill" aria-hidden="true" />] : ["queued", <Circle aria-hidden="true" />];
  return <span className={"jv-status jv-status--" + status}>{icon}{toneNames[tone]}</span>;
}
/** Failing checks take the decision colour only when a decision waits on Dan; otherwise the Factory is still on it. */
function Checks({ item }: { item: ShownItem }) {
  const checks = item.pr?.checks;
  if (!checks) return <span className="jv-faint" title="No pull request yet">–</span>;
  const [status, icon, name] = checks === "passing" ? ["positive", <CheckCircle weight="fill" aria-hidden="true" />, "Passing"]
    : checks === "failing" ? [item.tone === "needs_dan" ? "decision" : "idle", <XCircle weight="fill" aria-hidden="true" />, "Failing"]
    : checks === "pending" ? ["idle", <Clock aria-hidden="true" />, "Pending"] : ["idle", <Circle aria-hidden="true" />, "None"];
  return <span className={"jv-status jv-status--" + status}>{icon}{name}</span>;
}

/** The Home entry of the delivery overview: the same GitHub-backed report, order and tones as the Factory page. */
export function FactoryWidget({ account, open }: { account: string | null; open: (location?: FactoryLocation) => void }) {
  const widget = useContext(WidgetContext)!;
  const [chosen, setChosen] = useState("");
  const projects = useHomeRead<Project[]>(account, "factoryProjects", {}, sampleProjects, validProjects);
  const project = projects.data?.find(p => p.id === chosen) ?? projects.data?.[0];
  const read = useFactoryOverview(account, project?.id ?? "0", !!project);
  const overview = project ? read.data : undefined;
  const error = projects.error ?? (project ? read.error : undefined);
  const rows = overview ? openItems(overview) : [];
  const counts = overview ? toneCounts(overview) : [];
  const waiting = overview ? waitingCount(overview.counts) : 0;
  const summary = "Needs you " + waiting + ": " + counts.map(c => c.count + " " + c.name.toLowerCase()).join(", ");
  // Zero is grey, so red and blue only appear when something of that kind waits.
  const legend = (tone: ShownTone, count: number | string, name = toneNames[tone]) => <span><i className="jv-key" style={{ "--c": count ? toneColours[tone] : "var(--ink-faint)" } as React.CSSProperties} />{name} <b>{count}</b></span>;
  const go = (item: ShownItem) => open({ projectId: project!.id, commandId: crypto.randomUUID(), ...openTarget(item) });
  const notes = overview ? [overview.truncated ? "Showing the first " + overview.items.length + " of " + overview.counts.total + " issues." : "", read.labelsError ?? ""].filter(Boolean).join(" ") : "";
  return <Widget flush busy={read.loading && !!overview} sub={overview ? openSummary(overview) + (projects.data && projects.data.length > 1 ? " · " + project!.name : "") : undefined}
    fresh={overview ? <Fresh state={freshness(overview, !!read.error)}>{freshLabel(overview, !!read.error, !window.jarvisWindow)}</Fresh> : undefined}
    footer={notes || undefined}
    controls={<>{projects.data && projects.data.length > 1 ? <select className="jv-select" aria-label="Project" value={project?.id} onChange={e => setChosen(e.target.value)}>{projects.data.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select> : undefined}
      {rows.length > 0 && <CopyAction label="open Factory issues" value={() => copyOverview(rows, number => read.labels.get(number))} />}</>}>
    {error && !overview ? <Failed what="the delivery overview" error={error} retry={() => { projects.refresh(); read.refresh(); }} />
      : projects.data && !project ? <Empty icon={<Kanban size={24} aria-hidden="true" />} title="No Factory project yet" action={<button type="button" className="jv-btn jv-btn--sm" onClick={() => open()}>Open Factory</button>} />
      : !overview ? <Loading rows={4} />
      : !rows.length ? <Empty icon={<Kanban size={24} aria-hidden="true" />} title="Nothing open" action={<button type="button" className="jv-btn jv-btn--sm" onClick={() => open()}>Open Factory</button>}>No issue is waiting, being worked on or needs you.</Empty>
      : <>
        <div className="jv-factory-top">
          {widget.chart === "bars" && <div className="jv-split" role="img" aria-label={"Factory: " + summary}>{counts.filter(c => c.count).map(c => <i key={c.tone} style={{ "--v": c.count, "--c": toneColours[c.tone] } as React.CSSProperties} />)}</div>}
          <div className="jv-legend">
            <span className="jv-needs" role="group" aria-label="Needs you">
              <span>Needs you <b>{waiting}</b></span>
              {legend("needs_dan", read.labelsError ? "–" : overview.counts.needsDan)}
              {legend("test", read.labelsError ? "–" : overview.counts.tests ?? 0)}
              {!!overview.counts.unverified && legend("needs_you", overview.counts.unverified, "Not sorted")}
            </span>
            {counts.filter(c => !forDan(c.tone)).map(c => <Fragment key={c.tone}>{legend(c.tone, c.count)}</Fragment>)}
          </div>
        </div>
        {widget.chart !== "numbers" && <div className="jv-scroll jv-ruled"><Columns id="workwidgets.1"><table className="jv-table"><thead><tr><th>Task</th><th>Labels</th><th>State</th><th>Agent</th><th>Checks</th><th className="is-num">Updated</th></tr></thead><tbody>
          {rows.map(item => {
            // A failed deployment is said even where a test asks for something else.
            const failedTest = item.tone === "test" && item.rollout?.status === "failed";
            const name = "#" + item.issue.number + " " + item.issue.title, note = (item.stale ? "Stale · " : "") + (failedTest ? failedTestNote(item) : item.action ?? item.headline);
            return <tr key={item.issue.number} title={"Evidence " + evidenceAge(item) + (item.rollout ? ". " + item.rollout.detail : "")} onClick={() => go(item)}>
              <td className="is-main"><button type="button" className="jv-link" title={name} onClick={e => { e.stopPropagation(); go(item); }}><span className="is-dim jv-mono">#{item.issue.number}</span> {item.issue.title}</button><small title={note}>{note}</small></td>
              <td><IssueLabels labels={read.labels.get(item.issue.number)} compact /></td><td><State item={item} /></td>
              <td className={item.worker && item.tone !== "test" ? "" : "is-dim"}>{(item.tone !== "test" && item.worker) || "–"}</td><td><Checks item={item} /></td><td className="is-num is-dim">{ago(item.updatedAt)}</td></tr>;
          })}
        </tbody></table></Columns></div>}
      </>}
  </Widget>;
}
