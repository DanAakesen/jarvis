import { useLayoutEffect, useRef, useState } from "react";
import { actionAsk, actionDone, actionLabel, stillOffered, validActionResult, type Confirmation, type ActionResult, type ActionTarget, type GitHubAction } from "./github-actions.mjs";

type Refused = { refused: { status: number; message: string } };

/** What the owner can do to a stopped task's issue, pull request and branch on GitHub. Only the actions the server offers are shown,
 *  each asks first and names what it touches, and the server's own words are shown when it refuses. */
export function GitHubActions({ taskId, actions, target, evidence, isCurrent, onDone }: { evidence: object | undefined; isCurrent: () => boolean; taskId: string; actions: GitHubAction[]; target: ActionTarget; onDone: () => void }) {
  const [confirmation, setAsk] = useState<Confirmation | null>(null), [busy, setBusy] = useState(false), [done, setDone] = useState(""), [error, setError] = useState("");
  const hold = useRef(false);
  const armed = useRef<Confirmation | null>(null);
  const clear = () => { armed.current = null; setAsk(null); };
  useLayoutEffect(() => {
    clear();
    return () => { armed.current = null; };
  }, [taskId, evidence]);
  function begin(kind: GitHubAction) {
    if (hold.current || !evidence || !isCurrent()) return;
    const next = { taskId, kind, evidence, label: actionLabel(kind, target) };
    if (!stillOffered(next, taskId, evidence, actions, target)) return;
    armed.current = next; setAsk(next); setError(""); setDone("");
  }
  const ask = confirmation && stillOffered(confirmation, taskId, evidence, actions, target) ? confirmation.kind : null;
  async function act() {
    if (hold.current || !confirmation || armed.current !== confirmation || !isCurrent() ||
        !stillOffered(confirmation, taskId, evidence, actions, target)) return;
    const { kind } = confirmation;
    clear();
    hold.current = true; setBusy(true); setError(""); setDone("");
    try {
      const result = window.jarvisWindow ? await window.jarvisWindow.workspace<ActionResult | Refused>("factoryGithubAction", { id: taskId, kind, confirmed: true }) : { action: kind, status: "sample", changed: false };
      if ("refused" in result) throw Error(result.refused.message || "GitHub refused the action (" + result.refused.status + ").");
      if (window.jarvisWindow && !validActionResult(result, kind)) throw Error("The result could not be verified. Refresh to see what GitHub says now.");
      setDone(window.jarvisWindow ? actionDone(kind, result.status, target) : "Sample data: nothing was changed.");
    } catch (e) { setError(e instanceof Error ? e.message : "The action could not be verified."); } finally { hold.current = false; setBusy(false); onDone(); }
  }
  const shown = actions.filter(kind => actionLabel(kind, target));
  if (!shown.length && !done && !error) return null;
  return <div className="jv-ghact">
    {shown.length > 0 && <div className="jv-row jv-wrap">{shown.map(kind => <button type="button" key={kind} className={"jv-btn jv-btn--sm" + (kind === "delete_branch" ? " jv-btn--danger" : "")} disabled={!evidence || busy || !!ask}
      onClick={() => begin(kind)}>{actionLabel(kind, target)}</button>)}</div>}
    {ask && <div className="jv-confirm" role="group" aria-label={"Confirm: " + actionLabel(ask, target)}><p>{actionAsk(ask, target)}</p>
      <button type="button" className={"jv-btn jv-btn--sm " + (ask === "delete_branch" ? "jv-btn--danger" : "jv-btn--primary")} disabled={busy} onClick={() => void act()}>{actionLabel(ask, target)}</button>
      <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={clear}>Go back</button></div>}
    {done && <p className="jv-fac-note" role="status">{done}</p>}
    {error && <p className="jv-fac-note is-bad" role="alert">{error}</p>}
  </div>;
}
