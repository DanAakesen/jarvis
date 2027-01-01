import type { VaultPreferenceChange } from './notes-preferences.js';
import { createHash } from 'node:crypto';
import { ToolRefusal } from '../core/tool-registry.js';
import { dayKey } from '../proactive/time.js';
import { parseTodosWithContext, taskMetadata } from '../proactive/todo-file.js';
import { encodeTaskMetadata, inheritedTaskScope, type TaskScope, taskLocalParts, validTaskTimeZone } from './task-metadata.js';
import { vaultTaskListLabel, vaultTaskListPath } from './task-paths.js';
import {
  MAX_VAULT_FILE_BYTES,
  VaultWriteConflictError,
  type createGitHubVaultClient,
} from './github-client.js';

export function newTaskText(value: string): string {
  return Array.from(value
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/<!--|--!?>/gu, ' ')
    .replace(/\[reminder::[^\]]*\]/giu, ' ')
    .replace(taskMetadata, ' ')
    .replace(/\s+/gu, ' ')
    .trim()).slice(0, 400).join('');
}

export interface TaskCreateInput {
  text: string;
  scope?: 'personal' | 'work';
  due?: string;
  time?: string;
  priority?: 'high' | 'medium' | 'normal';
  remindAtDue?: boolean;
  notes?: string;
  timeZone?: string;
  dueAt?: string;
}

export interface TaskCompleteInput {
  path: string;
  line: number;
  text: string;
  version: string;
  done: boolean;
}

export type TaskDeleteInput = Omit<TaskCompleteInput, 'done'>;

export interface TaskEditInput extends Omit<TaskCompleteInput, 'done'> {
  scope?: TaskScope;
  newText: string;
  due?: string | null;
  time?: string | null;
  priority?: 'high' | 'medium' | 'normal';
  remindAtDue?: boolean;
  notes?: string;
  timeZone?: string;
}

const textSchema = { type: 'string', minLength: 1, maxLength: 400 };
const dateSchema = { type: 'string', format: 'date' };
const timePattern = '^([01]\\d|2[0-3]):[0-5]\\d$';
const metadataProperties = {
  notes: { type: 'string', maxLength: 2000 },
  timeZone: { type: 'string', minLength: 1, maxLength: 100 },
};
const identityProperties = {
  path: { type: 'string', minLength: 1, maxLength: 180 },
  line: { type: 'integer', minimum: 1, maximum: 1_000_000 },
  text: { type: 'string', minLength: 1, maxLength: 400 },
  version: { type: 'string', pattern: '^[0-9a-f]{64}$' },
};

export const taskCreateSchema = {
  type: 'object',
  properties: {
    text: textSchema,
    scope: { type: 'string', enum: ['personal', 'work'] },
    due: dateSchema,
    time: { type: 'string', pattern: timePattern },
    priority: { type: 'string', enum: ['high', 'medium', 'normal'] },
    remindAtDue: { type: 'boolean', description: 'Notify at the task time, not the automatic one-hour lead. Requires due, time and high priority.' },
    ...metadataProperties,
  },
  required: ['text'],
  dependencies: { time: ['due'] },
  allOf: [{
    if: { properties: { remindAtDue: { const: true } }, required: ['remindAtDue'] },
    then: { required: ['due', 'time'], properties: { priority: { const: 'high' } } },
  }],
  additionalProperties: false,
};

export const taskCompleteSchema = {
  type: 'object',
  properties: { ...identityProperties, done: { type: 'boolean' } },
  required: ['path', 'line', 'text', 'version', 'done'],
  additionalProperties: false,
};

export const taskDeleteSchema = {
  type: 'object',
  properties: identityProperties,
  required: ['path', 'line', 'text', 'version'],
  additionalProperties: false,
};

export const taskEditSchema = {
  type: 'object',
  properties: {
    ...identityProperties,
    newText: textSchema,
    scope: { type: 'string', enum: ['personal', 'work'] },
    due: { type: ['string', 'null'], format: 'date' },
    time: { type: ['string', 'null'], pattern: timePattern },
    priority: { type: 'string', enum: ['high', 'medium', 'normal'] },
    remindAtDue: { type: 'boolean', description: 'Notify at the task time, not the automatic one-hour lead. Requires due, time and high priority.' },
    ...metadataProperties,
  },
  required: ['path', 'line', 'text', 'version', 'newText'],
  additionalProperties: false,
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function boundedText(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && Array.from(value).length >= 1 && Array.from(value).length <= maximum;
}

export function validTaskDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

export function validTaskTime(value: unknown): value is string {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/u.test(value);
}

function validIdentity(value: Record<string, unknown>): boolean {
  return boundedText(value.path, 180) && Number.isInteger(value.line) &&
    Number(value.line) >= 1 && Number(value.line) <= 1_000_000 &&
    boundedText(value.text, 400) && typeof value.version === 'string' && /^[0-9a-f]{64}$/u.test(value.version);
}

export function validateTaskCreateInput(value: unknown): value is TaskCreateInput {
  return record(value) && onlyKeys(value, ['text', 'scope', 'due', 'time', 'priority', 'remindAtDue', 'notes', 'timeZone', 'dueAt']) &&
    boundedText(value.text, 400) && (value.scope === undefined || value.scope === 'personal' || value.scope === 'work') &&
    (!('time' in value) || 'due' in value) &&
    (value.remindAtDue !== true || ('due' in value && 'time' in value && (!('priority' in value) || value.priority === 'high'))) &&
    (!('due' in value) || validTaskDate(value.due)) && (!('time' in value) || validTaskTime(value.time)) &&
    validMetadata(value) &&
    (!('dueAt' in value) || (typeof value.dueAt === 'string' && value.dueAt.length <= 40 &&
      Number.isFinite(Date.parse(value.dueAt)) && validTaskTimeZone(value.timeZone) && typeof value.due === 'string' && typeof value.time === 'string' &&
      taskLocalParts(new Date(value.dueAt), value.timeZone).due === value.due && taskLocalParts(new Date(value.dueAt), value.timeZone).time === value.time)) &&
    (!('remindAtDue' in value) || typeof value.remindAtDue === 'boolean') &&
    (!('priority' in value) || (typeof value.priority === 'string' && ['high', 'medium', 'normal'].includes(value.priority)));
}

export function validateTaskCompleteInput(value: unknown): value is TaskCompleteInput {
  return record(value) && onlyKeys(value, ['path', 'line', 'text', 'version', 'done']) &&
    validIdentity(value) && typeof value.done === 'boolean';
}

export function validateTaskDeleteInput(value: unknown): value is TaskDeleteInput {
  return record(value) && onlyKeys(value, ['path', 'line', 'text', 'version']) && validIdentity(value);
}

export function validateTaskEditInput(value: unknown): value is TaskEditInput {
  return record(value) && onlyKeys(value, ['path', 'line', 'text', 'version', 'newText', 'scope', 'due', 'time', 'priority', 'remindAtDue', 'notes', 'timeZone']) &&
    validIdentity(value) && boundedText(value.newText, 400) &&
    (value.scope === undefined || value.scope === 'personal' || value.scope === 'work') &&
    (!('due' in value) || value.due === null || validTaskDate(value.due)) &&
    (!('time' in value) || value.time === null || validTaskTime(value.time)) &&
    validMetadata(value) &&
    (!('remindAtDue' in value) || typeof value.remindAtDue === 'boolean') &&
    (!('priority' in value) || (typeof value.priority === 'string' && ['high', 'medium', 'normal'].includes(value.priority)));
}

function validMetadata(value: Record<string, unknown>): boolean {
  return (!('notes' in value) || (typeof value.notes === 'string' && Array.from(value.notes).length <= 2000 &&
    !/[\p{Cc}\p{Cf}]/u.test(value.notes.replace(/[\n\r\t]/gu, '')))) &&
    (!('timeZone' in value) || validTaskTimeZone(value.timeZone));
}

export class TaskWriteError extends Error {
  constructor(readonly statusCode: 400 | 409 | 503, message: string, readonly outcomeUnknown = false) {
    super(message);
    this.name = 'TaskWriteError';
  }
}

/** Only the read preceding a delete can give this proof. A failed write may already have committed. */
export class TaskDeleteReadError extends TaskWriteError {
  constructor() {
    super(503, 'Could not check the task. Nothing was deleted.');
  }
}

type DoneChange =
  | { status: 'mismatch' }
  | { status: 'refused'; message: string }
  | { status: 'unchanged'; version: string }
  | { status: 'changed'; content: string; version: string; completedLine?: number; nextLine?: number };

type RemoveChange =
  | { status: 'mismatch' }
  | { status: 'changed'; content: string };

type TextChange =
  | { status: 'mismatch' }
  | { status: 'refused' }
  | { status: 'unchanged'; version: string; done: boolean }
  | { status: 'changed'; content: string; version: string; done: boolean };

export interface TaskWriterOptions {
  client: Pick<ReturnType<typeof createGitHubVaultClient>, 'read' | 'write'>;
  validateWritePath: (value: string) => string;
  inTaskScope: (path: string) => boolean;
  shouldRedact: (value: string) => boolean;
  newTaskText: (value: string) => string;
  setTaskDone: (content: string, path: string, line: number, text: string, version: string, done: boolean, today: string) => DoneChange;
  removeTaskLine: (content: string, path: string, line: number, text: string, version: string) => RemoveChange;
  setTaskText: (
    content: string, path: string, line: number, text: string, version: string,
    edit: { newText: string; scope?: TaskScope | undefined; due?: string | null | undefined; time?: string | null | undefined; priority?: 'high' | 'medium' | 'normal' | undefined; remindAtDue?: boolean | undefined; notes?: string | undefined; timeZone?: string | undefined },
  ) => TextChange;
  appendVaultTask: (existing: string | null, taskLine: string, heading?: string) => { content: string; line: number } | null;
  vaultTaskId: (path: string, line: number) => string;
  loggedFolder: (path: string) => string;
  onWrite: () => void;
  wasWakeTaskAdded?: (jobKey: string, digest?: string) => Promise<boolean>;
  onPreferenceChange?: (operation: VaultPreferenceChange) => Promise<void>;
  log: (event: 'vault.write', fields: { outcome: 'ok' | 'error' | 'refused'; folder: string }) => void;
  now?: () => Date;
}

export interface NextTaskResult {
  id: string;
  path: string;
  line: number;
  text: string;
  scope: TaskScope;
  done: boolean;
  dueDate: string | null;
  dueTime: string | null;
  dueAt: string | null;
  priority: 'high' | 'medium' | 'normal';
  heading: string | null;
  version: string;
  remindAtDue: boolean;
  notes?: string;
  timeZone?: string;
}

export interface TaskWriteResult {
  id: string;
  path: string;
  line: number;
  text: string;
  done: boolean;
  dueDate: string | null;
  dueTime: string | null;
  dueAt: string | null;
  priority: 'high' | 'medium' | 'normal';
  version: string;
  commit: string | null;
  scope?: TaskScope;
  remindAtDue: boolean;
  notes?: string;
  timeZone?: string;
  nextTask?: NextTaskResult;
}

const changedMessage = 'This task changed in the vault. Refresh the list.';
const unknownMessage = 'The task save outcome is unknown. Refresh the task list and read the note before trying again; do not blindly retry.';

// The marker identifies an ordinal, not what the owner meant. Only PI can reconcile different wording.
export const WAKE_TASK_CONFLICT = 'This item number already belongs to a differently worded task. Read the stored task and compare it with the original. For the same obligation retry with its saved wording and item. Only for a separate obligation use the next unused item number.';
export const WAKE_TASK_SOURCE = 'pi-wake';

export function createTaskWriter(options: TaskWriterOptions) {
  function taskSnapshot(content: string, path: string, line: number): NextTaskResult {
    const task = parseTodosWithContext(content, path).find((candidate) => candidate.line === line);
    if (!task) throw new TaskWriteError(400, 'That wording cannot be saved on this task line.');
    return {
      id: options.vaultTaskId(path, line), path, line,
      text: options.shouldRedact(task.text) ? '[redacted]' : task.text,
      scope: task.scopeOverride ?? inheritedTaskScope(path, task.heading),
      done: task.done, dueDate: task.dueDate, dueTime: task.dueTime, dueAt: task.dueAt,
      priority: task.priorityLevel, heading: task.heading, version: task.version, remindAtDue: task.remindAtDue === true,
      ...(task.notes === undefined ? {} : { notes: options.shouldRedact(task.notes) ? '[redacted]' : task.notes }),
      ...(task.timeZone === undefined ? {} : { timeZone: task.timeZone }),
    };
  }

  function persisted(content: string, path: string, line: number, commit: string | null, nextLine?: number): TaskWriteResult {
    const task = taskSnapshot(content, path, line);
    return {
      id: task.id, path: task.path, line: task.line, text: task.text, scope: task.scope,
      done: task.done, dueDate: task.dueDate, dueTime: task.dueTime, dueAt: task.dueAt,
      priority: task.priority, version: task.version, commit, remindAtDue: task.remindAtDue,
      ...(task.notes === undefined ? {} : { notes: task.notes }),
      ...(task.timeZone === undefined ? {} : { timeZone: task.timeZone }),
      ...(nextLine === undefined ? {} : { nextTask: taskSnapshot(content, path, nextLine) }),
    };
  }

  function planCreate(input: TaskCreateInput, sourceMessageId?: string, submissionId?: string) {
    if (!validateTaskCreateInput(input)) throw new TaskWriteError(400, 'Invalid task input. Supply text and a valid optional date and time; scope defaults to Personal.');
    const folder = input.scope === 'work' ? 'Work' : 'Personal';
    const text = cleanText(input.text);
    if (input.notes && options.shouldRedact(input.notes)) throw new TaskWriteError(400, 'Secrets and credentials can never be saved to the vault.');
    const path = options.validateWritePath(vaultTaskListPath(input.scope));
    if (!options.inTaskScope(path)) throw new TaskWriteError(400, 'That note does not hold vault tasks.');
    if (input.time && !input.due) throw new TaskWriteError(400, 'Pick a day for the time.');
    const priority = input.priority === 'high' ? ' ⏫' : input.priority === 'medium' ? ' 🔼' : '';
    if (input.remindAtDue && (!input.due || !input.time || input.priority !== 'high')) {
      throw new TaskWriteError(400, 'An exact-time reminder needs due (YYYY-MM-DD), time (HH:mm in Copenhagen) and priority high.');
    }
    if (submissionId !== undefined && !/^[0-9a-f-]{36}$/u.test(submissionId)) throw new TaskWriteError(400, 'Invalid task submission identifier.');
    const identity: unknown[] = [sourceMessageId, input.scope ?? 'personal', text, input.due, input.time, input.priority, input.remindAtDue === true];
    // A wake's own task is the same task whatever note it carries: a reworded note from a later wake must not add it again.
    const notes = sourceMessageId === WAKE_TASK_SOURCE ? undefined : input.notes;
    if (notes !== undefined || input.timeZone !== undefined || input.dueAt !== undefined) identity.push({ notes, timeZone: input.timeZone, dueAt: input.dueAt });
    const legacyId = sourceMessageId ? createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 24) : undefined;
    const stableId = submissionId ?? legacyId;
    const metadata = encodeTaskMetadata({ notes: input.notes, timeZone: input.timeZone, dueAt: input.dueAt });
    const taskLine = `- [ ] ${text}${priority}${input.due ? ` 📅 ${input.due}${input.time ? ` ${input.time}` : ''}` : ''}${input.remindAtDue ? ' [reminder:: at_due_time]' : ''}${stableId ? ` 🆔 ${stableId}` : ''}${metadata ? ` ${metadata}` : ''}`;
    return { folder, path, stableId, legacyId, taskLine, text };
  }

  function safeLog(outcome: 'ok' | 'error' | 'refused', folder: string) {
    try { options.log('vault.write', { outcome, folder }); } catch { /* Logging cannot change a persisted write's outcome. */ }
  }

  async function run<T>(folder: () => string, action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      safeLog(error instanceof ToolRefusal || (error instanceof TaskWriteError && error.statusCode === 400) ? 'refused' : 'error', folder());
      if (error instanceof TaskWriteError) throw error;
      if (error instanceof ToolRefusal) throw new TaskWriteError(400, error.message);
      if (error instanceof VaultWriteConflictError) throw new TaskWriteError(409, changedMessage);
      throw new TaskWriteError(503, unknownMessage, true);
    }
  }

  function cleanText(value: string): string {
    const text = options.newTaskText(value);
    if (Array.from(text).length < 2) throw new TaskWriteError(400, 'Write a few words for the task.');
    if (options.shouldRedact(value) || options.shouldRedact(text)) {
      throw new TaskWriteError(400, 'Secrets and credentials can never be saved to the vault.');
    }
    return text;
  }

  function checkSize(content: string, create = false) {
    if (Buffer.byteLength(content, 'utf8') > MAX_VAULT_FILE_BYTES) {
      throw new TaskWriteError(400, create ? 'The task note is full. Nothing was added.' : 'The task note is full. Nothing was saved.');
    }
  }

  function saved(folder: string) {
    try { options.onWrite(); } catch { safeLog('error', folder); }
    safeLog('ok', folder);
  }

  async function update(input: TaskCompleteInput | TaskEditInput, signal: AbortSignal, operation: 'complete' | 'edit'): Promise<TaskWriteResult> {
    let folder = 'other';
    return run(() => folder, async () => {
      if (!(operation === 'complete' ? validateTaskCompleteInput(input) : validateTaskEditInput(input))) {
        throw new TaskWriteError(400, 'Invalid task input. Read the task list and supply its path, line, text and version.');
      }
      const complete = 'done' in input;
      const path = options.validateWritePath(input.path);
      folder = options.loggedFolder(path);
      if (!options.inTaskScope(path)) throw new TaskWriteError(400, 'That note does not hold vault tasks.');
      const newText = complete || input.newText === input.text ? input.text : cleanText(input.newText);
      if (!complete && input.notes && options.shouldRedact(input.notes)) throw new TaskWriteError(400, 'Secrets and credentials can never be saved to the vault.');
      for (let attempt = 0; attempt < 2; attempt += 1) {
        signal.throwIfAborted();
        const current = await options.client.read(path, signal);
        if (!current) throw new TaskWriteError(409, 'The task note no longer exists. Refresh the list.');
        const today = dayKey((options.now ?? (() => new Date()))());
        const change = complete
          ? options.setTaskDone(current.content, path, input.line, input.text, input.version, input.done, today)
          : options.setTaskText(current.content, path, input.line, input.text, input.version, {
            newText, scope: input.scope, due: input.due, time: input.time, priority: input.priority, remindAtDue: input.remindAtDue,
            notes: input.notes, timeZone: input.timeZone,
          });
        if (change.status === 'mismatch') throw new TaskWriteError(409, changedMessage);
        if (change.status === 'refused') {
          throw new TaskWriteError(400, 'message' in change && typeof change.message === 'string' && change.message
            ? change.message
            : 'That wording cannot be saved on this task line.');
        }
        if (change.status === 'unchanged') {
          if (complete && input.done) await options.onPreferenceChange?.({ op: 'unpinTask', id: path + '#' + input.version });
          return persisted(current.content, path, input.line, null);
        }
        checkSize(change.content);
        const targetLine = 'completedLine' in change && change.completedLine !== undefined ? change.completedLine : input.line;
        const nextLine = 'nextLine' in change ? change.nextLine : undefined;
        const result = persisted(change.content, path, targetLine, null, nextLine);
        try {
          signal.throwIfAborted();
          const commit = await options.client.write(path, change.content,
            `jarvis: ${complete ? input.done ? 'complete' : 'reopen' : 'edit'} a task\n\nCo-authored-by: Jarvis`,
            current.sha, signal);
          const oldKey = path + '#' + input.version;
          const newKey = path + '#' + result.version;
          if (complete) {
            await options.onPreferenceChange?.({ op: 'unpinTask', id: oldKey });
            // Reopening can reproduce the original unchecked line hash, including pins left by older clients.
            if (!input.done) await options.onPreferenceChange?.({ op: 'unpinTask', id: newKey });
          } else if (oldKey !== newKey) {
            await options.onPreferenceChange?.({ op: 'replaceTask', from: oldKey, to: newKey });
          }
          saved(folder);
          return { ...result, commit };
        } catch (error) {
          if (!(error instanceof VaultWriteConflictError) || attempt === 1) throw error;
        }
      }
      throw new TaskWriteError(409, changedMessage);
    });
  }

  return {
    complete(input: TaskCompleteInput, signal = AbortSignal.timeout(30_000)) {
      return update(input, signal, 'complete');
    },
    edit(input: TaskEditInput, signal = AbortSignal.timeout(30_000)) {
      return update(input, signal, 'edit');
    },
    /** Deletes exactly the task line the owner saw. A changed line or note is a conflict, never a guess. */
    async remove(input: TaskDeleteInput, signal = AbortSignal.timeout(30_000)): Promise<void> {
      let folder = 'other';
      return run(() => folder, async () => {
        if (!validateTaskDeleteInput(input)) {
          throw new TaskWriteError(400, 'Invalid task input. Read the task list and supply its path, line, text and version.');
        }
        const path = options.validateWritePath(input.path);
        folder = options.loggedFolder(path);
        if (!options.inTaskScope(path)) throw new TaskWriteError(400, 'That note does not hold vault tasks.');
        for (let attempt = 0; attempt < 2; attempt += 1) {
          let current;
          try {
            signal.throwIfAborted();
            current = await options.client.read(path, signal);
            signal.throwIfAborted();
          } catch {
            throw new TaskDeleteReadError();
          }
          if (!current) throw new TaskWriteError(409, 'The task note no longer exists. Refresh the list.');
          const change = options.removeTaskLine(current.content, path, input.line, input.text, input.version);
          if (change.status === 'mismatch') throw new TaskWriteError(409, changedMessage);
          try {
            await options.client.write(path, change.content, 'jarvis: delete a task\n\nCo-authored-by: Jarvis', current.sha, signal);
          } catch (error) {
            if (!(error instanceof VaultWriteConflictError) || attempt === 1) throw error;
            continue;
          }
          await options.onPreferenceChange?.({ op: 'unpinTask', id: path + '#' + input.version });
          saved(folder);
          return;
        }
        throw new TaskWriteError(409, changedMessage);
      });
    },
    /** The exact line `create` would append for this input, without reading or writing the vault. */
    plannedLine(input: TaskCreateInput, sourceMessageId?: string, submissionId?: string): string {
      return planCreate(input, sourceMessageId, submissionId).taskLine;
    },
    /**
     * Appends one task. With a stable ID an existing line carrying it is returned instead of a second one. Given
     * `expectedLine`, that existing line is adopted only when it is exactly that line; anything else is a conflict.
     */
    async create(
      input: TaskCreateInput, signal = AbortSignal.timeout(30_000), sourceMessageId?: string, submissionId?: string, expectedLine?: string, wakeDigest?: string,
    ): Promise<TaskWriteResult> {
      let folder = 'other';
      return run(() => folder, async () => {
        // The note keeps its original short marker. The full job key proves a prior add even after deletion.
        const job = sourceMessageId === WAKE_TASK_SOURCE ? submissionId : undefined;
        const planned = planCreate(input, sourceMessageId, job?.slice(0, 36) ?? submissionId);
        const sameDeadline = (task: { dueDate: string | null; dueTime: string | null }) =>
          (task.dueDate ?? null) === (input.due ?? null) && (task.dueTime ?? null) === (input.time ?? null);
        folder = planned.folder;
        const { path, stableId, taskLine, text } = planned;
        if (expectedLine !== undefined && taskLine !== expectedLine) {
          throw new TaskWriteError(409, 'This task no longer matches the line that was planned. Nothing was added.');
        }
        for (let attempt = 0; attempt < 2; attempt += 1) {
          signal.throwIfAborted();
          const current = await options.client.read(path, signal);
          if (stableId && current) {
            const lines = current.content.split(/\r?\n/u);
            const findMarker = (id: string) => lines.findIndex(line => new RegExp(`🆔\\s*${id}(?![a-z\\d-])`, 'iu').test(line));
            let existing = findMarker(stableId);
            if (existing < 0 && sourceMessageId === WAKE_TASK_SOURCE) {
              // Check the former wording-based ID even on completed lines. An exact open task needs no marker.
              if (submissionId && planned.legacyId) existing = findMarker(planned.legacyId);
              if (existing < 0) {
                const open = parseTodosWithContext(current.content, path).find(task => !task.done && task.text === text && sameDeadline(task));
                if (open) return persisted(current.content, path, open.line, null);
              }
            }
            if (existing >= 0) {
              if (expectedLine !== undefined && lines[existing] !== expectedLine) {
                throw new TaskWriteError(409, 'A different task line already holds this task identity. Nothing was added.');
              }
              const prior = persisted(current.content, path, existing + 1, null);
              if (submissionId && sourceMessageId === WAKE_TASK_SOURCE && prior.text !== text) {
                throw new TaskWriteError(409, WAKE_TASK_CONFLICT);
              }
              if (job && !sameDeadline(prior)) {
                throw new TaskWriteError(409, 'This item already has a different deadline. Leave it unchanged. For a separate obligation use the next unused item number.');
              }
              return prior;
            }
          }
          if (job && await options.wasWakeTaskAdded?.(job, wakeDigest)) {
            throw new TaskWriteError(409, 'I already added this item and it is no longer here. Leave it removed. Only a separate obligation gets a new item number.');
          }
          const next = options.appendVaultTask(current?.content ?? null, taskLine, vaultTaskListLabel(input.scope));
          if (!next) throw new TaskWriteError(400, `The ${vaultTaskListLabel(input.scope)} note ends inside a code block, so nothing was added.`);
          checkSize(next.content, true);
          const result = persisted(next.content, path, next.line, null);
          if (input.due && (result.dueDate !== input.due || result.dueTime !== (input.time ?? null))) {
            throw new TaskWriteError(400, 'That local date/time does not exist. Choose a valid local time.');
          }
          try {
            signal.throwIfAborted();
            const commit = await options.client.write(path, next.content,
              'jarvis: add a task\n\nCo-authored-by: Jarvis', current?.sha, signal);
            saved(folder);
            return { ...result, commit };
          } catch (error) {
            if (!(error instanceof VaultWriteConflictError) || attempt === 1) throw error;
          }
        }
        throw new TaskWriteError(409, changedMessage);
      });
    },
  };
}
