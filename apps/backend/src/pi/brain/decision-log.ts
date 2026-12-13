import { wakeDecisions } from './wake.js';
import { dayKey, localTimeLabel } from '../../proactive/time.js';
import type { QueuedEvent } from '../../proactive/events/types.js';
import { shouldRedact } from '../../vault/index.js';
import type { PiBrainRunResult } from '../gateway.js';
import type { PiAreaStore } from '../area.js';

const oneLine = (value: string, max: number) => shouldRedact(value)
  ? '(credential withheld)'
  : Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, max).join('');

export interface DecisionRecord {
  readonly runId: string;
  readonly at: Date;
  /** Why the brain woke: the events it was given, and anything else the wake carried (a watch due). */
  readonly events: readonly Pick<QueuedEvent, 'id' | 'source' | 'kind' | 'summary'>[];
  readonly extra?: readonly string[] | undefined;
  readonly result: Pick<PiBrainRunResult, 'ok' | 'text' | 'usage' | 'costDkk' | 'estimated' | 'outcome' | 'toolResults' | 'run'>;
  readonly errorMessage?: string | undefined;
}

/**
 * One entry of the day's decision log, written by the system from what the tools recorded and what the model said in its
 * own words at the end of the wake. The model decides what to say there; the facts around it (which events, which tools,
 * what was sent, what it cost) are exact. A statement that looks like a credential is withheld, not the entry.
 */
export function renderDecision(record: DecisionRecord): string {
  const { result, events } = record;
  const tools = new Map<string, { ok: number; other: number }>();
  for (const entry of result.toolResults) {
    const counts = tools.get(entry.tool) ?? { ok: 0, other: 0 };
    if (entry.outcome === 'ok') counts.ok += 1; else counts.other += 1;
    tools.set(entry.tool, counts);
  }
  const toolLine = tools.size === 0 ? 'none' : [...tools].map(([name, { ok, other }]) =>
    `${name} ${ok}${other > 0 ? ` ok, ${other} not ok` : ''}`).join(', ');
  const told = result.run.sent.length === 0 ? 'nothing' : result.run.sent.map(({ text }) =>
    shouldRedact(text) ? '(withheld: it looked like a credential)' : `"${text.trim()}"`).join('\n');
  const actions = result.run.actions ?? [];
  const delivered = new Set([...(result.run.reported ?? []), ...result.run.sent.flatMap(message => message.actionIds ?? [])]);
  const pending = actions.filter(action => !delivered.has(action.id)).length;
  const confirmed = actions.filter(action => action.certainty === 'confirmed' || action.certainty === 'reported').length;
  // Don't persist free-form closing text from a wake that saw a transient post.
  const statement = events.some(e => e.source === 'x')
    ? JSON.stringify(Object.fromEntries([...wakeDecisions(result.text).quiet].filter(([id]) => events.some(e => e.id === id))))
    : result.text.trim();
  const statementText = shouldRedact(statement) ? '(withheld: it looked like a credential)' : statement || '(no statement)';
  const header = `## ${localTimeLabel(record.at)} · run ${record.runId} · ${result.ok ? 'done' : `failed (${record.errorMessage ?? result.outcome})`}`;
  return [
    header,
    '',
    events.length === 0 && !record.extra?.length ? 'Woken by: a scheduled look or Check now.' : 'Woken by:',
    ...events.map((event) => `- ${event.source}:${event.kind}: ${oneLine(event.summary, 200)} (${event.id})`),
    ...(record.extra ?? []).map((line) => `- ${oneLine(line, 240)}`),
    '',
    `Looked with: ${toolLine}.`,
    `Told Dan: ${told}.`,
    ...(result.run.sent.length ? [`Chat message IDs: ${result.run.sent.map(message => message.messageId).join(', ')}.`] : []),
    ...result.run.sent.flatMap(message => message.eventRefs?.length
      ? [`Chat message ${message.messageId} cites: ${message.eventRefs.join(', ')}.`]
      : []),
    ...result.run.sent.flatMap(message => message.needs ? [`Chat message ${message.messageId} needs Dan: ${message.needs}.`] : []),
    ...(actions.length ? [pending || actions.length !== confirmed
      ? 'Confirmed changes: ' + confirmed + '. Other outcomes: ' + (actions.length - confirmed) + '. Reports pending: ' + pending + '.'
      : 'Changed: ' + confirmed + ' (told by receipt).'] : []),
    ...(result.run.sent.length === 0 && result.run.outreachHeld
      ? [`Delivery held: ${result.run.outreachHeld}${result.run.holdCode ? ` (${result.run.holdCode})` : ''}.`] : []),
    ...(result.run.refusalCodes?.length ? [`Delivery refusals in order: ${result.run.refusalCodes.join(', ')}.`] : []),
    result.run.wrote.length > 0 ? `Wrote: ${result.run.wrote.join(', ')}.` : 'Wrote: nothing.',
    ...(result.run.looked.length > 0 ? [`Looked at watches: ${result.run.looked.join(', ')}.`] : []),
    `Cost: ${result.usage.inputTokens} in (${result.usage.cachedTokens} cached), ${result.usage.outputTokens} out, ${result.costDkk.toFixed(4)} DKK${result.estimated ? ' (estimated)' : ''}.`,
    '',
    statementText,
  ].join('\n');
}

export function createDecisionLog(options: { readonly area: PiAreaStore }) {
  return {
    async write(record: DecisionRecord, signal: AbortSignal): Promise<void> {
      const day = dayKey(record.at);
      // One record per run preserves old daily logs and makes a retry after an uncertain SQL result idempotent.
      const path = `PI/Log/${day} ${record.runId}.md`;
      await options.area.transform(path, signal, 'PI: record decision', current =>
        current === null ? `# PI decision log ${day}\n\n${renderDecision(record)}` : null);
    },
  };
}

export type DecisionLog = ReturnType<typeof createDecisionLog>;
