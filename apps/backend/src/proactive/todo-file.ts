import { createHash } from 'node:crypto';
import type { createGitHubVaultClient } from '../vault/github-client.js';
import { MAX_VAULT_FILE_BYTES } from '../vault/github-client.js';
import { localDateTimeInstant } from './time.js';
import { readTaskMetadata, taskLocalInstant, taskLocalParts, taskMetadataComment, type TaskScope } from '../vault/task-metadata.js';

type VaultReader = Pick<ReturnType<typeof createGitHubVaultClient>, 'tree' | 'read'>;

export interface ParsedTodo {
  text: string;
  dueAt: string | null;
  dueHasTime: boolean;
  done: boolean;
  highPriority: boolean;
  remindAtDue?: boolean;
}

export interface ParsedVaultTodo extends ParsedTodo {
  scopeOverride?: TaskScope;
  priorityLevel: 'high' | 'medium' | 'normal';
  dueDate: string | null;
  dueTime: string | null;
  /** The `✅ date` recorded on the line; absent when the Vault does not say when it was completed. */
  doneDate?: string;
  path: string;
  line: number;
  heading: string | null;
  taskIdentity: string;
  /** Opaque SHA-256 of the exact raw line, so a write can prove the line is unchanged since it was read. */
  version: string;
  notes?: string;
  timeZone?: string;
}

const dueMarkerPattern = /(?:📅\s*|\[due::\s*|\bdue:\s*)(\d{4}-\d{2}-\d{2})(?:(?:\s+|T)(\d{2}:\d{2}))?\]?/iu;
const dueMarkersPattern = /(?:📅\s*|\[due::\s*|\bdue:\s*)(\d{4}-\d{2}-\d{2})(?:(?:\s+|T)(\d{2}:\d{2}))?\]?/giu;
const highPriorityPattern = /(?:🔺|⏫|\[\s*priority\s*::\s*(?:highest|high)\s*\]|\(\s*priority\s*::\s*(?:highest|high)\s*\)|\bpriority\s*::?\s*P1\s*[-–—]\s*High\b)/iu;
const mediumPriorityPattern = /(?:🔼|\bpriority\s*::?\s*(?:medium\b|P2\b))/iu;
const priorityMarkersPattern = /\s*\[\s*priority\s*::?\s*[^\]]*\]|\s*\(\s*priority\s*::?\s*[^)]*\)|\s+\bpriority\s*::?.*$/giu;
const timeMarkerPattern = /🕒\s*(\d{2}:\d{2})/u;
export const taskMetadata = /[📅⏳🛫➕✅❌🔁🏁⏫🔼🔽⏬🔺🆔⛔🕒]/gu;

export function sanitizeFactText(value: string, maximum = 300): string {
  const withoutControls = value.replace(/\p{Cc}/gu, '');
  const withoutHtml = withoutControls.replace(/<[^>]*(?:>|$)/gu, '');
  const withoutLinks = withoutHtml.replace(/!?\[([^\]]*)\]\((?:<[^>]*>|[^)]*)\)/gu, '$1');
  const withoutAngles = withoutLinks.replace(/</gu, '');
  return Array.from(withoutAngles.replace(/\s+/gu, ' ').trim()).slice(0, maximum).join('');
}

export async function resolveTodoFile(
  vault: Pick<VaultReader, 'tree'>,
  signal: AbortSignal,
): Promise<{ path: string } | { reason: 'todo_file_missing' | 'todo_file_ambiguous' }> {
  const files = await vault.tree(signal);
  const matches = files.filter(({ path }) => !path.includes('/') && /^(?:task|tasks)\.md$/iu.test(path));
  if (matches.length === 0) return { reason: 'todo_file_missing' };
  if (matches.length > 1) return { reason: 'todo_file_ambiguous' };
  return { path: matches[0]!.path };
}

function dueDate(date: string, time: string | undefined): string | null {
  try {
    return (time
      ? localDateTimeInstant(date, time)
      : localDateTimeInstant(date, '23:59')).toISOString();
  } catch {
    return null;
  }
}

// Obsidian Tasks reads its fields from the end of a line, so the same symbols earlier on it (code, links, words) are text.
const trailingField = new RegExp(`(?<!\\\\)(?:${[
  /<!--(?:(?!-->)[^])*-->/u,
  /%%(?:(?!%%)[^])*%%/u,
  /(?<=\s)#[\p{L}\p{N}_/-]+/u,
  /(?<=\s)\^[\w-]+/u,
  /[✅❌⏳🛫➕]\uFE0F?\s*\d{4}-\d{2}-\d{2}/u,
  /(?:📅\uFE0F?|\bdue:)\s*\d{4}-\d{2}-\d{2}(?:(?:\s+|T)\d{2}:\d{2})?/u,
  /🕒\s*\d{2}:\d{2}/u,
  /[🔺⏫🔼🔽⏬]\uFE0F?/u,
  /🔁[^📅⏳🛫➕✅❌🔁🏁⏫🔼🔽⏬🔺🆔⛔🕒[\]`<#^]*/u,
  /[🆔⛔]\s*[a-z\d-]+(?:\s*,\s*[a-z\d-]+)*/u,
  /🏁\s*(?:delete|keep)/u,
  /\[[\p{L}\p{N}_ -]+::[^[\]]*\]/u,
  /\([\p{L}\p{N}_ -]+::[^()]*\)/u,
  /\bpriority\s*::?\s*(?:P[123](?:\s*[-–—]\s*(?:high|medium|low))?|highest|high|medium|normal|lowest|low)/u,
].map((field) => field.source).join('|')})\\s*$`, 'iu');

/** A final unescaped backslash is a Markdown line break. */
export const hardLineBreak = /(?<=(?<!\\)(?:\\\\)*)\\$/u;

/** The line's real done (`✅`) and cancelled (`❌`) date fields, left to right. */
export function closingMarks(line: string): { signifier: string; date: string; start: number; end: number }[] {
  const marks: ReturnType<typeof closingMarks> = [];
  if (!/[✅❌]/u.test(line)) return marks;
  let rest = line.replace(hardLineBreak, '');
  for (let field = trailingField.exec(rest); field; field = trailingField.exec(rest)) {
    const [mark, signifier, date] = /^([✅❌])\uFE0F?\s*(\d{4}-\d{2}-\d{2})/u.exec(field[0]) ?? [];
    if (mark && signifier && date) marks.unshift({ signifier, date, start: field.index, end: field.index + mark.length });
    rest = rest.slice(0, field.index);
  }
  return marks;
}

export function taskLineVersion(rawLine: string): string {
  return createHash('sha256').update(rawLine, 'utf8').digest('hex');
}

function taskIdentity(rawText: string, text: string): string {
  const stableId = /🆔\s*([a-z\d-]{1,80})/iu.exec(rawText)?.[1]?.toLocaleLowerCase('en');
  const identity = stableId
    ? `obsidian:${stableId}`
    : `text:${text.normalize('NFC').toLocaleLowerCase('en').replace(/\s+/gu, ' ').trim()}`;
  return createHash('sha256').update(identity, 'utf8').digest('hex');
}

export function parseTodosWithContext(content: string, path: string): ParsedVaultTodo[] {
  const lines = content.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  const todos: ParsedVaultTodo[] = [];
  let fence: string | undefined;
  let heading: string | null = null;
  for (const [index, line] of lines.entries()) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (delimiter) {
      if (!fence) fence = delimiter;
      else if (delimiter[0] === fence[0] && delimiter.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence) continue;
    const headingMatch = /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/u.exec(line);
    if (headingMatch) {
      heading = sanitizeFactText(headingMatch[1] ?? '') || null;
      continue;
    }
    const task = /^\s*[-*]\s+\[([ xX])\]\s*(.*)$/u.exec(line);
    if (!task) continue;
    const rawText = task[2] ?? '';
    const dueMarker = dueMarkerPattern.exec(rawText);
    const time = timeMarkerPattern.exec(rawText)?.[1] ?? dueMarker?.[2];
    const metadata = readTaskMetadata(rawText);
    let dueAt = dueMarker ? dueDate(dueMarker[1]!, time) : null;
    if (dueMarker && metadata.timeZone) {
      try {
        dueAt = taskLocalInstant(dueMarker[1]!, time ?? '23:59', metadata.timeZone);
        if (time && metadata.dueAt) {
          const represented = taskLocalParts(new Date(metadata.dueAt), metadata.timeZone);
          if (represented.due === dueMarker[1] && represented.time === time) dueAt = new Date(metadata.dueAt).toISOString();
        }
      } catch { dueAt = null; }
    }
    const text = sanitizeFactText(rawText
      .replace(taskMetadataComment, ' ')
      .replace(dueMarkersPattern, ' ')
      .replace(/\[reminder::\s*at_due_time\]/giu, ' ')
      .replace(/🕒\s*\d{2}:\d{2}/gu, ' ')
      .replace(/[⏳🛫➕✅❌]\s*\d{4}-\d{2}-\d{2}/gu, ' ')
      .replace(/🔁\s*[^📅⏳🛫➕✅❌🔁🏁⏫🔼🔽⏬🔺🆔⛔🕒[#^]*/gu, ' ')
      .replace(/[🆔⛔]\s*[a-z\d-]+(?:\s*,\s*[a-z\d-]+)*/giu, ' ')
      .replace(/🏁\s*(?:delete|keep)\b/giu, ' ')
      .replace(priorityMarkersPattern, ' ')
      .replace(taskMetadata, ' '), 400);
    const highPriority = highPriorityPattern.test(rawText);
    const doneDate = closingMarks(rawText).filter(({ signifier }) => signifier === '✅').at(-1)?.date;
    todos.push({
      text,
      dueAt,
      dueHasTime: time !== undefined && dueAt !== null,
      done: task[1]!.toLowerCase() === 'x',
      highPriority,
      ...(/\[reminder::\s*at_due_time\]/iu.test(rawText) ? { remindAtDue: true } : {}),
      priorityLevel: highPriority ? 'high' : mediumPriorityPattern.test(rawText) ? 'medium' : 'normal',
      dueDate: dueAt === null ? null : dueMarker?.[1] ?? null,
      dueTime: dueAt !== null && time !== undefined ? time : null,
      ...(doneDate === undefined ? {} : { doneDate }),
      path,
      line: index + 1,
      heading,
      taskIdentity: taskIdentity(rawText, text),
      version: taskLineVersion(line),
      ...(metadata.scope === undefined ? {} : { scopeOverride: metadata.scope }),
      ...(metadata.notes === undefined ? {} : { notes: metadata.notes }),
      ...(metadata.timeZone === undefined ? {} : { timeZone: metadata.timeZone }),
    });
  }
  return todos;
}

export function parseTodos(content: string): ParsedTodo[] {
  return parseTodosWithContext(content, '').map(({ text, dueAt, dueHasTime, done, highPriority, remindAtDue }) =>
    ({ text: sanitizeFactText(text), dueAt, dueHasTime, done, highPriority, ...(remindAtDue ? { remindAtDue } : {}) }));
}

export { MAX_VAULT_FILE_BYTES };
