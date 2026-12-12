import { createHash } from 'node:crypto';
import type { EventQueueStore } from '../../proactive/events/event-queue.js';
import type { PiBrainRun } from '../turns.js';
import type { Basis } from '../watch/picture.js';

export interface WakeJob {
  key: string;
  tool: string;
  basis: Basis;
  item: number;
  eventRef?: string;
}

export function jobFor(run: PiBrainRun, tool: string, args: Record<string, unknown>): WakeJob | string | undefined {
  const task = tool === 'vault_task_create' && args.ownerMessageId === undefined;
  const calendar = tool === 'calendar_create_event';
  const booking = calendar && args.mailThreadId !== undefined;
  if (calendar && !booking && run.evidence?.some(e => e.origin === 'event' && e.source === 'mail') &&
      !run.evidence.some(e => e.origin === 'event' && e.source !== 'mail')) {
    return 'For a mail confirmation read the thread and supply mailThreadId with both journey decisions.';
  }
  if (!task && !booking) return undefined;
  const ref = booking ? 'thread:' + String(args.mailThreadId) : args.sourceRef;
  const basis = typeof ref === 'string' ? run.basis?.get(ref) : undefined;
  if (!basis || (booking && (basis.source !== 'mail' || !args.journey))) {
    return booking ? 'Read the original thread with mail_search. Supply its mailThreadId and journey with both travel decisions.'
      : 'Use sourceRef from an offered event ID or the evidence.ref returned by a direct read. Search all Vault tasks first.';
  }
  if (typeof ref === 'string' && run.watchChanges?.some(e => e.id === ref) && !run.readChanges?.has(ref)) {
    return 'Read this change with watch_list before using it as evidence.';
  }
  if (run.uncertain?.has(basis.source + ':' + basis.identity)) return 'You raised a doubt about this source. Leave it unchanged.';
  const item = task && typeof args.item === 'number' ? args.item : 1;
  const key = createHash('sha256').update(JSON.stringify([tool, basis.source, basis.identity, item])).digest('hex');
  const matches = run.evidence?.filter(entry => entry.origin === 'event' && entry.ref && entry.source === basis.source &&
    run.basis?.get(entry.ref)?.identity === basis.identity) ?? [];
  const eventRef = matches.find(entry => entry.ref === ref)?.ref ?? (matches.length === 1 ? matches[0]?.ref : undefined);
  return { key, tool, basis, item, ...(eventRef ? { eventRef } : {}) };
}

/** A source handle in the existing queue survives a crash even if the original read came from a scheduled look.
 * Never store the arguments. A later wake must reread the source and reconcile the destination before resuming. */
export function jobQueue(queue: EventQueueStore, now: () => Date) {
  return async (job: WakeJob) => {
    const at = now();
    const { source, identity } = job.basis;
    const { id } = await queue.enqueue({
      // The situation outbox retires every unmatched 'followup' row, including during an overlapping roll.
      source: 'action', kind: 'action.resume', dedupeKey: 'action:' + job.key,
      summary: 'Recheck the original and the destination. Finish only the missing work. If resolved or withdrawn record covered.',
      occurredAt: at, notBeforeAt: new Date(at.getTime() + 15 * 60_000),
      identity: 'action:' + job.key, material: job.key,
      detail: { evidenceSources: [source, job.tool === 'vault_task_create' ? 'todos' : 'calendar'],
        ref: identity, tool: job.tool, item: job.item },
      signals: { ownerDirect: true },
    }, at);
    return async () => { await queue.settle([{ id, outcome: 'action reconciled' }], now()); };
  };
}
