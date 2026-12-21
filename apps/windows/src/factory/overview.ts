/** The delivery overview of a Factory project: GET /factory/overview, one GitHub-backed line per issue, from queued to released.
 *  The backend decides the tone, the order and what needs Dan. This file only checks the shape, names things and reads the counts. */

export type OverviewTone = "needs_dan" | "working" | "queued" | "done";
export type OverviewStepId = "queued" | "coding" | "pull_request" | "checks" | "review" | "merged" | "released";
export type OverviewStepState = "complete" | "current" | "pending" | "needs_dan" | "unknown";
export type OverviewStep = { id: OverviewStepId; state: OverviewStepState; detail: string | null };
export type OverviewRollout = { status: "verified" | "pending" | "failed" | "unknown" | "not_required"; basis: "exact" | "later_release" | "no_deploy_run" | "none"; sha: string | null; detail: string };
export type OverviewItem = {
  issue: { number: number; url: string; title: string };
  taskId: string | null;
  worker: "Jarvis" | "Copilot" | "CopilotLocal" | "Codex" | "Dan" | null;
  priority: "high" | "normal" | "low" | null;
  area: { name: string; source: "label" | "branch" | "title" } | null;
  milestone: string | null;
  phase: string | null;
  tone: OverviewTone;
  headline: string;
  /** What Dan has to do or decide. Present exactly when the tone is `needs_dan`. */
  action: string | null;
  steps: OverviewStep[];
  pr: { number: number; url: string; draft: boolean; checks: "none" | "pending" | "passing" | "failing" } | null;
  rollout: OverviewRollout | null;
  updatedAt: string;
  evidenceAt: string;
  stale: boolean;
};
export type Overview = {
  project: { id: string; repo: string };
  generatedAt: string;
  reconciledAt: string | null;
  reason: "request" | "event" | "reconcile";
  stale: boolean;
  doneWindowHours: number;
  counts: { needsDan: number; working: number; queued: number; done: number; total: number };
  items: OverviewItem[];
  truncated: boolean;
  drift: { kind: "task_issue" | "task_pull_request" | "missed_event"; issue: number | null; detail: string }[];
};

export const overviewTones: readonly OverviewTone[] = ["needs_dan", "working", "queued", "done"];
export const overviewSteps: readonly OverviewStepId[] = ["queued", "coding", "pull_request", "checks", "review", "merged", "released"];
export const toneNames: Record<OverviewTone, string> = { needs_dan: "Needs you", working: "Working", queued: "Queued", done: "Done" };
export const stepNames: Record<OverviewStepId, string> = { queued: "Queued", coding: "Coding", pull_request: "PR open", checks: "Checks", review: "Review", merged: "Merged", released: "Released" };
export const priorityNames = { high: "High", normal: "Normal", low: "Low" } as const;
export const rolloutNames: Record<OverviewRollout["status"], string> = { verified: "Live", pending: "Deploying", failed: "Deploy failed", unknown: "Release unconfirmed", not_required: "No release" };
export const stepStateNames: Record<OverviewStepState, string> = { complete: "Done", current: "In progress", pending: "Not yet", needs_dan: "Needs you", unknown: "Unknown" };
export const checkNames = { none: "No checks", pending: "Checks running", passing: "Checks passing", failing: "Checks failing" } as const;
export const areaSourceNames = { label: "from the label", branch: "from the branch", title: "from the title" } as const;
const stepStates: OverviewStepState[] = ["complete", "current", "pending", "needs_dan", "unknown"];
const workers = ["Jarvis", "Copilot", "CopilotLocal", "Codex", "Dan"];

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const time = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 10000;
const github = (value: unknown): value is string => {
  try { const url = new URL(String(value)); return url.protocol === "https:" && url.hostname === "github.com"; } catch { return false; }
};

function validStep(step: unknown, index: number) {
  return exact(step, ["id", "state", "detail"]) && step.id === overviewSteps[index] && stepStates.includes(step.state as OverviewStepState) && (step.detail === null || text(step.detail, 200));
}
function validItem(item: unknown) {
  if (!exact(item, ["issue", "taskId", "worker", "priority", "area", "milestone", "phase", "tone", "headline", "action", "steps", "pr", "rollout", "updatedAt", "evidenceAt", "stale"])) return false;
  const { issue, pr, area, rollout } = item;
  return exact(issue, ["number", "url", "title"]) && Number.isSafeInteger(issue.number) && (issue.number as number) > 0 && github(issue.url) && text(issue.title, 500) &&
    (item.taskId === null || typeof item.taskId === "string" && /^[1-9][0-9]{0,18}$/.test(item.taskId)) &&
    (item.worker === null || workers.includes(item.worker as string)) &&
    (item.priority === null || item.priority === "high" || item.priority === "normal" || item.priority === "low") &&
    (area === null || exact(area, ["name", "source"]) && text(area.name, 40) && ["label", "branch", "title"].includes(area.source as string)) &&
    (item.milestone === null || text(item.milestone, 200)) && (item.phase === null || typeof item.phase === "string" && /^P\d{1,2}$/.test(item.phase)) &&
    overviewTones.includes(item.tone as OverviewTone) && text(item.headline, 200) &&
    (item.tone === "needs_dan" ? text(item.action, 300) : item.action === null) &&
    Array.isArray(item.steps) && (item.steps.length === 0 || item.steps.length === overviewSteps.length) && item.steps.every(validStep) &&
    (pr === null || exact(pr, ["number", "url", "draft", "checks"]) && Number.isSafeInteger(pr.number) && (pr.number as number) > 0 && github(pr.url) && typeof pr.draft === "boolean" && ["none", "pending", "passing", "failing"].includes(pr.checks as string)) &&
    (rollout === null || exact(rollout, ["status", "basis", "sha", "detail"]) && ["verified", "pending", "failed", "unknown", "not_required"].includes(rollout.status as string) &&
      ["exact", "later_release", "no_deploy_run", "none"].includes(rollout.basis as string) && (rollout.sha === null || typeof rollout.sha === "string" && /^[0-9a-f]{40}$/i.test(rollout.sha)) && text(rollout.detail, 200)) &&
    time(item.updatedAt) && time(item.evidenceAt) && typeof item.stale === "boolean";
}

/** The same rules as isFactoryOverview in @jarvis/contracts: a report that contradicts itself is never drawn as if it were true. */
export function validOverview(value: unknown, project?: string): value is Overview {
  if (!exact(value, ["project", "generatedAt", "reconciledAt", "reason", "stale", "doneWindowHours", "counts", "items", "truncated", "drift"])) return false;
  const { counts, items, drift } = value;
  if (!exact(value.project, ["id", "repo"]) || typeof value.project.id !== "string" || !/^[1-9][0-9]{0,18}$/.test(value.project.id) || (project !== undefined && value.project.id !== project)) return false;
  if (!exact(counts, ["needsDan", "working", "queued", "done", "total"]) || !["needsDan", "working", "queued", "done", "total"].every(key => count(counts[key]))) return false;
  if (!Array.isArray(items) || items.length > 150 || items.length > (counts.total as number) || !items.every(validItem) ||
    new Set(items.map(item => item.issue.number)).size !== items.length) return false;
  return time(value.generatedAt) && (value.reconciledAt === null || time(value.reconciledAt)) && ["request", "event", "reconcile"].includes(value.reason as string) && typeof value.stale === "boolean" &&
    Number.isSafeInteger(value.doneWindowHours) && (value.doneWindowHours as number) > 0 && (value.doneWindowHours as number) <= 336 &&
    counts.total === (counts.needsDan as number) + (counts.working as number) + (counts.queued as number) + (counts.done as number) &&
    typeof value.truncated === "boolean" && (value.truncated || items.length === counts.total) &&
    Array.isArray(drift) && drift.length <= 100 && drift.every(entry => exact(entry, ["kind", "issue", "detail"]) && ["task_issue", "task_pull_request", "missed_event"].includes(entry.kind as string) &&
      (entry.issue === null || Number.isSafeInteger(entry.issue) && (entry.issue as number) > 0) && text(entry.detail, 300));
}

/** The step the work is at: the one that needs Dan, else the current one, else the last complete one. */
export function activeStep(item: OverviewItem) {
  return item.steps.find(step => step.state === "needs_dan") ?? item.steps.find(step => step.state === "current") ?? [...item.steps].reverse().find(step => step.state === "complete");
}
/** "Step 4 of 7: Checks" for the line under a row; null when the backend sent no steps. */
export function progress(item: OverviewItem) {
  const step = activeStep(item), index = step ? item.steps.indexOf(step) : -1;
  return step && index >= 0 ? "Step " + (index + 1) + " of " + item.steps.length + ": " + stepNames[step.id] : null;
}
/** What is not done, in the backend's order: needs Dan, then working, then queued. */
export const openItems = (overview: Overview) => overview.items.filter(item => item.tone !== "done");
/** The tones with their counts, in the order they are drawn. A tone with nothing in it still shows its zero. */
export const toneCounts = (overview: Overview) => overviewTones.map(tone => ({ tone, name: toneNames[tone], count: overview.counts[tone === "needs_dan" ? "needsDan" : tone] }));
/** "Last available" once the server says it could not refresh, or when this app could not reach it. */
export const freshness = (overview: Overview, failed: boolean) => overview.stale || failed ? "stale" as const : undefined;
/** How long ago, in the shortest honest words: "now", "12 min", "3 h", "2 d". */
export function ago(iso: string, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (!Number.isFinite(minutes)) return "–";
  return minutes < 1 ? "now" : minutes < 60 ? minutes + " min" : minutes < 1440 ? Math.round(minutes / 60) + " h" : Math.round(minutes / 1440) + " d";
}
/** The time of day, for "GitHub 14:02". */
export const clockTime = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
/** "3 days" for 72 hours: how far back finished work is still listed. */
export const doneWindow = (hours: number) => hours % 24 === 0 ? hours / 24 + (hours === 24 ? " day" : " days") : hours + " hours";
/** The line for the second row of an item: what Dan would sort or ask by, in one place. */
export const facts = (item: OverviewItem) => [
  item.priority ? priorityNames[item.priority] + " priority" : null, item.area?.name ?? null, item.worker, item.phase, item.milestone,
].filter((part): part is string => !!part);
/** The words next to the tone: what Dan must do, else how far the work is. */
export const nowLine = (item: OverviewItem) => item.action ?? progress(item) ?? toneNames[item.tone];

/** A sample for the preview without the desktop host: it covers every tone and the states that matter (deploying after the worker exited, stale evidence). */
export function sampleOverview(): Overview {
  const now = Date.now(), at = (minutes: number) => new Date(now - minutes * 60000).toISOString();
  const steps = (current: number, extra: Partial<Record<number, OverviewStepState>> = {}): OverviewStep[] => overviewSteps.map((id, index) => ({
    id, state: extra[index] ?? (index < current ? "complete" : index === current ? "current" : "pending"), detail: null }));
  const sha = "a".repeat(40);
  const item = (number: number, title: string, tone: OverviewTone, headline: string, rest: Partial<OverviewItem>): OverviewItem => ({
    issue: { number, url: "https://github.com/example/jarvis/issues/" + number, title }, taskId: null, worker: null, priority: null, area: null, milestone: null, phase: null,
    tone, headline, action: null, steps: [], pr: null, rollout: null, updatedAt: at(10), evidenceAt: at(2), stale: false, ...rest });
  const items = [
    item(42, "Polish the calendar transition", "needs_dan", "A required check failed", { taskId: "32", worker: "Copilot", priority: "high", area: { name: "windows", source: "label" }, action: "Decide whether to retry or take the task back.",
      steps: steps(3, { 3: "needs_dan" }), pr: { number: 48, url: "https://github.com/example/jarvis/pull/48", draft: false, checks: "failing" } }),
    item(37, "Restore keyboard focus", "working", "Agent is retrying a failing check", { taskId: "31", worker: "CopilotLocal", priority: "high", area: { name: "windows", source: "branch" }, steps: steps(3),
      pr: { number: 37, url: "https://github.com/example/jarvis/pull/37", draft: false, checks: "pending" } }),
    item(51, "Remember the side panel width", "working", "Merged, deploying", { taskId: "34", worker: "Codex", priority: "normal", area: { name: "windows", source: "label" }, steps: steps(6),
      pr: { number: 44, url: "https://github.com/example/jarvis/pull/44", draft: false, checks: "passing" }, rollout: { status: "pending", basis: "none", sha, detail: "The production deploy is still running." }, stale: true, evidenceAt: at(41) }),
    item(53, "Group notifications by project", "queued", "Waiting for an agent", { taskId: "35", worker: "Copilot", steps: steps(0) }),
    item(29, "Align the compact header", "done", "Live in production", { taskId: "33", worker: "Codex", priority: "low", area: { name: "windows", source: "label" }, steps: steps(7),
      pr: { number: 30, url: "https://github.com/example/jarvis/pull/30", draft: false, checks: "passing" }, rollout: { status: "verified", basis: "exact", sha, detail: "Release 0.1.0 is live." } }),
  ];
  return { project: { id: "1", repo: "example/jarvis" }, generatedAt: at(1), reconciledAt: at(6), reason: "event", stale: false, doneWindowHours: 72,
    counts: { needsDan: 1, working: 2, queued: 1, done: 1, total: 5 }, items, truncated: false, drift: [] };
}
