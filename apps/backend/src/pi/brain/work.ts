import { effectOf } from '../../core/tool-registry.js';
import { azureToolPrefix, githubToolPrefix } from '../remote-mcp.js';
import { canonicalBriefingSlotIdentity, isMorningSlotKey } from '../../proactive/time.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { additiveTools } from '../../core/tool-effects.js';
import type { PiTurnGrant } from '../turns.js';
import type { BrainWakeInput } from '../gateway.js';
import { actionSources, wakeDecisions } from './wake.js';
import { changeBasis, isWatchChange } from '../watch/picture.js';

type Assessment = 'sent' | 'inbox' | 'quiet' | 'action';
export interface WorkReference {
  writer?: string;
  isMessage?: boolean;
  assessment?: Assessment;
  notified?: boolean;
  key: string;
  operation: string;
  run: string;
  finished: boolean;
  receipt?: string;
  certainty?: string;
  /** Outcome of all actions in the original run, independent of this operation's replay identity. */
  mixedActions?: boolean;
  message?: string;
}
/** A failed or unconfirmed action, with the wake sources its receipt recorded and how many actions its run made. */
export interface UnsettledAction { run: string; sources: string[]; receipts: number }
type EventVersion = { key: string; ref: string; materialHash: string };
export interface WakeWorkStore {
  read(keys: string[], versions?: EventVersion[]): Promise<WorkReference[]>;
  unsettled?(runs: string[], sources: string[]): Promise<UnsettledAction[]>;
  plan(keys: string[], run: string, writer: string, operations: string[],
    options?: { messages: string[]; prior: WorkReference[] }): Promise<void>;
  delivery(writer: string, operation: string, run: string, hash: string, cited?: string[]): Promise<void>;
  finish(writer: string, assessments?: Record<string, Assessment>): Promise<void>;
  notified?(key: string, run: string): Promise<void>;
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

function dueWatchKey(ref: string, observedAt: string) {
  return hash(JSON.stringify(['due', ref, observedAt]));
}

/** Reconstruct only identities that the stored evidence actually proves. */
export function deliveryCovers(key: string, evidence: string | null, versions: EventVersion[]): boolean {
  if (!evidence) return false;
  let entries: unknown;
  try { entries = JSON.parse(evidence); } catch { return false; }
  return Array.isArray(entries) && entries.some(entry => {
    if (!entry || typeof entry !== 'object') return false;
    if ('workKey' in entry) return entry.workKey === key;
    if (entry.origin !== 'event' || typeof entry.ref !== 'string') return false;
    // Older due-watch deliveries carry no material hash. The exact occurrence
    // reconstructs their key, even when reading the journal without a live watch.
    if (entry.ref.startsWith('watch:') && entry.materialHash == null &&
        typeof entry.observedAt === 'string' && entry.observedAt) {
      return dueWatchKey(entry.ref, entry.observedAt) === key;
    }
    return versions.some(v => v.key === key && v.ref === entry.ref && v.materialHash === entry.materialHash);
  });
}

type WorkInput = Pick<BrainWakeInput, 'runId' | 'changes' | 'slotKey' | 'activationType' | 'evidence' | 'dueWatch'>;
export function workKeys(input: WorkInput) {
  const keys = new Map<string, string>();
  for (const event of input.changes ?? []) {
    if (event.kind === 'action.resume') {
      const { tool, ref, item } = event.detail;
      keys.set(event.id, hash(canonicalJson(['resume', tool, ref ?? event.dedupeKey, item ?? null])));
      continue;
    }
    const versions = changeBasis(event).map(b => JSON.stringify([b.source, b.identity, b.version])).sort();
    keys.set(event.id, hash(JSON.stringify(['event', event.id, event.materialHash, versions])));
  }
  if (input.dueWatch) for (const entry of input.evidence ?? []) {
    if (entry.ref?.startsWith('watch:') && entry.observedAt) {
      keys.set(entry.ref, dueWatchKey(entry.ref, entry.observedAt));
    }
  }
  if (input.activationType === 'scheduled' || input.slotKey) {
    keys.set('slot', hash(JSON.stringify(['slot', canonicalBriefingSlotIdentity(input.slotKey) ?? input.slotKey ?? input.runId])));
  }
  if (!keys.size && !input.changes?.length) keys.set('run', hash(JSON.stringify(['run', input.runId])));
  return keys;
}

export async function inspectWork(store: WakeWorkStore, input: WorkInput) {
  const refs = workKeys(input);
  // An interrupted earlier build has no workKey in pi_message. Its receipt
  // must still identify this exact event and material version.
  const versions = (input.changes ?? []).flatMap(event => event.materialHash
    ? [{ key: refs.get(event.id)!, ref: event.id, materialHash: event.materialHash }] : []);
  const prior = refs.size ? await store.read([...refs.values()], versions) : [];
  const recovered = new Map<string, WorkReference[]>();
  for (const [id, key] of refs) {
    const records = prior.filter(row => row.key === key);
    // A prepared message is not a write. Reconsider missing deliveries and unaddressed
    // siblings, but never model-replay an interrupted action in lieu of reconciliation.
    if (records.some(row => row.assessment || (!row.isMessage && !row.notified))) recovered.set(id, records);
  }
  return { refs, prior, recovered };
}

// The receipt store's replay rule: version hashes link work, event IDs only when one side has none.
function sameWork(stored: readonly string[], wanted: readonly string[]) {
  return wanted.some(source => stored.includes(source) && (source.length === 64 ||
    !stored.some(value => value.length === 64) || !wanted.some(value => value.length === 64)));
}

// Telling Dan about an action settles the notification, not its result. Receipts are written before each
// action, so they hold that result even when nothing reached the journal or Chat.
async function carryOutcomes(store: WakeWorkStore, input: BrainWakeInput, brain: NonNullable<PiTurnGrant['brain']>,
  refs: ReadonlyMap<string, string>, prior: readonly WorkReference[]) {
  const run = input.runId.toLowerCase();
  const wanted = new Map([...refs.keys()].map(id => {
    const event = input.changes?.find(entry => entry.id === id);
    const watch = id.startsWith('watch:') ? input.evidence?.filter(entry => entry.ref === id) : undefined;
    // Jobs reconcile their own handle, so a resume keeps only its journal links.
    const sources = event?.kind === 'action.resume' ? [] : actionSources(event ? [event] : [], watch);
    return [id, sources.map(source => source.toLowerCase())];
  }));
  const actions = await store.unsettled?.([...new Set([run, ...prior.map(row => row.run)])],
    [...new Set([...wanted.values()].flat())]) ?? [];
  for (const [id, key] of refs) {
    const journal = prior.filter(row => row.key === key);
    const runs = new Set([run, ...journal.map(row => row.run)]);
    const found = actions.filter(action => runs.has(action.run) || sameWork(action.sources, wanted.get(id)!));
    // A journaled action without its receipt may also have happened.
    const unknown = journal.some(row => !row.isMessage && !row.assessment && !row.receipt);
    if (!found.length && !unknown) continue;
    if (!found.some(action => action.receipts > 1)) (brain.unsettledFindings ??= new Set()).add(id);
    else if (id === 'slot' || id === 'run') brain.mixedActions = true;
    else (brain.mixedFindings ??= new Set()).add(id);
  }
}

/** A plan is evidence of observed work, never permission to replay it. */
export async function wakeWork(store: WakeWorkStore, input: BrainWakeInput, grant: PiTurnGrant,
  snapshot?: Awaited<ReturnType<typeof inspectWork>>) {
  const { refs, prior, recovered } = snapshot ?? await inspectWork(store, input);
  const keys = [...refs].filter(([id]) => !recovered.has(id)).map(([, key]) => key);
  if (!refs.size) return;
  const previous = prior.filter(row => keys.includes(row.key));
  if (grant.brain) {
    grant.brain.workKeys = refs;
    // Notifying an action discharges delivery, not the truth of its result.
    // Only the deferred version from the same original run inherits that result.
    for (const [id, key] of refs) {
      if (previous.some(row => row.key === key && row.mixedActions)) {
        (grant.brain.mixedFindings ??= new Set()).add(id);
      }
    }
    await carryOutcomes(store, input, grant.brain, refs, prior);
  }
  const messages = new Set<string>();
  const writer = randomUUID();
  const recorded = new Set<string>();
  const check = async () => {
    grant.signal.throwIfAborted();
    if (input.holdsLease && !await input.holdsLease()) throw new Error('PI work no longer owned');
  };
  const plan = async (operations: string[]) => {
    const fresh = [...new Set(operations)].filter(op => !recorded.has(op));
    if (!fresh.length) return;
    if (!keys.length) throw new Error('PI work requires reconciliation');
    await check();
    await store.plan(keys, input.runId, writer, fresh, { messages: fresh.filter(op => messages.has(op)), prior: previous });
    for (const op of fresh) recorded.add(op);
  };
  let round = new Set<string>();
  let refusedReplay = false;
  return {
    recovered,
    async prepare(calls: readonly ResponseCall[]) {
      round = new Set();
      for (const call of calls) {
        if (call.name !== 'call_tool') continue;
        let action;
        try { action = JSON.parse(call.arguments); } catch { continue; }
        if (typeof action?.name === 'string' && tracked(grant, action.name, action.arguments)) {
          if (action.name !== 'message_dan' && previous.some(row => !row.isMessage)) continue;
          const operation = askedOf(action.name, action.arguments);
          round.add(operation);
          if (action.name === 'message_dan') messages.add(operation);
        }
      }
      await plan([...round]);
    },
    together(first: string, second: string) { return round.has(first) && round.has(second); },
    async observe<T>(tool: string, question: unknown, asked: string, execute: () => Promise<T>) {
      if (!tracked(grant, tool, question)) return execute();
      if (tool === 'message_dan') messages.add(asked);
      else if (previous.some(row => !row.isMessage)) {
        refusedReplay = true;
        throw new Error('PI prior action requires reconciliation');
      }
      await plan([asked]); // Hosted calls are observed individually.
      await check();
      return current.run(asked, execute);
    },
    async delivery(run: string, textHash: string, ids: string[]) {
      const op = current.getStore();
      const cited = ids.flatMap(id => refs.get(id) ?? []);
      if (op && recorded.has(op)) await store.delivery(writer, op, run, textHash, cited);
    },
    async finish(text: string) {
      const brain = grant.brain;
      if (!brain || !keys.length) return;
      // A late guard discovered by the gateway must not advance a scheduled cutoff as
      // quiet. Morning has a separate required final delivery, verified by the runner.
      if (refusedReplay && refs.has('slot') && !isMorningSlotKey(input.slotKey) && !brain.sent.length) {
        throw new Error('PI scheduled action still requires reconciliation');
      }
      const { quiet, cited } = wakeDecisions(text);
      const sent = new Set(brain.sent.flatMap(message => message.eventRefs ?? []));
      const assessments: Record<string, Assessment> = {};
      for (const event of input.changes ?? []) {
        const { id } = event;
        const key = refs.get(id);
        if (!key || !keys.includes(key) || brain.incomplete?.has(id)) continue;
        // The morning answer is rendered and committed after the gateway finishes.
        if (isMorningSlotKey(input.slotKey) && cited.has(id)) continue;
        if (brain.pendingFindings?.has(id) && !sent.has(id)) continue;
        if (brain.inboxEventIds?.includes(id)) assessments[key] = 'inbox';
        else if (brain.actions?.some(a => a.eventRef === id && a.certainty === 'confirmed')) assessments[key] = 'action';
        else if (!isWatchChange(event) || brain.readChanges?.has(id)) {
          if (sent.has(id)) assessments[key] = 'sent';
          else if (quiet.has(id) && event.kind !== 'action.resume' &&
            (!event.heldOutreach || event.heldOutreach === 'review pending') &&
            !brain.heldEvents?.[id] && !brain.heldEventIds?.includes(id)) assessments[key] = 'quiet';
        }
      }
      if (!recorded.size) {
        const judged = Object.keys(assessments);
        if (!judged.length) return;
        await check();
        await store.plan(judged, input.runId, writer, [hash('assessment:' + writer)], { messages: [], prior: previous });
      }
      await check();
      await store.finish(writer, assessments);
    },
  };
}

export type WakeProgress = NonNullable<Awaited<ReturnType<typeof wakeWork>>>;
