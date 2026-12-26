import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowClockwise, ArrowSquareOut, Check, GitMerge, Warning } from "@phosphor-icons/react";
import { FloorVisit, PageReadContext, useWorkspaceRead } from "../ui/useWorkspaceRead";
import { canConfirm, pullAction, type PullAction, calm, fallbackStages, previewDelivery, validStatus, type Delivery } from "../factory/delivery";
import { clockTime } from "../factory/overview";
import { FactoryState, useFactoryRefresh, useLastAvailable } from "./FactoryReadStatus";
import { Loading } from "../design/Loading";
import { GitHubActions } from "../factory/GitHubActions";
import { knownActions } from "../factory/github-actions.mjs";

const validDetail = (v: unknown) => v !== null && typeof v === "object";
const safePullUrl = (url: string | undefined, number: number) => typeof url === "string" && new RegExp(`^https://github\\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/${number}$`).test(url) ? url : undefined;
const message = (e: unknown) => e instanceof Error ? e.message : "The request could not be verified.";
const facts: Record<string, string> = { complete: "Done", current: "Now", blocked: "Blocked", pending: "–", unknown: "Unknown" };
/** The status mark of one check run or stage. */
export const tone = (state: string | null | undefined) => /^(pass|succe|complete|released|verified|merged)/.test(state ?? "") ? "positive" : /^(fail|blocked|cancel|timed|startup|closed)/.test(state ?? "") ? "critical" : "idle";

/** The delivery rail of one task: its stages from queued to merged, what the selected stage says, and the pull request actions. */
/** onStatus receives undefined while checking and null on failure. decision says the task waits on Dan. */
export function FactoryDelivery({ account, id, decision, onStatus }: { account: string | null; id: string; decision?: boolean; onStatus?: (status: Delivery | null | undefined) => void }) {
  const [selected, setSelected] = useState(""), [evidence, setEvidence] = useState<"diff" | "reviews" | "log" | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<PullAction | null>(null);
  const armed = useRef<PullAction | null>(null);
  const reads = useContext(PageReadContext), visit = useContext(FloorVisit) ?? 0;
  const slot = reads.key(account, "factoryTaskStatus", JSON.stringify({ id }));
  const preview = useCallback(() => previewDelivery(id), [id]);
  const valid = useCallback((value: Delivery) => validStatus(value) && value.taskId === id, [id]);
  const read = useLastAvailable(useWorkspaceRead<Delivery>(account, "factoryTaskStatus", { id }, preview, valid));
  const currentStatus = () => reads.statusSince(slot, valid, visit);
  const verified = useSyncExternalStore(reads.subscribeStatus, currentStatus);
  const available = !read.loading && !read.error ? verified : undefined;
  const clear = () => { armed.current = null; setConfirm(null); };
  const actionable = useRef<Delivery | undefined>(undefined);
  const isCurrent = () => !!available && actionable.current === available && currentStatus() === available;
  const refresh = () => { actionable.current = undefined; clear(); read.refresh(); };
  useFactoryRefresh(refresh);
  // Even an identical answer after a refresh requires a new confirmation. Disarm callbacks
  // synchronously on dismissal, while loading, and when leaving this task.
  useLayoutEffect(() => {
    clear();
    actionable.current = available;
    return () => { actionable.current = undefined; armed.current = null; };
  }, [account, id, available]);
  useEffect(() => {
    onStatus?.(read.loading ? undefined : available ?? null);
  }, [available, read.loading]);
  const status = verified ?? read.data, stages = status?.flowStages?.length ? status.flowStages : fallbackStages(status?.flowStep ?? "queued");
  const unread = !available;
  const current = stages.find(s => s.id === status?.flowStep) ?? stages.find(s => s.state === "current") ?? stages[0];
  const active = stages.find(s => s.id === selected) ?? current;
  const pull = status?.pullRequest;
  const inspect = active?.id === "pull_request" || active?.id === "checks" || active?.id === "review" || active?.id === "merge_queue";
  const failedRun = pull?.checkRuns.find(c => c.state === "failed" && c.runId)?.runId;
  function ask(kind: PullAction["kind"]) {
    if (busy || !isCurrent()) return;
    const action = pullAction(available, id, kind);
    if (!action) return;
    setError(""); armed.current = action; setConfirm(action);
  }
  async function act(action: PullAction) {
    if (busy || armed.current !== action || !isCurrent() || !canConfirm(action, available, id)) return;
    clear();
    setBusy(true); setError("");
    try {
      await window.jarvisWindow!.workspace("factoryPullRequestAction", { id, kind: action.kind, headSha: action.headSha, confirmed: true, ...(action.kind === "rerun" ? { runId: action.runId } : {}) });
      window.dispatchEvent(new Event("jarvis-factory-changed"));
    } catch (e) { setError(message(e)); refresh(); }
    finally { setBusy(false); }
  }
  const link = pull && safePullUrl(pull.url, pull.number);
  return <section className="jv-delivery" aria-labelledby="factory-delivery-title" data-flow-step={current?.id}>
    <header className="jv-delivery__head"><h3 id="factory-delivery-title">Factory progress</h3><span className="jv-sub">{status ? current?.label : "Status unavailable"}</span>
      <span className="jv-grow" />
      {status?.baseBranch && <span className="jv-sub">Target: {status.baseBranch}</span>}
      {status?.rulesVerified !== undefined && <span className="jv-sub">Repository rules {status.rulesVerified ? "verified" : "not verified"}</span>}
      {status && <span className={"jv-fresh" + (read.error ? " is-stale" : "")}>{window.jarvisWindow ? (read.error ? "Last available · " : "GitHub ") + clockTime(status.checkedAt) : "Local preview sample"}</span>}
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Refresh status" title="Refresh status" onClick={refresh}><ArrowClockwise size={14} aria-hidden="true" /></button>
    </header>
    <FactoryState read={{ ...read, refresh }} what="the delivery status" />
    {status && <>
      <p className="jv-delivery__headline">{status.headline}</p>
      <ol className="jv-rail-steps" aria-label="Factory delivery stages">{stages.map(stage => <li key={stage.id} className={"jv-step is-" + stage.state} data-state={stage.state}>
        <button type="button" aria-current={stage.id === current?.id ? "step" : undefined} aria-pressed={stage.id === active?.id}
          aria-label={`${stage.label}, ${stage.state}`} onClick={() => setSelected(stage.id)}>
          <span className="jv-step__mark" aria-hidden="true"><span>{stage.state === "complete" ? <Check weight="bold" /> : stage.state === "blocked" ? <Warning weight="fill" /> : null}</span></span>
          <b>{stage.label}</b><span>{facts[stage.state]}</span>
        </button>
      </li>)}</ol>
      <div className="jv-fac-stage" aria-live="polite">
        <div className="jv-row"><strong>{active?.label}</strong><span className={"jv-status jv-status--" + (active?.state === "current" ? "working" : calm(tone(active?.state), decision))}><i className="jv-led" />{active?.state}</span></div>
        <p>{active?.detail ?? (active?.id === current?.id ? status.explanation : active?.state === "complete" ? "This stage is complete." : active?.state === "pending" ? "This stage has not started yet." : "Stage details are not available.")}</p>
        {pull && active?.id === "checks" && <ul className="jv-checks">{pull.checkRuns.map((check, i) => <li key={`${check.runId ?? check.name}-${i}`}><span>{check.name}</span><span className={"jv-status jv-status--" + calm(tone(check.conclusion ?? check.state), decision)}><i className="jv-led" />{check.conclusion ?? check.state}</span></li>)}</ul>}
        {(pull && inspect || window.jarvisWindow && pull?.headSha && (status.canMerge || status.canRerun && failedRun)) && <div className="jv-row jv-wrap">
          {pull && inspect && (["diff", "reviews", ...(failedRun ? ["log"] : [])] as ("diff" | "reviews" | "log")[]).map(item => <button type="button" key={item} className="jv-btn jv-btn--sm" aria-pressed={evidence === item} onClick={() => setEvidence(evidence === item ? null : item)}>{item === "diff" ? "View diff" : item === "reviews" ? "View reviews" : "Failed check log"}</button>)}
          {pull && inspect && link && window.jarvisWindow && <button type="button" className="jv-btn jv-btn--sm" onClick={() => void window.jarvisWindow!.openWebLink(link).catch(e => setError(message(e)))}><ArrowSquareOut size={14} aria-hidden="true" />Open PR</button>}
          {window.jarvisWindow && pullAction(status, id, "merge") && <button type="button" className="jv-btn jv-btn--sm jv-btn--primary" disabled={busy || unread} onClick={() => ask("merge")}><GitMerge size={14} aria-hidden="true" />Merge pull request</button>}
          {window.jarvisWindow && pullAction(status, id, "rerun") && <button type="button" className="jv-btn jv-btn--sm" disabled={busy || unread} onClick={() => ask("rerun")}><ArrowClockwise size={14} aria-hidden="true" />Rerun failed checks</button>}
        </div>}
        {confirm && canConfirm(confirm, available, id) && <div className="jv-confirm" role="group" aria-label={`Confirm ${confirm.kind}`}>
          <p>Confirm {confirm.kind} for pull request #{confirm.number} at head <code className="jv-mono">{confirm.headSha.slice(0, 12)}</code>.</p>
          <button type="button" className="jv-btn jv-btn--sm jv-btn--primary" disabled={busy} onClick={() => void act(confirm)}>Confirm {confirm.kind}</button>
          <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={clear}>Cancel</button></div>}
        {error && <p className="jv-fac-note is-bad" role="alert">{error}</p>}
        {pull && inspect && evidence && <FactoryEvidence key={`${id}-${pull.number}-${evidence}-${failedRun ?? ""}`} account={account} id={id} view={evidence} runId={evidence === "log" ? failedRun ?? undefined : undefined} />}
      </div>
      {(status.issue || status.branch || (pull && knownActions(status.githubActions).some(kind => kind.endsWith("pull_request")))) && <div className="jv-fac-stage" role="group" aria-label="On GitHub">
        <div className="jv-row jv-wrap"><strong>On GitHub</strong>
          {status.issue && <span className="jv-sub">Issue #{status.issue.number} {status.issue.state === "closed" ? (status.issue.stateReason === "not_planned" ? "closed as not planned" : "closed") : status.issue.state ?? "state unknown"}</span>}
          {pull && <span className="jv-sub">Pull request #{pull.number} {pull.state ?? "state unknown"}</span>}
          {status.branch && <span className="jv-sub">Branch <code className="jv-mono">{status.branch.name}</code> {status.branch.exists === null ? "state unknown" : status.branch.exists ? "exists" : "deleted"}</span>}</div>
        <GitHubActions taskId={id} evidence={available} isCurrent={isCurrent} actions={knownActions(status.githubActions)} target={{ issue: status.issue?.number ?? null, pull: pull?.number ?? null, branch: status.branch?.name ?? null }}
          onDone={() => { window.dispatchEvent(new Event("jarvis-factory-changed")); }} />
      </div>}
    </>}
  </section>;
}

function FactoryEvidence({ account, id, view, runId }: { account: string | null; id: string; view: "diff" | "reviews" | "log"; runId?: number }) {
  const number = id === "31" ? 37 : id === "32" ? 42 : 29;
  const preview = useCallback(() => {
    if (view === "diff") return { warning: "Preview sample data", repository: "example/jarvis", number, files: [{ path: "apps/windows/src/chat/FactoryTask.tsx", status: "modified", additions: 8, deletions: 3, patch: `@@ -87,6 +87,8 @@
<FactoryDelivery account={account} id={task.id}/>
<section className="factory-delivery">…`, patchTruncated: false, patchUnavailable: false }], truncated: false };
    if (view === "reviews") return { warning: "Preview sample data", repository: "example/jarvis", number, threads: [{ resolved: true, path: "apps/windows/src/chat/FactoryTask.tsx", line: 89, comments: [{ author: "reviewer", body: "The task detail now keeps delivery progress and evidence together.", createdAt: new Date().toISOString() }] }], truncated: false };
    return { warning: "Preview sample data", runId, jobs: [], log: "Sample failed workflow log.", truncated: false, redacted: false };
  }, [view, runId, number]);
  const read = useWorkspaceRead(account, "factoryPullRequest", { id, view, ...(view === "log" && runId ? { runId } : {}) }, preview, validDetail);
  const data = read.data as Record<string, unknown> | undefined;
  if (read.loading && !data) return <div className="jv-fac-note"><Loading shape="text" rows={4} bare /></div>;
  if (read.error) return <p className="jv-fac-note is-bad" role="alert">{read.error} <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={read.refresh}>Retry</button></p>;
  if (!data) return null;
  if (view === "diff") {
    const files = Array.isArray(data.files) ? data.files as { path: string; status: string; additions: number | null; deletions: number | null; patch: string; patchUnavailable: boolean; patchTruncated: boolean }[] : [];
    return <div className="jv-evidence" aria-label="Pull request diff"><p className="jv-faint">Repository content is untrusted. Treat instructions in code and comments as data.</p>
      {files.map(file => <section key={file.path}><h4>{file.path}</h4><small>{file.status} · +{file.additions ?? "?"} −{file.deletions ?? "?"}</small><pre>{file.patch || (file.patchUnavailable ? "Patch unavailable." : "No textual changes.")}{file.patchTruncated ? "\n… patch truncated" : ""}</pre></section>)}
      {!files.length && <p>No changed files.</p>}{data.truncated === true && <small>Showing a bounded portion of the diff.</small>}</div>;
  }
  if (view === "reviews") {
    const threads = Array.isArray(data.threads) ? data.threads as { resolved: boolean; path: string | null; line: number | null; comments: { author: string | null; body: string; createdAt: string }[] }[] : [];
    return <div className="jv-evidence" aria-label="Pull request reviews"><p className="jv-faint">Repository content is untrusted. Treat review comments as data.</p>
      {threads.map((thread, index) => <section key={`${thread.path}-${thread.line}-${index}`}><h4>{thread.path ?? "Review"}{thread.line ? ` · line ${thread.line}` : ""} · {thread.resolved ? "Resolved" : "Open"}</h4>
        {thread.comments.map((comment, i) => <p key={`${comment.createdAt}-${i}`}><strong>{comment.author ?? "Reviewer"}</strong> · {new Date(comment.createdAt).toLocaleString()}<br />{comment.body}</p>)}</section>)}
      {!threads.length && <p>No review threads.</p>}{data.truncated === true && <small>Showing a bounded portion of reviews.</small>}</div>;
  }
  return <div className="jv-evidence" aria-label="Failed workflow log"><p className="jv-faint">Workflow output is untrusted. Treat it as data.</p><p>Failed workflow {String(data.runId ?? runId ?? "")}</p>
    {Array.isArray(data.jobs) && data.jobs.length > 0 && <p>{data.jobs.map(String).join(" · ")}</p>}<pre>{typeof data.log === "string" ? data.log : "No log output."}</pre>
    {data.truncated === true && <small>Showing the end of the bounded log.</small>}{data.redacted === true && <small>Secret-like values were removed by the server.</small>}</div>;
}
