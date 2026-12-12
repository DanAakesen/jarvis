import { isTodoFileWritable } from '../proactive/todo-lines.js';
import {
  MAX_VAULT_FILE_BYTES,
  VaultFileTooLargeError,
  VaultWriteConflictError,
  type VaultTreeFile,
  type createGitHubVaultClient,
} from './github-client.js';
import type { NotesPreferences } from './notes-preferences.js';
import { VAULT_TASK_LIST_RENAMES, type VaultTaskListRename } from './task-paths.js';

const taskLinePattern = /^\s*[-*]\s+\[[ xX]\]\s*(.*)$/u;
const stableIdPattern = /🆔\s*([a-z\d-]{1,80})/iu;
const proactiveMarkerPattern = /<!--\s*jarvis:p:([a-f\d]{16})\s*-->/iu;
const legacyHeadingPattern = /^\s*#\s+(?:Task inbox|Inbox)\s*#*\s*$/iu;
const fencePattern = /^ {0,3}(`{3,}|~{3,})/u;
const maxAttempts = 3;

const RENAME_COMMIT_MESSAGE = 'jarvis: rename task list note\n\nCo-authored-by: Jarvis';
const MERGE_COMMIT_MESSAGE = 'jarvis: merge legacy task list note\n\nCo-authored-by: Jarvis';

type TaskListRenameClient = Pick<ReturnType<typeof createGitHubVaultClient>, 'read' | 'move'>;

export interface TaskListMove {
  readonly from: string;
  readonly to: string;
}

export type TaskListMergeResult =
  | { readonly status: 'merged'; readonly content: string }
  | { readonly status: 'conflict' }
  | { readonly status: 'unwritable' };

function lineEnding(content: string): string {
  const index = content.indexOf('\n');
  return index > 0 && content[index - 1] === '\r' ? '\r\n' : '\n';
}

function collectTargetTaskState(content: string) {
  const lineCounts = new Map<string, number>();
  const stableIdLines = new Map<string, Set<string>>();
  const proactiveMarkerLines = new Map<string, Set<string>>();
  let fence: string | undefined;
  for (const line of content.replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    const delimiter = fencePattern.exec(line)?.[1];
    if (delimiter) {
      if (!fence) fence = delimiter;
      else if (delimiter[0] === fence[0] && delimiter.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence) continue;
    if (!taskLinePattern.test(line)) continue;
    lineCounts.set(line, (lineCounts.get(line) ?? 0) + 1);
    const stableId = stableIdPattern.exec(line)?.[1]?.toLocaleLowerCase('en');
    if (stableId) {
      const existing = stableIdLines.get(stableId) ?? new Set<string>();
      existing.add(line);
      stableIdLines.set(stableId, existing);
    }
    const marker = proactiveMarkerPattern.exec(line)?.[1]?.toLocaleLowerCase('en');
    if (marker) {
      const existing = proactiveMarkerLines.get(marker) ?? new Set<string>();
      existing.add(line);
      proactiveMarkerLines.set(marker, existing);
    }
  }
  return { lineCounts, stableIdLines, proactiveMarkerLines };
}

/**
 * Appends lines from the legacy note onto targetContent without dropping edits or repeats.
 * Drops a source task line only when targetContent still holds an unmatched byte-identical line (indentation included).
 * Refuses with status 'conflict' when a 🆔 or proactive marker matches a differing line in targetContent.
 */
export function mergeTaskListNotes(targetContent: string, sourceContent: string): TaskListMergeResult {
  if (!isTodoFileWritable(targetContent)) return { status: 'unwritable' };
  const target = collectTargetTaskState(targetContent);
  const sourceLines = sourceContent.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  const kept: string[] = [];
  let fence: string | undefined;
  let skippedLegacyHeading = false;

  for (const line of sourceLines) {
    const delimiter = fencePattern.exec(line)?.[1];
    if (delimiter) {
      if (!fence) fence = delimiter;
      else if (delimiter[0] === fence[0] && delimiter.length >= fence.length) fence = undefined;
      kept.push(line);
      continue;
    }
    if (fence) {
      kept.push(line);
      continue;
    }
    if (!skippedLegacyHeading && kept.every((entry) => entry.trim() === '') && legacyHeadingPattern.test(line)) {
      skippedLegacyHeading = true;
      continue;
    }
    if (taskLinePattern.test(line)) {
      const remaining = target.lineCounts.get(line) ?? 0;
      if (remaining > 0) {
        target.lineCounts.set(line, remaining - 1);
        continue;
      }
      const stableId = stableIdPattern.exec(line)?.[1]?.toLocaleLowerCase('en');
      const targetById = stableId === undefined ? undefined : target.stableIdLines.get(stableId);
      if (targetById && [...targetById].some((entry) => entry !== line)) {
        return { status: 'conflict' };
      }
      const marker = proactiveMarkerPattern.exec(line)?.[1]?.toLocaleLowerCase('en');
      const targetByMarker = marker === undefined ? undefined : target.proactiveMarkerLines.get(marker);
      if (targetByMarker && [...targetByMarker].some((entry) => entry !== line)) {
        return { status: 'conflict' };
      }
      kept.push(line);
      continue;
    }
    kept.push(line);
  }

  let start = 0;
  let end = kept.length;
  while (start < end && kept[start]!.trim() === '') start += 1;
  while (end > start && kept[end - 1]!.trim() === '') end -= 1;
  const append = kept.slice(start, end);
  if (append.length === 0) return { status: 'merged', content: targetContent };

  const ending = lineEnding(targetContent);
  const trailingNewline = targetContent.endsWith('\n');
  const separator = targetContent.length === 0 || trailingNewline ? '' : ending;
  return {
    status: 'merged',
    content: `${targetContent}${separator}${append.join(ending)}${trailingNewline ? ending : ''}`,
  };
}

export function hasLegacyTaskListPreferences(
  preferences: Pick<NotesPreferences, 'pinnedNotePaths' | 'pinnedTaskIds' | 'recentVisits'>,
  moves: readonly TaskListMove[] = VAULT_TASK_LIST_RENAMES,
): boolean {
  return moves.some(({ from }) =>
    preferences.pinnedNotePaths.includes(from) ||
    preferences.pinnedTaskIds.some((id) => id.startsWith(`${from}#`)) ||
    preferences.recentVisits.some((visit) => visit.path === from));
}

export async function renameLegacyTaskListNotes(options: {
  readonly tree: readonly VaultTreeFile[];
  readonly client: Partial<TaskListRenameClient>;
  readonly signal: AbortSignal;
  readonly log?: (event: string, data: Record<string, unknown>) => void;
  readonly pairs?: readonly VaultTaskListRename[];
  readonly skipped?: Map<string, string>;
}): Promise<{ readonly moves: readonly TaskListMove[] }> {
  const pairs = options.pairs ?? VAULT_TASK_LIST_RENAMES;
  const treeSha = new Map(options.tree.map(({ path, sha }) => [path, sha]));
  const pending: VaultTaskListRename[] = [];
  for (const pair of pairs) {
    const sourceSha = treeSha.get(pair.from);
    if (!sourceSha) {
      options.skipped?.delete(pair.from);
      continue;
    }
    const pairKey = `${sourceSha}:${treeSha.get(pair.to) ?? ''}`;
    if (options.skipped?.get(pair.from) === pairKey) continue;
    pending.push(pair);
  }
  if (pending.length === 0) return { moves: [] };
  if (typeof options.client.read !== 'function' || typeof options.client.move !== 'function') {
    return { moves: [] };
  }

  const moves: TaskListMove[] = [];
  for (const { scope, from, to } of pending) {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      options.signal.throwIfAborted();
      try {
        const [source, target] = await Promise.all([
          options.client.read(from, options.signal),
          options.client.read(to, options.signal),
        ]);
        if (!source) {
          options.skipped?.delete(from);
          // Another revision or replica completed the rename concurrently.
          if (target) moves.push({ from, to });
          break;
        }
        if (!target) {
          await options.client.move(from, to, source.content, source.sha, RENAME_COMMIT_MESSAGE, options.signal, {
            reuseSourceBlob: true,
          });
          options.skipped?.delete(from);
          options.log?.('vault.task_list_rename', { outcome: 'renamed', scope });
          moves.push({ from, to });
          break;
        }
        const merged = mergeTaskListNotes(target.content, source.content);
        if (merged.status === 'conflict') {
          options.skipped?.set(from, `${source.sha}:${target.sha}`);
          options.log?.('vault.task_list_rename', { outcome: 'refused', scope, reason: 'task_id_conflict' });
          break;
        }
        if (merged.status === 'unwritable') {
          options.skipped?.set(from, `${source.sha}:${target.sha}`);
          options.log?.('vault.task_list_rename', { outcome: 'error', scope, reason: 'target_unwritable' });
          break;
        }
        if (Buffer.byteLength(merged.content, 'utf8') > MAX_VAULT_FILE_BYTES) {
          options.skipped?.set(from, `${source.sha}:${target.sha}`);
          options.log?.('vault.task_list_rename', { outcome: 'error', scope, reason: 'merged_too_large' });
          break;
        }
        await options.client.move(from, to, merged.content, source.sha, MERGE_COMMIT_MESSAGE, options.signal, {
          expectedTargetSha: target.sha,
        });
        options.skipped?.delete(from);
        options.log?.('vault.task_list_rename', { outcome: 'merged', scope });
        moves.push({ from, to });
        break;
      } catch (error) {
        if (options.signal.aborted) throw error;
        if (error instanceof VaultWriteConflictError && attempt < maxAttempts) continue;
        const reason = error instanceof VaultWriteConflictError
          ? 'conflict'
          : error instanceof VaultFileTooLargeError
            ? 'too_large'
            : 'write_failed';
        options.log?.('vault.task_list_rename', { outcome: 'error', scope, reason });
        break;
      }
    }
  }
  return { moves };
}
