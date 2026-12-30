import { createHash } from 'node:crypto';
import { mailDraftIdSchema, mailIdSchema, type MailStatus } from '@jarvis/contracts';
import { GoogleApiError, type GmailSession, type GoogleApiClient } from './api-client.js';

export const undoSeconds = 10;
export const throttleSeconds = 30;
export const MiB = 1024 * 1024;
export class MailFault extends Error {
  /** A sentence shown to the owner in place of the reason's own words. */
  explanation?: string;
  constructor(readonly code: number, readonly reason: string, readonly unknown = false, readonly retryAfterSeconds = throttleSeconds) { super(reason); }
}
/** What Gmail returned for one message or part cannot be proven complete. It comes back the same on every retry, so 422, never 503. */
export class DamagedContent extends MailFault {
  constructor(reason: 'incomplete_content' | 'invalid_content' | 'unsupported_encoding') { super(422, reason); }
}
/** One of our own limits, not Gmail's: it must never pause Mail or Home reads for the account. */
export class OwnLimit extends MailFault {
  constructor(retryAfterSeconds: number) { super(429, 'throttled', false, retryAfterSeconds); }
}
export class ModelLimit extends OwnLimit {}
/** Rejects when `signal` aborts, for racing against a shared run. */
export const aborted = (signal: AbortSignal) => new Promise<never>((_, reject) => {
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});
export function check(ok: unknown, code = 409, reason = 'conflict'): asserts ok {
  if (!ok) throw new MailFault(code, reason);
}
export function fault(error: unknown) {
  // Windows clears its Jarvis session on 401. Older mutation receipts can still replay a Google 401.
  if (error instanceof MailFault && error.code === 401 && error.reason === 'reconnect') {
    return new MailFault(403, 'reconnect', error.unknown);
  }
  if (error instanceof MailFault) return error;
  if (error instanceof GoogleApiError) {
    if (error.reason === 'too-large' || error.statusCode === 413) return new MailFault(413, 'too_large');
    switch (error.kind) {
      case 'forbidden': return new MailFault(403, 'permission');
      case 'credentials-expired': return new MailFault(403, 'reconnect');
      case 'not-found': return new MailFault(404, 'missing');
      case 'throttled': return new MailFault(429, 'throttled', false, error.retryAfterSeconds ?? throttleSeconds);
      case 'uncertain': return new MailFault(503, 'uncertain', true);
      case 'rejected': return new MailFault(error.statusCode === 412 ? 409 : 400, 'rejected');
    }
  }
  return new MailFault(503, 'unavailable');
}
export const digest = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
export const opaque = (value: unknown) => mailIdSchema.parse(value);
export const opaqueDraft = (value: unknown) => mailDraftIdSchema.parse(value);
export const draftPath = (draftId: string) => '/drafts/' + encodeURIComponent(opaqueDraft(draftId));
export function cursor(scope: string, value: string) {
  return Buffer.from(JSON.stringify([scope, value])).toString('base64url');
}
export function resume(scope: string, value: string) {
  try {
    const [key, token] = JSON.parse(Buffer.from(opaque(value),'base64url').toString());
    if (key === scope && typeof token === 'string' && token.length) return token;
  } catch { /* foreign or malformed cursor */ }
  throw new MailFault(409, 'stale_cursor');
}
export interface Mailbox extends GmailSession {
  accountId: string;
  email: string;
  syncCursor: string;
  modify: boolean;
  compose: boolean;
}
export async function openMailbox(google: GoogleApiClient | undefined, owner: string, signal: AbortSignal, expected?: string): Promise<Mailbox> {
  check(google?.openGmailSession, 503, 'not_connected');
  return bindMailbox(await google.openGmailSession(signal), owner, expected);
}
export async function bindMailbox(session: GmailSession, owner: string, expected?: string): Promise<Mailbox> {
  const profile = await session.call('/profile?fields=emailAddress,historyId');
  check(typeof profile.emailAddress === 'string' && profile.emailAddress.includes('@'), 503, 'unavailable');
  const email = profile.emailAddress.toLowerCase();
  const accountId = digest('mail', owner.toLowerCase(), email);
  if (expected !== undefined) check(expected === accountId, 409, 'account_changed');
  const modify = session.scopes.includes('https://www.googleapis.com/auth/gmail.modify');
  check(modify || session.scopes.includes('https://www.googleapis.com/auth/gmail.readonly'), 403, 'permission');
  const compose = modify || session.scopes.includes('https://www.googleapis.com/auth/gmail.compose');
  return { ...session, accountId, email, syncCursor: cursor(accountId, opaque(profile.historyId)), modify, compose };
}
export function mailStatus(box: Mailbox | undefined, writes: boolean, assist: boolean, state: MailStatus['state']): MailStatus {
  const read = !!box;
  const modify = !!box?.modify && writes;
  const drafts = !!box?.compose && writes;
  return { state, accountId: box?.accountId ?? null, undoSeconds, syncCursor: box?.syncCursor ?? null,
    capabilities: { read, modify, labels: modify, drafts, send: drafts, attachments: read, assist: read && assist } };
}
export async function boundedMap<T,U>(items: T[], fn: (item: T) => Promise<U>) {
  const results = new Array<U>(items.length);
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
    while (index < items.length) {
      const i = index++;
      try { results[i] = await fn(items[i]!); }
      catch (error) {
        // Promise.all rejects immediately, but its sibling workers keep running.
        index = items.length;
        throw error;
      }
    }
  }));
  return results;
}
