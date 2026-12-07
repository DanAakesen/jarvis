import { dayKey, localTimeLabel } from '../../proactive/time.js';
import type { PiUsage } from '../pricing.js';
import type { PiAreaStore } from '../area.js';

export interface DecisionRecord {
  readonly at: Date;
  readonly ok: boolean;
  readonly eventCount: number;
  readonly toolsUsed: number;
  readonly messagesSent: number;
  readonly writes: number;
  readonly watchesChecked: number;
  readonly usage: PiUsage;
  readonly costDkk: number;
  readonly estimated: boolean;
}

/** The Vault is versioned. Only operational counts belong in the persisted entry or its retry queue. */
export function renderDecision(record: DecisionRecord): string {
  const { usage } = record;
  return [
    `## ${localTimeLabel(record.at)} · ${record.ok ? 'done' : 'failed'}`,
    '',
    `Events: ${record.eventCount}. Tool calls: ${record.toolsUsed}. Messages sent: ${record.messagesSent}.`,
    `Writes: ${record.writes}. Watches checked: ${record.watchesChecked}.`,
    `Cost: ${usage.inputTokens} in (${usage.cachedTokens} cached), ${usage.outputTokens} out, ${record.costDkk.toFixed(4)} DKK${record.estimated ? ' (estimated)' : ''}.`,
  ].join('\n');
}

export function decisionLogPath(at: Date): string {
  return `PI/Log/${dayKey(at)}.md`;
}

export function createDecisionLog(options: { readonly area: PiAreaStore }) {
  return {
    async write(record: DecisionRecord, signal: AbortSignal): Promise<void> {
      const day = dayKey(record.at);
      await options.area.append(decisionLogPath(record.at), `PI decision log ${day}`, renderDecision(record), signal, `PI: decision log ${day}`);
    },
  };
}

export type DecisionLog = ReturnType<typeof createDecisionLog>;
