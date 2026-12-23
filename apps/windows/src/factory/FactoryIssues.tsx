import { useCallback, useEffect, useMemo } from "react";
import { useWorkspaceRead } from "../ui/useWorkspaceRead";
import { useFactoryRefresh } from "../chat/FactoryReadStatus";
import { columns, sampleBoard, titleCase, validTasks, type Board, type BoardCard, type Job } from "../chat/factory-data";
import { checkNames, needsTest, testLabel, toneNames, type ShownItem } from "./overview";

const validLabels = (value: unknown): value is string[] => Array.isArray(value) && value.every(label => typeof label === "string");

export function useFactoryBoard(account: string | null, project: string, tick: number, enabled = true) {
  const valid = useCallback((board: Board) => board?.project?.id === project && Array.isArray(board.columns) &&
    board.columns.every(c => Array.isArray(c.cards) && c.cards.every(card => card.issue?.title && Array.isArray(card.issue.blockedBy) && validLabels(card.issue.labels))), [project]);
  const read = useWorkspaceRead(account, "factoryBoard", { project }, sampleBoard, valid, enabled);
  useFactoryRefresh(read.refresh);
  useEffect(() => { if (tick) read.refresh(); }, [tick]);
  return read;
}

// One project-scoped board read fills gaps in older task responses. An explicit [] always wins.
export function useTaskLabels(account: string | null, project: string, tasks: Job[] | undefined, tick = 0, paged = false) {
  const missing = !!tasks?.some(task => task.issueNumber && !validLabels(task.issueLabels));
  const board = useFactoryBoard(account, project, tick, missing || paged);
  const byIssue = useMemo(() => new Map(board.data?.columns.flatMap(column =>
    column.cards.map(({ issue }) => [issue.number, issue.labels] as const))), [board.data]);
  const labels = (task: Job) => validLabels(task.issueLabels) ? task.issueLabels :
    task.projectId === project && task.issueNumber ? byIssue.get(task.issueNumber) : undefined;
  return { labels, loading: board.loading && !board.data };
}

export function IssueLabels({ labels, compact = false }: { labels?: string[]; compact?: boolean }) {
  if (!validLabels(labels) || !labels.length) return <span className="jv-faint" title={validLabels(labels) ? "No GitHub labels" : "GitHub labels unavailable"}>–</span>;
  return <span className="jv-issue-labels" title={labels.join(", ")} aria-label={labels.join(", ")} role="group">
    {(compact ? [...labels].sort((a, b) => Number(b.toLowerCase() === testLabel) - Number(a.toLowerCase() === testLabel)).slice(0, 1) : labels).map(label => <span className="jv-chip" key={label}><span>{label}</span></span>)}
    {compact && labels.length > 1 && <span className="jv-faint">+{labels.length - 1}</span>}
  </span>;
}

// Plain text, one complete item per line. The board and the task list can have different states.
function item(number: number | undefined, title: string, labels: string[] | undefined, fields: (string | undefined | null)[]) {
  return ["- " + (number ? "#" + number + " " : "") + title,
    number ? "Labels: " + (validLabels(labels) ? labels.join(", ") || "none" : "unavailable") : undefined, ...fields]
    .filter(Boolean).join(" · ").replace(/[\r\n\t]+/g, " ");
}
export function copyIssues(rows: { card: BoardCard; lane: string }[]) {
  return rows.map(({ card: { issue, pr, task }, lane }) => {
    const test = needsTest(issue);
    return item(issue.number, issue.title, issue.labels, [
      test ? toneNames.test : lane === "needs_dan" ? toneNames.needs_dan : columns[lane], ...(test ? [] : [task?.agent ?? issue.worker, task?.activity]),
      pr && (pr.draft ? "Draft PR #" : "PR #") + pr.number, pr?.checks,
      issue.blockedBy?.length ? "Blocked by " + issue.blockedBy.map(n => "#" + n).join(", ") : undefined, issue.updatedAt,
    ]);
  }).join("\n");
}
export function copyOverview(items: ShownItem[], labels: (number: number) => string[] | undefined) {
  return items.map(({ issue, tone, headline, action, worker, pr, evidenceAt, stale }) => item(issue.number, issue.title, labels(issue.number), [
    toneNames[tone], headline, action, tone === "test" ? undefined : worker, pr && (pr.draft ? "Draft PR #" : "PR #") + pr.number, pr && checkNames[pr.checks],
    "Evidence " + evidenceAt + (stale ? " (stale)" : ""),
  ])).join("\n");
}
export function copyTasks(tasks: Job[], labels: (task: Job) => string[] | undefined) {
  return tasks.map(t => item(t.issueNumber, t.title, labels(t), [
    titleCase(t.state), t.agent, t.activity, t.branch, "Attempt " + t.attemptCount,
    t.pullRequest && "PR #" + t.pullRequest.number + (t.pullRequest.state ? " " + t.pullRequest.state : ""), t.checks, t.createdAt,
  ])).join("\n");
}

// Start at the first page even when Copy was pressed on a later one. Never write a partial list.
export async function allTasks(filter: { projectId: string; state: string; agent: string }, signal: AbortSignal) {
  const tasks: Job[] = [], seen = new Set<string>();
  const limit = 100;
  for (let offset = 0; offset <= 10000; offset += limit) {
    signal.throwIfAborted();
    const page = await window.jarvisWindow!.workspace<{ tasks: Job[]; offset: number; limit: number }>("factoryTasks",
      { ...filter, offset: String(offset), limit: String(limit) });
    if (!validTasks(page) || page.offset !== offset || page.limit !== limit) throw Error("Incomplete task page");
    for (const task of page.tasks) {
      if (seen.has(task.id) || task.projectId !== filter.projectId || (filter.state && task.state !== filter.state) ||
        (filter.agent && task.agent !== filter.agent)) throw Error("Task list changed");
      seen.add(task.id);
      tasks.push(task);
    }
    if (!tasks.length) throw Error("The matching tasks are no longer available");
    if (page.tasks.length < limit) return tasks;
  }
  throw Error("Could not read all matching tasks");
}
