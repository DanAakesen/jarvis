/** The delivery overview of a Factory project: GET /factory/overview, one GitHub-backed line per issue, from queued to released.
 *  The backend decides the tone, the order and what needs Dan, and @jarvis/contracts decides the shape. This file only names things and reads the counts. */

import {
  factoryOverviewStepIds, factoryOverviewTones, isFactoryOverview, type FactoryOverview, type FactoryOverviewItem,
  type FactoryOverviewRollout, type FactoryOverviewStep, type FactoryOverviewStepId, type FactoryOverviewTone,
} from "@jarvis/contracts";

export type Overview = FactoryOverview;
export type OverviewItem = FactoryOverviewItem;
export type OverviewRollout = FactoryOverviewRollout;
export type OverviewStep = FactoryOverviewStep;
export type OverviewStepId = FactoryOverviewStepId;
export type OverviewStepState = FactoryOverviewStep["state"];
export type OverviewTone = FactoryOverviewTone;

export const toneNames: Record<OverviewTone, string> = { needs_dan: "Needs you", working: "Working", queued: "Queued", done: "Done" };
export const stepNames: Record<OverviewStepId, string> = { queued: "Queued", coding: "Coding", pull_request: "PR open", checks: "Checks", review: "Review", merged: "Merged", released: "Released" };
export const priorityNames = { high: "High", normal: "Normal", low: "Low" } as const;
export const rolloutNames: Record<OverviewRollout["status"], string> = { verified: "Live", pending: "Deploying", failed: "Deploy failed", unknown: "Release unconfirmed", not_required: "No release" };
export const stepStateNames: Record<OverviewStepState, string> = { complete: "Done", current: "In progress", pending: "Not yet", needs_dan: "Needs you", unknown: "Unknown" };
export const checkNames = { none: "No checks", pending: "Checks running", passing: "Checks passing", failing: "Checks failing" } as const;
export const areaSourceNames = { label: "from the label", branch: "from the branch", title: "from the title" } as const;
/** Work that only waits for Dan's test: blue, never a red decision. */
export const awaitsTest = (item: OverviewItem) => item.awaitingTest === true;
export const testCount = (overview: Overview) => overview.counts.awaitingTest ?? 0;
/** The rest of the one "Needs you" total: the real decisions. */
export const decisionCount = (overview: Overview) => overview.counts.needsDan - testCount(overview);
export const testWords = (count: number) => count + " awaiting test";
export const decisionWords = (count: number) => count + (count === 1 ? " decision" : " decisions");
/** Red while a decision is open, blue when only tests wait. */
export const needsTone = (overview: Overview) => decisionCount(overview) > 0 ? "critical" : testCount(overview) > 0 ? "info" : "idle";
export const toneLabel = (item: OverviewItem) => awaitsTest(item) ? "Awaiting test" : toneNames[item.tone];
/** The style an item is drawn in: its tone, except that a test is not drawn as a decision. */
export const look = (item: OverviewItem) => awaitsTest(item) ? "test" as const : item.tone;
const unfinishedNames: Partial<Record<OverviewStepId, string>> = { pull_request: "Pull request", merged: "Merge", released: "Release" };

/** A report that breaks the shared contract, or is for another project, is never drawn as if it were true. */
export const validOverview = (value: unknown, project?: string): value is Overview =>
  isFactoryOverview(value) && (project === undefined || value.project.id === project);

/** A step is named for what it reached only once it is complete: an unfinished release is never "Released". */
export const stepName = (step: OverviewStep) => (step.state === "complete" ? undefined : unfinishedNames[step.id]) ?? stepNames[step.id];
/** A grey item is not being worked on, so its current step waits. */
export const stepStateName = (step: OverviewStep, tone: OverviewTone) => step.state === "current" && tone === "queued" ? "Waiting" : stepStateNames[step.state];
/** The step the work is at: the one that needs Dan, else the current one, else one GitHub could not confirm, else the last complete one. */
export function activeStep(item: OverviewItem) {
  return item.steps.find(step => step.state === "needs_dan") ?? item.steps.find(step => step.state === "current") ??
    item.steps.find(step => step.state === "unknown") ?? [...item.steps].reverse().find(step => step.state === "complete");
}
/** "Step 4 of 7: Checks" for the line under a row; null when the backend sent no steps. */
export function progress(item: OverviewItem) {
  const step = activeStep(item);
  if (!step) return null;
  const waiting = step.state === "unknown" || step.state === "current" && item.tone === "queued";
  return "Step " + (item.steps.indexOf(step) + 1) + " of " + item.steps.length + ": " + stepName(step) +
    (waiting ? " · " + stepStateName(step, item.tone).toLowerCase() : "");
}
/** Where a click on an item goes: its task when the Factory has one, else its issue. */
export const openTarget = (item: OverviewItem) => item.taskId ? { taskId: item.taskId } : { issueNumber: item.issue.number };
/** How old the GitHub evidence of an item is, and that it could not be read again. */
export function evidenceAge(item: OverviewItem, now = Date.now()) {
  const age = ago(item.evidenceAt, now);
  return (age === "now" ? "just now" : age === "–" ? "age unknown" : age + " ago") + (item.stale ? " · stale" : "");
}
/** What is not done, in the backend's order: needs Dan, then working, then queued. */
export const openItems = (overview: Overview) => overview.items.filter(item => item.tone !== "done");
/** "4 open", or "4 of 9 open" when the server cut the list, so the number always matches the rows shown. */
export function openSummary(overview: Overview) {
  const shown = openItems(overview).length, all = overview.counts.total - overview.counts.done;
  return (shown < all ? shown + " of " + all : shown) + " open";
}
type TaskRef = { id: string; issueNumber?: number };
const about = (item: OverviewItem, task: TaskRef) => item.taskId === task.id || item.issue.number === task.issueNumber;
/** The decision that waits on Dan about a task or its issue. Nothing else makes a task red. */
export const decisionFor = (overview: Overview | undefined, task: TaskRef) =>
  overview?.items.find(item => item.tone === "needs_dan" && !awaitsTest(item) && about(item, task));
export const testFor = (overview: Overview | undefined, task: TaskRef) => overview?.items.find(item => awaitsTest(item) && about(item, task));
export type Failure = { key: string; error: string } | null;
/** A failed read stays failed while it is retried: only a report that lands clears it. */
export const keepFailure = (previous: Failure, read: { key: string; loading: boolean; error?: string }): Failure =>
  read.error ? { key: read.key, error: read.error } : read.loading && previous?.key === read.key ? previous : null;
/** The tones with their counts, in the order they are drawn. A tone with nothing in it still shows its zero. */
export const toneCounts = (overview: Overview) => factoryOverviewTones.map(tone => ({ tone, name: toneNames[tone], count: overview.counts[tone === "needs_dan" ? "needsDan" : tone] }));
/** "Last available" once the server says it could not refresh, or when this app could not reach it. */
export const freshness = (overview: Overview, failed: boolean) => overview.stale || failed ? "stale" as const : undefined;
/** The same words on Home and in Factory: where the report is from and when. */
export const freshLabel = (overview: Overview, failed: boolean, sample: boolean) =>
  sample ? "Sample data" : (freshness(overview, failed) ? "Last available · " : "GitHub ") + clockTime(overview.generatedAt);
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
export const nowLine = (item: OverviewItem) => item.action ?? progress(item) ?? toneLabel(item);

/** A sample for the preview without the desktop host: it covers every tone and the states that matter (a decision and a test, deploying after the
 *  worker exited, a failed deployment, stale evidence). */
export function sampleOverview(): Overview {
  const now = Date.now(), at = (minutes: number) => new Date(now - minutes * 60000).toISOString();
  const steps = (current: number, extra: Partial<Record<number, OverviewStepState>> = {}): OverviewStep[] => factoryOverviewStepIds.map((id, index) => ({
    id, state: extra[index] ?? (index < current ? "complete" : index === current ? "current" : "pending"), detail: null }));
  const sha = "a".repeat(40);
  const item = (number: number, title: string, tone: OverviewTone, headline: string, rest: Partial<OverviewItem>): OverviewItem => ({
    issue: { number, url: "https://github.com/example/jarvis/issues/" + number, title }, taskId: null, worker: null, priority: null, area: null, milestone: null, phase: null,
    tone, headline, action: null, steps: [], pr: null, rollout: null, updatedAt: at(10), evidenceAt: at(2), stale: false, ...rest });
  const items = [
    item(42, "Polish the calendar transition", "needs_dan", "Waiting for your decision", { taskId: "32", worker: "Copilot", priority: "high", area: { name: "windows", source: "label" }, action: "Answer the open question in the issue",
      steps: steps(3, { 3: "needs_dan" }), pr: { number: 48, url: "https://github.com/example/jarvis/pull/48", draft: false, checks: "failing" } }),
    item(57, "Show what changed after an update", "needs_dan", "Ready for your test", { priority: "normal", area: { name: "windows", source: "label" }, action: "Try it and say whether it works",
      awaitingTest: true, steps: steps(4), pr: { number: 58, url: "https://github.com/example/jarvis/pull/58", draft: false, checks: "passing" } }),
    item(37, "Restore keyboard focus", "working", "Agent is retrying a failing check", { taskId: "31", worker: "CopilotLocal", priority: "high", area: { name: "windows", source: "branch" }, steps: steps(3),
      pr: { number: 37, url: "https://github.com/example/jarvis/pull/37", draft: false, checks: "pending" } }),
    item(51, "Remember the side panel width", "working", "Merged — deploying to production", { taskId: "34", worker: "Codex", priority: "normal", area: { name: "windows", source: "label" }, steps: steps(6),
      pr: { number: 44, url: "https://github.com/example/jarvis/pull/44", draft: false, checks: "passing" }, rollout: { status: "pending", basis: "none", sha, detail: "The production deploy is still running." }, stale: true, evidenceAt: at(41) }),
    item(55, "Keep the window size after restart", "queued", "The deployment of the merged work failed", { priority: "normal", steps: steps(6),
      rollout: { status: "failed", basis: "exact", sha, detail: "The production deploy failed." } }),
    item(53, "Group notifications by project", "queued", "Ready to start", { taskId: "35", worker: "Copilot", steps: steps(0) }),
    item(29, "Align the compact header", "done", "Merged and live — PR #30", { taskId: "33", worker: "Codex", priority: "low", area: { name: "windows", source: "label" }, steps: steps(7),
      pr: { number: 30, url: "https://github.com/example/jarvis/pull/30", draft: false, checks: "passing" }, rollout: { status: "verified", basis: "exact", sha, detail: "Release 0.1.0 is live." } }),
  ];
  return { project: { id: "1", repo: "example/jarvis" }, generatedAt: at(1), reconciledAt: at(6), reason: "event", stale: false, doneWindowHours: 48,
    counts: { needsDan: 2, awaitingTest: 1, working: 2, queued: 2, done: 1, total: 7 }, items, truncated: false, drift: [] };
}
