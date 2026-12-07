import { isInboxPath } from '../inbox/note.js';
import { isPiPath } from '../pi/area.js';
import { MANAGED_VAULT_MAP_PATH } from '../pi/managed-vault-map.js';

export function operationalDocumentKind(path: string): 'inbox' | 'pi' | undefined {
  if (isInboxPath(path)) return 'inbox';
  if (path !== MANAGED_VAULT_MAP_PATH && isPiPath(path)) return 'pi';
  return undefined;
}

export function isOperationalDocumentPath(path: string): boolean {
  return operationalDocumentKind(path) !== undefined;
}
