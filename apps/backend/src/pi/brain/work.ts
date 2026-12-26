import { effectOf } from '../../core/tool-registry.js';
import { azureToolPrefix, githubToolPrefix } from '../remote-mcp.js';
import { canonicalBriefingSlotIdentity } from '../../proactive/time.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { additiveTools } from '../../core/tool-effects.js';
import type { PiTurnGrant } from '../turns.js';
import type { BrainWakeInput } from '../gateway.js';
import { changeBasis } from '../watch/picture.js';

export interface WorkReference {
  key: string;
  operation: string;
  run: string;
  finished: boolean;
  receipt?: string;
  certainty?: string;
  message?: string;
}
export interface WakeWorkStore {
  read(keys: string[]): Promise<WorkReference[]>;
  plan(keys: string[], run: string, writer: string, operations: string[]): Promise<void>;
  delivery(writer: string, operation: string, run: string, hash: string): Promise<void>;
  finish(writer: string): Promise<void>;
}
export interface ResponseCall { readonly name: string; readonly arguments: string }

const current = new AsyncLocalStorage<string>();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const askedOf = (tool: string, question: unknown) => hash(tool + canonicalJson(question));

// Jobs already have a source-specific continuation. Their dispatcher owns reconstruction.
function tracked(grant: PiTurnGrant, name: string, args: unknown): boolean {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  if (name === 'vault_task_create' && !('ownerMessageId' in args)) return false;
  if (name === 'calendar_create_event' && 'mailThreadId' in args) return false;
  if (name.startsWith(azureToolPrefix) || name.startsWith(githubToolPrefix)) {
    const execution = grant.remoteTools.get(name);
    return !execution || effectOf({ execution }, args as Record<string, unknown>) !== 'read';
  }
  return name === 'message_dan' || additiveTools.has(name);
}

export function workKeys(input: BrainWakeInput) {
  const keys = new Map<string, string>();
  for (const event of input.changes ?? []) {
    if (event.kind === 'action.resume') continue;
    const versions = changeBasis(event).map(b => JSON.stringify([b.source, b.identity, b.version])).sort();
    keys.set(event.id, hash(JSON.stringify(['event', event.id, event.materialHash, versions])));
  }
  if (input.activationType === 'scheduled' || input.slotKey) {
    keys.set('slot', hash(JSON.stringify(['slot', canonicalBriefingSlotIdentity(input.slotKey) ?? input.slotKey ?? input.runId])));
  }
  if (!keys.size && !input.changes?.length) keys.set('run', hash(JSON.stringify(['run', input.runId])));
  return keys;
}

/** A plan is evidence of observed work, never permission to replay it. */
export async function wakeWork(store: WakeWorkStore, input: BrainWakeInput, grant: PiTurnGrant) {
  const refs = workKeys(input);
  const keys = [...refs.values()];
  if (!keys.length) return;
  const prior = await store.read(keys);
  const recovered = new Map<string, WorkReference[]>();
  for (const [id, key] of refs) {
    const records = prior.filter(row => row.key === key);
    if (records.length) recovered.set(id, records);
  }
  const writer = randomUUID();
  const recorded = new Set<string>();
  const check = async () => {
    grant.signal.throwIfAborted();
    if (input.holdsLease && !await input.holdsLease()) throw new Error('PI work no longer owned');
  };
  const plan = async (operations: string[]) => {
    const fresh = [...new Set(operations)].filter(op => !recorded.has(op));
    if (!fresh.length) return;
    if (recovered.size) throw new Error('PI work requires reconciliation');
    await check();
    await store.plan(keys, input.runId, writer, fresh);
    for (const op of fresh) recorded.add(op);
  };
  let round = new Set<string>();
  return {
    recovered,
    async prepare(calls: readonly ResponseCall[]) {
      round = new Set();
      for (const call of calls) {
        if (call.name !== 'call_tool') continue;
        let action;
        try { action = JSON.parse(call.arguments); } catch { continue; }
        if (typeof action?.name === 'string' && tracked(grant, action.name, action.arguments)) {
          round.add(askedOf(action.name, action.arguments));
        }
      }
      await plan([...round]);
    },
    together(first: string, second: string) { return round.has(first) && round.has(second); },
    async observe<T>(tool: string, question: unknown, asked: string, execute: () => Promise<T>) {
      if (!tracked(grant, tool, question)) return execute();
      await plan([asked]); // Hosted calls are observed individually.
      await check();
      return current.run(asked, execute);
    },
    async delivery(run: string, textHash: string) {
      const op = current.getStore();
      if (op && recorded.has(op)) await store.delivery(writer, op, run, textHash);
    },
    async finish() {
      if (!recorded.size) return;
      await check();
      await store.finish(writer);
    },
  };
}

export type WakeProgress = NonNullable<Awaited<ReturnType<typeof wakeWork>>>;
