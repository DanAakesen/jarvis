import { CopyAction } from "../ui/CopyAction";
import { allTasks, copyIssues, copyTasks, IssueLabels, useTaskLabels } from "../factory/FactoryIssues";
import { usePageState, usePageTopic } from "../design/PageMemory";
import { LayoutTools, PanelGrid, PanelSlot, usePageLayout, type PageLayout } from "../design/PanelLayout";
import { Columns } from "../design/Columns";
import { factoryLanding, type FactoryLocation } from "./factory-navigation";
import { Fragment, useCallback, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { ArrowClockwise, ArrowUpRight, CaretLeft, GitBranch, GitPullRequest, Kanban, MagnifyingGlass, Plus, Warning, X } from "@phosphor-icons/react";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { columns, sampleJobs, sampleProjects, states, titleCase, validProjects, validTasks } from "./factory-data";
import type { Project, Releases } from "./factory-data";
import { releaseName, releaseState, releaseTitle, stateLook } from "../factory/release-state";
import { tone } from "./FactoryDelivery";
import { agentRunning, calm } from "../factory/delivery";
import { boardTest, needsTest, toneNames, type BoardTest } from "../factory/overview";
import { useFactoryOverview } from "../factory/DeliveryOverview";
import { FactoryState, useFactoryRefresh, useLastAvailable, useProjectReleases, useTick } from "./FactoryReadStatus";
import { FactoryCreate, FactoryDetail, stateName, stateTone } from "./FactoryTask";
import { FloorView } from "../factory/FloorView";
import { CleanupView } from "../factory/CleanupView";
import "../design/factory.css";

const views = ["Floor", "Board", "Tasks", "Releases", "Clean-up"] as const;
type View = typeof views[number];
type ViewProps = { account: string | null; project: Project; query: string; tick: number; onOpen: (id: string) => void };
const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
/** The time today, otherwise the day. */
const when = (iso?: string) => {
  if (!iso || Number.isNaN(Date.parse(iso))) return "–";
  const at = new Date(iso);
  return sameDay(at, new Date()) ? at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : at.toLocaleDateString(undefined, { month: "short", day: "numeric" });
};
const full = (iso?: string) => iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toLocaleString() : undefined;

function GitHubLink({ repo, kind, id, children }: { repo: string; kind: "issues" | "pull" | "commit"; id: number | string; children?: ReactNode }) {
  const [failed, setFailed] = useState(false);
  const api = window.jarvisWindow;
  if (!api || !/^[-\w.]+\/[-\w.]+$/.test(repo) || !/^[a-f0-9]+$/i.test(String(id))) return children ? <>{children}</> : null;
  const label = kind === "issues" ? "Issue" : kind === "pull" ? "PR" : "Commit";
  return <><button type="button" className="jv-link jv-gh" aria-label={"Open " + label + " " + id + " on GitHub"} onClick={event => {
    event.stopPropagation(); setFailed(false);
    void api.openWebLink("https://github.com/" + repo + "/" + kind + "/" + id).catch(() => setFailed(true));
  }}>{children ?? label}<ArrowUpRight size={12} aria-hidden="true" /></button>
  {failed && <small className="jv-fac-note is-bad" role="alert">Could not open GitHub.</small>}</>;
}
const Status = ({ state, live, children }: { state: string; live?: boolean; children: ReactNode }) => <span className={"jv-status jv-status--" + state + (live ? " jv-status--live" : "")}><i className="jv-led" />{children}</span>;

const testWords: Record<BoardTest["state"], string> = { ready: toneNames.test, decision: toneNames.needs_dan, held: "Not ready to test", unknown: "Test not confirmed" };
const testGroup = (test?: BoardTest) => test?.state === "ready" ? 1 : test?.state === "unknown" ? 2 : 0;

function BoardView({ account, project, query, tick, onOpen }: ViewProps) {
  // The report Home and the Floor read says which tagged tests are ready to try; it brings the board with it.
  const overview = useFactoryOverview(account, project.id), read = overview.board;
  useTick(tick, overview.refresh);
  useEffect(() => { window.dispatchEvent(new Event("jarvis-factory-visible")); }, [query, read.data]);
  const search = query.trim().toLowerCase(), board = read.data;
  if (!board) return <section className="jv-panel jv-fac-fill"><FactoryState read={read} what="the board" /></section>;
  const placed = board.columns.flatMap(column => column.cards.map(card => {
    const test = needsTest(card.issue) ? boardTest(overview.data, card.issue) : undefined;
    return { ...card, column: test?.column ?? column.id, test };
  }));
  return <>
    <div className="jv-fac-line">{read.error && <FactoryState read={read} what="the board" />}
      {overview.error && <p className="jv-fac-note is-bad" role="alert">Could not refresh which tests are ready. <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={overview.refresh}>Retry</button></p>}
      <span className={"jv-fresh" + (board.stale || read.error ? " is-stale" : "")}>{!window.jarvisWindow ? "Sample data" : (board.stale || read.error ? "Showing the last available board, read " : "GitHub ") + when(board.fetchedAt)}</span>
      <span className="jv-grow" /><span className="jv-sub">Columns follow the GitHub issue and test readiness · Done shows the last 14 days</span></div>
    <div className="jv-kb">{Object.entries(columns).map(([id, name]) => {
      const cards = placed.filter(c => c.column === id).sort((a, b) => testGroup(a.test) - testGroup(b.test))
        .filter(c => /^#\d+$/.test(search) ? search === "#" + c.issue.number : !search || c.issue.title.toLowerCase().includes(search) || String(c.issue.number) === search.replace(/^#/, ""));
      const ready = cards.filter(c => c.test?.state === "ready").length, unsure = cards.filter(c => c.test?.state === "unknown").length;
      const deciding = id === "needs_dan" ? cards.length - ready - unsure : 0;
      // Decisions, ready tests and unconfirmed tests share a column but never a number.
      const testsOnly = ready > 0 && !deciding, title = testsOnly ? toneNames.test : name;
      const covers = [title, !testsOnly && ready ? "awaiting test" : "", unsure ? "tests not confirmed" : ""].filter(Boolean).join(", ").replace(/, ([^,]*)$/, " and $1");
      return <section className="jv-panel jv-kb__col" key={id} data-stage={id} data-waits={deciding ? "decide" : ready ? "test" : undefined} aria-label={covers}>
        <header className="jv-panel__head"><h3>{title}</h3><span className="jv-count">{id !== "needs_dan" ? cards.length : testsOnly ? ready : deciding}</span><span className="jv-grow" />
          <CopyAction label={covers + " issues"} disabled={!cards.length} value={() => copyIssues(cards.map(card => ({ card, lane: id,
            test: card.test && (card.test.state === "held" ? name + " · not ready to test: " + card.test.item!.headline : testWords[card.test.state]) })))} /></header>
        <div className="jv-kb__list jv-scroll">
          {cards.map(({ issue, pr, task, test }, index) => {
            const offered = test?.state === "ready", held = test?.state === "held", unconfirmed = test?.state === "unknown";
            const decide = id === "needs_dan" && (!test || test.state === "decision"), running = !test && !!task && agentRunning(task);
            const why = held ? test.item!.headline : !unconfirmed ? "" : overview.data ? "The delivery report does not cover it yet" : overview.error ? "The delivery report could not be read" : "Checking whether it is ready";
            const note = [test?.item?.stale ? "Stale" : "", why].filter(Boolean).join(" · ");
            return <Fragment key={issue.number}>
              {!testsOnly && ready > 0 && index === deciding && <div className="jv-row" role="heading" aria-level={4}><Status state="test">{ready} awaiting test</Status></div>}
              {unsure > 0 && index === deciding + ready && <div className="jv-row" role="heading" aria-level={4}><Status state="idle">{unsure} {unsure === 1 ? "test" : "tests"} not confirmed</Status></div>}
              <article className={"jv-kb__card" + (offered ? " is-test" : decide ? " is-you" : running ? " is-run" : "")} data-focused-issue={search === "#" + issue.number && !board.stale ? issue.number : undefined}>
                <div className="jv-row jv-wrap"><em>#{issue.number}</em>{(test || decide) && <Status state={offered ? "test" : decide ? "decision" : "idle"}>{test ? testWords[test.state] : toneNames.needs_dan}</Status>}{task && <span className="jv-fac-tag">{titleCase(task.agent)}</span>}
                  <span className="jv-row jv-end"><GitHubLink repo={project.repo} kind="issues" id={issue.number} />{pr && <GitHubLink repo={project.repo} kind="pull" id={pr.number} />}</span></div>
                {task ? <button type="button" className="jv-link" aria-label={"Open task " + issue.title} onClick={() => onOpen(task.id)}><b>{issue.title}</b></button> : <b>{issue.title}</b>}
                {note && <small>{note}</small>}
                {!test && task?.activity && <small className={running ? "jv-wait" : undefined}>{task.activity}</small>}
                {pr && <small><GitPullRequest size={12} aria-hidden="true" />{pr.draft ? "Draft " : ""}PR {pr.number}<span className="jv-grow" /><Status state={calm(tone(pr.checks), decide)}>{pr.checks}</Status></small>}
                {issue.blockedBy.length > 0 && <small><Warning size={12} aria-hidden="true" />Blocked by {issue.blockedBy.map(n => "#" + n).join(", ")}</small>}
                {issue.labels.length > 0 && <IssueLabels labels={issue.labels} />}
              </article>
            </Fragment>;
          })}
          {!cards.length && <p className="jv-faint">{search ? "No matches" : "No issues"}</p>}
        </div></section>;
    })}</div></>;
}

function TaskList({ account, project, tick, onOpen }: ViewProps) {
  const [offset, setOffset] = usePageState("offset", 0), [state, setState] = usePageState("state", ""), [agent, setAgent] = usePageState("agent", "");
  const preview = useCallback(() => ({ ...sampleJobs(), offset, tasks: sampleJobs().tasks.filter(t => (!agent || agent === t.agent) && (!state || state === t.state)).slice(offset, offset + 50) }), [state, agent, offset]);
  const valid = useCallback((page: ReturnType<typeof sampleJobs>) => validTasks(page) && page.tasks.every(task => task.projectId === project.id), [project.id]);
  const read = useLastAvailable(useWorkspaceRead(account, "factoryTasks", { projectId: project.id, offset: String(offset), limit: "50", state, agent }, preview, valid));
  useFactoryRefresh(read.refresh);
  useTick(tick, read.refresh);
  const tasks = read.data?.tasks;
  const paged = offset > 0 || tasks?.length === 50;
  const { labels, loading } = useTaskLabels(account, project.id, tasks, tick, paged);
  const copy = (signal: AbortSignal) => {
    if (!window.jarvisWindow || !paged) return copyTasks(tasks ?? [], labels);
    return allTasks({ projectId: project.id, state, agent }, signal).then(rows => copyTasks(rows, labels));
  };
  const chip = (current: string, value: string, name: string, set: (value: string) => void) => <button type="button" key={value} className="jv-chip" aria-pressed={current === value} onClick={() => { set(value); setOffset(0); }}>{name}</button>;
  return <section className="jv-panel jv-fac-fill" aria-label="Tasks">
    <div className="jv-filters"><span className="jv-sub">State</span><div className="jv-row jv-wrap" role="group" aria-label="State">{chip(state, "", "All states", setState)}{states.map(s => chip(state, s, stateName(s), setState))}</div>
      <span className="jv-filters__sep" /><span className="jv-sub">Agent</span><div className="jv-row" role="group" aria-label="Agent">{chip(agent, "", "All agents", setAgent)}{["codex", "copilot"].map(a => chip(agent, a, a, setAgent))}</div>
      <span className="jv-grow" /><CopyAction key={JSON.stringify([account, project.id, state, agent])} label="all matching Factory tasks" disabled={!tasks?.length || loading} value={copy} /></div>
    {!tasks ? <FactoryState read={read} what="the tasks" /> : <div className="jv-scroll">{read.error && <FactoryState read={read} what="the tasks" />}
      {tasks.length ? <Columns id="factory.1"><table className="jv-table jv-tasktable"><thead><tr><th>Issue</th><th>Task</th><th>Labels</th><th>State</th><th>Agent</th><th>Activity</th><th>Branch</th><th className="is-num">Attempt</th><th>Pull request</th><th>Checks</th><th>Created</th></tr></thead>
        <tbody>{tasks.map(t => <tr key={t.id} onClick={() => onOpen(t.id)}>
          <td className="is-dim">{t.issueNumber ? "#" + t.issueNumber : "–"}</td>
          <td className="is-main"><button type="button" className="jv-link jv-trunc" title={t.title} onClick={event => { event.stopPropagation(); onOpen(t.id); }}>{t.title}</button></td>
          <td>{!t.issueNumber ? "–" : loading && !labels(t) ? <span className="jv-faint">…</span> : <IssueLabels labels={labels(t)} compact />}</td>
          <td><Status state={t.state === "Running" && !agentRunning(t) ? "idle" : stateTone(t.state)} live={agentRunning(t)}>{t.state === "Running" && !agentRunning(t) ? "Session ended" : stateName(t.state)}</Status></td>
          <td className="jv-muted">{t.agent}</td>
          <td className="jv-tasktable__text" title={t.activity ?? undefined}>{t.activity ? <span className={agentRunning(t) ? "jv-wait" : undefined}>{t.activity}</span> : "–"}</td>
          <td className="jv-mono jv-tasktable__text" title={t.branch ?? undefined}>{t.branch || "–"}</td>
          <td className="is-num">{t.attemptCount}</td>
          <td>{t.pullRequest ? "#" + t.pullRequest.number + (t.pullRequest.state ? " " + t.pullRequest.state : "") : "–"}</td>
          <td>{t.checks ? <Status state={calm(tone(t.checks))}>{t.checks}</Status> : "–"}</td>
          <td className="is-dim" title={full(t.createdAt)}>{when(t.createdAt)}</td>
        </tr>)}</tbody></table></Columns> : <div className="jv-empty"><Kanban aria-hidden="true" /><strong>No tasks match these filters</strong></div>}</div>}
    <footer className="jv-panel__foot"><span>{tasks?.length ? "Rows " + (offset + 1) + " – " + (offset + tasks.length) + " · " : ""}newest first · 50 per page</span><span className="jv-grow" />
      <button type="button" className="jv-btn jv-btn--sm" disabled={!offset} onClick={() => setOffset(offset - 50)}>Previous</button>
      <button type="button" className="jv-btn jv-btn--sm" disabled={tasks?.length !== 50 || offset >= 10000} onClick={() => setOffset(offset + 50)}>Next</button></footer>
  </section>;
}

const runTone = (run: { status: string; conclusion?: string }) => run.conclusion === "cancelled" ? "idle" : run.conclusion ? tone(run.conclusion) : run.status === "completed" ? "idle" : "caution";

function ReleaseView({ layout, account, project, query, tick, onOpen }: ViewProps & { layout: PageLayout }) {
  const read = useProjectReleases(account, project.id);
  useFactoryRefresh(read.refresh);
  useTick(tick, read.refresh);
  const [openRelease, setOpenRelease] = usePageState("release", ""), [openCommit, setOpenCommit] = usePageState("commit", "");
  const v = read.data;
  if (!v) return <section className="jv-panel jv-fac-fill"><FactoryState read={read} what="the releases" /></section>;
  const search = query.trim().toLowerCase().replace(/^#/, "");
  const has = (...fields: (string | number | undefined)[]) => !search || fields.some(field => String(field ?? "").toLowerCase().includes(search));
  const releases = v.releases.filter(r => has(releaseTitle(r, v), r.version, r.sha, stateLook(releaseState(r, v)).label));
  const commits = (v.graph?.commits ?? []).filter(c => has(c.sha, c.message, c.author));
  const pulls = v.pullRequests.filter(p => has(p.number, p.branch, p.headSha, p.state));
  const runs = v.workflowRuns.filter(w => has(w.workflow, w.headSha, w.conclusion || w.status, w.pullRequestNumber));
  const deploying = v.releases.filter(r => releaseState(r, v) === "deploying").length;
  const task = (id?: string) => id ? <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={event => { event.stopPropagation(); onOpen(id); }}>View task</button> : null;
  const Release = (r: Releases["releases"][number]): ReactNode => {
    const open = (openRelease || releases[0]?.id) === r.id, reported = releaseState(r, v), state = stateLook(reported), live = reported === "deploying";
    const deployments = v.deployments.filter(d => d.releaseId === r.id), built = v.workflowRuns.filter(w => w.releaseId === r.id);
    const subject = v.graph?.commits.find(c => c.sha === r.sha)?.message.split("\n")[0];
    const reason = r.detail ?? (reported === "unconfirmed" ? "No delivery result is recorded." : undefined);
    return <div key={r.id} className={"jv-rel is-" + state.tone + (live ? " is-open" : "")}><i />
      <button type="button" className="jv-rel__top" aria-expanded={open} onClick={() => setOpenRelease(open ? "none" : r.id)}><b>{releaseName(r, v)}</b><Status state={state.tone} live={live}>{state.label}</Status></button>
      {releaseTitle(r, v) && <small title={full(r.deliveredAt ?? r.createdAt)}>{when(r.deliveredAt ?? r.createdAt)}</small>}
      {open && <div className="jv-rel__box">
        {reason && <p>{reason}</p>}
        <span className="jv-sub">Deployments</span>{deployments.map(d => <div className="jv-rel__d" key={d.id}><span>{d.environment}</span><Status state={tone(d.status) === "idle" && !/^(queued|skipped|inactive)/.test(d.status) ? "caution" : tone(d.status)}>{d.status}</Status><time title={full(d.at)}>{when(d.at)}</time></div>)}
        {!deployments.length && <span className="jv-faint">None recorded.</span>}
        <span className="jv-sub">Workflow runs</span>{built.map(w => <div className="jv-rel__d" key={w.id}><span>{w.workflow}</span><Status state={runTone(w)}>{w.conclusion || w.status}</Status><time title={full(w.startedAt)}>{when(w.startedAt)}</time></div>)}
        {!built.length && <span className="jv-faint">None recorded.</span>}
        <span className="jv-sub">Built from</span>{subject && <p>{subject}</p>}
        <p><code className="jv-mono">{r.sha}</code> <GitHubLink repo={project.repo} kind="commit" id={r.sha} /></p>
      </div>}</div>;
  };
  return <PanelGrid layout={layout} className="jv-relview">{read.error && <FactoryState read={read} what="the releases" />}
    <PanelSlot title="Releases" w={3}><section className="jv-panel" aria-label="Releases" data-control="skip"><header className="jv-panel__head"><h3>Releases</h3><span className="jv-sub">{releases.length} shown</span><span className="jv-grow" />{deploying > 0 && <Status state="caution" live>{deploying} deploying</Status>}</header>
      <div className="jv-panel__body jv-scroll jv-rels">{releases.map(Release)}{!releases.length && <p className="jv-faint">{search ? "No release matches." : "No releases yet."}</p>}</div></section></PanelSlot>
    <PanelSlot title="Commits" w={5}><section className="jv-panel" aria-label="Commits" data-control="skip"><header className="jv-panel__head"><h3>Commits</h3><span className="jv-sub">{project.default_branch}{v.graph?.truncated ? " · showing the latest commits" : ""}</span></header>
      <div className="jv-scroll jv-commits">{commits.map(c => {
        const on = v.workflowRuns.filter(w => w.headSha === c.sha), tones = on.map(runTone);
        const dot = tones.includes("critical") ? "critical" : tones.includes("caution") ? "caution" : tones.includes("positive") ? "positive" : "idle";
        const made = v.releases.filter(r => r.sha === c.sha), from = v.pullRequests.filter(p => p.headSha === c.sha), open = openCommit === c.sha;
        return <div key={c.sha} className="jv-commit__wrap"><button type="button" className="jv-commit" aria-expanded={open} onClick={() => setOpenCommit(open ? "" : c.sha)}><i className={"is-" + dot} />
          <span className="jv-mono">{c.sha.slice(0, 7)}</span><span className="jv-trunc jv-grow">{c.message.split("\n")[0]}</span>
          {from.map(p => <span className="jv-chip" key={p.id}>#{p.number}</span>)}{made.map(r => <span className="jv-fac-tag" key={r.id}>{stateLook(releaseState(r, v)).label}</span>)}<time title={full(c.committedAt)}>{when(c.committedAt)}</time></button>
          {open && <div className="jv-commit__more">
            <p>{c.author} · {full(c.committedAt)}</p>
            <p><code className="jv-mono">{c.sha}</code> <GitHubLink repo={project.repo} kind="commit" id={c.sha} /></p>
            {c.message.includes("\n") && <p className="jv-request">{c.message.slice(c.message.indexOf("\n")).trim()}</p>}
            {!!c.parents?.length && <p>Parents · <span className="jv-mono">{c.parents.map(p => p.slice(0, 7)).join(" · ")}</span></p>}
            {made.map(r => <p key={r.id}>{r.version === r.sha ? "Release" : "Release " + r.version} · {titleCase(stateLook(releaseState(r, v)).label)}{r.detail ? " · " + r.detail : ""}</p>)}
            {from.map(p => <p key={p.id}>#{p.number} · {p.state} · {p.checks} {task(p.taskId)}</p>)}
            {on.map(w => <p key={w.id}>{w.workflow} · {w.conclusion || w.status}</p>)}
          </div>}</div>;
      })}{!commits.length && <p className="jv-faint jv-fac-pad">{search ? "No commit matches." : "No commit history available."}</p>}</div>
      <footer className="jv-panel__foot"><span>A release, pull request and run are shown on the commit they were built from.</span></footer></section></PanelSlot>
    <div className="jv-relview__side">
      <PanelSlot title="Pull requests" w={4}><section className="jv-panel" aria-label="Pull requests"><header className="jv-panel__head"><h3>Pull requests</h3><span className="jv-sub">{pulls.length} shown</span></header>
        <div className="jv-scroll">{pulls.length ? <Columns id="factory.2"><table className="jv-table"><thead><tr><th>PR</th><th>Branch</th><th>State</th><th>Checks</th><th /></tr></thead>
          <tbody>{pulls.map(p => <tr key={p.id}><td><GitHubLink repo={project.repo} kind="pull" id={p.number}>#{p.number}</GitHubLink></td><td className="is-main jv-mono" title={p.branch}>{p.branch}</td><td className="jv-muted">{p.state}</td><td><Status state={tone(p.checks)}>{p.checks}</Status></td><td>{task(p.taskId)}</td></tr>)}</tbody></table></Columns>
          : <p className="jv-faint jv-fac-pad">{search ? "No pull request matches." : "No pull requests."}</p>}</div></section></PanelSlot>
      <PanelSlot title="Workflow runs" w={4}><section className="jv-panel" aria-label="Workflow runs"><header className="jv-panel__head"><h3>Workflow runs</h3><span className="jv-sub">{runs.length} shown</span></header>
        <div className="jv-scroll">{runs.length ? <Columns id="factory.3"><table className="jv-table"><thead><tr><th>Workflow</th><th>Commit</th><th>Result</th><th className="is-num">Started</th><th className="is-num">Done</th><th /></tr></thead>
          <tbody>{runs.map(w => <tr key={w.id}><td className="is-main" title={w.workflow}>{w.workflow}</td><td className="jv-mono is-dim" title={w.headSha}>{w.headSha.slice(0, 7)}</td><td><Status state={runTone(w)}>{w.conclusion || w.status}</Status></td>
            <td className="is-num is-dim" title={full(w.startedAt)}>{when(w.startedAt)}</td><td className="is-num is-dim" title={full(w.completedAt)}>{when(w.completedAt)}</td>
            <td>{w.pullRequestNumber ? <GitHubLink repo={project.repo} kind="pull" id={w.pullRequestNumber} /> : null}{task(w.taskId)}</td></tr>)}</tbody></table></Columns>
          : <p className="jv-faint jv-fac-pad">{search ? "No run matches." : "No runs yet."}</p>}</div></section></PanelSlot>
    </div>
  </PanelGrid>;
}

const finds: Record<View, string> = { Floor: "Find a task or #", Board: "Find an issue or #", Tasks: "", Releases: "Find a release, PR or commit", "Clean-up": "" };

export function DesktopFactory({ account, incoming, consume }: { account: string | null; incoming?: FactoryLocation; consume?: (value: undefined) => void }) {
  const projects = useWorkspaceRead(account, "factoryProjects", {}, sampleProjects, validProjects);
  useFactoryRefresh(projects.refresh);
  const [selected, setSelected] = usePageState("project", ""), [view, setView] = usePageState<View>("view", "Floor"), [detail, setDetail] = usePageState("task", ""), [creating, setCreating] = useState(false);
  const [query, setQuery] = usePageState("query", ""), [tick, setTick] = useState(0);
  const project = projects.data?.find(p => p.id === selected) ?? projects.data?.[0];
  const [floorTask, setFloorTask] = useState("");
  usePageTopic([project?.repo, view, detail ? "Task " + detail : view === "Floor" ? floorTask : query].filter(Boolean).join(" · "));
  const [target, setTarget] = useState<FactoryLocation>();
  useLayoutEffect(() => {
    const open = (event: Event) => {
      const next = (event as CustomEvent<FactoryLocation>).detail;
      if (creating || !projects.data?.some(p => p.id === next.projectId)) return;
      const landing = factoryLanding(next);
      setTarget(next); setSelected(next.projectId);
      setView(landing.view); setDetail(landing.detail); setQuery(landing.query);
    };
    window.addEventListener("jarvis-factory-target", open);
    return () => window.removeEventListener("jarvis-factory-target", open);
  }, [projects.data, creating]);
  useLayoutEffect(() => {
    if (!incoming || creating || !projects.data?.some(p => p.id === incoming.projectId)) return;
    setTarget(incoming); setSelected(incoming.projectId); consume?.(undefined);
    // Home's Open Factory names only the project, so the view stays where it was.
    if (!incoming.taskId && !incoming.issueNumber) {
      if (incoming.projectId !== project?.id) { setDetail(""); setQuery(""); }
      return;
    }
    const landing = factoryLanding(incoming);
    setView(landing.view); setDetail(landing.detail); setQuery(landing.query);
  }, [incoming, projects.data, creating, consume]);
  useEffect(() => { window.dispatchEvent(new Event("jarvis-factory-visible")); }, [detail, view, creating, selected]);
  const layout = usePageLayout("Factory", view);
  const dashboard = view === "Floor" || view === "Releases";
  const inner = creating || !!detail, find = inner ? "" : finds[view];
  const shared = project && { account, project, query, tick, onOpen: setDetail };
  return <div className="jv jv-page jv-factory-page" onKeyDown={layout.onKeyDown} data-factory-project={project?.id} data-command={target?.commandId} data-creating={creating ? "yes" : undefined}>
    <header className="jv-pagehead"><h1>Factory</h1>
      {project && <span className="jv-sub jv-fac-repo"><GitBranch size={14} aria-hidden="true" />{project.repo}</span>}
      <span className="jv-grow" />
      {find && !layout.editing && <label className="jv-field jv-fac-find"><MagnifyingGlass size={14} aria-hidden="true" /><input type="search" aria-label={find} placeholder={find} value={query} maxLength={200} onChange={e => setQuery(e.target.value)}
        onKeyDown={e => { if (e.key === "Escape" && query) { e.stopPropagation(); setQuery(""); } }} />
        {query && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Clear search" onClick={() => setQuery("")}><X size={12} aria-hidden="true" /></button>}</label>}
      {project && !inner && !layout.editing && <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Refresh Factory" title="Refresh" onClick={() => {
        if (view === "Floor") window.dispatchEvent(new Event("jarvis-factory-changed"));
        else { projects.refresh(); setTick(n => n + 1); }
      }}><ArrowClockwise size={16} aria-hidden="true" /></button>}
      {project && !inner && dashboard && <LayoutTools layout={layout} />}
      {project && !inner && !layout.editing && <button type="button" className="jv-btn jv-btn--primary" onClick={() => setCreating(true)}><Plus size={14} weight="bold" aria-hidden="true" />New task</button>}
    </header>
    {projects.data && projects.error && <FactoryState read={projects} what="the Factory projects" />}
    {!projects.data && <section className="jv-panel jv-fac-fill"><FactoryState read={projects} what="the Factory projects" /></section>}
    {projects.data && !project && <section className="jv-panel jv-fac-fill"><div className="jv-empty"><Kanban aria-hidden="true" /><strong>No projects available</strong><span>Factory projects show here once one is set up.</span></div></section>}
    {project && shared && <>
      <div className="jv-fac-bar">
        {inner ? <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => { setCreating(false); setDetail(""); }}><CaretLeft size={14} aria-hidden="true" />Back to {view.toLowerCase()}</button>
          : <nav aria-label="Factory views" className="jv-seg" data-control="choice">{views.map(v => <button type="button" key={v} disabled={layout.editing && v !== "Floor" && v !== "Releases"} title={layout.editing && v !== "Floor" && v !== "Releases" ? "Save or cancel the layout first" : undefined} aria-pressed={v === view} onClick={() => { setTarget(undefined); setView(v); setQuery(""); }}>{v}</button>)}</nav>}
        {projects.data!.length > 1 && <><span className="jv-filters__sep" /><span className="jv-sub">Project</span><div className="jv-row" role="group" aria-label="Project" data-control="choice">{projects.data!.map(p => <button type="button" key={p.id} className="jv-chip" aria-pressed={p.id === project.id}
          onClick={() => { setTarget(undefined); setSelected(p.id); setDetail(""); setCreating(false); setQuery(""); }}>{p.name}</button>)}</div></>}
      </div>
      {creating ? <div className="jv-fac-view"><FactoryCreate project={project} account={account} onPolicySaved={projects.refresh} onCreated={id => { window.dispatchEvent(new Event("jarvis-factory-changed")); setCreating(false); setDetail(id); }} /></div>
        : detail ? <div className="jv-fac-view"><FactoryDetail key={detail} id={detail} account={account} /></div>
        : <div className="jv-fac-view" key={project.id + view}>{view === "Floor" ? <FloorView describe={setFloorTask} layout={layout} {...shared} onReleases={() => { setTarget(undefined); setView("Releases"); setQuery(""); }} />
          : view === "Board" ? <BoardView key={target?.commandId} {...shared} /> : view === "Tasks" ? <TaskList {...shared} /> : view === "Clean-up" ? <CleanupView {...shared} /> : <ReleaseView layout={layout} {...shared} />}</div>}
    </>}
  </div>;
}
