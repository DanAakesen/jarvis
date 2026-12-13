import type { TaskScope } from './task-metadata.js';

export const VAULT_TASK_LIST_PATHS = {
  personal: 'Personal/Personal tasks.md',
  work: 'Work/Work tasks.md',
} as const satisfies Record<TaskScope, string>;

export const LEGACY_VAULT_TASK_LIST_PATHS = {
  personal: 'Personal/Task inbox.md',
  work: 'Work/Task inbox.md',
} as const satisfies Record<TaskScope, string>;

export interface VaultTaskListRename {
  readonly scope: TaskScope;
  readonly from: string;
  readonly to: string;
}

export const VAULT_TASK_LIST_RENAMES: readonly VaultTaskListRename[] = [
  { scope: 'personal', from: LEGACY_VAULT_TASK_LIST_PATHS.personal, to: VAULT_TASK_LIST_PATHS.personal },
  { scope: 'work', from: LEGACY_VAULT_TASK_LIST_PATHS.work, to: VAULT_TASK_LIST_PATHS.work },
];

export function vaultTaskListPath(scope?: TaskScope): string {
  return scope === 'work' ? VAULT_TASK_LIST_PATHS.work : VAULT_TASK_LIST_PATHS.personal;
}

export function vaultTaskListLabel(scopeOrPath?: TaskScope | string): string {
  return scopeOrPath === 'work' || (typeof scopeOrPath === 'string' && scopeOrPath.startsWith('Work/'))
    ? 'Work tasks'
    : 'Personal tasks';
}

export function isVaultTaskListPath(path: string): boolean {
  return path === VAULT_TASK_LIST_PATHS.personal ||
    path === VAULT_TASK_LIST_PATHS.work ||
    path === LEGACY_VAULT_TASK_LIST_PATHS.personal ||
    path === LEGACY_VAULT_TASK_LIST_PATHS.work;
}
