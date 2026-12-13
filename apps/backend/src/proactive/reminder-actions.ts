import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { TaskWriteError, type TaskCompleteInput } from '../vault/task-writes.js';
import { readVaultTasks, TodoDiscoveryError } from './todo-discovery.js';
import { reminderTarget, taskReminderKey } from './reminders.js';
import { dayKey, isQuietHour, localDateTimeInstant, localTimeLabel, shiftDate } from './time.js';

const tomorrowLocalTime = '09:00';
const tomorrowDayBoundary = '05:00';
const decisions = ['done', 'in_one_hour', 'tomorrow'] as const;
type Decision = typeof decisions[number];
type Completion = 'done' | 'stopped' | 'changed' | 'unverified';
type Claim = 'moved' | 'stopped' | 'completing';
type Outcome = Claim | Completion | 'gone' | 'busy' | 'too_late' | 'already_done';
export interface ReminderAction {
  targetHash: string;
  taskIdentity: string | null;
  reminderKey: string | null;
  dueAt: Date | null;
  outcome: Outcome | null;
  fireAt: Date | null;
}

export interface ReminderActions {
  prepare(reminderId: string, itemId: string, targetHash: string, occurrence?: Date): Promise<string | undefined>;
  read(id: string): Promise<ReminderAction | undefined>;
  claim(id: string, outcome: Claim, fireAt: Date | null): Promise<{ fireAt: Date | null } | undefined>;
  finish(id: string, result: Completion): Promise<void>;
}

interface Dependencies {
  actions: ReminderActions;
  vault: Parameters<typeof readVaultTasks>[0];
  complete(input: TaskCompleteInput, signal: AbortSignal): Promise<unknown>;
  wake(at: Date): void;
  now(): Date;
}

function snoozeTime(decision: Decision, now: Date, observesQuietHours: boolean) {
  if (decision === 'done') return null;
  const fireAt = decision === 'in_one_hour' ? new Date(now.getTime() + 3_600_000)
    : localDateTimeInstant(shiftDate(dayKey(now), localTimeLabel(now) < tomorrowDayBoundary ? 0 : 1), tomorrowLocalTime);
  if (!observesQuietHours || !isQuietHour(fireAt)) return fireAt;
  // Check expiry against the first time the automatic reminder may actually fire.
  const day = shiftDate(dayKey(fireAt), localTimeLabel(fireAt) < '07:00' ? 0 : 1);
  return localDateTimeInstant(day, '07:00');
}

function existing(row: ReminderAction | undefined) {
  if (!row) return { status: 'gone' as const };
  return {
    status: row.outcome === 'done' ? 'already_done' as const : row.outcome ?? 'changed' as const,
    ...(row.fireAt ? { fireAt: row.fireAt.toISOString() } : {}),
  };
}

export async function answerReminder(
  { actions, vault, complete, wake, now }: Dependencies, id: string, decision: Decision,
): Promise<{ status: Outcome; fireAt?: string }> {
  const row = await actions.read(id);
  if (!row || row.outcome) return existing(row);

  const signal = AbortSignal.timeout(30_000);
  const tasks = await readVaultTasks(vault, signal).catch(error => {
    if (error instanceof TodoDiscoveryError && error.reason === 'todo_file_missing') return [];
    throw error;
  });
  const matches = tasks.filter(task => row.taskIdentity !== null
    ? task.taskIdentity === row.taskIdentity : taskReminderKey(task) === row.reminderKey);
  if (!matches.length) return { status: 'gone' };
  if (matches.every(task => task.done)) return { status: 'already_done' };
  if (row.targetHash !== reminderTarget(matches)) return { status: 'changed' };

  const fireAt = snoozeTime(decision, now(), row.reminderKey !== null && !matches[0]!.remindAtDue);
  if (fireAt && row.dueAt && fireAt.getTime() >= row.dueAt.getTime() + 86_400_000) return { status: 'too_late' };
  const task = matches.length === 1 ? matches[0] : undefined;
  const claim = fireAt ? 'moved' : task ? 'completing' : 'stopped';
  // The SQL claim fences other devices. A vault write uses its own exact line/version check.
  const claimed = await actions.claim(id, claim, fireAt);
  if (!claimed) {
    const latest = await actions.read(id);
    return latest && !latest.outcome ? { status: 'busy' } : existing(latest);
  }
  if (fireAt) {
    if (!claimed.fireAt) return { status: 'unverified' };
    wake(claimed.fireAt);
    return { status: 'moved', fireAt: claimed.fireAt.toISOString() };
  }
  if (!task) return { status: 'stopped' };

  let status: Completion;
  try {
    const { path, line, text, version } = task;
    await complete({ path, line, text, version, done: true }, signal);
    status = 'done';
  } catch (error) {
    status = error instanceof TaskWriteError && error.statusCode === 409 ? 'changed'
      : error instanceof TaskWriteError && error.statusCode === 400 ? 'stopped' : 'unverified';
  }
  await actions.finish(id, status);
  return { status };
}

export function registerReminderActions<Logger extends FastifyBaseLogger>(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>, dependencies: Dependencies,
) {
  app.post<{ Params: { id: string }; Body: { decision: Decision } }>('/now/reminders/:id', {
    bodyLimit: 256,
    schema: {
      params: {
        type: 'object', required: ['id'], additionalProperties: false,
        properties: { id: { type: 'string', pattern: '^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$' } },
      },
      body: {
        type: 'object', required: ['decision'], additionalProperties: false,
        properties: { decision: { type: 'string', enum: decisions } },
      },
    },
  }, async (request, reply) => {
    if (!request.principal || request.principal.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    reply.header('Cache-Control', 'no-store');
    try {
      const result = await answerReminder(dependencies, request.params.id, request.body.decision);
      const conflict = result.status === 'changed' || result.status === 'too_late' ||
        (result.status === 'moved' && request.body.decision === 'done');
      const code = result.status === 'gone' ? 404 : conflict ? 409
        : result.status === 'unverified' ? 502 : result.status === 'busy' || result.status === 'completing' ? 503 : 200;
      return reply.code(code).send(result);
    } catch {
      return reply.code(503).send({ error: 'Could not verify the reminder. Check Tasks before trying again.' });
    }
  });
}
