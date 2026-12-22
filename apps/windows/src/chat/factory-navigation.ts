import type { Board, Job, Project } from "./factory-data";

export type FactoryTarget = { taskId?: string; issueNumber?: number };
export type FactoryLocation = FactoryTarget & { projectId: string; commandId: string };

/** What Factory shows for a destination: a task on its own, else its issue found on the board. */
export function factoryLanding({ taskId, issueNumber }: FactoryTarget) {
  const issue = !taskId && issueNumber;
  return { view: issue ? "Board" as const : "Tasks" as const, detail: taskId ?? "", query: issue ? "#" + issue : "" };
}

// Issue numbers are repository-local. Never infer a project from the first hit.
export async function resolveFactory(
  target: FactoryTarget,
  projects: Project[],
  task: (id: string) => Promise<Job>,
  board: (id: string) => Promise<Board>,
) {
  if (target.taskId) {
    const job = await task(target.taskId);
    if (job.id !== target.taskId || !projects.some(p => p.id === job.projectId) ||
        target.issueNumber && job.issueNumber !== target.issueNumber)
      throw Error("The Factory task does not match this destination.");
    return job.projectId;
  }
  if (projects.length !== 1) throw Error("Specify a Factory task ID to identify the repository.");
  const id = projects[0].id;
  const result = await board(id);
  if (result.project.id !== id || result.stale ||
      !result.columns.some(c => c.cards.some(card => card.issue.number === target.issueNumber)))
    throw Error("The issue is unavailable on the current board.");
  return id;
}

export function factoryLocation(): FactoryTarget {
  const item = document.querySelector<HTMLElement>("[data-factory-task], [data-focused-issue]");
  if (!item?.getClientRects().length) return {};
  return {
    ...(item.dataset.factoryTask && { taskId: item.dataset.factoryTask }),
    ...(item.dataset.focusedIssue && { issueNumber: Number(item.dataset.focusedIssue) }),
  };
}
