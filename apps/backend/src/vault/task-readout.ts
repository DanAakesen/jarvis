import { listReadout, spokenDay } from '../core/list-readout.js';
import type { JarvisTool } from '../core/tool-registry.js';

const tasks = listReadout({
  items: 'items',
  total: 'total',
  noun: { en: { one: 'task', many: 'tasks' }, da: { one: 'opgave', many: 'opgaver' } },
  // Text, state and due date only. A task whose text the vault redacted is said to exist, never spelled.
  describe: (task, language) => {
    const danish = language === 'da';
    const day = spokenDay(task.dueDate, language);
    const time = typeof task.dueTime === 'string' && /^\d{2}:\d{2}$/u.test(task.dueTime) ? task.dueTime : undefined;
    const due = day ? (danish ? `senest ${day}${time ? ` kl. ${time}` : ''}` : `due ${day}${time ? ` at ${time}` : ''}`) : undefined;
    return [
      task.text === '[redacted]' ? (danish ? 'en privat opgave' : 'a private task') : task.text,
      task.done === true ? (danish ? 'færdig' : 'done') : undefined,
      due,
    ];
  },
});

/** What Dan is told from a finished read of his own task list when the model wrote no answer. A search of notes is not a task list. */
export const vaultTasksReadout: NonNullable<JarvisTool['readout']> = (result, input, language) => {
  if (input === null || typeof input !== 'object' || (input as { kind?: unknown }).kind !== 'tasks') return undefined;
  const said = tasks(result, input, language);
  if (said === undefined) return undefined;
  const { total, overdueNotListed: overdue } = result as { total?: unknown; overdueNotListed?: unknown };
  if (typeof overdue !== 'number' || !Number.isSafeInteger(overdue) || overdue < 1) return said;
  if (language === 'da') {
    const [noun, open] = overdue === 1 ? ['1 forfalden opgave', 'åben'] : [`${overdue} forfaldne opgaver`, 'åbne'];
    return total === 0
      ? `Der er ingen opgaver med frist i den periode, men ${noun} er stadig ${open}.`
      : `${said} Derudover er ${noun} stadig ${open}.`;
  }
  const still = overdue === 1 ? '1 overdue task is still open' : `${overdue} overdue tasks are still open`;
  return total === 0 ? `Nothing is due in that period, but ${still}.` : `${said} Also, ${still}.`;
};
