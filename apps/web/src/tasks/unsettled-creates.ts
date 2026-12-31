import { VaultTaskUnconfirmed, type VaultTaskWrite } from './tasks-data';

/** A create not yet known to be saved or refused. It is kept in memory only, so the account that typed it comes back
 * to it instead of typing it again. */
export interface UnsettledCreate {
  attempt: { attempt: number; text: string; scope: 'personal' | 'work'; due: string; time: string };
  /** The form as it was sent. */
  draft: string;
  date: string;
  saved: Promise<VaultTaskWrite>;
  /** Set once the create has failed. */
  failure?: unknown;
}

const creates = new Map<string, UnsettledCreate>();

export const unsettledCreate = (owner: string) => creates.get(owner);

export function keepCreate(owner: string, create: UnsettledCreate) {
  const earlier = creates.get(owner);
  creates.set(owner, create);
  create.saved.then(() => dropCreate(owner, create), (failure: unknown) => {
    create.failure = failure;
    // A refused retry says nothing about the unconfirmed create before it, which may still be saved.
    if (creates.get(owner) === create && !(failure instanceof VaultTaskUnconfirmed) &&
        earlier?.failure instanceof VaultTaskUnconfirmed) creates.set(owner, earlier);
  });
}

export function dropCreate(owner: string, create: UnsettledCreate) {
  if (creates.get(owner) === create) creates.delete(owner);
}

export const forgetUnsettledCreates = () => creates.clear();
