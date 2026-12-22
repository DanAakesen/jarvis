import type { PiBrainRun } from '../pi/turns.js';
import { backgroundOutreachDecision, outreachQuietLabels, outreachQuietReasons, type OutreachQuietReason } from './events/event-queue.js';
import { sourceIds } from './types.js';

/** Only known kinds can cross the log boundary. A producer's arbitrary source string never does. */
const triggers = [...sourceIds, 'event', 'scheduled', 'morning', 'evening', 'manual', 'reflection', 'watch',
  'digest', 'mixed', 'followup', 'action', 'github', 'worker', 'alert', 'reminder', 'cost'] as const;
type Trigger = typeof triggers[number];
const triggerOf = (value: string | null, fallback: Trigger) => triggers.find(kind => kind === value) ?? fallback;

export interface WakeFacts {
  trigger: Trigger;
  ok: boolean;
  eventCount?: number;
  notes?: number;
  derived?: number;
  reviewed?: number;
  map?: boolean;
  profile?: boolean;
  memories?: number;
  messages?: { id: string; asked: boolean }[];
}

// Chat text stays in the Chat receipt. Doubts and X findings use their own run keys for deduplication.
export function wakeFacts(trigger: string, ok: boolean, run: PiBrainRun, eventCount: number): WakeFacts {
  return {
    trigger: triggerOf(trigger, 'event'), ok, eventCount, notes: run.wrote.length, derived: run.derived?.size ?? 0,
    reviewed: new Set(run.looked.filter(id => !run.derived?.has(id))).size,
    messages: run.sent.slice(0, 16).filter(message => /^[0-9]{1,19}$/u.test(message.messageId))
      .map(message => ({ id: message.messageId, asked: Boolean(message.needs) })),
  };
}

const labels = {
  calendar: 'Updated the calendar.',
  task: 'Updated Vault Tasks.',
  profile: 'Updated About me.',
  memory: 'Saved a memory.',
  note: 'Updated a PI document.',
  stopped: 'Stopped watching a change.',
  derived: 'Updated what to watch.',
  reviewed: 'Recorded a watch review.',
  map: 'Updated the Vault map.',
  acted: 'Made a confirmed change.',
  asked: 'Asked you in Chat.',
  sent: 'Sent a Chat message.',
  inbox: 'Left a finding in the Inbox.',
  exhausted: 'Gave up after retries.',
  unfinished: 'Could not finish and told you in Chat.',
  notice_pending: 'Could not finish. The notice is waiting for delivery.',
  follow_up: 'Queued a follow-up.',
  report_pending: 'The report is waiting for delivery.',
  unread: 'Could not read the change before it expired.',
  unread_told: 'Could not read an X post in time and told you in Chat with its link.',
  unread_told_before: 'Could not read an X post in time; the same notice was already in Chat today.',
  unread_notice_failed: 'Could not read an X post in time, and the message telling you could not be delivered.',
  held: 'Held a message back.',
  failed: 'The wake did not finish successfully.',
  write_failed: 'A change failed.',
  unverified: 'Could not confirm a change.',
  quiet: 'Stayed quiet.',
  running: 'Waiting for the final outcome.',
  unknown: 'No reliable outcome was recorded.',
} as const;
type Outcome = { code: keyof typeof labels; line: string; count: number; reason?: OutreachQuietReason };
export interface WakeLogEntry {
  id: string;
  at: string;
  trigger: Trigger;
  eventCount: number;
  outcomes: Outcome[];
  messages: { id: string; text: string }[];
}

interface WakeEvidence {
  id: string; at: Date; eventCount: number; scheduled: boolean; running?: boolean; source: string | null;
  facts: WakeFacts | null; turnOutcome: string | null; result: string | null;
  actions: { tool: string; certainty: string }[];
  events: { outcome: string }[];
  messages: WakeLogEntry['messages'];
}

/** No action count, model prose, event detail, tool arguments or confirmation text is evidence of a write. */
export function wakeLogEntry(row: WakeEvidence): WakeLogEntry {
  const { facts } = row;
  const outcomes: Outcome[] = [];
  function add(code: Outcome['code'], count = 1, reason?: OutreachQuietReason) {
    if (!Number.isSafeInteger(count) || count <= 0) return;
    const prior = outcomes.find(item => item.code === code && item.reason === reason);
    if (prior) prior.count += count;
    else outcomes.push({ code, line: reason ? labels[code] + ' ' + outreachQuietLabels[reason] : labels[code], count, ...(reason ? { reason } : {}) });
  }
  if (row.running) add('running');
  for (const action of row.actions) {
    if (action.certainty === 'failed') add('write_failed');
    else if (action.certainty !== 'confirmed') add('unverified');
    else if (action.tool.startsWith('calendar_')) add('calendar');
    else if (action.tool.startsWith('vault_task_')) add('task');
    else add('acted');
  }
  if (facts?.profile === true) add('profile');
  if (facts?.map === true) add('map');
  add('memory', facts?.memories ?? 0);
  add('note', facts?.notes ?? 0);
  add('derived', facts?.derived ?? 0);
  add('reviewed', facts?.reviewed ?? 0);
  for (const { outcome } of row.events) {
    const quiet = outreachQuietReasons.find(code => outcome === 'background_outreach:quiet:' + code || outcome === 'digest chose silence:' + code);
    if (quiet === 'inbox_only') add('inbox');
    else if (outcome === 'unread:text_unavailable:owner_notified') add('unread_told');
    else if (outcome === 'unread:text_unavailable:owner_already_notified') add('unread_told_before');
    else if (outcome === 'unread:text_unavailable:notice_failed') add('unread_notice_failed');
    else if (quiet === 'text_unavailable' || outcome === 'unread:text_unavailable' || outcome === 'watch unread expired') add('unread');
    else if (quiet || outcome === 'background_outreach:quiet' || outcome === 'digest chose silence') add('quiet', 1, quiet);
    else if (outcome === 'watch stopped') add('stopped');
    else if (outcome === 'review exhausted') add('exhausted');
    else if (outcome === 'action unfinished:owner notified') add('unfinished');
    else if (outcome === 'action notice pending' || outcome === 'x unread notice pending') add('notice_pending');
    else if (outcome === 'follow-up queued') add('follow_up');
    else if (outcome === 'report pending') add('report_pending');
    else if (outcome.startsWith('held_notice_sent:') || outcome.startsWith('digest outreach held:') || backgroundOutreachDecision(row.at, outcome)?.outcome === 'held') add('held');
  }
  // A later deletion can remove the text. Keep the delivery fact from the original committed send.
  const deliveries = new Set([...row.messages, ...(facts?.messages ?? [])].map(message => message.id));
  for (const id of deliveries) add(facts?.messages?.some(entry => entry.id === id && entry.asked) ? 'asked' : 'sent');
  // Old rows can prove silence or failure. A successful turn or attempted tool alone proves neither.
  if (facts?.ok === false || (row.turnOutcome && row.turnOutcome !== 'ok')) add('failed');
  if (!outcomes.length) {
    const quiet = facts ? facts.ok && !row.eventCount && row.result !== 'action'
      : row.result === 'silence' && row.turnOutcome === 'ok';
    add(quiet ? 'quiet' : 'unknown');
  }
  return {
    id: row.id.toLowerCase(), at: row.at.toISOString(), eventCount: row.eventCount,
    trigger: triggerOf(facts?.trigger ?? row.source, row.scheduled ? 'scheduled' : 'event'),
    outcomes, messages: row.messages.map(({ id, text }) => ({ id, text })),
  };
}
