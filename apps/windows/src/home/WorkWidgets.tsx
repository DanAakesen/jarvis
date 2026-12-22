import { CopyAction } from "../ui/CopyAction";
import { copyOverview, IssueLabels } from "../factory/FactoryIssues";
import { useFactoryOverview } from "../factory/DeliveryOverview";
import { ago, evidenceAge, freshLabel, freshness, openItems, openTarget, toneCounts, toneNames, type OverviewItem, type OverviewTone } from "../factory/overview";
import { Columns } from "../design/Columns";
import { useCallback, useContext, useState } from "react";
import { CheckCircle, Circle, CircleNotch, Clock, Kanban, WarningCircle, XCircle } from "@phosphor-icons/react";
import { Empty, Failed, Fresh, Loading, Widget, WidgetContext } from "../design/Widget";
import { sampleBoard, sampleProjects, type Board, type Project } from "../chat/factory-data";
import type { FactoryLocation } from "../chat/factory-navigation";
import { useHomeRead } from "./useHomeRead";

const validProjects = (value: Project[]) => Array.isArray(value) && value.every(project => typeof project?.id === "string");
const toneColours: Record<OverviewTone, string> = { needs_dan: "var(--critical)", working: "var(--caution)", queued: "var(--ink-faint)", done: "var(--positive)" };

function State({ tone }: { tone: OverviewTone }) {
  const [status, icon] = tone === "needs_dan" ? ["critical", <WarningCircle weight="fill" aria-hidden="true" />]
    : tone === "working" ? ["caution jv-status--live", <CircleNotch aria-hidden="true" />]
    : tone === "done" ? ["positive", <CheckCircle weight="fill" aria-hidden="true" />] : ["idle", <Circle aria-hidden="true" />];
  return <span className={"jv-status jv-status--" + status}>{icon}{toneNames[tone]}</span>;
}
/** Failing checks are red only when the backend says the item needs Dan; otherwise the Factory is still on it. */
function Checks({ item }: { item: OverviewItem }) {
  const checks = item.pr?.checks;
  if (!checks) return <span className="jv-faint" title="No pull request yet">–</span>;
  const [status, icon, name] = checks === "passing" ? ["positive", <CheckCircle weight="fill" aria-hidden="true" />, "Passing"]
    : checks === "failing" ? [item.tone === "needs_dan" ? "critical" : "idle", <XCircle weight="fill" aria-hidden="true" />, "Failing"]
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
  // The overview carries no GitHub labels; the board read fills that column and nothing else.
  const valid = useCallback((board: Board) => Array.isArray(board?.columns) && board.columns.every(c => Array.isArray(c.cards) && c.cards.every(card => !!card.issue?.title)), []);
  const board = useHomeRead<Board>(project ? account : null, "factoryBoard", { project: project?.id ?? "0" }, sampleBoard, valid);
  const labels = new Map(project ? board.data?.columns.flatMap(c => c.cards.map(card => [card.issue.number, card.issue.labels] as const)) : []);
  const error = projects.error ?? (project ? read.error : undefined);
  const rows = overview ? openItems(overview) : [];
  const counts = overview ? toneCounts(overview) : [];
  const summary = counts.map(c => c.count + " " + c.name.toLowerCase()).join(", ");
  const go = (item: OverviewItem) => open({ projectId: project!.id, commandId: crypto.randomUUID(), ...openTarget(item) });
  return <Widget flush busy={read.loading && !!overview} sub={overview ? overview.counts.total - overview.counts.done + " open" + (projects.data && projects.data.length > 1 ? " · " + project!.name : "") : undefined}
    fresh={overview ? <Fresh state={freshness(overview, !!read.error)}>{freshLabel(overview, !!read.error, !window.jarvisWindow)}</Fresh> : undefined}
    footer={overview?.truncated ? "Showing the first " + overview.items.length + " of " + overview.counts.total + " issues." : undefined}
    controls={<>{projects.data && projects.data.length > 1 ? <select className="jv-select" aria-label="Project" value={project?.id} onChange={e => setChosen(e.target.value)}>{projects.data.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select> : undefined}
      {rows.length > 0 && <CopyAction label="open Factory issues" value={() => copyOverview(rows, number => labels.get(number))} />}</>}>
    {error && !overview ? <Failed what="the delivery overview" error={error} retry={() => { projects.refresh(); read.refresh(); board.refresh(); }} />
      : projects.data && !project ? <Empty icon={<Kanban size={24} aria-hidden="true" />} title="No Factory project yet" action={<button type="button" className="jv-btn jv-btn--sm" onClick={() => open()}>Open Factory</button>} />
      : !overview ? <Loading rows={4} />
      : !rows.length ? <Empty icon={<Kanban size={24} aria-hidden="true" />} title="Nothing open" action={<button type="button" className="jv-btn jv-btn--sm" onClick={() => open()}>Open Factory</button>}>No issue is waiting, being worked on or needs you.</Empty>
      : <>
        <div className="jv-factory-top">
          {widget.chart === "bars" && <div className="jv-split" role="img" aria-label={"Factory: " + summary}>{counts.filter(c => c.count).map(c => <i key={c.tone} style={{ "--v": c.count, "--c": toneColours[c.tone] } as React.CSSProperties} />)}</div>}
          <div className="jv-legend">{counts.map(c => <span key={c.tone}><i className="jv-key" style={{ "--c": toneColours[c.tone] } as React.CSSProperties} />{c.name} <b>{c.count}</b></span>)}</div>
        </div>
        {widget.chart !== "numbers" && <div className="jv-scroll jv-ruled"><Columns id="workwidgets.1"><table className="jv-table"><thead><tr><th>Task</th><th>Labels</th><th>State</th><th>Agent</th><th>Checks</th><th className="is-num">Updated</th></tr></thead><tbody>
          {rows.map(item => {
            const name = "#" + item.issue.number + " " + item.issue.title, note = (item.stale ? "Stale · " : "") + (item.action ?? item.headline);
            return <tr key={item.issue.number} title={"Evidence " + evidenceAge(item) + (item.rollout ? ". " + item.rollout.detail : "")} onClick={() => go(item)}>
              <td className="is-main"><button type="button" className="jv-link" title={name} onClick={e => { e.stopPropagation(); go(item); }}><span className="is-dim jv-mono">#{item.issue.number}</span> {item.issue.title}</button><small title={note}>{note}</small></td>
              <td><IssueLabels labels={labels.get(item.issue.number)} compact /></td><td><State tone={item.tone} /></td>
              <td className={item.worker ? "" : "is-dim"}>{item.worker ?? "–"}</td><td><Checks item={item} /></td><td className="is-num is-dim">{ago(item.updatedAt)}</td></tr>;
          })}
        </tbody></table></Columns></div>}
      </>}
  </Widget>;
}
