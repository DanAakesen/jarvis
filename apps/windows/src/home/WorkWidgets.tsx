import { CopyAction } from "../ui/CopyAction";
import { copyIssues, IssueLabels } from "../factory/FactoryIssues";
import { Columns } from "../design/Columns";
import { useCallback, useContext, useState } from "react";
import { CheckCircle, Circle, Clock, GitPullRequest, Kanban, Pause, WarningCircle, XCircle } from "@phosphor-icons/react";
import { Empty, Failed, Fresh, Loading, Widget, WidgetContext, clock } from "../design/Widget";
import { sampleBoard, sampleProjects, titleCase, type Board, type BoardCard, type Project } from "../chat/factory-data";
import type { FactoryLocation } from "../chat/factory-navigation";
import { useHomeRead } from "./useHomeRead";

const validProjects = (value: Project[]) => Array.isArray(value) && value.every(project => typeof project?.id === "string");
const lanes = [
  { id: "needs_dan", name: "Needs you", colour: "var(--caution)" }, { id: "ready", name: "Ready", colour: "var(--data-4)" },
  { id: "in_progress", name: "In progress", colour: "var(--data-1)" }, { id: "in_review", name: "In review", colour: "var(--data-2)" },
  { id: "backlog", name: "Backlog", colour: "var(--track)" },
];
function ago(iso: string) {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (!Number.isFinite(minutes)) return "–";
  return minutes < 1 ? "now" : minutes < 60 ? minutes + " min" : minutes < 1440 ? Math.round(minutes / 60) + " h" : Math.round(minutes / 1440) + " d";
}
function State({ card, lane }: { card: BoardCard; lane: string }) {
  const state = card.task?.state;
  if (state === "NeedsAttention") return <span className="jv-status jv-status--caution"><WarningCircle weight="fill" aria-hidden="true" />Needs attention</span>;
  if (state === "Paused" || state === "PauseRequested") return <span className="jv-status jv-status--caution"><Pause weight="fill" aria-hidden="true" />Paused</span>;
  if (state === "Running") return <span className="jv-status jv-status--accent jv-status--live"><i className="jv-dot" aria-hidden="true" />Running</span>;
  if (lane === "in_review") return <span className="jv-status jv-status--idle"><GitPullRequest aria-hidden="true" />In review</span>;
  if (lane === "needs_dan") return <span className="jv-status jv-status--caution"><WarningCircle weight="fill" aria-hidden="true" />Needs you</span>;
  return <span className="jv-status jv-status--idle"><Circle aria-hidden="true" />{lanes.find(l => l.id === lane)?.name ?? titleCase(lane)}</span>;
}
function Checks({ value }: { value?: string }) {
  const checks = value?.toLowerCase();
  if (!checks || checks === "none") return <span className="jv-status jv-status--idle"><Circle aria-hidden="true" />None</span>;
  if (/pass|success/.test(checks)) return <span className="jv-status jv-status--positive"><CheckCircle weight="fill" aria-hidden="true" />Passing</span>;
  if (/fail|error/.test(checks)) return <span className="jv-status jv-status--critical"><XCircle weight="fill" aria-hidden="true" />Failing</span>;
  if (/pend|progress|queue|running/.test(checks)) return <span className="jv-status jv-status--idle"><Clock aria-hidden="true" />Pending</span>;
  return <span className="jv-status jv-status--idle"><Circle aria-hidden="true" />{titleCase(checks)}</span>;
}

export function FactoryWidget({ account, open }: { account: string | null; open: (location?: FactoryLocation) => void }) {
  const widget = useContext(WidgetContext)!;
  const [chosen, setChosen] = useState("");
  const projects = useHomeRead<Project[]>(account, "factoryProjects", {}, sampleProjects, validProjects);
  const project = projects.data?.find(p => p.id === chosen) ?? projects.data?.[0];
  const valid = useCallback((board: Board) => Array.isArray(board?.columns) && board.columns.every(c => Array.isArray(c.cards) && c.cards.every(card => !!card.issue?.title)), []);
  // The board needs a project. Until the list arrives the read is held on an id that the request layer rejects without a network call.
  const read = useHomeRead<Board>(project ? account : null, "factoryBoard", { project: project?.id ?? "0" }, sampleBoard, valid);
  const board = project ? read.data : undefined;
  const error = projects.error ?? (project ? read.error : undefined);
  const rows = board ? lanes.flatMap(lane => (board.columns.find(c => c.id === lane.id)?.cards ?? []).map(card => ({ card, lane: lane.id }))) : [];
  const counts = lanes.map(lane => ({ ...lane, count: rows.filter(row => row.lane === lane.id).length }));
  const summary = counts.map(lane => lane.count + " " + lane.name.toLowerCase()).join(", ");
  return <Widget flush busy={read.loading && !!board} sub={board ? rows.length + " open" + (projects.data && projects.data.length > 1 ? " · " + project!.name : "") : undefined}
    fresh={board ? <Fresh state={board.stale || read.error ? "stale" : undefined}>{(board.stale ? "Last available · " : "Fetched ") + clock(board.fetchedAt)}</Fresh> : undefined}
    controls={<>{projects.data && projects.data.length > 1 ? <select className="jv-select" aria-label="Project" value={project?.id} onChange={e => setChosen(e.target.value)}>{projects.data.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select> : undefined}
      {rows.length > 0 && <CopyAction label="open Factory issues" value={() => copyIssues(rows)} />}</>}>
    {error && !board ? <Failed what="the Factory board" error={error} retry={() => { projects.refresh(); read.refresh(); }} />
      : projects.data && !project ? <Empty icon={<Kanban size={24} aria-hidden="true" />} title="No Factory project yet" action={<button type="button" className="jv-btn jv-btn--sm" onClick={() => open()}>Open Factory</button>} />
      : !board ? <Loading rows={4} />
      : !rows.length ? <Empty icon={<Kanban size={24} aria-hidden="true" />} title="Nothing open" action={<button type="button" className="jv-btn jv-btn--sm" onClick={() => open()}>Open Factory</button>}>Every issue on the board is done.</Empty>
      : <>
        <div className="jv-factory-top">
          {widget.chart === "bars" && <div className="jv-split" role="img" aria-label={"Board: " + summary}>{counts.filter(lane => lane.count).map(lane => <i key={lane.id} style={{ "--v": lane.count, "--c": lane.colour } as React.CSSProperties} />)}</div>}
          <div className="jv-legend">{counts.map(lane => <span key={lane.id}><i className="jv-key" style={{ "--c": lane.colour } as React.CSSProperties} />{lane.name} <b>{lane.count}</b></span>)}</div>
        </div>
        {widget.chart !== "numbers" && <div className="jv-scroll jv-ruled"><Columns id="workwidgets.1"><table className="jv-table"><thead><tr><th>Task</th><th>Labels</th><th>State</th><th>Agent</th><th>Checks</th><th className="is-num">Updated</th></tr></thead><tbody>
          {rows.map(({ card, lane }) => <tr key={card.issue.number} title={card.task?.activity || "Open in Factory"}
            onClick={() => open({ projectId: project!.id, commandId: crypto.randomUUID(), ...(card.task ? { taskId: card.task.id } : { issueNumber: card.issue.number }) })}>
            <td className="is-main" title={card.issue.title}><span className="is-dim jv-mono">#{card.issue.number}</span> {card.issue.title}</td>
            <td><IssueLabels labels={card.issue.labels} compact /></td><td><State card={card} lane={lane} /></td>
            <td className={card.task ? "" : "is-dim"}>{card.task?.agent ?? "–"}</td><td><Checks value={card.pr?.checks} /></td><td className="is-num is-dim">{ago(card.issue.updatedAt)}</td></tr>)}
        </tbody></table></Columns></div>}
      </>}
  </Widget>;
}
