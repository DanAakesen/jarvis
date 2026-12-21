import { GoogleApiError, type GmailSession, type GoogleApiClient } from './api-client.js';
import { bindMailbox, MailFault } from './mail-session.js';
import type { Quota } from './mail-throttle.js';

/**
 * The mailbox the owner has linked right now.
 * - `active`: the linked mailbox is `account`.
 * - `disconnected`: Google refused the link, so no mirror may be served as current.
 * - `unknown`: the link could not be checked (offline, throttled, no Google client). `last` is the mailbox last seen active, if any.
 */
export type ActiveMailbox = { state: 'active'; account: string } | { state: 'disconnected' } | { state: 'unknown'; last: string | undefined };

/** Credentials, scope or access that Google refused: the link is gone or changed, not just unreachable. */
const refused = (error: unknown) => (error instanceof GoogleApiError && (error.kind === 'credentials-expired' || error.kind === 'forbidden'))
  || (error instanceof MailFault && ['reconnect', 'permission'].includes(error.reason));

/** The connection a session belongs to: the Google grant, stable across access-token refreshes, else the token generation. */
export const connectionOf = (session: Pick<GmailSession, 'cacheKey' | 'grantKey'>) => session.grantKey ?? session.cacheKey;

/**
 * Names the owner's active mailbox without trusting the mirror's own freshness. A mirror that synced a minute ago is still the
 * wrong one after the owner links another Google account. The answer is pinned to the connection (grant), so it costs one Gmail
 * profile call per connection and none on later reads. A relinked or removed connection is seen only when the token provider next
 * refreshes its access token (it caches one for up to an hour and reads the credentials only then), not on the next read.
 * After a restart nothing is pinned or confirmed: while Google cannot be reached no mailbox is known (`last` is undefined).
 */
export function createActiveMailbox(options: { google: GoogleApiClient | undefined; owner: string; quota: Quota }) {
  let pinned: { connection: string; account: string } | undefined;
  let last: string | undefined;
  /** The sync engine confirmed `account` over `connection`, so the next read needs no profile call. */
  const learn = (connection: string | undefined, account: string) => {
    last = account;
    if (connection) pinned = { connection, account };
  };
  return {
    learn,
    async resolve(signal: AbortSignal): Promise<ActiveMailbox> {
      const open = options.google?.openGmailSession;
      if (!open) return { state: 'unknown', last };
      let session: GmailSession;
      try { session = await open.call(options.google, signal); }
      catch (error) {
        signal.throwIfAborted();
        if (refused(error)) { pinned = undefined; last = undefined; return { state: 'disconnected' }; }
        return { state: 'unknown', last };
      }
      const connection = connectionOf(session);
      if (connection && pinned?.connection === connection) return { state: 'active', account: pinned.account };
      try {
        const box = await bindMailbox(options.quota.meter(session, 'read'), options.owner);
        learn(connection, box.accountId);
        return { state: 'active', account: box.accountId };
      } catch (error) {
        signal.throwIfAborted();
        if (refused(error)) { pinned = undefined; last = undefined; return { state: 'disconnected' }; }
        return { state: 'unknown', last };
      }
    },
  };
}
export type ActiveMailboxResolver = ReturnType<typeof createActiveMailbox>;
