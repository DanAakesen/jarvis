import { listReadout } from '../core/list-readout.js';
import type { JarvisTool } from '../core/tool-registry.js';

export const taskStateWords: Readonly<Record<string, Readonly<Record<'da' | 'en', string>>>> = {
  Ready: { en: 'ready', da: 'klar' },
  Running: { en: 'running', da: 'kører' },
  PauseRequested: { en: 'pausing', da: 'sættes på pause' },
  Paused: { en: 'paused', da: 'sat på pause' },
  NeedsAttention: { en: 'needs attention', da: 'kræver opmærksomhed' },
  Done: { en: 'done', da: 'færdig' },
  Cancelled: { en: 'cancelled', da: 'annulleret' },
};

const factoryTasks = listReadout({
  items: 'tasks',
  noun: { en: { one: 'Factory task', many: 'Factory tasks' }, da: { one: 'Factory-opgave', many: 'Factory-opgaver' } },
  describe: (task, language) => [
    task.title,
    typeof task.state === 'string' && Object.hasOwn(taskStateWords, task.state) ? taskStateWords[task.state]![language] : undefined,
  ],
});

/**
 * What Dan is told from a finished list of Software Factory tasks when the model wrote no answer. The list is the first page: a page
 * that came back full may have more behind it, and is said to. A later page is not the whole list, so it gives nothing.
 */
export const factoryTasksReadout: NonNullable<JarvisTool['readout']> = (result, input, language) => {
  const page = result !== null && typeof result === 'object' ? result as { tasks?: unknown; limit?: unknown; offset?: unknown } : {};
  if (page.offset !== undefined && page.offset !== 0) return undefined;
  const full = Array.isArray(page.tasks) && typeof page.limit === 'number' && page.tasks.length >= page.limit;
  return factoryTasks(full ? { ...page, truncated: true } : result, input, language);
};
