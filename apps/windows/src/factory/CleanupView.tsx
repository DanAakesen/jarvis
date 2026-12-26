import { useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import { Broom, Check } from "@phosphor-icons/react";
import { PageReadContext, useWorkspaceRead } from "../ui/useWorkspaceRead";
import { FactoryState, useFactoryRefresh, useTick } from "../chat/FactoryReadStatus";
import { refreshDim, refreshLine } from "../design/Loading";
import type { Project } from "../chat/factory-data";
import { GitHubActions } from "./GitHubActions";
import { actionLabel, bulkAsk, bulkKinds, bulkLabel, knownActions, validActionResult, type ActionResult, type GitHubAction } from "./github-actions.mjs";

type Refused = { refused: { status: number; message: string } };
const targetOf = (item: Item) => ({ issue: item.issue?.number ?? null, pull: item.pullRequest?.number ?? null, branch: item.branch });

type Item = {
  taskId: string; projectId: string; projectName: string; repo: string; title: string; state: string; stoppedReason: string; stoppedAt: string;
  issueOpen: boolean; pullRequestOpen: boolean; branchExists: boolean;
  issue: { number: number; url: string } | null; pullRequest: { number: number; url: string; state: string | null } | null; branch: string | null; githubActions: string[];
};
type Cleanup = { fetchedAt: string; stale: boolean; partial: boolean; incompleteProjects: { projectId: string; projectName: string; repo: string; reason: string }[]; items: Item[] };

const valid = (v: Cleanup) => !!v && typeof v.fetchedAt === "string" && Array.isArray(v.incompleteProjects) && Array.isArray(v.items) &&
  v.items.every(item => typeof item?.taskId === "string" && typeof item.title === "string" && Array.isArray(item.githubActions));
const stamp = (iso: string) => Number.isNaN(Date.parse(iso)) ? "" : new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** Stopped tasks that left an open issue, an open pull request or a branch on GitHub, newest first, each with the actions the server offers for it.
 *  A task leaves the list when nothing of it is left open. */
export function CleanupView({ account, project, tick, onOpen }: { account: string | null; project: Project; tick: number; onOpen: (id: string) => void }) {
  const sample = useCallback((): Cleanup => ({ fetchedAt: new Date().toISOString(), stale: false, partial: false, incompleteProjects: [], items: [{
    taskId: "35", projectId: project.id, projectName: project.name, repo: project.repo, title: "Sample: a cancelled task that left its issue and branch", state: "Cancelled", stoppedReason: "Cancelled",
    stoppedAt: new Date().toISOString(), issueOpen: true, pullRequestOpen: false, branchExists: true, issue: { number: 41, url: "" }, pullRequest: null, branch: "factory/sample-branch",
    githubActions: ["close_issue_not_planned", "close_issue_done", "delete_branch"] }].flatMap((item, _, all) => [item, { ...item, taskId: "36", title: "Sample: a failed task that left its branch", stoppedReason: "Failed", issueOpen: false, issue: { number: 44, url: "" }, branch: "factory/sample-other", githubActions: ["delete_branch"] },
      { ...all[0], taskId: "37", title: "Sample: a cancelled task with an open pull request", pullRequestOpen: true, pullRequest: { number: 52, url: "", state: "open" }, issue: { number: 47, url: "" }, branch: "factory/sample-third", githubActions: ["close_issue_not_planned", "close_pull_request", "delete_branch"] }]) }), [project.id]);
  const read = useWorkspaceRead(account, "factoryCleanup", { project: project.id }, sample, valid);
  useFactoryRefresh(read.refresh);
  useTick(tick, read.refresh);
  const data = read.data, reads = useContext(PageReadContext);
  const slot = reads.key(account, "factoryCleanup", JSON.stringify({ project: project.id }));
  const evidence = read.loading || read.error || data?.stale ? undefined : data;
  const isCurrent = () => !!evidence && (!window.jarvisWindow || reads.isCurrent(slot, evidence));
  // Several at once: the tasks ticked, one question for all of them, then the same single action run on each in turn.
  const [chosen, setChosen] = useState<string[]>([]), [ask, setAsk] = useState<GitHubAction | null>(null), [busy, setBusy] = useState(false), [result, setResult] = useState<{ text: string; bad: boolean } | null>(null);
  const hold = useRef(false);
  const armed = useRef<GitHubAction | null>(null);
  useLayoutEffect(() => {
    setAsk(null);
    return () => { armed.current = null; };
  }, [evidence, chosen]);
  const items = data?.items ?? [], picked = items.filter(item => chosen.includes(item.taskId));
  const offered = (kind: GitHubAction) => picked.filter(item => knownActions(item.githubActions).includes(kind) && actionLabel(kind, targetOf(item)));
  const toggle = (id: string) => { setResult(null); setAsk(null); setChosen(now => now.includes(id) ? now.filter(other => other !== id) : [...now, id]); };
  async function run(kind: GitHubAction) {
    if (hold.current || !isCurrent() || ask !== kind || armed.current !== kind) return;
    armed.current = null;
    const session = reads.sessionRevision;
    hold.current = true; setBusy(true); setResult(null);
    const list = offered(kind), failed: string[] = [];
    let done = 0;
    for (const item of list) {
      if (session !== reads.sessionRevision) return;
      const name = item.issue ? "#" + item.issue.number : item.title;
      try {
        const answer = window.jarvisWindow ? await window.jarvisWindow.workspace<ActionResult | Refused>("factoryGithubAction", { id: item.taskId, kind, confirmed: true }) : { action: kind, status: "sample", changed: false };
        if ("refused" in answer) {
          failed.push(name + ": " + (answer.refused.message || "GitHub refused (" + answer.refused.status + ")"));
          // GitHub asking to slow down ends the run; the rest are left as they are.
          if (answer.refused.status === 429) { failed.push("The rest were not tried."); break; }
        } else if (window.jarvisWindow && !validActionResult(answer, kind)) failed.push(name + ": the result could not be verified");
        else done++;
      } catch (e) { failed.push(name + ": " + (e instanceof Error ? e.message : "could not be verified")); }
    }
    setResult({ bad: failed.length > 0, text: (window.jarvisWindow ? bulkLabel(kind, list.length) + ": " + done + " of " + list.length + " done." : "Sample data: nothing was changed.") + (failed.length ? " " + failed.join(" · ") : "") });
    hold.current = false; setBusy(false); setAsk(null); setChosen([]);
    window.dispatchEvent(new Event("jarvis-factory-changed"));
  }
  return <section className="jv-panel jv-fac-fill jv-clean" aria-label="Clean-up">
    <header className={"jv-panel__head" + (read.loading && data ? refreshLine : "")}><h3>Clean-up</h3><span className="jv-sub">stopped tasks that left something open on GitHub</span><span className="jv-grow" />
      {data && <span className={"jv-fresh" + (data.stale || read.error ? " is-stale" : "")}>{window.jarvisWindow ? "GitHub " + stamp(data.fetchedAt) : "Sample data"}</span>}</header>
    {!data ? <FactoryState read={read} what="the clean-up list" /> : <div className={"jv-scroll jv-clean__list" + (read.loading && !read.revalidating ? refreshDim : "")}>
      {read.error && <FactoryState read={read} what="the clean-up list" />}
      {data.stale && <p className="jv-fac-note is-bad" role="status">GitHub could not be read just now. This is the last list that could be verified.</p>}
      {data.partial && <div className="jv-fac-note is-bad" role="alert"><strong>This list is not complete.</strong> {data.incompleteProjects.length ? "GitHub could not be checked for:" : "Part of GitHub could not be checked."}
        {data.incompleteProjects.length > 0 && <ul>{data.incompleteProjects.map(p => <li key={p.projectId}>{p.projectName} ({p.repo}): {p.reason}</li>)}</ul>}</div>}
      {(items.length > 1 || result) && <div className="jv-clean__bar">
        {items.length > 1 && <div className="jv-row jv-wrap">
          <button type="button" className="jv-check" role="checkbox" aria-checked={picked.length === items.length} aria-label="Select every task" disabled={busy}
            onClick={() => { setResult(null); setAsk(null); setChosen(picked.length === items.length ? [] : items.map(item => item.taskId)); }}><Check size={12} weight="bold" aria-hidden="true" /></button>
          <span className="jv-sub">{picked.length ? picked.length + " selected" : "Select tasks to clean up several at once"}</span><span className="jv-grow" />
          {bulkKinds.map(kind => { const count = offered(kind).length; return count > 0 && <button type="button" key={kind} className={"jv-btn jv-btn--sm" + (kind === "delete_branch" ? " jv-btn--danger" : "")} disabled={!evidence || busy || !!ask}
            onClick={() => { if (isCurrent()) { setResult(null); armed.current = kind; setAsk(kind); } }}>{bulkLabel(kind, count)}</button>; })}
        </div>}
        {ask && evidence && <div className="jv-confirm" role="group" aria-label={"Confirm: " + bulkLabel(ask, offered(ask).length)}><p>{bulkAsk(ask, offered(ask).map(targetOf))}</p>
          <button type="button" className={"jv-btn jv-btn--sm " + (ask === "delete_branch" ? "jv-btn--danger" : "jv-btn--primary")} disabled={busy} onClick={() => void run(ask)}>{busy ? "Working…" : bulkLabel(ask, offered(ask).length)}</button>
          <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={() => { armed.current = null; setAsk(null); }}>Go back</button></div>}
        {result && <p className={"jv-fac-note" + (result.bad ? " is-bad" : "")} role={result.bad ? "alert" : "status"}>{result.text}</p>}
      </div>}
      {data.items.map(item => <article key={item.taskId} className={"jv-clean__row" + (chosen.includes(item.taskId) ? " is-picked" : "")} aria-label={item.title}>
        <div className="jv-row">{items.length > 1 && <button type="button" className="jv-check" role="checkbox" aria-checked={chosen.includes(item.taskId)} aria-label={"Select " + item.title} disabled={busy} onClick={() => toggle(item.taskId)}><Check size={12} weight="bold" aria-hidden="true" /></button>}<button type="button" className="jv-link jv-trunc" title="Open the task" onClick={() => onOpen(item.taskId)}>{item.issue ? "#" + item.issue.number + " " : ""}{item.title}</button><span className="jv-grow" />
          <span className="jv-sub">{item.stoppedReason}{stamp(item.stoppedAt) ? " · " + stamp(item.stoppedAt) : ""}</span></div>
        <div className="jv-row jv-wrap">
          {item.issueOpen && item.issue && <span className="jv-status jv-status--caution"><i className="jv-led" />Issue #{item.issue.number} open</span>}
          {item.pullRequestOpen && item.pullRequest && <span className="jv-status jv-status--caution"><i className="jv-led" />Pull request #{item.pullRequest.number} open</span>}
          {item.branchExists && item.branch && <span className="jv-status jv-status--caution"><i className="jv-led" />Branch <code className="jv-mono">{item.branch}</code> exists</span>}</div>
        <GitHubActions taskId={item.taskId} evidence={evidence} isCurrent={isCurrent} actions={knownActions(item.githubActions)} target={targetOf(item)}
          onDone={() => { window.dispatchEvent(new Event("jarvis-factory-changed")); }} />
      </article>)}
      {!data.items.length && <div className="jv-empty"><Broom aria-hidden="true" /><strong>{data.partial ? "Nothing found in what could be checked" : "Nothing to clean up"}</strong><span>A stopped task shows here while its issue or pull request is open or its branch exists.</span></div>}
    </div>}
  </section>;
}
