// The words of the GitHub actions on a stopped Factory task. The server decides which actions exist for a task; this file only names them.

/** @typedef {"close_issue_done"|"close_issue_not_planned"|"reopen_issue"|"close_pull_request"|"reopen_pull_request"|"delete_branch"} GitHubAction */
/** @typedef {{ issue: number | null, pull: number | null, branch: string | null }} ActionTarget */
/** @typedef {{ action: string, status: string, changed: boolean }} ActionResult */

/** @type {GitHubAction[]} */
export const actionKinds = ["close_issue_done", "close_issue_not_planned", "reopen_issue", "close_pull_request", "reopen_pull_request", "delete_branch"];
const statuses = { close: ["closed", "already_closed"], reopen: ["reopened", "already_open"], delete: ["deleted", "already_deleted"] };

/** The actions of a report that this app knows, in the order the server gave them. @param {unknown} value @returns {GitHubAction[]} */
export const knownActions = value => Array.isArray(value) ? value.filter(kind => actionKinds.includes(kind)) : [];

/** What an action touches, named: "issue #12", "pull request #34", "branch name". Empty when the task has no such thing.
 *  @param {GitHubAction} kind @param {ActionTarget} target */
function subject(kind, target) {
  if (kind === "delete_branch") return target.branch ? "branch " + target.branch : "";
  if (kind.endsWith("pull_request")) return target.pull ? "pull request #" + target.pull : "";
  return target.issue ? "issue #" + target.issue : "";
}

/** The words on the button. Empty when the action has nothing to name, and then it is not offered.
 *  @param {GitHubAction} kind @param {ActionTarget} target */
export function actionLabel(kind, target) {
  const what = subject(kind, target);
  if (!what) return "";
  if (kind === "delete_branch") return "Delete " + what;
  if (kind === "close_issue_done") return "Close " + what + " as done";
  if (kind === "close_issue_not_planned") return "Close " + what + " as not planned";
  return (kind.startsWith("reopen") ? "Reopen " : "Close ") + what;
}

/** A confirmation belongs to one verified report and the exact operation the owner saw.
 * @typedef {{taskId:string,kind:GitHubAction,label:string,evidence:object}} Confirmation
 * @param {Confirmation} ask @param {string} taskId @param {object|undefined} evidence
 * @param {GitHubAction[]} actions @param {ActionTarget} target */
export function stillOffered(ask, taskId, evidence, actions, target) {
  return !!evidence && ask.evidence === evidence && ask.taskId === taskId && actions.includes(ask.kind) &&
    !!ask.label && ask.label === actionLabel(ask.kind, target);
}

/** The question asked before the action runs. @param {GitHubAction} kind @param {ActionTarget} target */
export function actionAsk(kind, target) {
  const what = subject(kind, target);
  if (kind === "delete_branch") return "Delete " + what + " on GitHub? This cannot be undone from here, and the task can no longer be started again.";
  if (kind === "close_issue_done") return "Close " + what + " on GitHub as completed?";
  if (kind === "close_issue_not_planned") return "Close " + what + " on GitHub as not planned?";
  if (kind === "close_pull_request") return "Close " + what + " on GitHub without merging it? Its branch is kept.";
  return "Reopen " + what + " on GitHub?";
}

/** An answer that belongs to the action that was asked for. @param {any} result @param {GitHubAction} kind */
export const validActionResult = (result, kind) => !!result && typeof result.changed === "boolean" && result.action === kind &&
  statuses[kind === "delete_branch" ? "delete" : kind.startsWith("reopen") ? "reopen" : "close"].includes(result.status);

/** What happened, in words. An action that was already done on GitHub is a success too.
 *  @param {GitHubAction} kind @param {string} status @param {ActionTarget} target */
export function actionDone(kind, status, target) {
  const what = subject(kind, target), name = what.charAt(0).toUpperCase() + what.slice(1);
  const word = status.replace("already_", "");
  return status.startsWith("already_") ? name + " was already " + word + " on GitHub." : name + " " + word + ".";
}

/** The actions that can be run on several stopped tasks in one go. Reopening is left to the single task. @type {GitHubAction[]} */
export const bulkKinds = ["delete_branch", "close_issue_not_planned", "close_issue_done", "close_pull_request"];
const things = { delete_branch: ["branch", "branches"], close_pull_request: ["pull request", "pull requests"] };

/** The words on the button for several tasks: "Delete 3 branches". @param {GitHubAction} kind @param {number} count */
export function bulkLabel(kind, count) {
  const [one, many] = things[kind] ?? ["issue", "issues"], what = count + " " + (count === 1 ? one : many);
  return kind === "delete_branch" ? "Delete " + what : "Close " + what + (kind === "close_issue_done" ? " as done" : kind === "close_issue_not_planned" ? " as not planned" : "");
}

/** Snapshot the targets named by a clean-up question, including the project and repository.
 * @typedef {{taskId:string, projectId:string, repo:string, issue:{number:number}|null, pullRequest:{number:number}|null, branch:string|null, githubActions:string[]}} CleanupItem
 * @param {GitHubAction} kind @param {{id:string,repo:string}} project @param {CleanupItem[]} items @param {string[]} chosen */
export function cleanupOffers(kind, project, items, chosen) {
  return items.flatMap(item => {
    if (!chosen.includes(item.taskId) || item.projectId !== project.id || item.repo !== project.repo || !knownActions(item.githubActions).includes(kind)) return [];
    const target = { issue: item.issue?.number ?? null, pull: item.pullRequest?.number ?? null, branch: item.branch };
    const label = actionLabel(kind, target);
    return label ? [{ taskId: item.taskId, projectId: item.projectId, repo: item.repo, target, label }] : [];
  });
}

/** Check a remaining action against the latest verified list, even if it replaced the original report.
 * @param {GitHubAction} kind @param {ReturnType<typeof cleanupOffers>[number]} offer @param {CleanupItem[]} items */
export function stillInBatch(kind, offer, items) {
  const matches = cleanupOffers(kind, { id: offer.projectId, repo: offer.repo }, items, [offer.taskId]);
  return matches.length === 1 && matches[0].label === offer.label;
}

/** The one question asked before the action runs on each of them, naming every one. @param {GitHubAction} kind @param {ActionTarget[]} targets */
export function bulkAsk(kind, targets) {
  const names = targets.map(target => subject(kind, target).replace(/^(branch|pull request|issue) /, "")).filter(Boolean).join(", ");
  const head = bulkLabel(kind, targets.length) + " on GitHub: " + names + "?";
  if (kind === "delete_branch") return head + " This cannot be undone from here, and those tasks can no longer be started again.";
  return kind === "close_pull_request" ? head + " Nothing is merged, and the branches are kept." : head;
}
