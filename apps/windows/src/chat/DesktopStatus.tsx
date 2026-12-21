import { usePageState, usePageTopic } from "../design/PageMemory";
import { Fragment, type ReactNode } from "react";
import { ArrowClockwise, CheckCircle } from "@phosphor-icons/react";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { Empty, Failed, Fresh, Loading, clock } from "../design/Widget";
import { refreshDim, refreshLine } from "../design/Loading";
import "../design/status.css";
import { useControl, useControlPart } from "../control/useWorkspaceControl";
import { statusItems } from "../control/workspace-control.mjs";

type Tone = "down" | "degraded" | "unknown" | "ok";
type Check = { id: string; status: Tone; checkedAt: string; details?: Record<string, unknown>; reason?: string; providerCause?: string };
type Mirror = { state: string; lastSuccessAt?: string | null; lastRunAt?: string | null; reason?: string; guardReasons?: string[]; counts?: Record<string, number>; conflictPaths?: string[] };
type Snapshot = { checkedAt: string; entries: Check[]; smoke?: { entries: Check[]; checkedAt: string }; vaultMirror?: Mirror };
const names: Record<string, string> = { database: "Database", "foundry.chat": "Chat", "foundry.voice": "Voice", "foundry.embeddings": "Embeddings", vault_index: "Vault index", vault: "Vault", research: "Research", github_app: "GitHub", google: "Google", pc_bridge: "PC bridge", desktop_app: "Desktop app", runner: "Runner", deployed_commit: "Revision", last_error: "Last error" };
const ranks: Tone[] = ["down", "degraded", "unknown", "ok"];
const labels: Record<Tone, string> = { ok: "Healthy", down: "Down", degraded: "Degraded", unknown: "Unconfirmed" };
const classes: Record<Tone, string> = { ok: "positive", down: "critical", degraded: "caution", unknown: "idle" };
const pretty = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[._-]/g, " ");
const sentence = (s: string) => { const text = pretty(s); return text.charAt(0).toUpperCase() + text.slice(1).toLowerCase(); };
const when = (s: string) => new Date(s).toLocaleString();
const name = (id: string) => names[id] ?? sentence(id);
function valid(r: Snapshot) { const check = (e: Check) => e && typeof e.id === "string" && ranks.includes(e.status) && Number.isFinite(Date.parse(e.checkedAt)); return !!r && Number.isFinite(Date.parse(r.checkedAt)) && Array.isArray(r.entries) && r.entries.length > 0 && r.entries.every(check) && (!r.smoke || Array.isArray(r.smoke.entries) && r.smoke.entries.every(check)); }
function sample(): Snapshot {
  const checkedAt = new Date().toISOString();
  const details = (id: string) => id === "pc_bridge" ? { configured: true, connected: false, reason: "Waiting for the desktop bridge heartbeat" } : id === "deployed_commit" ? { commit: "a1b2c3d4e5f60718" } : id === "last_error" ? { occurredAt: null, recent: false } : { configured: true };
  return {
    checkedAt, entries: Object.keys(names).filter(id => id !== "vault" && id !== "research").map(id => ({ id, checkedAt, status: id === "pc_bridge" ? "degraded" : "ok", details: details(id) })),
    smoke: { checkedAt, entries: ["vault", "foundry.embeddings", "research"].map(id => ({ id, checkedAt, status: "ok" })) },
    vaultMirror: { state: "healthy", lastSuccessAt: checkedAt, lastRunAt: checkedAt, counts: { approved: 0, pushed: 2, writtenBack: 1, conflicts: 0, pendingWriteBack: 0 } },
  };
}
function tone(e: Check): Tone {
  const d = e.details;
  if (d?.runtimeProbe === "runtime" && Date.parse(e.checkedAt) > Date.now() + 30000) return "unknown";
  if (e.status !== "unknown" || !["foundry.chat", "foundry.voice", "foundry.embeddings", "runner"].includes(e.id) || !d || d.configured === false) return e.status;
  if (d.runtimeProbe === "stale") return Date.parse(e.checkedAt) <= Date.now() + 30000 && ranks.includes(d.lastRuntimeStatus as Tone) ? d.lastRuntimeStatus as Tone : "unknown";
  if (d.configured === true && !d.reason && (d.runtimeProbe === "not_run" || d.healthProbe === "not_run" || d.catalogue === "live" && d.deploymentAvailable === true)) return "ok";
  return e.status;
}
/** The one-line reason for a check, from what the check itself reports. Empty when it reports none. */
function reason(e: Check) {
  const d = e.details ?? {};
  const given = e.reason ?? (typeof d.reason === "string" ? d.reason : "");
  if (given) return sentence(given);
  if (d.configured === false) return "Not configured";
  if (e.id === "deployed_commit") return typeof d.commit === "string" ? d.commit.slice(0, 7) + " is live" : "No revision recorded";
  if (e.id === "last_error") return typeof d.occurredAt !== "string" ? "No error recorded" : (d.recent === true ? "Recent error" : "Last error") + (typeof d.route === "string" ? " on " + d.route : "") + (typeof d.statusCode === "number" ? " (" + d.statusCode + ")" : "") + " · " + when(d.occurredAt);
  return "";
}
/** A time the way it is said: the clock today, "Yesterday 06:31", otherwise the day and the clock. The full date is in the title. */
function Moment({ at }: { at: string }) {
  const date = new Date(at), days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86400000);
  const text = days === 0 ? clock(at) : days === 1 ? "Yesterday " + clock(at) : date.toLocaleDateString(undefined, { day: "numeric", month: "short" }) + " " + clock(at);
  return <time dateTime={at} title={when(at)}>{text}</time>;
}
const isMoment = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value));
const fact = (value: string | number | boolean) => typeof value === "boolean" ? (value ? "Yes" : "No") : isMoment(value) ? <Moment at={value} /> : String(value);
/** The check's own figures under names without their punctuation, so a figure is found however the backend spells its name. */
function figures(e: Check) {
  const flat = new Map(Object.entries(e.details ?? {}).map(([k, v]) => [k.toLowerCase().replace(/[^a-z0-9]/g, ""), v]));
  const find = (start: string) => [...flat].find(([k]) => k.startsWith(start))?.[1];
  return { n: (start: string) => { const v = find(start); return typeof v === "number" ? v : undefined; }, t: (start: string) => { const v = find(start); return typeof v === "string" ? v : undefined; }, b: (start: string) => find(start) === true };
}
const count = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);
/** One line that says what the check found, in plain words. It falls back to the check's reason. */
function summary(e: Check): ReactNode {
  const given = reason(e), f = figures(e), proof = f.t("lastevidenceat");
  if (given) return given;
  if (e.id === "database" && f.n("replydeliveryaccepted") !== undefined) return count(f.n("replydeliveryaccepted")!, "reply delivered", "replies delivered") + ", " + (f.n("replydeliveryfailed") ?? 0) + " failed";
  if (e.id === "vault_index" && f.n("notes") !== undefined) return count(f.n("notes")!, "note") + (f.n("embeddingcoverage") !== undefined ? ", " + Math.round(f.n("embeddingcoverage")!) + "% embedded" : "");
  if (e.id === "pc_bridge" || e.id === "desktop_app") return (f.b("connected") ? "Connected" : "Not connected") + (f.b("wakeword") ? ", wake word on" : "");
  if (e.id === "runner" && f.n("activesessions") !== undefined && !proof) return count(f.n("activesessions")!, "active session");
  if (proof && isMoment(proof)) return <>Last proven <Moment at={proof} />{f.t("outcome") ? ", outcome " + f.t("outcome") : ""}</>;
  return e.details?.configured === true ? "Configured" : "";
}
const groups: [string, string[]][] = [["Core", ["database", "deployed_commit", "last_error"]], ["Models", ["foundry.chat", "foundry.voice", "foundry.embeddings"]], ["Vault", ["vault_index", "vault", "mirror", "smoke"]], ["Connections", ["github_app", "google", "pc_bridge", "runner", "research"]]];

function State({ tone: value, children }: { tone: Tone; children?: ReactNode }) {
  return <span className={"jv-status jv-status--" + classes[value]}><i className="jv-sdot" aria-hidden="true" />{children ?? labels[value]}</span>;
}
type Row = { id: string; title: string; tone: Tone; label?: string; line: ReactNode; at?: string | null; detail: () => ReactNode };

/** Service status: one line per check in groups, and everything the chosen check reports beside the list. The count is in the page header. */
export function DesktopStatus({ account }: { account: string | null }) {
  const [issues, setIssues] = usePageState("issues", false), [picked, setPicked] = usePageState("picked", "");
  const read = useWorkspaceRead(account, "status", {}, sample, valid);
  const report = read.data, m = report?.vaultMirror, smoke = report?.smoke;
  const mirror = m ? m.state === "healthy" && m.lastSuccessAt && Date.now() - Date.parse(m.lastSuccessAt) > 1800000 ? "stale" : m.state : "";
  const mirrorTone: Tone = mirror === "healthy" ? "ok" : mirror === "failed" || mirror === "read-error" ? "down" : mirror === "stale" || mirror === "needs-attention" ? "degraded" : "unknown";
  const passed = smoke?.entries.filter(e => tone(e) === "ok").length ?? 0;
  const smokeTone: Tone = !smoke ? "unknown" : smoke.entries.reduce<Tone>((worst, e) => ranks.indexOf(tone(e)) < ranks.indexOf(worst) ? tone(e) : worst, "ok");

  const rows: Row[] = (report?.entries ?? []).map(e => ({
    id: e.id, title: name(e.id), tone: tone(e), line: summary(e), at: e.checkedAt, detail: () => {
      const facts = Object.entries(e.details ?? {}).filter((pair): pair is [string, string | number | boolean] => pair[0] !== "reason" && (typeof pair[1] === "string" || typeof pair[1] === "number" || typeof pair[1] === "boolean"));
      return <div className="jv-dlist"><span>Checked</span><b><Moment at={e.checkedAt} /></b>
        {facts.map(([key, value]) => <Fragment key={key}><span>{sentence(key)}</span><b title={typeof value === "string" && !isMoment(value) ? value : undefined}>{fact(value)}</b></Fragment>)}
        {e.providerCause && <><span>Provider cause</span><b>{sentence(e.providerCause)}</b></>}</div>;
    },
  }));
  if (m) rows.push({
    id: "mirror", title: "Vault mirror", tone: mirrorTone, label: sentence(mirror), at: m.lastSuccessAt ?? m.lastRunAt,
    line: m.reason ? sentence(m.reason) : m.lastSuccessAt ? <>Synced <Moment at={m.lastSuccessAt} />{typeof m.counts?.conflicts === "number" ? ", " + count(m.counts.conflicts, "conflict") : ""}</> : "No successful sync recorded",
    detail: () => <>
      <div className="jv-dlist">
        {m.lastSuccessAt && <><span>Last successful sync</span><b><Moment at={m.lastSuccessAt} /></b></>}
        {m.lastRunAt && <><span>Last run</span><b><Moment at={m.lastRunAt} /></b></>}
        {Object.entries(m.counts ?? {}).filter(([, v]) => typeof v === "number").map(([k, v]) => <Fragment key={k}><span>{sentence(k)}</span><b>{v}</b></Fragment>)}
      </div>
      {m.guardReasons?.map(text => <p className="jv-sub" key={text}>{sentence(text)}</p>)}
      {!!m.conflictPaths?.length && <div className="jv-status-paths"><span className="jv-sub">Conflicts</span>{m.conflictPaths.slice(0, 10).map(path => <code key={path}>{path}</code>)}</div>}
    </>,
  });
  if (smoke) rows.push({
    id: "smoke", title: "Smoke checks", tone: smokeTone, label: passed + " of " + smoke.entries.length + " passed", at: smoke.checkedAt, line: passed + " of " + smoke.entries.length + " passed",
    detail: () => <div className="jv-dlist"><span>Last run</span><b><Moment at={smoke.checkedAt} /></b>
      {smoke.entries.map(e => <Fragment key={e.id}><span>{name(e.id)}</span><b><State tone={tone(e)} /></b>
        {(e.reason || e.providerCause) && <small>{[e.reason, e.providerCause].filter(Boolean).map(text => sentence(text!)).join(" · ")}</small>}</Fragment>)}</div>,
  });
  const attention = rows.filter(row => row.tone !== "ok"), shown = issues ? attention : rows;
  const grouped = [...groups, ["Other", rows.map(row => row.id).filter(id => !groups.some(([, ids]) => ids.includes(id)))] as [string, string[]]]
    .map(([title, ids]) => [title, ids.flatMap(id => shown.filter(row => row.id === id))] as const).filter(([, list]) => list.length);
  const open = shown.find(row => row.id === picked) ?? attention[0] ?? shown[0];
  usePageTopic(open ? open.title + " · " + labels[open.tone] : "");
  // Voice and Chat can switch the list through the page's own toggle; done once the page draws that choice.
  useControlPart(useControl(), "status", statusItems(issues, setIssues), { issues });
  return <div className="jv jv-page jv-status-page">
    <header className={"jv-pagehead" + (read.loading && report ? refreshLine : "")}><h1>Service status</h1>
      {report && <Fresh state={read.error ? "failed" : attention.length ? "partial" : undefined}>{read.error ? "Couldn't refresh · showing " + clock(report.checkedAt) : "Checked " + clock(report.checkedAt) + " · " + (rows.length - attention.length) + " of " + rows.length + " healthy"}</Fresh>}
      <span className="jv-grow" />
      <div className="jv-seg" role="group" aria-label="Show"><button type="button" aria-pressed={!issues} onClick={() => setIssues(false)}>All services</button><button type="button" aria-pressed={issues} onClick={() => setIssues(true)}>Needs attention</button></div>
      <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Refresh service status" data-tip="Refresh" data-tip-side="bottom" onClick={read.refresh}><ArrowClockwise size={16} aria-hidden="true" /></button>
    </header>
    {!report ? read.error ? <section className="jv-panel jv-status-state"><Failed what="service status" error={read.error} retry={read.refresh} /></section>
      // The page in outline: the services at the left, the one that is open at the right.
      : <div className="jv-status-main"><section className="jv-panel jv-status-list"><Loading rows={7} /></section><section className="jv-panel jv-status-detail"><Loading shape="text" rows={6} /></section></div> : <>
      {read.error && <p className="jv-status-note" role="alert">{read.error}</p>}
      {!open ? <section className="jv-panel jv-status-state"><Empty icon={<CheckCircle aria-hidden="true" />} title="All services are healthy">Nothing needs attention.</Empty></section>
        : <div className={"jv-status-main" + (read.loading ? refreshDim : "")}>
          <section className="jv-panel jv-status-list" aria-label="Services"><div className="jv-panel__body jv-panel__body--flush jv-scroll">
            {grouped.map(([title, list]) => <Fragment key={title}><div className="jv-menu-head">{title}</div>
              {list.map(row => <button type="button" key={row.id} className={"jv-status-row" + (row.id === open.id ? " is-selected" : "")} aria-current={row.id === open.id || undefined} onClick={() => setPicked(row.id)}>
                <i className={"jv-sdot is-" + classes[row.tone]} role="img" aria-label={labels[row.tone]} /><b>{row.title}</b><span>{row.line}</span>{row.at && <Moment at={row.at} />}</button>)}
            </Fragment>)}
          </div></section>
          <section className="jv-panel jv-status-detail" aria-label={open.title}>
            <header className="jv-panel__head"><h3>{open.title}</h3><span className="jv-grow" /><State tone={open.tone}>{open.label}</State></header>
            <div className="jv-panel__body jv-scroll">{open.line && <p className="jv-status-why">{open.line}</p>}{open.detail()}</div>
          </section>
        </div>}
    </>}
  </div>;
}
