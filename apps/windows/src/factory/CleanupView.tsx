import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Broom, Check } from "@phosphor-icons/react";
import { PageReadContext, useWorkspaceRead } from "../ui/useWorkspaceRead";
import { FactoryState, useFactoryRefresh, useTick } from "../chat/FactoryReadStatus";
import { refreshDim, refreshLine } from "../design/Loading";
import type { Project } from "../chat/factory-data";
import { GitHubActions } from "./GitHubActions";
import { cleanupOffers, stillInBatch, bulkAsk, bulkKinds, bulkLabel, knownActions, validActionResult, type ActionResult, type GitHubAction } from "./github-actions.mjs";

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
  const [chosen, setChosen] = useState<string[]>([]), [busy, setBusy] = useState(false), [result, setResult] = useState<{ text: string; bad: boolean } | null>(null);
  const selection = useMemo(() => ({ reads, account, projectId: project.id, repo: project.repo, chosen, evidence }),
    [reads, account, project.id, project.repo, chosen, evidence]);
  type Batch = { selection: typeof selection; kind: GitHubAction; list: ReturnType<typeof cleanupOffers> };
  const [question, setAsk] = useState<Batch | null>(null);
  const ask = question?.selection === selection ? question : null;
  const active = useRef<typeof selection | null>(null), armed = useRef<Batch | null>(null), hold = useRef<Batch | null>(null);
  useLayoutEffect(() => {
    setBusy(false); setResult(null); setChosen([]);
    return () => { hold.current = null; };
  }, [reads, account, project.id, project.repo]);
  useLayoutEffect(() => {
    active.current = selection;
    setAsk(null);
    return () => { active.current = null; armed.current = null; };
  }, [selection]);
  const items = data?.items ?? [], picked = items.filter(item => chosen.includes(item.taskId));
  const offered = (kind: GitHubAction) => cleanupOffers(kind, project, items, chosen);
  function choose(ids: string[]) {
    if (hold.current || active.current !== selection) return;
    armed.current = null; setAsk(null); setResult(null); setChosen(ids);
  }
  function begin(kind: GitHubAction) {
    if (hold.current || armed.current || active.current !== selection || !isCurrent()) return;
    const batch = { selection, kind, list: offered(kind) };
    if (!batch.list.length) return;
    armed.current = batch; setAsk(batch); setResult(null);
  }
  async function run(batch: Batch) {
    if (hold.current || armed.current !== batch || active.current !== batch.selection || !isCurrent()) return;
    armed.current = null; hold.current = batch; setBusy(true); setResult(null);
    const { kind, list } = batch, api = window.jarvisWindow, session = reads.sessionRevision;
    const current = () => hold.current === batch && session === reads.sessionRevision;
    const failed: string[] = [], skipped: string[] = [];
    let done = 0, limited = false, revision = reads.factoryRevision;
    try {
      for (const offer of list) {
        if (!current()) return;
        // A refresh may have started while the previous action was on GitHub. Join it,
        // or recheck immediately if an event expired the list before its scheduled refresh.
        if (api && !limited) {
          const pending = reads.pending(slot);
          if (pending) await pending.catch(() => {});
          else if (revision !== reads.factoryRevision && !reads.isCurrent(slot, reads.peek(slot, valid))) {
            await reads.read(slot, () => api.workspace<Cleanup>("factoryCleanup", { project: project.id }), valid).catch(() => {});
          }
          revision = reads.factoryRevision;
        }
        if (!current()) return;
        const latest = api ? reads.peek(slot, valid) : evidence;
        const name = offer.label + " (task " + offer.taskId + ")";
        if (limited || !latest || latest.stale || (api && !reads.isCurrent(slot, latest)) || !stillInBatch(kind, offer, latest.items)) {
          skipped.push(name);
          continue;
        }
        try {
          const answer = api ? await api.workspace<ActionResult | Refused>("factoryGithubAction", { id: offer.taskId, kind, confirmed: true }) : { action: kind, status: "sample", changed: false };
          if ("refused" in answer) {
            failed.push(name + ": " + (answer.refused.message || "GitHub refused (" + answer.refused.status + ")"));
            limited = answer.refused.status === 429;
          } else if (api && !validActionResult(answer, kind)) failed.push(name + ": the result could not be verified");
          else done++;
        } catch (e) { failed.push(name + ": " + (e instanceof Error ? e.message : "could not be verified")); }
      }
      if (!current()) return;
      if (skipped.length) failed.push("Not run" + (limited ? " after GitHub asked to slow down" : " because the actions could not be verified") + ": " + skipped.join(", "));
      setResult({ bad: failed.length > 0, text: (api ? bulkLabel(kind, list.length) + ": " + done + " of " + list.length + " done." : "Sample data: nothing was changed.") + (failed.length ? " " + failed.join(" · ") : "") });
      window.dispatchEvent(new Event("jarvis-factory-changed"));
    } finally {
      if (hold.current === batch) {
        hold.current = null; setBusy(false); setAsk(null); setChosen([]);
      }
    }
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
            onClick={() => choose(picked.length === items.length ? [] : items.map(item => item.taskId))}><Check size={12} weight="bold" aria-hidden="true" /></button>
          <span className="jv-sub">{picked.length ? picked.length + " selected" : "Select tasks to clean up several at once"}</span><span className="jv-grow" />
          {bulkKinds.map(kind => { const count = offered(kind).length; return count > 0 && <button type="button" key={kind} className={"jv-btn jv-btn--sm" + (kind === "delete_branch" ? " jv-btn--danger" : "")} disabled={!evidence || busy || !!ask}
            onClick={() => begin(kind)}>{bulkLabel(kind, count)}</button>; })}
        </div>}
        {ask && evidence && <div className="jv-confirm" role="group" aria-label={"Confirm: " + bulkLabel(ask.kind, ask.list.length)}><p>{bulkAsk(ask.kind, ask.list.map(offer => offer.target))}</p>
          <button type="button" className={"jv-btn jv-btn--sm " + (ask.kind === "delete_branch" ? "jv-btn--danger" : "jv-btn--primary")} disabled={busy} onClick={() => void run(ask)}>{busy ? "Working…" : bulkLabel(ask.kind, ask.list.length)}</button>
          <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={() => { armed.current = null; setAsk(null); }}>Go back</button></div>}
        {result && <p className={"jv-fac-note" + (result.bad ? " is-bad" : "")} role={result.bad ? "alert" : "status"}>{result.text}</p>}
      </div>}
      {data.items.map(item => <article key={item.taskId} className={"jv-clean__row" + (chosen.includes(item.taskId) ? " is-picked" : "")} aria-label={item.title}>
        <div className="jv-row">{items.length > 1 && <button type="button" className="jv-check" role="checkbox" aria-checked={chosen.includes(item.taskId)} aria-label={"Select " + item.title} disabled={busy} onClick={() => choose(chosen.includes(item.taskId) ? chosen.filter(id => id !== item.taskId) : [...chosen, item.taskId])}><Check size={12} weight="bold" aria-hidden="true" /></button>}<button type="button" className="jv-link jv-trunc" title="Open the task" onClick={() => onOpen(item.taskId)}>{item.issue ? "#" + item.issue.number + " " : ""}{item.title}</button><span className="jv-grow" />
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
