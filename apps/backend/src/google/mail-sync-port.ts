import type { MailThreadsQuery } from '@jarvis/contracts';

/**
 * In-process read port of the durable Mail mirror, registered as `app.mailSync` by the mirror's module. Consumers such as
 * PI and Chat read through it and ask Gmail only for what it cannot vouch for. Results are `unknown` on purpose: decode
 * them with `mailSyncStateSchema`, `mailSyncPageSchema` and `mailSyncDetailSchema`, never the strict plain mail schemas.
 *
 * `state` names the owner's mirrored mailbox without any Gmail call. `threads` and `thread` take that `accountId`, verify
 * that the owner holds it and read only what the mirror keeps; a missing or unowned account, an unsynced thread or a
 * mirror that is not set up rejects, and a consumer treats every rejection as "ask Gmail".
 */
export interface MailSyncPort {
  state(signal?: AbortSignal): Promise<unknown>;
  threads(accountId: string, query: MailThreadsQuery, signal?: AbortSignal): Promise<unknown>;
  thread(accountId: string, threadId: string, signal?: AbortSignal): Promise<unknown>;
}

declare module 'fastify' {
  interface FastifyInstance {
    mailSync?: MailSyncPort;
  }
}
