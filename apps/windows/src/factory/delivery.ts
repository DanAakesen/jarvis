import type { Job } from "../chat/factory-data";

export type Stage = { id: string; label: string; state: "complete" | "current" | "pending" | "blocked" | "unknown"; detail?: string; url?: string };
export type Check = { name: string; state: string; conclusion: string | null; url: string | null; runId: number | null };
export type Delivery = {
  taskId: string; flowStep: string; flowStages?: Stage[]; headline: string; explanation: string | null; checkedAt: string; baseBranch?: string; rulesVerified?: boolean;
  pullRequest: { number: number; url: string; state: "open" | "closed" | "merged" | null; headSha: string | null; checks: "pending" | "passed" | "failed" | null; checkRuns: Check[] } | null;
  canMerge: boolean; canRerun: boolean;
  /** What GitHub says now about the task's issue and branch, whether the agent can be started again, and the GitHub actions the server offers. */
  workerState?: string; canStartAgain?: boolean; githubActions?: string[];
  issue?: { number: number; url: string; state: "open" | "closed" | null; stateReason?: string | null } | null;
  branch?: { name: string; exists: boolean | null; isDefault: boolean; hasOpenPullRequest: boolean | null } | null;
};
/** Who has the ball: an agent, GitHub, the owner to decide or resume, the owner to test, nobody (blocked), or it is merged. */
export type Ball = "run" | "wait" | "you" | "test" | "bad" | "ok";
export type FloorRow = { task: Job; status: Delivery | null; step: string; ball: Ball };

export const stageIds = ["queued", "working", "pull_request", "checks", "review", "merge_queue", "merged"];
export const stageNames: Record<string, string> = { queued: "Queued", working: "Coding", pull_request: "PR open", checks: "Checks", review: "Review", merge_queue: "Merge queue", merged: "Merged" };
const stageStates = ["complete", "current", "pending", "blocked", "unknown"];

export const validStatus = (v: Delivery) => !!v && typeof v.taskId === "string" && stageIds.includes(v.flowStep) && typeof v.headline === "string" && typeof v.checkedAt === "string" &&
  (v.explanation === null || typeof v.explanation === "string") &&
  (v.issue == null || Number.isSafeInteger(v.issue.number) && v.issue.number > 0) && (v.branch == null || typeof v.branch.name === "string") && (v.githubActions === undefined || Array.isArray(v.githubActions)) &&
  (!v.flowStages || Array.isArray(v.flowStages) && v.flowStages.every(s => stageIds.includes(s.id) && typeof s.label === "string" && stageStates.includes(s.state) && (s.detail === undefined || typeof s.detail === "string") && (s.url === undefined || typeof s.url === "string"))) &&
  (v.pullRequest === null || !!v.pullRequest && Number.isSafeInteger(v.pullRequest.number) && v.pullRequest.number > 0 && typeof v.pullRequest.url === "string" &&
    (v.pullRequest.headSha === null || typeof v.pullRequest.headSha === "string" && /^[a-f0-9]{40}$/.test(v.pullRequest.headSha)) &&
    Array.isArray(v.pullRequest.checkRuns) && v.pullRequest.checkRuns.every(c => typeof c.name === "string" && ["pending", "passed", "failed"].includes(c.state) && (c.runId === null || Number.isSafeInteger(c.runId) && c.runId > 0)));

export type PullAction = {
  kind: "merge" | "rerun"; taskId: string; number: number; url: string; headSha: string; runId?: number;
};

/** A task can move to another PR or lose permission without a change of commit. */
export function pullAction(status: Delivery | undefined, id: string, kind: PullAction["kind"]): PullAction | null {
  if (!status || !validStatus(status) || status.taskId !== id) return null;
  const pull = status.pullRequest;
  if (!pull?.headSha || pull.state !== "open") return null;
  const runId = pull.checkRuns.find(check => check.state === "failed" && check.runId)?.runId;
  if (kind === "merge" ? status.canMerge !== true : status.canRerun !== true || !runId) return null;
  return { kind, taskId: id, number: pull.number, url: pull.url, headSha: pull.headSha, ...(kind === "rerun" && runId ? { runId } : {}) };
}

export function canConfirm(action: PullAction, status: Delivery | undefined, id: string) {
  const current = pullAction(status, id, action.kind);
  return !!current && current.taskId === action.taskId && current.number === action.number && current.url === action.url &&
    current.headSha === action.headSha && current.runId === action.runId;
}

/** The stages to draw when the report names only the current step. */
export const fallbackStages = (step: string): Stage[] => {
  const index = Math.max(0, stageIds.indexOf(step));
  const base = ["queued", "working", "pull_request"];
  const ids = [...base, ...(!base.includes(step) && step !== "merged" ? [step] : []), "merged"];
  return ids.map(id => ({ id, label: stageNames[id] ?? id, state: stageIds.indexOf(id) < index ? "complete" : id === step ? "current" : "pending" }));
};

/** The step a task is at when its delivery report could not be read: only what the task record itself says. */
export const stepOf = (task: Job) => task.pullRequest?.state === "merged" ? "merged" : task.pullRequest ? "pull_request" : task.state === "Ready" || task.startedAt === null ? "queued" : "working";

/** A task marked Running whose agent session has ended is a claim, not a running agent. */
export const agentRunning = (task: { state: string; latestSessionEndReason?: string | null }) =>
  task.state === "Running" && task.latestSessionEndReason !== "idle_expired" && task.latestSessionEndReason !== "crashed";

export function ballOf(task: Job, status: Delivery | null): Ball {
  if ((status?.flowStep ?? stepOf(task)) === "merged") return "ok";
  // An ended session with its pull request still open waits on GitHub; without one the work has stopped.
  if (task.state === "Running" && !agentRunning(task) && task.pullRequest?.state !== "open") return "bad";
  // A running agent is still on it, even with a failed check: that is not "Stopped".
  if (task.state === "NeedsAttention" || task.state !== "Running" && status?.flowStages?.some(stage => stage.state === "blocked")) return "bad";
  if (status?.canMerge || task.state === "Paused") return "you";
  return agentRunning(task) ? "run" : "wait";
}
/** A failed or blocked mark takes the decision colour only when it waits on Dan's decision; otherwise it is the Factory's to fix. */
export const calm = (tone: string, decision = false) => tone !== "critical" ? tone : decision ? "decision" : "idle";

/** Pending and unchecked rows are absent. Only a settled failure is null. */
export function floorStatusError(statuses: Record<string, Delivery | null | undefined>) {
  return Object.values(statuses).includes(null) ? "Some delivery checks failed. Showing task records for those rows." : undefined;
}

/** The floor: one row per task, furthest along first, oldest first within a step. A task waiting for Dan's test is that before anything else. */
export function floorRows(tasks: Job[], statuses: Record<string, Delivery | null | undefined>, isTest: (task: Job) => boolean = () => false): FloorRow[] {
  return tasks.map(task => {
    const status = statuses[task.id] ?? null;
    return { task, status, step: status?.flowStep ?? stepOf(task), ball: isTest(task) ? "test" : ballOf(task, status) };
  }).sort((a, b) => stageIds.indexOf(b.step) - stageIds.indexOf(a.step) || a.task.createdAt.localeCompare(b.task.createdAt) || a.task.id.localeCompare(b.task.id));
}

/** A task that is stuck, in plain words, for when its delivery report could not be read. With a report the server's own headline and
 *  explanation say what happened, so this returns null. */
export function advice(task: Job, status: Delivery | null): { headline: string; text: string } | null {
  if (status) return null;
  const pull = task.pullRequest;
  if (pull?.state === "closed") return { headline: "Pull request closed without merging", text: "Nothing will ship from this task." };
  if (task.state !== "NeedsAttention") return null;
  if (task.latestSessionEndReason === "idle_expired") return { headline: "Session expired", text: "The agent's session ran out before the work was finished. Recover starts the agent again; Cancel task stops it for good." };
  if (task.latestSessionEndReason === "crashed") return { headline: "Agent crashed", text: "The agent stopped with an error. Recover starts it again; Cancel task stops it for good." };
  if (!pull && task.latestSessionEndReason === "done") return { headline: "Agent stopped without a pull request", text: "The agent ended its session but opened no pull request." };
  return null;
}
/** Tasks that are still on the line: every open state, and finished workers whose pull request is not merged or closed yet. */
export const onTheLine = (task: Job) => task.state !== "Cancelled" && (task.state !== "Done" || task.pullRequest?.state === "open");

export function previewDelivery(id: string): Delivery {
  const step = id === "31" || id === "32" ? "checks" : id === "34" ? "working" : id === "35" ? "queued" : "merged";
  const blocked = id === "32";
  const path = id === "33" ? stageIds : step === "working" || step === "queued" ? ["queued", "working", "pull_request", "merged"] : ["queued", "working", "pull_request", "checks", "merged"];
  const stages: Stage[] = path.map(stage => {
    const before = stageIds.indexOf(stage) < stageIds.indexOf(step);
    return { id: stage, label: stageNames[stage], state: stage === step ? (blocked ? "blocked" : step === "merged" ? "complete" : "current") : before ? "complete" : "pending",
      detail: stage === step ? (blocked ? "A required check failed. Review the workflow details." : stage === "merged" ? "GitHub confirmed the merge." : stage === "checks" ? "Checks are running against the current pull request commit." : stage === "working" ? "An agent is working on this sample task." : "Waiting for a free agent.")
        : before ? `${stageNames[stage]} completed for this sample task.` : "This stage has not started yet." };
  });
  if (step === "working" || step === "queued")
    return { taskId: id, flowStep: step, headline: step === "working" ? "Running" : "Ready", explanation: step === "working" ? "Reading the panel layout" : null, checkedAt: new Date().toISOString(), flowStages: stages, pullRequest: null, canMerge: false, canRerun: false };
  const number = id === "31" ? 37 : id === "32" ? 42 : 29;
  const headSha = (id === "32" ? "b" : id === "31" ? "c" : "a").repeat(40);
  const run = (name: string, state: string, runId: number): Check => ({ name, state, conclusion: state === "passed" ? "success" : state === "failed" ? "failure" : null, url: null, runId });
  const checkRuns = id === "32" ? [run("Windows build", "failed", 851), run("Integration tests", "passed", 852)] : id === "31" ? [run("Windows build", "pending", 847), run("Integration tests", "passed", 848)] : [run("Windows build", "passed", 849), run("Integration tests", "passed", 850)];
  return { taskId: id, flowStep: step, headline: id === "31" ? "Checks are running for this task." : id === "32" ? "A required pull request check needs attention." : "The sample change was merged to the target branch.",
    explanation: id === "32" ? "The Windows build failed on the current pull request commit." : null,
    checkedAt: new Date().toISOString(), baseBranch: "main", rulesVerified: true, flowStages: stages,
    pullRequest: { number, url: `https://github.com/example/jarvis/pull/${number}`, state: id === "33" ? "merged" : "open", headSha, checks: id === "32" ? "failed" : id === "31" ? "pending" : "passed", checkRuns },
    canMerge: false, canRerun: false };
}
