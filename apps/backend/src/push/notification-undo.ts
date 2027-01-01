import { createHash } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readVaultTasks } from '../proactive/todo-discovery.js';
import { TaskDeleteReadError, TaskWriteError, type TaskDeleteInput } from '../vault/task-writes.js';

function revision(task: Pick<TaskDeleteInput, 'path' | 'text' | 'version'>) {
  // The writer rechecks the current line. Moving an unchanged task within the same file does not change its identity.
  return createHash('sha256').update(JSON.stringify([task.path, task.text, task.version])).digest('hex');
}

/** Only the confirmed creation of one new task has a known inverse. A match with a pre-existing task has no commit. */
export function createdTaskTarget(tool: string, result: unknown): string | undefined {
  if (tool !== 'vault_task_create' || !result || typeof result !== 'object') return;
  const item = result as Record<string, unknown>;
  if (item.done !== false || item.nextTask != null || typeof item.commit !== 'string' || !item.commit ||
      typeof item.version !== 'string' || !item.version || typeof item.path !== 'string' || !item.path ||
      typeof item.text !== 'string' || !item.text || typeof item.line !== 'number' || !Number.isSafeInteger(item.line)) return;
  return revision({ path: item.path, text: item.text, version: item.version });
}

export type UndoState = 'undone' | 'changed' | 'unverified';
export interface NotificationUndoStore {
  lookup(id: string, session: string, message: string, claim: boolean): Promise<{ target: string } | { status: UndoState | 'running' | 'gone' }>;
  /** NULL releases a claim only if the Vault write never started. */
  finish(id: string, status: UndoState | null): Promise<void>;
}
interface UndoDependencies {
  receipts: NotificationUndoStore;
  vault: Parameters<typeof readVaultTasks>[0];
  remove(input: TaskDeleteInput, signal: AbortSignal): Promise<void>;
}

async function undoNotificationTask({ receipts, vault, remove }: UndoDependencies,
  id: string, sessionId: string, messageId: string, claim: boolean) {
  const claimed = await receipts.lookup(id, sessionId, messageId, claim);
  if ('status' in claimed) return claimed;
  const signal = AbortSignal.timeout(30_000);
  let matches;
  try {
    matches = (await readVaultTasks(vault, signal, true)).filter(task => !task.done && revision(task) === claimed.target);
    signal.throwIfAborted();
  } catch {
    if (claim) await receipts.finish(id, null);
    return { status: 'retry' };
  }
  let status: UndoState = 'unverified';
  try {
    if (matches.length !== 1) status = 'changed';
    else {
      const { path, line, text, version } = matches[0]!;
      if (!claim) return { status: 'ready', task: text };
      // The owner explicitly chose Delete task. The normal Vault delete writer rechecks this exact revision on write.
      await remove({ path, line, text, version }, signal);
      status = 'undone';
    }
  } catch (error) {
    if (error instanceof TaskDeleteReadError) {
      await receipts.finish(id, null);
      return { status: 'retry' };
    }
    if (error instanceof TaskWriteError && error.statusCode === 409) status = 'changed';
  }
  if (claim) await receipts.finish(id, status);
  return { status };
}

export function registerNotificationUndo<Logger extends FastifyBaseLogger>(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>, dependencies: UndoDependencies,
) {
  const key = { type: 'string', pattern: '^[1-9][0-9]{0,18}$' };
  app.post<{ Params: { id: string }; Body: { sessionId: string; messageId: string; operation: 'preview' | 'delete' } }>('/now/actions/:id/undo', {
    bodyLimit: 256,
    schema: {
      params: { type: 'object', required: ['id'], properties: {
        id: { type: 'string', pattern: '^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$' },
      } },
      body: { type: 'object', required: ['messageId', 'sessionId', 'operation'], additionalProperties: false,
        properties: { messageId: key, sessionId: key, operation: { type: 'string', enum: ['preview', 'delete'] } } },
    },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (request.principal?.objectId.toLowerCase() !== app.ownerObjectId.toLowerCase()) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    const { messageId, sessionId } = request.body;
    if ([sessionId, messageId].some(value => BigInt(value) > 9_223_372_036_854_775_807n)) {
      return reply.code(400).send({ error: 'Invalid notification' });
    }
    try {
      const result = await undoNotificationTask(dependencies, request.params.id, sessionId, messageId, request.body.operation === 'delete');
      const { status } = result;
      return reply.code(status === 'undone' || status === 'ready' ? 200 : status === 'gone' ? 404 : status === 'changed' ? 409 :
        status === 'running' || status === 'retry' ? 503 : 502).send(result);
    } catch {
      return reply.code(503).send({ status: 'unverified' });
    }
  });
}
