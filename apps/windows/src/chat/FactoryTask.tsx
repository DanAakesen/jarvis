import { CopyAction } from "../ui/CopyAction";
import { copyTasks, IssueLabels, useTaskLabels } from "../factory/FactoryIssues";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChatCircle } from "@phosphor-icons/react";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { FactoryDelivery } from "./FactoryDelivery";
import { FactoryState, useFactoryRefresh, useLastAvailable } from "./FactoryReadStatus";
import { useFactoryOverview } from "../factory/DeliveryOverview";
import { freshLabel, freshness, keepFailure, toneNames, waitingFor, type Failure } from "../factory/overview";
import { sampleControl, sampleCreate, sampleDetail, samplePolicy, titleCase } from "./factory-data";
import type { Job, JobDetail, Project } from "./factory-data";
import { advice, agentRunning, type Delivery } from "../factory/delivery";

import {taskChoices,taskOverrides,type SettingsReport} from "../ui/settings-fields";
const sampleModels = (): SettingsReport => ({settings:{},options:{roles:{}},credentials:[]});
const validModels = (v: SettingsReport) => !!v?.settings && !!v.options?.roles;
const errorText = (e: unknown) => e instanceof Error ? e.message : "The request could not be verified.";

export function FactoryCreate({ project, account, onCreated, onPolicySaved }: { project: Project; account: string | null; onCreated: (id: string) => void; onPolicySaved: () => void }) {
  const [title, setTitle] = useState(""), [request, setRequest] = useState(""), [agent, setAgent] = useState(project.default_agent);
  const [model, setModel] = useState(""), [reason, setReason] = useState(""), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const last = useRef({ key: "", id: "" }), pending = useRef(false);
  const catalog = useWorkspaceRead(account, "settings", {fresh:true}, sampleModels, validModels);
  const report = catalog.error ? undefined : catalog.data;
  const {models,efforts}=taskChoices(report,agent,model);
  const outdated=!!(model&&!models.includes(model)||reason&&!efforts.includes(reason));
  useEffect(()=>window.jarvisWindow?.onWorkspaceEvent(e=>{
    if(e.type==="settings_changed")catalog.refresh();
  }),[account]);
  async function submit() {
    if (pending.current || !title.trim() || !request.trim() || (catalog.loading && (model || reason))) return;
    pending.current = true; setBusy(true); setError("");
    try {
      const fields = { projectId: project.id, title: title.trim(), request: request.trim(), agent, ...taskOverrides(report,agent,model,reason) };
      const key = JSON.stringify(fields);
      if (last.current.key !== key) last.current = { key, id: crypto.randomUUID() };
      const body = { ...fields, submissionId: last.current.id };
      const job = window.jarvisWindow ? await window.jarvisWindow.workspace<Job>("createFactoryTask", body) : sampleCreate(body);
      if (!job?.id || job.projectId !== project.id) throw Error("The new task could not be verified.");
      onCreated(job.id);
    } catch (e) { setError(errorText(e)); } finally { pending.current = false; setBusy(false); }
  }
  async function savePolicy(policy: string) {
    if (pending.current || policy === project.policy) return;
    pending.current = true; setBusy(true); setError("");
    try {
      const receipt = window.jarvisWindow ? await window.jarvisWindow.workspace<Project>("factoryPolicy", { id: project.id, policy }) : samplePolicy(project.id, policy);
      if (receipt?.id !== project.id || receipt.policy !== policy) throw Error("The project policy could not be verified.");
      onPolicySaved();
    } catch (e) { setError(errorText(e)); } finally { pending.current = false; setBusy(false); }
  }
  return <form className="jv-panel jv-fac-form" onSubmit={e => { e.preventDefault(); void submit(); }}>
    <header className="jv-panel__head"><h2>New task</h2><span className="jv-sub">{project.repo}</span></header>
    <fieldset className="jv-panel__body jv-scroll" disabled={busy}>
      <label className="jv-label">Title<span className="jv-field"><input autoFocus value={title} required maxLength={200} onChange={e => setTitle(e.target.value)} /></span></label>
      <label className="jv-label">Request<textarea className="jv-fac-area" rows={6} value={request} required maxLength={50000} onChange={e => setRequest(e.target.value)} /></label>
      <label className="jv-label">Agent<select className="jv-select" value={agent} onChange={e => {setAgent(e.target.value);setModel("");setReason("");}}><option value="codex">Codex</option><option value="copilot">Copilot</option></select></label>
      <details className="jv-more"><summary>Model and project settings</summary><div className="jv-fac-fields">
        <label className="jv-label">Model<select className="jv-select" value={model} disabled={!models.length&&!model} onChange={e=>{setModel(e.target.value);setReason("");}}>
          <option value="">Project default</option>
          {model&&!models.includes(model)&&<option disabled value={model}>{model} (unavailable)</option>}
          {models.map(id=><option key={id} value={id}>{id}</option>)}
        </select></label>
        <label className="jv-label">Reasoning<select className="jv-select" value={reason} disabled={!efforts.length&&!reason} onChange={e=>setReason(e.target.value)}>
          <option value="">Project default</option>
          {reason&&!efforts.includes(reason)&&<option disabled value={reason}>{reason} (unavailable)</option>}
          {efforts.map(v=><option key={v}>{v}</option>)}
        </select></label>
        {catalog.error&&<p role="alert">{catalog.error} <button type="button" className="jv-btn jv-btn--sm" onClick={catalog.refresh}>Retry</button></p>}
        {outdated&&<p role="alert">Review the unavailable model or reasoning choice.</p>}
        <label className="jv-label">Project completion policy<select className="jv-select" value={project.policy} onChange={e => void savePolicy(e.target.value)}><option value="deliver_pr">Deliver pull request</option><option value="complete_without_deployment">Complete without deployment</option></select></label>
      </div></details>
      {error && <p className="jv-fac-note is-bad" role="alert">{error}</p>}
    </fieldset>
    <footer className="jv-panel__foot"><span className="jv-grow" /><button type="submit" className={"jv-btn jv-btn--sm jv-btn--primary" + (busy ? " is-busy" : "")} disabled={busy || outdated || (catalog.loading&&!!(model||reason)) || !title.trim() || !request.trim()}>Create task</button></footer>
  </form>;
}

type Conflict = { conflict: { error: string; reason?: string; confirmationRequired?: boolean } };
/** The controls a task offers. Start again exists only when the server's report says the agent can be started again. */
export function controls(task: Job, status?: Delivery | null): string[] { return [...(status?.canStartAgain ? ["start_again"] : []), ...stateControls(task)]; }
function stateControls(task: Job) {
  const expired = task.latestSessionEndReason === "idle_expired";
  switch (task.state) {
    case "Ready": return ["cancel"];
    case "Running": return ["steer", "pause", ...(expired ? ["recover"] : []), "cancel"];
    case "Paused": return ["resume", "cancel"];
    case "NeedsAttention": return [...(expired || task.latestSessionEndReason === "crashed" ? ["recover"] : !task.latestSessionEndReason && task.attemptCount > 0 ? ["retry"] : []), "cancel"];
    default: return [];
  }
}
/** The words on an action. Cancel says what it cancels: the task, not the dialog. */
export const actionName = (action: string) => action === "cancel" ? "Cancel task" : titleCase(action);
/** Asked before a task is cancelled. Cancel stops the agent and nothing else; what it left on GitHub is the owner's to clean up. */
export const cancelAsk = "Cancel this task? This stops the agent only. It never closes the GitHub issue and never deletes the branch.";
/** The time fact of a task: how long it has run while an agent works, how long it ran once finished, otherwise when it started. */
function timing(task: Job): [string, string] {
  const from = task.startedAt ? Date.parse(task.startedAt) : NaN, to = task.finishedAt ? Date.parse(task.finishedAt) : NaN;
  if (Number.isNaN(from)) return ["Running", ""];
  if (Number.isNaN(to) && !agentRunning(task) && task.state !== "PauseRequested") return ["Started", stamp(task.startedAt!)];
  const minutes = Math.max(0, Math.round(((Number.isNaN(to) ? Date.now() : to) - from) / 60000));
  return [Number.isNaN(to) ? "Running" : "Ran", minutes < 60 ? minutes + " min" : Math.floor(minutes / 60) + " h " + minutes % 60 + " min"];
}
/** A task state as words: "Needs attention". */
export const stateName = (state: string) => titleCase(state).replace(/ [A-Z]/g, letter => letter.toLowerCase());
const compact = (n: number) => n >= 1000 ? Math.round(n / 1000).toLocaleString() + "k" : String(n);
const stamp = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
export const stateTone = (state: string) => state === "Running" || state === "PauseRequested" ? "working" : state === "Done" ? "done" : state === "Queued" ? "queued" : "idle";

/** One task: its facts, the delivery rail, the request, the event stream and every control the task's state allows.
 *  With onOpen it is the Floor's side panel and offers to open the task in full. */
export function FactoryDetail({ account, id, onOpen, ask, shared }: { account: string | null; id: string; onOpen?: () => void; ask?: { action: string; n: number }; shared?: ReturnType<typeof useFactoryOverview> }) {
  const [offset, setOffset] = useState(0), [message, setMessage] = useState(""), [error, setError] = useState("");
  const [choice, setChoice] = useState<{ action: string; message: string; explanation: string } | null>(null), [busy, setBusy] = useState(false);
  const hold = useRef(false), [status, setStatus] = useState<Delivery | null>();
  const preview = useCallback(() => { const t = sampleDetail(id); return { ...t, events: t.events.slice(offset, offset + 100) }; }, [id, offset]);
  const valid = useCallback((t: JobDetail) => t?.id === id && Array.isArray(t.events) && Array.isArray(t.usage), [id]);
  const read = useLastAvailable(useWorkspaceRead(account, "factoryTask", { id, eventLimit: "100", eventOffset: String(offset) }, preview, valid));
  useFactoryRefresh(read.refresh);
  // The Floor hands over the overview it already reads; the full task page reads it here.
  const own = useFactoryOverview(account, read.data?.projectId ?? "0", !shared && !!read.data);
  const overview = shared ?? own;
  // With no report to hold on to, the failure is remembered here, so a retry does not read as "nothing to decide".
  const failure = useRef<Failure>(null);
  failure.current = keepFailure(failure.current, overview);
  async function run(action: string, text: string, confirm = false) {
    if (hold.current) return;
    hold.current = true; setBusy(true); setError(""); setChoice(null);
    try {
      const data = window.jarvisWindow ? await window.jarvisWindow.workspace<Job | Conflict>(action === "retry" ? "factoryRetry" : "factoryControl", action === "retry" ? { id } : { id, action, message: text, confirm }) : sampleControl(id, action, text);
      if ("conflict" in data) {
        if (data.conflict.confirmationRequired) { setChoice({ action, message: text, explanation: data.conflict.error }); return; }
        throw Error(data.conflict.error);
      }
      if (data.id !== id) throw Error("The updated task could not be verified.");
      if (action === "steer") setMessage("");
      setOffset(0);
    } catch (e) { setError(errorText(e)); } finally { read.refresh(); own.refresh(); window.dispatchEvent(new Event("jarvis-factory-changed")); hold.current = false; setBusy(false); }
  }
  // Cancel asks first, like every action that cannot be taken back. Start again is asked by the server, which says that it starts a paid run.
  const begin = (action: string, text = "") => action === "cancel" ? setChoice({ action, message: "", explanation: cancelAsk }) : void run(action, text);
  // An action chosen from a row's menu on the Floor.
  useEffect(() => { if (ask) begin(ask.action); }, [ask?.n]);
  const task = read.data, actions = task ? controls(task, status) : [];
  const waiting = task && waitingFor(overview.data, task);
  // The client's own words are used only when the delivery report could not be read.
  const stuck = task && status === null && waiting?.tone !== "test" ? advice(task, null) : null;
  useEffect(() => { window.dispatchEvent(new Event("jarvis-factory-visible")); }, [task?.id, task?.issueNumber]);
  const { labels, loading } = useTaskLabels(account, task?.projectId ?? "", task ? [task] : undefined);
  if (!task) return <section className="jv-panel jv-ftask" aria-label="Task"><FactoryState read={read} what="the task" /></section>;
  const usage = task.usageSummary, tokens = usage ? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) : 0;
  const facts = [["Agent", titleCase(task.agent)], timing(task), ["Branch", task.branch], ["Pull request", task.pullRequest ? "#" + task.pullRequest.number : ""], ["Attempts", String(task.attemptCount)],
    ["Tokens", tokens ? compact(tokens) : ""], ["Cost", usage?.costDkk != null ? usage.costDkk.toLocaleString(undefined, { style: "currency", currency: "DKK" }) : ""]].filter(([, value]) => value);
  const steer = actions.includes("steer");
  const decision = waiting?.tone === "needs_dan";
  const unavailable = !overview.data && !!failure.current;
  const lastRead = overview.data && freshness(overview.data, !!overview.error) ? freshLabel(overview.data, !!overview.error, !window.jarvisWindow) : "";
  // A Running task whose agent session has ended is not shown as running, and a task waiting for a test is not shown as worked on.
  const testing = waiting?.tone === "test", ended = task.state === "Running" && !agentRunning(task), live = agentRunning(task) && !testing;
  return <article className="jv-panel jv-ftask" aria-label={"Task " + task.title} data-factory-task={task.id} data-focused-issue={task.issueNumber}>
    <header className="jv-panel__head">{task.issueNumber ? <span className="jv-sub jv-num">#{task.issueNumber}</span> : null}<h2 className="jv-trunc" title={task.title}>{task.title}</h2><span className="jv-grow" />
      {/* The record of a finished agent ("Needs attention", "Session ended") would read as a failure of work that only waits for a test. */}
      {!testing && <span className={"jv-status jv-status--" + (ended ? "idle" : stateTone(task.state)) + (live ? " jv-status--live" : "")}><i className="jv-led" />{ended ? "Session ended" : stateName(task.state)}</span>}
      <CopyAction label="Factory task" disabled={loading} value={() => copyTasks([task], labels)} />
      {onOpen && <button type="button" className="jv-btn jv-btn--sm" aria-label="Open the task in full" onClick={onOpen}>Open</button>}</header>
    <div className="jv-fac-facts">{facts.map(([name, value]) => <div key={name}><span>{name}</span><b className={name === "Branch" ? "jv-mono" : undefined}>{value}</b></div>)}
      {task.issueNumber && <div><span>Labels</span>{loading ? "…" : <IssueLabels labels={labels(task)} />}</div>}</div>
    <div className="jv-ftask__body jv-scroll">
      {read.error && <FactoryState read={read} what="the task" />}
      {(waiting || unavailable || lastRead || overview.labelsError) && <section className="jv-ftask__part" aria-label={waiting ? "Needs you" : "Decision status"}>
        <div className="jv-row jv-wrap"><span className={"jv-status jv-status--" + (decision ? "decision" : waiting?.tone === "test" ? "test" : "idle")} title={failure.current?.error ?? overview.labelsError}><i className="jv-led" />{waiting ? toneNames[waiting.tone] : unavailable ? "Decision status unavailable" : overview.labelsError ? "Test status unavailable" : "No decision open"}</span>
          {lastRead && <span className="jv-fresh is-stale">{lastRead}</span>}
          {(unavailable || lastRead || overview.labelsError) && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" aria-label="Retry decision status" disabled={overview.loading} onClick={overview.refresh}>Retry</button>}</div>
        {waiting && <p>{testing && waiting.rollout?.status === "failed" ? waiting.headline + ". " : ""}{waiting.action}</p>}</section>}
      {stuck && <section className="jv-ftask__part jv-ftask__stuck" aria-label="What happened"><h3>{stuck.headline}</h3><p className="jv-muted">{stuck.text}</p>
        <div className="jv-row">{actions.filter(action => action !== "steer").map(action => <button type="button" key={action} className={"jv-btn jv-btn--sm" + (action === "cancel" ? " jv-btn--danger" : " jv-btn--primary")} disabled={busy || !!choice}
          onClick={() => begin(action)}>{actionName(action)}</button>)}</div></section>}
      <FactoryDelivery key={task.id} account={account} id={task.id} decision={decision} onStatus={setStatus} />
      <section className="jv-ftask__part"><h3>Request</h3><p className="jv-request">{task.request}</p>{task.activity && <p className={live ? "jv-wait" : "jv-muted"}>{task.activity}</p>}</section>
      <section className="jv-ftask__part"><h3>Activity</h3>
        {task.events.length ? <div className="jv-log">{task.events.map(e => [<time key={e.id + "t"} dateTime={e.at} title={new Date(e.at).toLocaleString()}>{stamp(e.at)}</time>, <em key={e.id + "s"}>{titleCase(e.source).toLowerCase()}</em>, <span key={e.id} title={e.summary || titleCase(e.type)}>{e.summary || titleCase(e.type)}</span>])}</div> : <p className="jv-faint">No events in this page.</p>}
        {(offset > 0 || task.events.length === 100) && <div className="jv-row"><button type="button" className="jv-btn jv-btn--sm" disabled={!offset} onClick={() => setOffset(offset - 100)}>Previous events</button><button type="button" className="jv-btn jv-btn--sm" disabled={task.events.length !== 100 || offset >= 10000} onClick={() => setOffset(offset + 100)}>Next events</button></div>}
      </section>
      {!!task.usage.length && <details className="jv-more jv-ftask__part"><summary>Usage</summary><table className="jv-table"><tbody>{task.usage.map((u, i) => <tr key={u.id ?? i}><td>{titleCase(u.source)}</td><td className="is-num">{u.quantity.toLocaleString()} {titleCase(u.metric).toLowerCase()}</td>
        <td className="is-num">{u.costDkk != null ? (u.estimated ? "≈ " : "") + u.costDkk.toLocaleString(undefined, { style: "currency", currency: "DKK" }) : "–"}</td></tr>)}</tbody></table></details>}
    </div>
    {choice && <div className="jv-confirm" role="group" aria-label="Confirm action"><p>{choice.explanation}</p><button type="button" className="jv-btn jv-btn--sm jv-btn--primary" onClick={() => void run(choice.action, choice.message, true)}>{choice.action === "cancel" ? "Cancel task" : "Confirm " + actionName(choice.action).toLowerCase()}</button><button type="button" className="jv-btn jv-btn--sm" onClick={() => setChoice(null)}>Go back</button></div>}
    {error && <p className="jv-fac-note is-bad" role="alert">{error}</p>}
    {actions.length > 0 && <footer className="jv-panel__foot jv-ftask__foot">
      {steer ? <label className="jv-field jv-grow"><ChatCircle size={14} aria-hidden="true" /><textarea rows={1} aria-label="Steer task" placeholder="Steer this task" value={message} maxLength={65536} disabled={busy || !!choice} onChange={e => setMessage(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (message.trim()) void run("steer", message.trim()); } }} /></label> : <span className="jv-grow" />}
      {actions.map(action => <button type="button" key={action} className={"jv-btn jv-btn--sm" + (action === "cancel" ? " jv-btn--danger" : "")} disabled={busy || !!choice || action === "steer" && !message.trim()} onClick={() => begin(action, message.trim())}>{actionName(action)}</button>)}
    </footer>}
  </article>;
}
