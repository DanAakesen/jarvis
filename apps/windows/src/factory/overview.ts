/** The delivery overview of a Factory project: GET /factory/overview, one GitHub-backed line per issue, from queued to released.
 *  The backend decides the tone and order, and @jarvis/contracts decides the shape. The issue labels from the board then tell
 *  a routine test (blue) apart from a decision (red). */

import {
  factoryOverviewStepIds, isFactoryOverview, type FactoryOverview, type FactoryOverviewItem,
  type FactoryOverviewRollout, type FactoryOverviewStep, type FactoryOverviewStepId, type FactoryOverviewTone,
} from "@jarvis/contracts";
import type { Board } from "../chat/factory-data";
import { agentRunning } from "./delivery.ts";

export type Overview = FactoryOverview;
export type OverviewItem = FactoryOverviewItem;
export type OverviewRollout = FactoryOverviewRollout;
export type OverviewStep = FactoryOverviewStep;
export type OverviewStepId = FactoryOverviewStepId;
export type OverviewStepState = FactoryOverviewStep["state"];
export type OverviewTone = FactoryOverviewTone;
/** What Windows shows: also a test for Dan, and a wait whose labels could not be read, so test and decision are not told apart. */
export type ShownTone = OverviewTone | "test" | "needs_you";
export type ShownItem = Omit<OverviewItem, "tone"> & { tone: ShownTone; running?: boolean };
export type ShownOverview = Omit<Overview, "items" | "counts"> & { items: ShownItem[]; counts: Omit<Overview["counts"], "awaitingTest"> & { tests?: number; unverified?: number } };

export const toneNames: Record<ShownTone, string> = { needs_dan: "To decide", test: "Awaiting test", needs_you: "Needs you", working: "Working", queued: "Queued", done: "Done" };
/** The issue label of a routine test for Dan. It wins over a needs-decision label on the same issue. */
export const testLabel = "awaiting-test";
export const needsTest = (issue: { state: string; labels: string[] }) => issue.state === "open" && issue.labels.some(label => label.toLowerCase() === testLabel);
/** What Dan is asked to do about a test, in the server's words. */
export const testAction = "Try it and say whether it works";
/** A server that tells tests from decisions counts its tests. An older one does not, and only the issue labels can then tell them apart. */
export const testsSorted = (overview: Overview) => overview.counts.awaitingTest !== undefined;
/** Waits on Dan: a decision, a test, or one of the two when the labels are unknown. */
export const forDan = (tone: ShownTone) => tone === "needs_dan" || tone === "test" || tone === "needs_you";
/** Everything that waits on Dan. It only says whether anything waits: decisions and tests are never shown as one figure. */
export const waitingCount = (counts: ShownOverview["counts"]) => counts.needsDan + (counts.tests ?? 0) + (counts.unverified ?? 0);
/** What may be a decision. Tests are counted apart, so they never read as something to decide. */
export const decisionCount = (counts: ShownOverview["counts"]) => counts.needsDan + (counts.unverified ?? 0);
const waits = (tone: ShownTone) => tone === "queued" || tone === "test" || tone === "needs_you";
export const stepNames: Record<OverviewStepId, string> = { queued: "Queued", coding: "Coding", pull_request: "PR open", checks: "Checks", review: "Review", merged: "Merged", released: "Released" };
export const priorityNames = { high: "High", normal: "Normal", low: "Low" } as const;
export const rolloutNames: Record<OverviewRollout["status"], string> = { verified: "Live", pending: "Deploying", failed: "Deploy failed", unknown: "Release unconfirmed", not_required: "No release" };
export const stepStateNames: Record<OverviewStepState, string> = { complete: "Done", current: "In progress", pending: "Not yet", needs_dan: "Needs you", unknown: "Unknown" };
export const checkNames = { none: "No checks", pending: "Checks running", passing: "Checks passing", failing: "Checks failing" } as const;
export const areaSourceNames = { label: "from the label", branch: "from the branch", title: "from the title" } as const;
const unfinishedNames: Partial<Record<OverviewStepId, string>> = { pull_request: "Pull request", merged: "Merge", released: "Release" };

/** A report that breaks the shared contract, or is for another project, is never drawn as if it were true. */
export const validOverview = (value: unknown, project?: string): value is Overview =>
  isFactoryOverview(value) && (project === undefined || value.project.id === project);

/** A step is named for what it reached only once it is complete: an unfinished release is never "Released". */
export const stepName = (step: OverviewStep) => (step.state === "complete" ? undefined : unfinishedNames[step.id]) ?? stepNames[step.id];
/** An item that is not being worked on waits at its current step. */
export const stepStateName = (step: OverviewStep, tone: ShownTone) => step.state === "current" && waits(tone) ? "Waiting" : stepStateNames[step.state];
/** The step the work is at: the one that needs Dan, else the current one, else one GitHub could not confirm, else the last complete one. */
export function activeStep(item: ShownItem) {
  return item.steps.find(step => step.state === "needs_dan") ?? item.steps.find(step => step.state === "current") ??
    item.steps.find(step => step.state === "unknown") ?? [...item.steps].reverse().find(step => step.state === "complete");
}
/** "Step 4 of 7: Checks" for the line under a row; null when the backend sent no steps. */
export function progress(item: ShownItem) {
  const step = activeStep(item);
  if (!step) return null;
  const waiting = step.state === "unknown" || step.state === "current" && waits(item.tone);
  return "Step " + (item.steps.indexOf(step) + 1) + " of " + item.steps.length + ": " + stepName(step) +
    (waiting ? " · " + stepStateName(step, item.tone).toLowerCase() : "");
}
/** Where a click on an item goes: its task when the Factory has one, else its issue. */
export const openTarget = (item: ShownItem) => item.taskId ? { taskId: item.taskId } : { issueNumber: item.issue.number };
/** How old the GitHub evidence of an item is, and that it could not be read again. */
export function evidenceAge(item: Pick<ShownItem, "evidenceAt" | "stale">, now = Date.now()) {
  const age = ago(item.evidenceAt, now);
  return (age === "now" ? "just now" : age === "–" ? "age unknown" : age + " ago") + (item.stale ? " · stale" : "");
}
const countKey = { needs_dan: "needsDan", test: "tests", needs_you: "unverified", working: "working", queued: "queued", done: "done" } as const;
const rank = (tone: ShownTone) => tone === "needs_dan" || tone === "needs_you" ? 0 : tone === "test" ? 1 : 2;

/** The report as Windows shows it. The server's split is the base: decisions are needsDan minus awaitingTest. A server that marks its tests
 *  also decides which are there to try, so a card label only replaces a decision it has not caught up with. For an older server the label
 *  wins, except while a deployment is running or failed, and without labels a decision is only "needs you". A closed issue holds no
 *  decision, so an older report cannot turn a tried test red. A board replaces nothing when it is stale or was read before the item's
 *  evidence. A claim with no running task is not said to be working on it. */
export function classifyOverview(overview: Overview, board?: Board): ShownOverview {
  const cards = new Map(board?.columns.flatMap(column => column.cards.map(card => [card.issue.number, card] as const)));
  const sorted = testsSorted(overview), { awaitingTest = 0, ...reported } = overview.counts;
  const counts: ShownOverview["counts"] = { ...reported, needsDan: reported.needsDan - awaitingTest, ...(awaitingTest > 0 && { tests: awaitingTest }) };
  const items = overview.items.map((item): ShownItem => {
    const card = cards.get(item.issue.number), from: ShownTone = item.awaitingTest ? "test" : item.tone;
    const current = card && !board!.stale && Date.parse(board!.fetchedAt) >= Date.parse(item.evidenceAt) ? card : undefined;
    const closed = current?.issue.state === "closed" && item.tone === "needs_dan";
    const releasing = item.rollout?.status === "pending" || item.rollout?.status === "failed";
    const labelled = !!current && needsTest(current.issue) && !releasing && (!sorted || from === "needs_dan");
    const tone: ShownTone = closed ? "done" : labelled ? "test" : !current && !sorted && from === "needs_dan" ? "needs_you" : from;
    const running = !!card?.task && (agentRunning(card.task) || card.task.state === "PauseRequested");
    if (tone === from) {
      if (item.awaitingTest) return { ...item, tone, running: false };
      const claimed = card && !running && tone === "working" && item.headline === "Working on it";
      return { ...item, running, ...(claimed && { headline: "Claimed by " + (item.worker ?? "an agent") }) };
    }
    counts[countKey[from]] = (counts[countKey[from]] ?? 0) - 1;
    counts[countKey[tone]] = (counts[countKey[tone]] ?? 0) + 1;
    return {
      ...item, tone, running: false,
      headline: tone === "needs_you" ? "Waiting for you" : closed ? "Closed" : "Ready for your test",
      action: tone === "needs_you" ? "Open the issue to see what it asks" : closed ? null : testAction,
      steps: item.steps.map(step => step.state === "needs_dan" ? { ...step, state: "pending", detail: null } : step),
    };
  }).sort((a, b) => rank(a.tone) - rank(b.tone));
  return { ...overview, stale: overview.stale || !!board?.stale, counts, items };
}
/** What is not done: decisions, then tests, then the backend's order. */
export const openItems = (overview: ShownOverview) => overview.items.filter(item => item.tone !== "done");
/** "4 open", or "4 of 9 open" when the server cut the list, so the number always matches the rows shown. */
export function openSummary(overview: ShownOverview) {
  const shown = openItems(overview).length, all = overview.counts.total - overview.counts.done;
  return (shown < all ? shown + " of " + all : shown) + " open";
}
/** What waits on Dan about a task or its issue: a decision or a test. Only a decision makes a task red. */
export const waitingFor = (overview: ShownOverview | undefined, task: { id: string; issueNumber?: number }) =>
  overview?.items.find(item => forDan(item.tone) && (item.taskId === task.id || item.issue.number === task.issueNumber));
export type BoardTest = { state: "ready" | "decision" | "held" | "unknown"; column: "needs_dan" | "in_progress" | "backlog" | "done"; item?: ShownItem };
/** Where the Board puts an issue labelled `awaiting-test`. The label alone never makes it ready: the report holds one back while it is
 *  deploying, failed to deploy, deferred or blocked, and a report that lacks the issue or predates its last change says nothing. */
export function boardTest(overview: ShownOverview | undefined, issue: { number: number; updatedAt: string }): BoardTest {
  const item = overview?.items.find(entry => entry.issue.number === issue.number);
  if (!item || item.tone === "needs_you" || Date.parse(issue.updatedAt) > Date.parse(item.evidenceAt)) return { state: "unknown", column: "needs_dan", item };
  if (item.tone === "test") return { state: "ready", column: "needs_dan", item };
  if (item.tone === "needs_dan") return { state: "decision", column: "needs_dan", item };
  return { state: "held", column: item.tone === "working" ? "in_progress" : item.tone === "done" ? "done" : "backlog", item };
}
export type Failure = { key: string; error: string } | null;
/** A failed read stays failed while it is retried: only a report that lands clears it. */
export const keepFailure = (previous: Failure, read: { key: string; loading: boolean; error?: string }): Failure =>
  read.error ? { key: read.key, error: read.error } : read.loading && previous?.key === read.key ? previous : null;
/** The tones with their counts, in the order they are drawn. A tone with nothing in it still shows its zero, except unread labels. */
export const toneCounts = (overview: ShownOverview) => (["needs_dan", "test", "needs_you", "working", "queued", "done"] as const)
  .map(tone => ({ tone, name: tone === "needs_you" ? "Not sorted" : toneNames[tone], count: overview.counts[countKey[tone]] ?? 0 }))
  .filter(({ tone, count }) => tone !== "needs_you" || count > 0);
/** "Last available" once the server says it could not refresh, or when this app could not reach it. */
export const freshness = (overview: ShownOverview, failed: boolean) => overview.stale || failed ? "stale" as const : undefined;
/** The same words on Home and in Factory: where the report is from and when. */
export const freshLabel = (overview: ShownOverview, failed: boolean, sample: boolean) =>
  sample ? "Sample data" : (freshness(overview, failed) ? "Last available · " : "GitHub ") + clockTime(overview.generatedAt);
/** How long ago, in the shortest honest words: "now", "12 min", "3 h", "2 d". */
export function ago(iso: string, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (!Number.isFinite(minutes)) return "–";
  return minutes < 1 ? "now" : minutes < 60 ? minutes + " min" : minutes < 1440 ? Math.round(minutes / 60) + " h" : Math.round(minutes / 1440) + " d";
}
/** The time of a read or a check, with the day when it was not today: an earlier report can still be on screen. */
export const clockTime = (iso: string | number, now = new Date()) => {
  const at = new Date(iso);
  return at.toLocaleString(undefined, { ...(at.toDateString() === now.toDateString() ? {} : { month: "short", day: "numeric" } as const), hour: "2-digit", minute: "2-digit" });
};
/** "3 days" for 72 hours: how far back finished work is still listed. */
export const doneWindow = (hours: number) => hours % 24 === 0 ? hours / 24 + (hours === 24 ? " day" : " days") : hours + " hours";
/** The line for the second row of an item: what Dan would sort or ask by, in one place. */
export const facts = (item: ShownItem) => [
  item.priority ? priorityNames[item.priority] + " priority" : null, item.area?.name ?? null, item.worker, item.phase, item.milestone,
].filter((part): part is string => !!part);
/** The words next to the tone: what Dan must do, else how far the work is. */
export const nowLine = (item: ShownItem) => item.action ?? progress(item) ?? toneNames[item.tone];

/** A sample for the preview without the desktop host: it covers every tone and the states that matter (deploying after the worker exited, a failed
 *  deployment, stale evidence). */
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
    counts: { needsDan: 1, working: 2, queued: 2, done: 1, total: 6 }, items, truncated: false, drift: [] };
}
