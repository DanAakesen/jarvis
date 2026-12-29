import { createHash } from 'node:crypto';
import type { EventQueueStore } from '../../proactive/events/event-queue.js';
import { newTaskText, WAKE_TASK_CONFLICT } from '../../vault/task-writes.js';
import type { PiBrainRun } from '../turns.js';
import type { Basis } from '../watch/picture.js';

export interface WakeJob {
  key: string;
  tool: string;
  basis: Basis;
  item: number;
  taskDigest?: string;
  eventRef?: string;
}

export function jobFor(run: PiBrainRun, tool: string, args: Record<string, unknown>): WakeJob | string | undefined {
  const task = tool === 'vault_task_create' && args.ownerMessageId === undefined;
  const calendar = tool === 'calendar_create_event';
  const booking = calendar && args.mailThreadId !== undefined;
  if (tool === 'calendar_add_travel_buffer' && run.uncertain?.size) {
    // A standalone leg carries no original thread. Never infer that it is unrelated to a doubt already raised.
    return 'Leave travel unchanged after raising a doubt in this wake.';
  }
  if (calendar && !booking && (run.mailContext || run.uncertain?.size || run.evidence?.some(e => e.source === 'mail'))) {
    const original = typeof args.sourceRef === 'string' ? run.basis?.get(args.sourceRef) : undefined;
    if (!original || original.source === 'mail' || run.watchChanges?.some(e => e.id === args.sourceRef)) {
      return 'Read the original thread and supply mailThreadId with both journey decisions. For a non-mail commitment cite its verified sourceRef.';
    }
    if (run.uncertain?.has(original.source + ':' + original.identity)) return 'Leave the doubtful record unchanged.';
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
  // A new ordinal can distinguish new work, never revive the same task after its line was removed.
  const taskDigest = task && typeof args.text === 'string' ? createHash('sha256').update(JSON.stringify([
    basis.source, basis.identity, newTaskText(args.text).normalize('NFC').toLowerCase(), args.due, args.time,
  ])).digest('hex') : undefined;
  return { key, tool, basis, item, ...(taskDigest ? { taskDigest } : {}), ...(eventRef ? { eventRef } : {}) };
}

/** A source handle in the existing queue survives a crash even if the original read came from a scheduled look.
 * Never store the arguments. A later wake must reread the source and reconcile the destination before resuming. */
export function jobQueue(queue: EventQueueStore, now: () => Date, started?: (id: string) => void) {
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
    started?.(id);
    return async () => {
      await queue.settle([{ id, outcome: 'action reconciled', reopenable: true }], now());
      return id;
    };
  };
}

/** A known refusal has no outstanding write. A task marker collision still needs an explicit comparison. */
export async function reconcileJob(run: PiBrainRun, job: WakeJob, complete: () => Promise<string>,
  outcome: 'ok' | 'refused' | 'error', result: Record<string, unknown>) {
  const task = job.tool === 'vault_task_create';
  const source = JSON.stringify([job.basis.source, job.basis.identity]);
  if (task && outcome === 'refused' && result.refused === WAKE_TASK_CONFLICT) {
    (run.taskConflicts ??= new Map()).set(job.key, { source, complete });
    return;
  }
  const done = outcome === 'ok' && (task ? result.commit === null || typeof result.commit === 'string'
    : result.status === 'completed' && !result.retryJourney);
  if (!done && outcome !== 'refused') return;
  // A refused retry of a resumed job, such as a rejected travel leg, finishes nothing. Its handle stays open.
  if (!done && [...run.changes?.values() ?? []].some(e => e.kind === 'action.resume' && e.dedupeKey === 'action:' + job.key)) {
    if (job.eventRef) run.incomplete?.delete(job.eventRef);
    return;
  }
  const close = async (finish: () => Promise<string>) => {
    const id = await finish().catch(() => undefined);
    if (id) (run.reconciledHandles ??= new Set()).add(id);
  };
  await close(complete);
  if (task && done && run.taskConflicts) {
    // Checking several occupied ordinals before finding the right one must leave no orphan retries.
    for (const [key, conflict] of run.taskConflicts) {
      if (conflict.source !== source) continue;
      if (key !== job.key) await close(conflict.complete);
      run.taskConflicts.delete(key);
    }
  }
  if (job.eventRef) run.incomplete?.delete(job.eventRef);
}
