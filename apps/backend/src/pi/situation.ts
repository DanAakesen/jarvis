import { createHash } from 'node:crypto';
import { z } from 'zod';
import { evidencePolicy, type EvidencePolicy } from '../proactive/evidence-policy.js';
import { proactiveSettingsRevision } from '../proactive/preferences.js';
import type { ProactiveStore } from '../proactive/store.js';
import type { EventQueueStore } from '../proactive/events/event-queue.js';
import {
  sourceIds, type ProactiveSettings, type ProactiveSource, type SourceId, type SourceResult, type SourceStatus,
} from '../proactive/types.js';
import { hasCredentialMarkerDeep } from '../core/memory-policy.js';

export const PI_SITUATION_SCHEMA_VERSION = 1 as const;
export const PI_SITUATION_MAX_BYTES = 8 * 1024;
export const PI_SITUATION_LOOKUP_MAX_BYTES = 8 * 1024;
export const PI_SITUATION_PATCH_MAX_BYTES = 6 * 1024;
const iso = z.iso.datetime({ offset: true });
const id = z.string().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u);
const sourceId = z.enum(sourceIds);

const sourceSchema = z.object({
  id: sourceId,
  state: z.enum(['fresh', 'stale', 'missing', 'disabled']),
  observedAt: iso.nullable(),
  verifiedAt: iso.optional(),
  expiresAt: iso.nullable(),
  reason: z.string().max(160).nullable(),
  refIds: z.array(id).max(8),
}).strict();

const refSchema = z.object({
  id,
  source: sourceId,
  identity: z.string().min(1).max(240),
  label: z.string().min(1).max(160),
  observedAt: iso,
  expiresAt: iso.nullable(),
  materialHash: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  verifiedAt: iso.optional(),
}).strict();

const factSchema = z.object({
  id,
  source: sourceId,
  refIds: z.array(id).min(1).max(4),
  text: z.string().min(1).max(600),
  observedAt: iso,
  expiresAt: iso.nullable(),
  stale: z.boolean(),
  staleReason: z.string().min(1).max(160).optional(),
}).strict();

const followUpSchema = z.object({
  id,
  text: z.string().min(1).max(300),
  dueAt: iso.nullable(),
  refIds: z.array(id).min(1).max(4),
}).strict();

const schema = z.object({
  version: z.literal(PI_SITUATION_SCHEMA_VERSION),
  asOf: iso,
  summary: z.string().max(1_600),
  summaryRefIds: z.array(id).max(8),
  sources: z.array(sourceSchema).min(1).max(sourceIds.length),
  refs: z.array(refSchema).max(48),
  facts: z.array(factSchema).max(24),
  followUps: z.array(followUpSchema).max(16),
}).strict().superRefine((state, context) => {
  const sourceSet = new Set(state.sources.map(({ id: value }) => value));
  if (sourceSet.size !== state.sources.length || sourceSet.size !== sourceIds.length) {
    context.addIssue({ code: 'custom', message: 'Every source must appear exactly once' });
  }
  const refs = new Map(state.refs.map((ref) => [ref.id, ref]));
  if (refs.size !== state.refs.length) context.addIssue({ code: 'custom', message: 'Reference ids must be unique' });
  const factIds = new Set(state.facts.map(({ id: value }) => value));
  if (factIds.size !== state.facts.length) context.addIssue({ code: 'custom', message: 'Fact ids must be unique' });
  const followUpIds = new Set(state.followUps.map(({ id: value }) => value));
  if (followUpIds.size !== state.followUps.length) context.addIssue({ code: 'custom', message: 'Follow-up ids must be unique' });
  const validRefs = (values: readonly string[], source?: SourceId) => values.every((value) => {
    const ref = refs.get(value);
    return ref !== undefined && (source === undefined || ref.source === source);
  });
  if (state.sources.some((entry) => !validRefs(entry.refIds, entry.id))) {
    context.addIssue({ code: 'custom', message: 'A source references an unknown or differently sourced record' });
  }
  if (state.facts.some((entry) => !validRefs(entry.refIds, entry.source))) {
    context.addIssue({ code: 'custom', message: 'A fact references an unknown or differently sourced record' });
  }
  if (state.followUps.some((entry) => !validRefs(entry.refIds))) {
    context.addIssue({ code: 'custom', message: 'A follow-up references an unknown record' });
  }
  if (!validRefs(state.summaryRefIds) || state.summary.length > 0 && state.summaryRefIds.length === 0) {
    context.addIssue({ code: 'custom', message: 'A non-empty summary needs fresh raw references' });
  }
});

export type PiSituationState = z.infer<typeof schema>;
export type PiSituationAuthorityRef = PiSituationState['refs'][number] & {
  readonly verifiedAt: string;
  readonly receiptId?: string;
  readonly evidence?: EvidencePolicy;
  readonly activatedAt: string | null;
  readonly invalidatedAt: string | null;
  readonly staleReason: string | null;
};
export interface PiSituationSourceObservation {
  readonly source: SourceId;
  readonly state: SourceStatus['state'];
  readonly reason: string | null;
  readonly observedAt: string | null;
  readonly verifiedAt: string;
}
const patchSchema = z.object({
  asOf: iso.optional(),
  summary: z.union([
    z.null(),
    z.object({ text: z.string().max(1_600), refIds: z.array(id).max(8) }).strict(),
  ]).optional(),
  sources: z.array(sourceSchema).max(sourceIds.length).optional(),
  upsertRefs: z.array(refSchema).max(16).optional(),
  removeRefIds: z.array(id).max(16).optional(),
  upsertFacts: z.array(factSchema).max(12).optional(),
  removeFactIds: z.array(id).max(12).optional(),
  upsertFollowUps: z.array(followUpSchema).max(8).optional(),
  removeFollowUpIds: z.array(id).max(8).optional(),
}).strict().superRefine((patch, context) => {
  const unique = (values: readonly { id: string }[] | readonly string[] | undefined) => {
    const items = values?.map((value) => typeof value === 'string' ? value : value.id) ?? [];
    return new Set(items).size === items.length;
  };
  if (!unique(patch.sources) || !unique(patch.upsertRefs) || !unique(patch.removeRefIds) ||
      !unique(patch.upsertFacts) || !unique(patch.removeFactIds) ||
      !unique(patch.upsertFollowUps) || !unique(patch.removeFollowUpIds)) {
    context.addIssue({ code: 'custom', message: 'Patch entries must be unique' });
  }
});
export type PiSituationPatch = z.infer<typeof patchSchema>;
export type PiActivationType = 'chat' | 'voice' | 'scheduled' | 'event';

export class PiSituationError extends Error {
  constructor(readonly code: 'invalid' | 'conflict' | 'unavailable' | 'redacted', message: string) {
    super(message);
    this.name = 'PiSituationError';
  }
}

export interface PiSituationRecord {
  readonly owner: string;
  readonly revision: number;
  readonly state: PiSituationState;
  readonly hash: string;
  readonly asOf: Date;
  readonly updatedAt: Date;
  readonly authoritativeRefs: readonly PiSituationAuthorityRef[];
  readonly lastActivation: null | {
    readonly id: string;
    readonly type: PiActivationType;
    readonly source: string | null;
    readonly at: Date;
  };
}

export interface PiSituationActivation {
  readonly id: string;
  readonly type: PiActivationType;
  readonly source: string | null;
  readonly at: Date;
}

export interface PiSituationCommit {
  readonly owner: string;
  readonly expectedRevision: number;
  readonly expectedHash: string | null;
  readonly state: PiSituationState;
  readonly activation: PiSituationActivation | null;
  readonly policyRevision: string;
  readonly followUpActions: readonly PiSituationFollowUpAction[];
  readonly authoritativeRefs: readonly PiSituationAuthorityRef[];
  readonly observations: readonly PiSituationSourceObservation[];
  readonly preserveInvalidated?: boolean;
}

export type PiSituationFollowUpAction =
  | {
    readonly operation: 'cancel';
    readonly identity: string;
    readonly followUpId: string;
  }
  | {
    readonly operation: 'upsert';
    readonly followUpId: string;
    readonly event: {
      readonly source: string;
      readonly kind: string;
      readonly identity: string;
      readonly material: unknown;
      readonly dedupeKey: string;
      readonly summary: string;
      readonly detail: Record<string, unknown>;
      readonly occurredAt: string;
      readonly notBeforeAt: string;
    };
  };

export type PiSituationRefKey = Pick<PiSituationState['refs'][number], 'source' | 'id' | 'verifiedAt' | 'materialHash'>;

export interface PiSituationStore {
  readonly atomicObservations: boolean;
  /**
   * Receipts are kept forever, so a record holds only what its refs and those named in `refs` can use: the active receipt,
   * the exact named generation and one unused lookup of the same material. `observed` adds one activated receipt of that
   * source, if it has any. A `view` holds only the active ones.
   */
  read(owner: string, signal: AbortSignal, options?: {
    readonly view?: boolean;
    readonly refs?: readonly PiSituationRefKey[];
    readonly observed?: SourceId;
  }): Promise<PiSituationRecord | null>;
  initialize(owner: string, state: PiSituationState, at: Date, signal: AbortSignal): Promise<PiSituationRecord>;
  commit(input: PiSituationCommit, signal: AbortSignal): Promise<PiSituationRecord>;
  recordLookupAuthority(
    owner: string,
    ref: PiSituationAuthorityRef,
    policyRevision: string,
    signal: AbortSignal,
  ): Promise<void>;
  recordActivation(
    owner: string,
    activation: PiSituationActivation,
    signal: AbortSignal,
  ): Promise<void>;
}

/** What a source reported for one ref. `text` is null when it was withheld, so a withheld ref is not mistaken for an unread one. */
export interface PiObservedText {
  readonly materialHash: string;
  readonly text: string | null;
}

/** Mail stays a label and location is private, so neither keeps text beyond the observation itself. */
export function retainsObservedText(source: SourceId): boolean {
  return source !== 'mail' && source !== 'location';
}

const observedTextMax = 500;

export interface PiSituationView {
  /** Kept outside model-editable state and the compact prompt. */
  readonly evidence?: ReadonlyMap<string, EvidencePolicy>;
  /**
   * The latest observed text per ref, held in this process only. It is never stored, never part of `context()` and
   * empty until a source has been polled since the process started.
   */
  readonly observed?: ReadonlyMap<string, PiObservedText>;
  readonly state: PiSituationState | null;
  readonly revision: number;
  readonly hash: string | null;
  readonly policyRevision: string;
  readonly staleSources: readonly SourceId[];
  readonly missingSources: readonly SourceId[];
  readonly disabledSources: readonly SourceId[];
  readonly freshSources: readonly SourceId[];
  readonly asOf: string | null;
  readonly updatedAt: string | null;
  readonly lastActivation: PiSituationRecord['lastActivation'];
  /** `situationMark` of what this view was built from. */
  readonly mark: SituationMark;
}

/** What judging the stored cards depends on: the settings, and each record a view may use, by ref id. */
export type SituationMark = { readonly settings: string; readonly refs: Readonly<Record<string, string>> };

/**
 * Marks each receipt-backed record with its material, facts, follow-ups, evidence policy and source availability. A poll
 * that only verifies the same material again leaves its mark unchanged.
 */
export function situationMark(
  policyRevision: string,
  statuses: readonly Pick<SourceStatus, 'id' | 'state' | 'observedAt' | 'verifiedAt' | 'invalidatedAt'>[],
  record: Pick<PiSituationRecord, 'state' | 'authoritativeRefs'> | null,
): SituationMark {
  if (!record) return { settings: policyRevision, refs: {} };
  const receipts = record.authoritativeRefs ?? [];
  const state = retainAuthoritativePiSituationState(record.state, receipts);
  const evidence = new Map(receipts
    .filter((receipt) => receipt.activatedAt !== null && receipt.invalidatedAt === null)
    .map((receipt) => [authorityKey(receipt), receipt.evidence]));
  const byStatus = new Map(statuses.map((status) => [status.id, status]));
  const held = new Map(state.sources.map(({ id, verifiedAt }) => [id, verifiedAt]));
  const availability = (source: SourceId) => {
    const status = byStatus.get(source);
    if (!status) return null;
    const verified = held.get(source);
    const at = status.verifiedAt ?? status.observedAt;
    // A view treats a source as stale while the state holds another generation than its status.
    return [status.state, status.observedAt === null, status.invalidatedAt ?? null,
      verified === undefined || at === null || Date.parse(verified) === Date.parse(at)];
  };
  return { settings: policyRevision, refs: Object.fromEntries(state.refs.map((ref) => [ref.id,
    createHash('sha256').update(JSON.stringify([
      ref.source, ref.identity, ref.label, ref.materialHash, ref.expiresAt, evidence.get(authorityKey(ref)),
      availability(ref.source),
      state.facts.filter(({ refIds }) => refIds.includes(ref.id))
        .map((fact) => [fact.id, fact.refIds, fact.text, fact.stale, fact.expiresAt]).sort(),
      state.followUps.filter(({ refIds }) => refIds.includes(ref.id))
        .map((item) => [item.id, item.refIds, item.text, item.dueAt]).sort(),
    ])).digest('hex')])) };
}

export interface PiSituationService {
  /** `settings` is the Proactive settings the caller has just read, so the view does not read them again. */
  read(signal: AbortSignal, settings?: ProactiveSettings): Promise<PiSituationView>;
  /** What `read` shows for rows the caller has already read, without reading or writing them again. */
  view(rows: {
    readonly settings: ProactiveSettings;
    readonly statuses: readonly SourceStatus[];
    readonly record: PiSituationRecord | null;
    /** The active watches, from documents read with the rows. */
    readonly watches?: (signal: AbortSignal) => Promise<readonly import('./watch/picture.js').Focus[]>;
  }, signal: AbortSignal): Promise<PiSituationView>;
  policy(signal: AbortSignal): Promise<{
    readonly revision: string;
    readonly disabledSources: readonly SourceId[];
  }>;
  context(signal: AbortSignal): Promise<{ text: string; view: PiSituationView }>;
  markActivation(activation: PiSituationActivation, signal: AbortSignal): Promise<void>;
  commit(input: {
    readonly expectedRevision: number;
    readonly expectedHash: string | null;
    readonly policyRevision: string;
    readonly state: unknown;
    readonly activation: PiSituationActivation;
  }, signal: AbortSignal): Promise<{ record: PiSituationRecord; excluded: readonly SourceId[] }>;
  patch(input: {
    readonly expectedRevision: number;
    readonly expectedHash: string | null;
    readonly policyRevision: string;
    readonly patch: unknown;
    readonly activation: PiSituationActivation;
  }, signal: AbortSignal): Promise<{
    readonly record: PiSituationRecord;
    readonly excluded: readonly SourceId[];
    readonly changed: boolean;
  }>;
  markFailed(input: {
    readonly activation: PiSituationActivation;
    readonly expectedRevision: number;
    readonly expectedHash: string | null;
    readonly sources?: readonly SourceId[];
  }, signal: AbortSignal): Promise<void>;
  /** Direct poll reads may wait for another source's commit. Check freshness from the start of the read. */
  observe(source: SourceId, result: SourceResult, signal: AbortSignal, directReadAt?: Date): Promise<{
    readonly changed: boolean;
    readonly baseline: boolean;
    readonly admissible: boolean;
  }>;
  refresh(source: SourceId, signal: AbortSignal): Promise<{
    readonly changed: boolean;
    readonly baseline: boolean;
    readonly admissible: boolean;
  }>;
  attachEvents(queue: EventQueueStore, wake?: (() => void) | undefined): void;
  synchronizeFollowUps(signal: AbortSignal): Promise<{ changed: boolean; pending: boolean }>;
  /** `recordAuthority: false` (a PI rehearsal only) reads the record without storing its authority receipt. */
  lookup(
    input: { readonly source: SourceId; readonly ref: string }, signal: AbortSignal,
    options?: { readonly recordAuthority?: boolean },
  ): Promise<Record<string, unknown>>;
}

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

function parsePiSituationStructure(value: unknown): PiSituationState {
  const result = schema.safeParse(value);
  if (!result.success || jsonBytes(result.data) > PI_SITUATION_MAX_BYTES) {
    throw new PiSituationError('invalid', 'The situational state did not match the bounded schema.');
  }
  return result.data;
}

export function parsePiSituationState(value: unknown): PiSituationState {
  const state = parsePiSituationStructure(value);
  if (hasCredentialMarkerDeep(state)) {
    throw new PiSituationError('redacted', 'Secrets and credentials cannot be stored in situational state.');
  }
  return state;
}

export function parsePiSituationPatch(value: unknown): PiSituationPatch {
  const result = patchSchema.safeParse(value);
  if (!result.success || jsonBytes(result.data) > PI_SITUATION_PATCH_MAX_BYTES ||
      hasCredentialMarkerDeep(result.data)) {
    const code = hasCredentialMarkerDeep(value)
      ? 'redacted' : 'invalid';
    throw new PiSituationError(code, code === 'redacted'
      ? 'Secrets and credentials cannot be stored in situational state patches.'
      : 'The situational state patch did not match the bounded schema.');
  }
  return result.data;
}

export function piSituationHash(state: PiSituationState): string {
  return createHash('sha256').update(JSON.stringify(state)).digest('hex');
}

function authorityKey(
  ref: Pick<PiSituationState['refs'][number], 'source' | 'id' | 'verifiedAt' | 'materialHash'>,
): string {
  return `${ref.source}\u0000${ref.id}\u0000${ref.verifiedAt ?? ''}\u0000${ref.materialHash ?? ''}`;
}

function stateRef(authority: PiSituationAuthorityRef): PiSituationState['refs'][number] {
  return {
    id: authority.id,
    source: authority.source,
    identity: authority.identity,
    label: authority.label,
    observedAt: authority.observedAt,
    expiresAt: authority.expiresAt,
    ...(authority.materialHash ? { materialHash: authority.materialHash } : {}),
    verifiedAt: authority.verifiedAt,
  };
}

export function canonicalizePiSituationState(
  state: PiSituationState,
  authoritativeRefs: readonly PiSituationAuthorityRef[],
  allowInvalidated = false,
): PiSituationState {
  const authority = new Map(authoritativeRefs.map((ref) => [authorityKey(ref), structuredClone(ref)]));
  const refs = state.refs.map((ref) => {
    const canonical = authority.get(authorityKey(ref));
    if (!canonical ||
        (!allowInvalidated && canonical.invalidatedAt !== null)) {
      throw new PiSituationError(
        'invalid',
        'A situational reference was not observed by a provider or verified by a live lookup.',
      );
    }
    return stateRef(canonical);
  });
  return parsePiSituationState({ ...state, refs });
}

/**
 * Mirrors committed source observations into the compact state, one source at a time, and only while the state still
 * fits its byte cap. A source whose metadata does not fit keeps its current entry; `proactive_source_status` holds the
 * observation durably and the view reads freshness from there. Sources already projected go first so their generation
 * stays in step with the status.
 */
export function projectSourceObservations(
  state: PiSituationState,
  observations: Iterable<PiSituationSourceObservation>,
): PiSituationState {
  const projected = new Set(state.sources.filter((entry) => entry.verifiedAt !== undefined).map(({ id: value }) => value));
  let candidate = state;
  for (const observation of [...observations].sort((left, right) =>
    Number(projected.has(right.source)) - Number(projected.has(left.source)))) {
    const next = {
      ...candidate,
      sources: candidate.sources.map((entry) => entry.id !== observation.source ? entry : {
        ...entry,
        state: observation.state === 'ok'
          ? 'fresh' as const
          : observation.state === 'unavailable' ? 'missing' as const : 'stale' as const,
        observedAt: observation.observedAt ?? entry.observedAt,
        verifiedAt: observation.verifiedAt,
        reason: observation.reason,
      }),
    };
    if (jsonBytes(next) <= PI_SITUATION_MAX_BYTES) candidate = next;
  }
  return parsePiSituationState(candidate);
}

export function retainAuthoritativePiSituationState(
  state: PiSituationState,
  authoritativeRefs: readonly PiSituationAuthorityRef[] = [],
  includeInvalidated = false,
): PiSituationState {
  const authority = new Map(authoritativeRefs.map((ref) => [authorityKey(ref), structuredClone(ref)]));
  const refs = state.refs.flatMap((ref) => {
    const canonical = authority.get(authorityKey(ref));
    return canonical && canonical.activatedAt !== null &&
      (includeInvalidated || canonical.invalidatedAt === null)
      ? [stateRef(canonical)]
      : [];
  });
  const validRefIds = new Set(refs.map(({ id: value }) => value));
  const facts = state.facts.filter(({ refIds }) => refIds.every((value) => validRefIds.has(value)));
  const followUps = state.followUps.filter(({ refIds }) => refIds.every((value) => validRefIds.has(value)));
  const summaryRefIds = state.summaryRefIds.filter((value) => validRefIds.has(value));
  const summary = summaryRefIds.length > 0 &&
    summaryRefIds.length === state.summaryRefIds.length ? state.summary : '';
  return parsePiSituationState({
    ...state,
    sources: state.sources.map((source) => ({
      ...source,
      refIds: source.refIds.filter((value) => validRefIds.has(value)),
    })),
    refs,
    facts,
    followUps,
    summary,
    summaryRefIds: summary ? summaryRefIds : [],
  });
}

export function sourceRefsFor(state: PiSituationState): unknown {
  return state.refs.map(({ id: value, source, identity, label, observedAt, expiresAt, materialHash, verifiedAt }) => ({
    id: value, source, identity, label, observedAt, expiresAt,
    ...(materialHash ? { materialHash } : {}),
    ...(verifiedAt ? { verifiedAt } : {}),
  }));
}

export function freshnessFor(state: PiSituationState): unknown {
  return state.sources.map(({ id: value, state: freshness, observedAt, verifiedAt, expiresAt, reason }) => ({
    source: value, state: freshness, observedAt, verifiedAt, expiresAt, reason,
  }));
}

export function staleReasonsFor(state: PiSituationState): unknown {
  return state.sources
    .filter(({ state: value }) => value === 'stale' || value === 'missing')
    .map(({ id: value, state: freshness, reason }) => ({ source: value, state: freshness, reason }));
}

function emptyState(now: Date, settings?: ProactiveSettings, statuses?: readonly SourceStatus[]): PiSituationState {
  const byStatus = new Map(statuses?.map((status) => [status.id, status]));
  return {
    version: PI_SITUATION_SCHEMA_VERSION,
    asOf: now.toISOString(),
    summary: '',
    summaryRefIds: [],
    sources: sourceIds.map((value) => {
      const status = byStatus?.get(value);
      const enabled = settings?.sources[value] ?? true;
      const verifiedAt = status?.verifiedAt ?? status?.observedAt;
      const invalidated = status?.invalidatedAt && verifiedAt &&
        Date.parse(verifiedAt) <= Date.parse(status.invalidatedAt);
      const state = !enabled ? 'disabled' : invalidated ? 'stale' : status?.state === 'ok' ? 'fresh'
        : status?.state === 'stale' ? 'stale'
          : 'missing';
      return {
        id: value,
        state,
        observedAt: status?.observedAt ?? null,
        ...(status?.verifiedAt ? { verifiedAt: status.verifiedAt } : {}),
        expiresAt: null,
        reason: !enabled ? 'source_disabled' : invalidated
          ? 'observation_not_newer_than_source_invalidation'
          : status?.state === 'ok' ? null : status?.reason ?? 'not_observed',
        refIds: [],
      } as PiSituationState['sources'][number];
    }),
    refs: [],
    facts: [],
    followUps: [],
  };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function credentialSafeState(state: PiSituationState): PiSituationState {
  const refs = state.refs.filter((ref) => !hasCredentialMarkerDeep(ref));
  const refIds = new Set(refs.map(({ id: value }) => value));
  const summarySafe = !hasCredentialMarkerDeep(state.summary);
  const summaryRefIds = summarySafe
    ? state.summaryRefIds.filter((value) => refIds.has(value))
    : [];
  return {
    ...state,
    summary: summarySafe && summaryRefIds.length === state.summaryRefIds.length ? state.summary : '',
    summaryRefIds: summarySafe ? summaryRefIds : [],
    sources: state.sources.map((source) => ({
      ...source,
      reason: hasCredentialMarkerDeep(source.reason) ? null : source.reason,
      refIds: source.refIds.filter((value) => refIds.has(value)),
    })),
    refs,
    facts: state.facts.filter((fact) =>
      !hasCredentialMarkerDeep(fact) &&
      fact.refIds.every((value) => refIds.has(value))),
    followUps: state.followUps.filter((followUp) =>
      !hasCredentialMarkerDeep(followUp) &&
      followUp.refIds.every((value) => refIds.has(value))),
  };
}

/** One-time read adapter for rows written before the stricter Memory credential classifier. */
export function sanitizeLegacyPiSituationState(value: unknown): {
  readonly original: PiSituationState;
  readonly state: PiSituationState;
  readonly changed: boolean;
} {
  const original = parsePiSituationStructure(value);
  const state = parsePiSituationState(credentialSafeState(original));
  return { original, state, changed: JSON.stringify(original) !== JSON.stringify(state) };
}

function sourceState(status: SourceStatus | undefined, now: Date, settings: ProactiveSettings):
'fresh' | 'stale' | 'missing' | 'disabled' {
  if (!status?.enabled || !settings.sources[status.id]) return 'disabled';
  if (status.state === 'unavailable' || status.state === 'not_run' || status.observedAt === null) return 'missing';
  const verifiedAt = status.verifiedAt ?? status.observedAt;
  if (status.invalidatedAt && verifiedAt &&
      Date.parse(verifiedAt) <= Date.parse(status.invalidatedAt)) return 'stale';
  if (status.state === 'stale') return 'stale';
  const observed = Date.parse(status.observedAt);
  if (status.id === 'location' && Number.isFinite(observed) && now.getTime() - observed > 6 * 60 * 60_000) return 'stale';
  return 'fresh';
}

function boundedResult(value: Record<string, unknown>): Record<string, unknown> {
  if (jsonBytes(value) <= PI_SITUATION_LOOKUP_MAX_BYTES) return value;
  return {
    ...value,
    text: typeof value.text === 'string'
      ? `${Array.from(value.text).slice(0, 4_000).join('')}…`
      : '[truncated]',
    truncated: true,
  };
}

export function currentSituationFollowUpActions(
  state: PiSituationState,
  settings: ProactiveSettings,
  at: Date,
): PiSituationFollowUpAction[] {
  const refs = new Map(state.refs.map((ref) => [ref.id, ref]));
  const sources = new Map(state.sources.map((source) => [source.id, source]));
  return state.followUps.flatMap((followUp) => {
    if (followUp.dueAt === null || followUp.refIds.length === 0 ||
        !followUp.refIds.every((id) => {
          const ref = refs.get(id);
          return ref !== undefined && settings.sources[ref.source] &&
            sources.get(ref.source)?.state === 'fresh' &&
            (ref.expiresAt === null || Date.parse(ref.expiresAt) > at.getTime());
        })) {
      return [];
    }
    const dueAt = new Date(followUp.dueAt);
    if (!Number.isFinite(dueAt.getTime())) return [];
    const identity = `pi-followup:${followUp.id}`;
    const material = {
      text: followUp.text,
      dueAt: followUp.dueAt,
      refIds: [...followUp.refIds],
    };
    const materialHash = createHash('sha256').update(JSON.stringify(material)).digest('hex');
    return [{
      operation: 'upsert' as const,
      followUpId: followUp.id,
      event: {
        source: 'followup',
        kind: 'commitment.due',
        identity,
        material,
        dedupeKey: `${identity}:${materialHash}`,
        summary: followUp.text,
        detail: {
          followUpId: followUp.id,
          dueAt: followUp.dueAt,
          refIds: [...followUp.refIds],
          evidenceSources: [...new Set(followUp.refIds.flatMap((id) => {
            const ref = refs.get(id);
            return ref ? [ref.source] : [];
          }))],
        },
        occurredAt: dueAt.toISOString(),
        notBeforeAt: dueAt.toISOString(),
      },
    }];
  });
}

export function createPiSituationService(options: {
  readonly owner: string;
  readonly store: PiSituationStore;
  readonly proactive: ProactiveStore;
  readonly sources: readonly ProactiveSource[] | (() => readonly ProactiveSource[]);
  readonly watches?: (signal: AbortSignal) => Promise<readonly import('./watch/picture.js').Focus[]>;
  readonly now?: () => Date;
}): PiSituationService {
  const now = options.now ?? (() => new Date());
  let events: EventQueueStore | undefined;
  let wakeEvents: (() => void) | undefined;
  let memoryFollowUpSnapshot: PiSituationState | null = null;
  const observedText = new Map<SourceId, Map<string, PiObservedText>>();

  function retainObservedText(
    source: SourceId,
    pairs: readonly { readonly fact: SourceResult['facts'][number]; readonly ref: PiSituationAuthorityRef }[],
  ) {
    if (!retainsObservedText(source)) return;
    observedText.set(source, new Map(pairs.map(({ fact, ref }) => [ref.id, {
      materialHash: ref.materialHash!,
      text: hasCredentialMarkerDeep(fact.text) ? null : Array.from(fact.text).slice(0, observedTextMax).join(''),
    }])));
  }

  async function updateMemoryObservations(
    observations: readonly PiSituationSourceObservation[],
  ): Promise<void> {
    if (options.store.atomicObservations) return;
    for (const observation of observations) {
      await options.proactive.sources.upsert({
        id: observation.source,
        label: observation.source,
        enabled: true,
        state: observation.state,
        reason: observation.reason,
        observedAt: observation.observedAt,
        verifiedAt: observation.verifiedAt,
      });
    }
  }

  function pendingReferenceObservations(
    state: PiSituationState,
    authoritativeRefs: readonly PiSituationAuthorityRef[],
  ): PiSituationSourceObservation[] {
    const latest = new Map<SourceId, {
      source: SourceId;
      observedAt: string;
      verifiedAt: string;
    }>();
    for (const ref of state.refs) {
      if (!ref.verifiedAt) continue;
      const authority = authoritativeRefs.find((entry) =>
        authorityKey(entry) === authorityKey(ref));
      if (!authority || authority.activatedAt !== null ||
          authority.invalidatedAt !== null) continue;
      const previous = latest.get(ref.source);
      if (!previous || Date.parse(ref.verifiedAt) > Date.parse(previous.verifiedAt)) {
        latest.set(ref.source, {
          source: ref.source,
          observedAt: ref.observedAt,
          verifiedAt: ref.verifiedAt,
        });
      }
    }
    return [...latest.values()].map((ref) => ({
      source: ref.source,
      state: 'ok' as const,
      reason: null,
      observedAt: ref.observedAt,
      verifiedAt: ref.verifiedAt,
    }));
  }

  function policyWithObservations<T extends {
    settings: ProactiveSettings;
    statuses: readonly SourceStatus[];
  }>(
    policy: T,
    observations: readonly PiSituationSourceObservation[],
  ): T {
    const statuses = new Map(policy.statuses.map((status) => [status.id, status]));
    for (const observation of observations) {
      const current = statuses.get(observation.source);
      const invalidatedAt = current?.invalidatedAt;
      if (!policy.settings.sources[observation.source] ||
          invalidatedAt && Date.parse(observation.verifiedAt) <= Date.parse(invalidatedAt)) {
        continue;
      }
      statuses.set(observation.source, {
        id: observation.source,
        label: current?.label ?? observation.source,
        enabled: true,
        state: observation.state,
        reason: observation.reason,
        observedAt: observation.observedAt,
        verifiedAt: observation.verifiedAt,
        invalidatedAt: current?.invalidatedAt ?? null,
      });
    }
    return { ...policy, statuses: [...statuses.values()] };
  }

  async function currentPolicy(signal: AbortSignal, known?: ProactiveSettings): Promise<{
    readonly settings: ProactiveSettings;
    readonly revision: string;
    readonly statuses: readonly SourceStatus[];
  }> {
    signal.throwIfAborted();
    const [settings, storedStatuses] = await Promise.all([
      known ?? options.proactive.settings.read(signal),
      options.proactive.sources.list(signal),
    ]);
    return { settings, revision: proactiveSettingsRevision(settings), statuses: storedStatuses };
  }

  function visible(record: PiSituationRecord | null, settings: ProactiveSettings, statuses: readonly SourceStatus[], at: Date): PiSituationView {
    const raw = credentialSafeState(record
      ? retainAuthoritativePiSituationState(record.state, record.authoritativeRefs ?? [])
      : emptyState(at, settings, statuses));
    const byStatus = new Map(statuses.map((status) => [status.id, status]));
    const states = raw.sources.map((entry) => {
      const status = byStatus.get(entry.id);
      const statusVerifiedAt = status?.verifiedAt ?? status?.observedAt;
      const generationMismatch = statusVerifiedAt !== null && statusVerifiedAt !== undefined &&
        entry.verifiedAt !== undefined &&
        Date.parse(entry.verifiedAt) !== Date.parse(statusVerifiedAt);
      const freshness = generationMismatch ? 'stale' : sourceState(status ?? {
        id: entry.id,
        label: entry.id,
        enabled: settings.sources[entry.id],
        state: entry.state === 'missing' ? 'not_run' : entry.state === 'stale' ? 'stale' : 'ok',
        reason: entry.reason,
        observedAt: entry.observedAt,
      }, at, settings);
      const expired = entry.expiresAt !== null && Date.parse(entry.expiresAt) <= at.getTime();
      return {
        ...entry,
        state: freshness === 'disabled' ? 'disabled' : expired ? 'stale' : freshness,
        verifiedAt: status?.verifiedAt ?? entry.verifiedAt,
        reason: freshness === 'disabled' ? 'source_disabled'
          : expired ? 'expired' : freshness === 'missing' ? status?.reason ?? entry.reason ?? 'not_observed'
            : freshness === 'stale' ? generationMismatch
              ? 'source_observation_generation_mismatch'
              : status?.reason ?? entry.reason ?? 'stale'
              : null,
      } as PiSituationState['sources'][number];
    });
    const available = new Set(states.filter(({ state }) => state === 'fresh').map(({ id: value }) => value));
    const refIds = new Set(raw.refs.filter(({ source, verifiedAt, expiresAt }) => {
      const invalidatedAt = byStatus.get(source)?.invalidatedAt;
      return available.has(source) &&
        verifiedAt !== undefined &&
        (!invalidatedAt || Date.parse(verifiedAt) > Date.parse(invalidatedAt)) &&
        (expiresAt === null || Date.parse(expiresAt) > at.getTime());
    })
      .map(({ id: value }) => value));
    const summaryAvailable = raw.summaryRefIds.length > 0 &&
      raw.summaryRefIds.every((value) => refIds.has(value));
    const state: PiSituationState = {
      ...raw,
      sources: states.map((source) => ({
        ...source,
        refIds: source.refIds.filter((value) => refIds.has(value)),
      })),
      summary: summaryAvailable ? raw.summary : '',
      summaryRefIds: summaryAvailable ? [...raw.summaryRefIds] : [],
      refs: raw.refs.filter(({ id: value, source }) => available.has(source) && refIds.has(value)),
      facts: raw.facts.filter(({ source, stale, refIds: values, expiresAt }) =>
        available.has(source) && !stale && values.every((value) => refIds.has(value)) &&
        (expiresAt === null || Date.parse(expiresAt) > at.getTime())),
      followUps: raw.followUps.filter(({ refIds: values }) => values.every((value) => refIds.has(value))),
    };
    const staleSources = states.filter(({ state: value }) => value === 'stale').map(({ id: value }) => value);
    const missingSources = states.filter(({ state: value }) => value === 'missing').map(({ id: value }) => value);
    const disabledSources = states.filter(({ state: value }) => value === 'disabled').map(({ id: value }) => value);
    const freshSources = states.filter(({ state: value }) => value === 'fresh').map(({ id: value }) => value);
    const visibleReceipts = new Set(state.refs.map(authorityKey));
    const evidence = new Map<string, EvidencePolicy>();
    for (const receipt of record?.authoritativeRefs ?? []) {
      if (receipt.evidence && receipt.activatedAt && !receipt.invalidatedAt &&
          visibleReceipts.has(authorityKey(receipt))) evidence.set(receipt.id, receipt.evidence);
    }
    const observed = new Map<string, PiObservedText>();
    for (const [source, entries] of observedText) {
      if (!available.has(source)) continue;
      for (const [id, entry] of entries) observed.set(id, entry);
    }
    return {
      state, evidence, observed,
      revision: record?.revision ?? 1,
      hash: record?.hash ?? null,
      policyRevision: proactiveSettingsRevision(settings),
      mark: situationMark(proactiveSettingsRevision(settings), statuses, record),
      staleSources,
      missingSources,
      disabledSources,
      freshSources,
      asOf: record?.asOf.toISOString() ?? null,
      updatedAt: record?.updatedAt.toISOString() ?? null,
      lastActivation: record?.lastActivation ?? null,
    };
  }

  async function read(signal: AbortSignal, settings?: ProactiveSettings): Promise<PiSituationView> {
    const policy = await currentPolicy(signal, settings);
    let record = await options.store.read(options.owner, signal, { view: true });
    if (!record) {
      record = await options.store.initialize(
        options.owner,
        parsePiSituationState(emptyState(now(), policy.settings, policy.statuses)),
        now(),
        signal,
      );
    }
    return judged(record, policy.settings, policy.statuses, signal);
  }

  async function judged(record: PiSituationRecord | null, settings: ProactiveSettings, statuses: readonly SourceStatus[],
    signal: AbortSignal, watches = options.watches): Promise<PiSituationView> {
    const view = visible(record, settings, statuses, now());
    // An owner correction, stop or disabled dependency takes effect before the next provider poll.
    if (watches && view.state?.facts.some(f => f.id.startsWith('watch:'))) {
      const current = new Set((await watches(signal).catch(() => [])).map(watchProjectionId));
      const keep = ({ id }: { id: string }) => !id.startsWith('watch:') || current.has(id);
      view.state.facts = view.state.facts.filter(keep);
      view.state.followUps = view.state.followUps.filter(keep);
    }
    return view;
  }

  function validateTimes(state: PiSituationState): void {
    const latestAllowed = now().getTime() + 5 * 60_000;
    const times = [
      state.asOf,
      ...state.refs.map(({ observedAt }) => observedAt),
      ...state.facts.map(({ observedAt }) => observedAt),
    ];
    if (times.some((value) => Date.parse(value) > latestAllowed)) {
      throw new PiSituationError('invalid', 'Situational state cannot claim a future observation.');
    }
  }

  function applyPatch(base: PiSituationState, value: unknown): PiSituationState {
    const patch = parsePiSituationPatch(value);
    const next = clone(base);
    if (patch.asOf !== undefined) next.asOf = patch.asOf;
    for (const entry of patch.sources ?? []) {
      const index = next.sources.findIndex(({ id: value }) => value === entry.id);
      next.sources[index] = structuredClone(entry);
    }
    const removedRefs = new Set(patch.removeRefIds ?? []);
    next.refs = next.refs.filter(({ id: value }) => !removedRefs.has(value));
    for (const entry of patch.upsertRefs ?? []) {
      const index = next.refs.findIndex(({ id: value }) => value === entry.id);
      if (index >= 0) next.refs[index] = structuredClone(entry);
      else next.refs.push(structuredClone(entry));
    }
    const refIds = new Set(next.refs.map(({ id: value }) => value));
    const removedFacts = new Set(patch.removeFactIds ?? []);
    next.facts = next.facts.filter((entry) =>
      !removedFacts.has(entry.id) && !entry.refIds.some((ref) => removedRefs.has(ref)) &&
      entry.refIds.every((ref) => refIds.has(ref)));
    for (const entry of patch.upsertFacts ?? []) {
      const index = next.facts.findIndex(({ id: value }) => value === entry.id);
      if (index >= 0) next.facts[index] = structuredClone(entry);
      else next.facts.push(structuredClone(entry));
    }
    const removedFollowUps = new Set(patch.removeFollowUpIds ?? []);
    next.followUps = next.followUps.filter((entry) =>
      !removedFollowUps.has(entry.id) && !entry.refIds.some((ref) => removedRefs.has(ref)) &&
      entry.refIds.every((ref) => refIds.has(ref)));
    for (const entry of patch.upsertFollowUps ?? []) {
      const index = next.followUps.findIndex(({ id: value }) => value === entry.id);
      if (index >= 0) next.followUps[index] = structuredClone(entry);
      else next.followUps.push(structuredClone(entry));
    }
    if (patch.summary === null) {
      next.summary = '';
      next.summaryRefIds = [];
    } else if (patch.summary) {
      next.summary = patch.summary.text;
      next.summaryRefIds = [...patch.summary.refIds];
    } else if (next.summaryRefIds.some((value) => removedRefs.has(value))) {
      next.summary = '';
      next.summaryRefIds = [];
    }
    return parsePiSituationState(next);
  }

  function applyPolicy(
    submitted: PiSituationState,
    current: PiSituationRecord | null,
    policy: { readonly settings: ProactiveSettings; readonly statuses: readonly SourceStatus[] },
    options: {
      readonly preserveInvalidated?: boolean;
      readonly removedRefIds?: ReadonlySet<string>;
      readonly removedFactIds?: ReadonlySet<string>;
      readonly removedFollowUpIds?: ReadonlySet<string>;
      readonly summaryRemoved?: boolean;
    } = {},
  ): { readonly state: PiSituationState; readonly excluded: readonly SourceId[] } {
    const excluded: SourceId[] = [];
    const retainedDisabled: PiSituationState['facts'] = [];
    const retainedRefs: PiSituationState['refs'] = [];
    const next = clone(submitted);
    const sourceById = new Map(policy.statuses.map((entry) => [entry.id, entry]));
    const invalidatedFor = (ref: PiSituationState['refs'][number]) => {
      const invalidatedAt = sourceById.get(ref.source)?.invalidatedAt;
      return invalidatedAt !== undefined && invalidatedAt !== null &&
        (ref.verifiedAt === undefined ||
          Date.parse(ref.verifiedAt) <= Date.parse(invalidatedAt));
    };
    const staleSource = (source: SourceId) => {
      const entry = sourceById.get(source);
      return !policy.settings.sources[source] ||
        entry?.state === 'stale' ||
        entry?.state === 'unavailable' ||
        entry?.state === 'not_run';
    };
    const removedRefIds = options.removedRefIds ?? new Set<string>();
    const removedFactIds = options.removedFactIds ?? new Set<string>();
    const removedFollowUpIds = options.removedFollowUpIds ?? new Set<string>();
    for (const entry of next.sources) {
      if (policy.settings.sources[entry.id]) continue;
      excluded.push(entry.id);
      entry.state = 'disabled';
      entry.reason = 'source_disabled';
      entry.refIds = [];
      if (current) {
        retainedRefs.push(...current.state.refs.filter(({ id, source }) =>
          source === entry.id && !removedRefIds.has(id)));
        retainedDisabled.push(...current.state.facts.filter(({ id, source, refIds }) =>
          source === entry.id &&
          !removedFactIds.has(id) &&
          refIds.every((value) => !removedRefIds.has(value)))
          .map((fact) => ({ ...fact, stale: true, staleReason: 'source_disabled' })));
      }
    }
    if (options.preserveInvalidated && current) {
      retainedRefs.push(...current.state.refs.filter((ref) =>
        !removedRefIds.has(ref.id) &&
        (invalidatedFor(ref) || staleSource(ref.source))));
    }
    retainedRefs.push(...next.refs.filter(invalidatedFor).map((ref) => ({
      ...ref,
      expiresAt: sourceById.get(ref.source)?.invalidatedAt ?? ref.expiresAt,
    })));
    const acceptedRefs = next.refs.filter((ref) =>
      policy.settings.sources[ref.source] && !invalidatedFor(ref));
    const refs = [...acceptedRefs, ...retainedRefs]
      .filter((entry, index, values) => values.findIndex(({ id: value }) => value === entry.id) === index);
    if (refs.length > 48) {
      throw new PiSituationError(
        'invalid',
        'Preserving stale reconciliation references would exceed the 48-ref limit. Remove obsolete refs explicitly before committing.',
      );
    }
    const refIds = new Set(refs.map(({ id: value }) => value));
    const activeRefIds = new Set(acceptedRefs.map(({ id: value }) => value));
    const acceptedFacts = next.facts
      .filter(({ source, refIds: values }) =>
        policy.settings.sources[source] && values.every((value) => activeRefIds.has(value)));
    const retainedStaleFacts = options.preserveInvalidated && current
      ? current.state.facts.filter((fact) =>
        !removedFactIds.has(fact.id) &&
        fact.refIds.every((value) => refIds.has(value)) &&
        (fact.source !== undefined && staleSource(fact.source)))
        .map((fact) => ({
          ...fact,
          stale: true,
          staleReason: fact.staleReason ?? 'source_not_current',
        }))
      : [];
    const staleFacts = [
      ...next.facts.filter((fact) =>
        !policy.settings.sources[fact.source] || fact.refIds.some((value) =>
          refs.some((ref) => ref.id === value && invalidatedFor(ref))))
        .map((fact) => ({
          ...fact,
          stale: true,
          staleReason: 'source_observation_not_newer_than_invalidation' as const,
        })),
      ...retainedDisabled,
      ...retainedStaleFacts,
    ]
      .filter(({ refIds: values }) => values.every((value) => refIds.has(value)));
    const facts = [...acceptedFacts, ...staleFacts]
      .filter((entry, index, values) => values.findIndex(({ id: value }) => value === entry.id) === index);
    if (facts.length > 24) {
      throw new PiSituationError(
        'invalid',
        'Preserving stale reconciliation facts would exceed the 24-fact limit. Remove obsolete facts explicitly before committing.',
      );
    }
    const retainedFollowUps = options.preserveInvalidated && current
      ? current.state.followUps.filter((followUp) =>
        followUp.refIds.some((value) =>
          current.state.refs.some((ref) => ref.id === value &&
            (invalidatedFor(ref) || staleSource(ref.source)))))
      : [];
    const followUps = [...next.followUps, ...retainedFollowUps]
      .filter(({ id: value, refIds: values }) =>
        !removedFollowUpIds.has(value) &&
        values.every((id) =>
          refIds.has(id) && !removedRefIds.has(id)))
      .filter((entry, index, values) =>
        values.findIndex(({ id: value }) => value === entry.id) === index);
    if (followUps.length > 16) {
      throw new PiSituationError(
        'invalid',
        'Preserving stale reconciliation follow-ups would exceed the 16-follow-up limit. Remove obsolete follow-ups explicitly before committing.',
      );
    }
    const retainedSummaryRefs = next.summaryRefIds.filter((value) => refIds.has(value));
    const unchangedStoredSummary = current !== null &&
      next.summary === current.state.summary &&
      next.summaryRefIds.length === current.state.summaryRefIds.length &&
      next.summaryRefIds.every((value, index) => value === current.state.summaryRefIds[index]);
    const summaryIsActive = retainedSummaryRefs.length === next.summaryRefIds.length &&
      retainedSummaryRefs.length > 0 &&
      next.summaryRefIds.every((value) => activeRefIds.has(value));
    const currentSummaryStale = options.preserveInvalidated && current !== null &&
      current.state.summary.length > 0 &&
      current.state.summaryRefIds.every((value) => refIds.has(value)) &&
      current.state.summaryRefIds.some((value) =>
        current.state.refs.some((ref) => ref.id === value &&
          (invalidatedFor(ref) || staleSource(ref.source))));
    const summaryExplicitlyRemoved = options.summaryRemoved === true ||
      current?.state.summaryRefIds.some((value) => removedRefIds.has(value)) === true;
    const summary = !summaryExplicitlyRemoved && currentSummaryStale &&
        next.summary.length === 0
      ? current.state.summary
      : retainedSummaryRefs.length === next.summaryRefIds.length &&
      retainedSummaryRefs.length > 0 &&
      (summaryIsActive || unchangedStoredSummary) ? next.summary : '';
    const summaryRefIds = summary === current?.state.summary && next.summary.length === 0
      ? [...current.state.summaryRefIds]
      : summary ? retainedSummaryRefs : [];
    for (const entry of next.sources) {
      const status = sourceById.get(entry.id);
      const invalidated = status?.invalidatedAt !== null && status?.invalidatedAt !== undefined &&
        (status.verifiedAt ?? status.observedAt) !== null &&
        Date.parse(status.verifiedAt ?? status.observedAt!) <= Date.parse(status.invalidatedAt);
      if (invalidated) {
        entry.state = 'stale';
        entry.observedAt = status!.observedAt;
        entry.verifiedAt = status!.verifiedAt ?? status!.observedAt ?? undefined;
        entry.reason = 'observation_not_newer_than_source_invalidation';
      } else if (status && (status.state === 'stale' || status.state === 'unavailable' ||
          status.state === 'not_run' || status.observedAt === null)) {
        entry.state = status.state === 'unavailable' || status.state === 'not_run' || status.observedAt === null
          ? 'missing' : 'stale';
        entry.observedAt = status.observedAt;
        entry.verifiedAt = status.verifiedAt ?? status.observedAt ?? undefined;
        entry.reason = status.reason;
      }
      if (entry.state === 'disabled') entry.refIds = [];
      else entry.refIds = entry.refIds.filter((value) => refIds.has(value));
    }
    return {
      state: parsePiSituationState({
        ...next,
        summary,
        summaryRefIds,
        refs,
        facts,
        followUps,
      }),
      excluded: [...new Set(excluded)],
    };
  }

  function followUpIdentity(followUpId: string): string {
    return `pi-followup:${followUpId}`;
  }

  function followUpActions(
    previous: PiSituationState | null,
    next: PiSituationState,
    policy: { readonly settings: ProactiveSettings },
    at: Date,
    directPoll = false,
  ): PiSituationFollowUpAction[] {
    const desired = currentSituationFollowUpActions(next, policy.settings, at);
    const eligible = new Map(desired.map((entry) =>
      [entry.followUpId, entry] as const));
    // Projected watches own their clock. A watch undated on both sides never owned a
    // queue deadline to cancel. A previously dated entry still needs its cancellation.
    const ids = new Set([...(previous?.followUps ?? []), ...next.followUps]
      .filter(entry => !directPoll || entry.dueAt !== null || !entry.id.startsWith('watch:'))
      .map(entry => entry.id));
    const actions: PiSituationFollowUpAction[] = [];
    for (const followUpId of ids) {
      const desiredAction = eligible.get(followUpId);
      if (!desiredAction) {
        actions.push({
          operation: 'cancel',
          identity: followUpIdentity(followUpId),
          followUpId,
        });
        continue;
      }
      actions.push(desiredAction);
    }
    return actions;
  }

  async function syncFollowUps(
    previous: PiSituationState | null,
    next: PiSituationState,
    policy: { readonly settings: ProactiveSettings },
    at: Date,
  ): Promise<boolean> {
    const queue = events;
    if (!queue) return false;
    let changed = false;
    for (const action of followUpActions(previous, next, policy, at)) {
      if (action.operation === 'cancel') {
        changed = await queue.cancel(
          action.identity,
          at,
          'follow-up cancelled or invalidated',
        ) || changed;
        continue;
      }
      const result = await queue.enqueue({
        ...action.event,
        occurredAt: new Date(action.event.occurredAt),
        notBeforeAt: new Date(action.event.notBeforeAt),
        // PI promised this to the owner, and the follow-up is due now.
        signals: { ownerDirect: true, subjectAt: new Date(action.event.notBeforeAt) },
      }, at);
      changed ||= result.inserted;
    }
    return changed;
  }

  function sourceRef(
    source: SourceId,
    fact: SourceResult['facts'][number],
    verifiedAt: string,
    pending = false,
  ): PiSituationAuthorityRef {
    const rawIdentity = fact.identity ?? fact.ref;
    const identityDigest = createHash('sha256').update(rawIdentity).digest('hex');
    const identity = rawIdentity.length <= 240 ? rawIdentity : `provider:${identityDigest}`;
    const stable = `${source}:${identityDigest.slice(0, 48)}`;
    const materialText = source === 'factory'
      ? fact.text.replace(/; waited [^;]+$/u, '')
      : fact.text;
    const materialHash = createHash('sha256').update(JSON.stringify([
      source,
      identity,
      materialText,
      fact.startsAt ?? null,
      fact.endsAt ?? null,
      fact.dueAt ?? null,
      fact.kind,
    ])).digest('hex');
    return {
      id: stable,
      source,
      identity,
      label: fact.label.slice(0, 160),
      evidence: evidencePolicy(source, fact),
      observedAt: fact.observedAt,
      expiresAt: null,
      materialHash,
      verifiedAt,
      activatedAt: pending ? null : verifiedAt,
      invalidatedAt: null,
      staleReason: null,
    };
  }

  function watchProjectionId(f: import('./watch/picture.js').Focus) {
    return 'watch:' + f.id + ':' + createHash('sha256').update(JSON.stringify([f.title, f.why, f.inferred, f.change, f.correction])).digest('hex').slice(0, 12);
  }

  async function observeResult(
    source: SourceId,
    result: SourceResult,
    signal: AbortSignal,
    directReadAt?: Date,
  ): Promise<{ readonly changed: boolean; readonly baseline: boolean; readonly admissible: boolean }> {
    const settings = await options.proactive.settings.read();
    if (!settings.sources[source]) {
      observedText.delete(source);
      return { changed: false, baseline: false, admissible: false };
    }
    const observedAt = Number.isFinite(Date.parse(result.observedAt))
      ? result.observedAt : now().toISOString();
    const verifiedAt = (directReadAt ?? now()).toISOString();
    // The receipts this observation can match, besides the stored state's: the refs it may report.
    const sampled = result.state === 'ok' ? result.facts.slice(0, 8).map((fact) => sourceRef(source, fact, verifiedAt)) : [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const policy = await currentPolicy(signal);
      const status = policy.statuses.find((entry) => entry.id === source);
      const statusVerifiedAt = status?.verifiedAt ?? status?.observedAt;
      if (statusVerifiedAt && Date.parse(statusVerifiedAt) > Date.parse(verifiedAt)) {
        return { changed: false, baseline: false, admissible: false };
      }
      const observationInvalidated = status?.invalidatedAt !== undefined &&
        status.invalidatedAt !== null &&
        Date.parse(verifiedAt) <= Date.parse(status.invalidatedAt);
      if (directReadAt && observationInvalidated) return { changed: false, baseline: false, admissible: false };
      // Receipts answer "was this source seen before" only when its status does not already say so.
      let current = await options.store.read(options.owner, signal, {
        refs: sampled, ...(status?.state === 'ok' ? {} : { observed: source }),
      });
      if (!current) {
        current = await options.store.initialize(
          options.owner,
          parsePiSituationState(emptyState(now(), policy.settings, policy.statuses)),
          now(),
          signal,
        );
      }
      const previous = retainAuthoritativePiSituationState(
        current.state,
        current.authoritativeRefs,
        true,
      );
      const oldRefs = previous.refs.filter((ref) => ref.source === source);
      // The compact projection can be too full to hold this source, so first-observation status rests on durable evidence
      // of an earlier successful observation (activated authority receipts or an "ok" source status), not on what fitted.
      const observedBefore = oldRefs.length > 0 ||
        previous.sources.some((entry) => entry.id === source && entry.observedAt !== null) ||
        current.authoritativeRefs.some((ref) => ref.source === source && ref.activatedAt !== null) ||
        status?.state === 'ok';
      const baseline = !observedBefore;
      const observedPairs = result.state === 'ok' && !observationInvalidated
        ? result.facts.slice(0, 8).map((fact) => ({ fact, ref: sourceRef(source, fact, verifiedAt) }))
          .filter((entry, index, values) => values.findIndex(({ ref }) => ref.id === entry.ref.id) === index)
        : [];
      const observedAuthorityRefs = observedPairs.map(({ ref }) => ref);
      const observedRefs = result.state === 'ok' && !observationInvalidated
        ? observedAuthorityRefs.map(stateRef)
        : oldRefs;
      const knownAuthority = [
        ...current.authoritativeRefs,
        ...observedAuthorityRefs,
      ];
      const nextMaterial = new Map(observedRefs.map((entry) => [entry.id, entry.materialHash]));
      const oldById = new Map(oldRefs.map((entry) => [entry.id, entry]));
      const affectedRefs = new Set(oldRefs.flatMap((entry) => {
        const material = nextMaterial.get(entry.id);
        return result.state !== 'ok' || !nextMaterial.has(entry.id) || material !== entry.materialHash
          ? [entry.id] : [];
      }));
      for (const fresh of observedRefs) {
        if (!oldById.has(fresh.id)) affectedRefs.add(fresh.id);
      }
      const remappedRefs = new Set(oldRefs.filter((entry) => {
        const fresh = observedRefs.find(({ id: value }) => value === entry.id);
        return fresh !== undefined && fresh.materialHash === entry.materialHash;
      }).map(({ id: value }) => value));
      const retainedRefs = oldRefs.filter((entry) => !nextMaterial.has(entry.id) &&
        (previous.facts.some((fact) => fact.refIds.includes(entry.id)) ||
          previous.followUps.some((followUp) => followUp.refIds.includes(entry.id))))
        .map((entry) => ({
          ...entry,
          expiresAt: observedAt,
        }));
      const candidateRefs = [
        ...observedRefs,
        ...previous.refs.filter((entry) => entry.source !== source),
        ...retainedRefs,
      ];
      const validRefIds = new Set(candidateRefs.map(({ id }) => id));
      const projectWatches = source === 'notes' && options.watches !== undefined;
      const facts = previous.facts.filter(f => !projectWatches || !f.id.startsWith('watch:')).map((fact) => {
        if (fact.source === source &&
            fact.refIds.some((id) => affectedRefs.has(id))) {
          return {
            ...fact,
            stale: true,
            staleReason: result.state === 'ok'
              ? 'source_material_changed'
              : result.reason ?? 'source_unavailable',
          };
        }
        if (fact.source === source && result.state === 'ok' &&
            !observationInvalidated &&
            fact.refIds.every((id) => remappedRefs.has(id))) {
          const current = { ...fact, stale: false };
          delete current.staleReason;
          return current;
        }
        return fact;
      }).filter((fact) => fact.refIds.every((id) => validRefIds.has(id)));
      const followUps = previous.followUps.filter((entry) =>
        (!projectWatches || !entry.id.startsWith('watch:')) &&
        entry.refIds.every((id) => validRefIds.has(id)) &&
        !entry.refIds.some((id) => affectedRefs.has(id)));
      const summaryAffected = previous.summaryRefIds.some((id) =>
        affectedRefs.has(id) || !validRefIds.has(id));
      const sourceEntry = previous.sources.find((entry) => entry.id === source)!;
      const freshnessChanged = result.state === 'ok'
        ? sourceEntry.state !== (observationInvalidated ? 'stale' : 'fresh')
        : sourceEntry.state !== 'stale' && sourceEntry.state !== 'missing';
      const sourcePatch: PiSituationState['sources'][number] = {
        ...sourceEntry,
        state: result.state === 'ok' && !observationInvalidated ? 'fresh' : 'stale',
        observedAt,
        verifiedAt,
        expiresAt: null,
        reason: observationInvalidated
          ? 'observation_not_newer_than_source_invalidation'
          : result.reason,
        refIds: [],
      };
      const effectiveStatus: SourceStatus = {
        id: source,
        label: source,
        enabled: true,
        state: observationInvalidated
          ? 'stale'
          : result.state === 'ok' && result.reason !== 'source_stale'
            ? 'ok'
            : result.state === 'ok' ? 'stale' : result.state,
        reason: observationInvalidated
          ? 'observation_not_newer_than_source_invalidation'
          : result.reason,
        observedAt,
        verifiedAt,
        invalidatedAt: status?.invalidatedAt ?? null,
      };
      const effectivePolicy = {
        ...policy,
        statuses: [
          ...policy.statuses.filter(({ id: value }) => value !== source),
          effectiveStatus,
        ],
      };
      const summary = summaryAffected ? '' : previous.summary;
      const summaryRefIds = summaryAffected ? [] : previous.summaryRefIds;
      const requiredRefIds = new Set([
        ...facts.flatMap((fact) => fact.refIds),
        ...followUps.flatMap((entry) => entry.refIds),
        ...summaryRefIds,
      ]);
      const requiredRefs = candidateRefs.filter((entry) => requiredRefIds.has(entry.id));
      const optionalRefs = candidateRefs.filter((entry) => !requiredRefIds.has(entry.id));
      const refs = [...requiredRefs];
      const projectSources = (candidate: readonly PiSituationState['refs'][number][]) =>
        previous.sources.map((entry) => {
          const refIds = candidate.filter((ref) => ref.source === entry.id).slice(0, 8).map(({ id }) => id);
          return entry.id === source ? { ...sourcePatch, refIds } : { ...entry, refIds };
        });
      const fitsContext = (candidate: readonly PiSituationState['refs'][number][]) => jsonBytes({
          ...previous,
          asOf: now().toISOString(),
          sources: projectSources(candidate),
          refs: candidate,
          facts,
          followUps,
          summary,
          summaryRefIds,
        }) <= PI_SITUATION_MAX_BYTES && candidate.length <= 48;
      // Fit supported working facts before optional source samples. Never mint a reference or
      // take space from existing commitments. The watch owns the clock, so no second outbox event.
      if (projectWatches && result.state === 'ok' && !observationInvalidated) {
        const watches = await options.watches!(signal).catch(() => []);
        const versions = new Map<string, string>();
        for (const note of result.facts) {
          try {
            const row = JSON.parse(note.text) as { path: string; sha: string };
            if (row.path && row.sha) versions.set(row.path, row.sha);
          } catch { /* No verified revision. */ }
        }
        for (const f of [...watches].sort((a, b) => (a.next ?? '~').localeCompare(b.next ?? '~'))) {
          if (facts.length >= 24 || followUps.length >= 16) break;
          // p0 is common context. When a linked note supports this fact, require that note's exact revision.
          const notes = f.basis.filter(b => b.source === 'notes');
          const linked = notes.filter(b => b.identity !== 'p0.md');
          const basis = linked.length ? linked : notes;
          if (basis.some(b => versions.has(b.identity) && versions.get(b.identity) !== b.version)) continue;
          const ref = observedRefs.find(r => basis.some(b => 'note:' + b.identity === r.identity && versions.get(b.identity) === b.version));
          if (!ref) continue;
          const id = watchProjectionId(f);
          const refIds = [ref.id];
          const text = ((f.inferred ? 'Inferred' : 'Stated') + ' · ' + f.title + ' — ' + (f.correction?.change ?? f.why)).slice(0, 600);
          const follow = f.change;
          if (hasCredentialMarkerDeep([text, follow])) continue;
          facts.push({ id, source, refIds, text, observedAt: ref.observedAt, expiresAt: ref.expiresAt, stale: false });
          followUps.push({ id, refIds, text: follow, dueAt: null });
          const newRef = !refs.includes(ref);
          if (newRef) refs.push(ref);
          if (!fitsContext(refs)) {
            facts.pop();
            followUps.pop();
            if (newRef) refs.pop();
          }
        }
      }
      const canProjectObservation = fitsContext(refs);
      for (const ref of optionalRefs) {
        if (!canProjectObservation || refs.length >= 48) break;
        if (refs.includes(ref)) continue;
        const nextRefs = [...refs, ref];
        if (fitsContext(nextRefs)) refs.push(ref);
      }
      const next = canProjectObservation ? parsePiSituationState({
        ...previous,
        asOf: now().toISOString(),
        sources: projectSources(refs),
        refs,
        facts,
        followUps,
        summary,
        summaryRefIds,
      }) : previous;
      const applyPolicyWithinContext = (candidate: PiSituationState) => {
        try {
          const prepared = applyPolicy(
            candidate,
            { ...current, state: previous },
            effectivePolicy,
            { preserveInvalidated: true },
          );
          return jsonBytes(prepared.state) <= PI_SITUATION_MAX_BYTES && prepared.state.refs.length <= 48
            ? prepared : null;
        } catch (error) {
          if (error instanceof PiSituationError && error.code === 'invalid' &&
              (error.message.startsWith('Preserving stale reconciliation') ||
                error.message === 'The situational state did not match the bounded schema.')) {
            return null;
          }
          throw error;
        }
      };
      const policyPrepared = canProjectObservation ? applyPolicyWithinContext(next) : null;
      const fallbackRefs = previous.refs.map((ref) => {
        const refreshed = observedAuthorityRefs.find((authority) =>
          authority.source === ref.source && authority.id === ref.id &&
          (authority.materialHash ?? null) === (ref.materialHash ?? null));
        return refreshed ? stateRef(refreshed) : ref;
      });
      const fallbackCandidate = {
        ...previous,
        refs: fallbackRefs,
      };
      const fallbackFits = jsonBytes(fallbackCandidate) <= PI_SITUATION_MAX_BYTES &&
        fallbackRefs.length <= 48;
      const fallbackState = fallbackFits
        ? parsePiSituationState(fallbackCandidate)
        : previous;
      const fallbackPolicyPrepared = applyPolicyWithinContext(fallbackState);
      const projectedState = policyPrepared?.state ?? fallbackPolicyPrepared?.state ?? fallbackState;
      const authorityRefsForCommit = policyPrepared || fallbackFits
        ? observedAuthorityRefs
        : observedAuthorityRefs.filter((ref) => !previous.refs.some((existing) =>
          existing.source === ref.source && existing.id === ref.id &&
          (existing.materialHash ?? null) === (ref.materialHash ?? null)));
      const canonicalState = canonicalizePiSituationState(projectedState, knownAuthority, true);
      const stateChanged = piSituationHash(canonicalState) !== current.hash;
      const actions = followUpActions(previous, canonicalState, effectivePolicy, now(), directReadAt !== undefined);
      const authorityChanged = result.state === 'ok' && observedAuthorityRefs.some((fresh) => {
        const old = current!.authoritativeRefs.find((entry) =>
          entry.source === fresh.source && entry.id === fresh.id && entry.invalidatedAt === null);
        return !old || old.materialHash !== fresh.materialHash;
      });
      const observations: PiSituationSourceObservation[] = [{
        source,
        state: observationInvalidated ? 'stale' : result.state,
        reason: observationInvalidated
          ? 'observation_not_newer_than_source_invalidation'
          : result.reason,
        observedAt: result.state === 'ok' ? observedAt : null,
        verifiedAt,
      }];
      try {
        await options.store.commit({
          owner: options.owner,
          expectedRevision: current.revision,
          expectedHash: current.hash,
          state: canonicalState,
          activation: null,
          policyRevision: policy.revision,
          followUpActions: actions,
          authoritativeRefs: authorityRefsForCommit,
          preserveInvalidated: true,
          observations,
        }, signal);
        await updateMemoryObservations(observations);
        if (result.state === 'ok' && !observationInvalidated) retainObservedText(source, observedPairs);
        wakeEvents?.();
        return {
          changed: authorityChanged || stateChanged && (affectedRefs.size > 0 || freshnessChanged),
          baseline,
          admissible: !observationInvalidated,
        };
      } catch (error) {
        if (error instanceof PiSituationError && error.code === 'conflict' && attempt < 3) continue;
        throw error;
      }
    }
    throw new PiSituationError('conflict', 'Situational source refresh conflicted repeatedly. Try the source again.');
  }

  return {
    read,
    view(rows, signal) {
      signal.throwIfAborted();
      return judged(rows.record, rows.settings, rows.statuses, signal, rows.watches);
    },
    async policy(signal) {
      signal.throwIfAborted();
      const settings = await options.proactive.settings.read();
      return {
        revision: proactiveSettingsRevision(settings),
        disabledSources: sourceIds.filter((source) => !settings.sources[source]),
      };
    },
    async context(signal) {
      const view = await read(signal);
      const body = {
        revision: view.revision,
        hash: view.hash,
        asOf: view.asOf,
        staleSources: view.staleSources,
        missingSources: view.missingSources,
        freshSources: view.freshSources,
        sourceRefs: view.freshSources.includes('location') ? [{ source: 'location', ref: 'location:device' }] : [],
        state: view.state,
      };
      const compact = JSON.stringify(body);
      return {
        view,
        text: [
          '[Current PI situational state from Jarvis. This compact working context is not the source archive; use the refs and tools for detail. Disabled and stale source facts are excluded.]',
          compact,
        ].join('\n'),
      };
    },
    async markActivation(activation, signal) {
      await options.store.recordActivation(options.owner, activation, signal);
    },
    attachEvents(queue, wake) {
      events = queue;
      wakeEvents = wake;
      memoryFollowUpSnapshot = null;
    },
    async synchronizeFollowUps(signal) {
      if (events?.supportsSituationOutbox) {
        const result = await events.reconcileSituationOutbox(now(), signal);
        if (result.changed) wakeEvents?.();
        return result;
      }
      const policy = await currentPolicy(signal);
      const record = await options.store.read(options.owner, signal);
      if (!record) return { changed: false, pending: false };
      const view = visible(record, policy.settings, policy.statuses, now());
      const changed = await syncFollowUps(memoryFollowUpSnapshot, view.state!, policy, now());
      memoryFollowUpSnapshot = clone(view.state!);
      if (changed) wakeEvents?.();
      return { changed, pending: false };
    },
    async observe(source, result, signal, directReadAt) {
      return observeResult(source, result, signal, directReadAt);
    },
    async refresh(source, signal) {
      const settings = await options.proactive.settings.read();
      if (!settings.sources[source]) {
        return { changed: false, baseline: false, admissible: false };
      }
      const provider = (typeof options.sources === 'function' ? options.sources() : options.sources)
        .find(({ id }) => id === source);
      if (!provider) throw new PiSituationError('unavailable', `${source} is not connected.`);
      const result = await provider.read({
        now: now(),
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        settings,
      });
      return observeResult(source, result, signal);
    },
    async commit(input, signal) {
      const policy = await currentPolicy(signal);
      if (policy.revision !== input.policyRevision) {
        throw new PiSituationError('conflict', 'Proactive policy changed. Read the situation again before committing.');
      }
      const current = await options.store.read(options.owner, signal, {
        refs: schema.safeParse(input.state).data?.refs ?? [],
      });
      if ((current?.revision ?? 0) !== input.expectedRevision ||
          current !== null && current.hash !== input.expectedHash) {
        throw new PiSituationError('conflict', 'Situational state changed. Read the current revision before committing.');
      }
      const state = canonicalizePiSituationState(
        parsePiSituationState(input.state),
        current?.authoritativeRefs ?? [],
      );
      validateTimes(state);
      const currentState = current
        ? retainAuthoritativePiSituationState(current.state, current.authoritativeRefs, true)
        : null;
      const observations = pendingReferenceObservations(
        state,
        current?.authoritativeRefs ?? [],
      );
      const effectivePolicy = policyWithObservations(policy, observations);
      const prepared = applyPolicy(
        state,
        current && currentState ? { ...current, state: currentState } : null,
        effectivePolicy,
        { preserveInvalidated: true },
      );
      const beforeWrite = await currentPolicy(signal);
      if (beforeWrite.revision !== input.policyRevision) {
        throw new PiSituationError('conflict', 'Proactive policy changed. Read the situation again before committing.');
      }
      const actions = followUpActions(currentState, prepared.state, effectivePolicy, input.activation.at);
      const record = await options.store.commit({
        owner: options.owner,
        expectedRevision: input.expectedRevision,
        expectedHash: input.expectedHash,
        state: prepared.state,
        activation: input.activation,
        policyRevision: policy.revision,
        followUpActions: actions,
        authoritativeRefs: [],
        observations,
        preserveInvalidated: true,
      }, signal);
      await updateMemoryObservations(observations);
      wakeEvents?.();
      return { record, excluded: prepared.excluded };
    },
    async patch(input, signal) {
      const policy = await currentPolicy(signal);
      if (policy.revision !== input.policyRevision) {
        throw new PiSituationError('conflict', 'Proactive policy changed. Read the situation again before patching.');
      }
      let current = await options.store.read(options.owner, signal, {
        refs: patchSchema.safeParse(input.patch).data?.upsertRefs ?? [],
      });
      if (!current) {
        current = await options.store.initialize(
          options.owner,
          parsePiSituationState(emptyState(now(), policy.settings, policy.statuses)),
          now(),
          signal,
        );
      }
      if (current.revision !== input.expectedRevision || current.hash !== input.expectedHash) {
        throw new PiSituationError('conflict', 'Situational state changed. Read the current revision before patching.');
      }
      const currentState = retainAuthoritativePiSituationState(
        current.state,
        current.authoritativeRefs,
        true,
      );
      const parsedPatch = parsePiSituationPatch(input.patch);
      const patched = applyPatch(currentState, parsedPatch);
      validateTimes(patched);
      const canonicalState = canonicalizePiSituationState(
        patched,
        current.authoritativeRefs,
        true,
      );
      const observations = pendingReferenceObservations(
        canonicalState,
        current.authoritativeRefs,
      );
      const effectivePolicy = policyWithObservations(policy, observations);
      const prepared = applyPolicy(
        canonicalState,
        { ...current, state: currentState },
        effectivePolicy,
        {
          preserveInvalidated: true,
          removedRefIds: new Set(parsedPatch.removeRefIds ?? []),
          removedFactIds: new Set(parsedPatch.removeFactIds ?? []),
          removedFollowUpIds: new Set(parsedPatch.removeFollowUpIds ?? []),
          summaryRemoved: parsedPatch.summary === null,
        },
      );
      if (piSituationHash(prepared.state) === current.hash) {
        return { record: current, excluded: prepared.excluded, changed: false };
      }
      const beforeWrite = await currentPolicy(signal);
      if (beforeWrite.revision !== input.policyRevision) {
        throw new PiSituationError('conflict', 'Proactive policy changed. Read the situation again before patching.');
      }
      const actions = followUpActions(currentState, prepared.state, effectivePolicy, input.activation.at);
      const record = await options.store.commit({
        owner: options.owner,
        expectedRevision: current.revision,
        expectedHash: current.hash,
        state: prepared.state,
        activation: input.activation,
        policyRevision: policy.revision,
        followUpActions: actions,
        authoritativeRefs: [],
        observations,
        preserveInvalidated: true,
      }, signal);
      await updateMemoryObservations(observations);
      wakeEvents?.();
      return { record, excluded: prepared.excluded, changed: true };
    },
    async markFailed(input, signal) {
      const current = await options.store.read(options.owner, signal);
      if (!current) return;
      if (current.revision !== input.expectedRevision || current.hash !== input.expectedHash) return;
      const affected = new Set(input.sources ?? []);
      if (affected.size === 0) return;
      const previous = retainAuthoritativePiSituationState(
        current.state,
        current.authoritativeRefs,
        true,
      );
      const state = credentialSafeState(clone(previous));
      state.sources = state.sources.map((source) => !affected.has(source.id) || source.state === 'disabled'
        ? source
        : { ...source, state: 'stale', reason: 'activation_failed' });
      state.facts = state.facts.map((fact) => !affected.has(fact.source)
        ? fact
        : { ...fact, stale: true, staleReason: 'activation_failed' });
      state.asOf = current.asOf.toISOString();
      const next = parsePiSituationState(state);
      const policy = await currentPolicy(signal);
      const actions = followUpActions(previous, next, policy, input.activation.at);
      const observations: PiSituationSourceObservation[] = [...affected].map((source) => ({
        source,
        state: 'stale' as const,
        reason: 'activation_failed',
        observedAt: null,
        verifiedAt: input.activation.at.toISOString(),
      }));
      await options.store.commit({
        owner: options.owner,
        expectedRevision: current.revision,
        expectedHash: current.hash,
        state: next,
        activation: input.activation,
        policyRevision: policy.revision,
        followUpActions: actions,
        authoritativeRefs: [],
        observations,
      }, signal);
      await updateMemoryObservations(observations);
      wakeEvents?.();
    },
    async lookup(input, signal, lookupOptions) {
      const policy = await currentPolicy(signal);
      const { settings } = policy;
      if (!settings.sources[input.source]) {
        throw new PiSituationError('invalid', `${input.source} is disabled in Proactive settings.`);
      }
      const sources = typeof options.sources === 'function' ? options.sources() : options.sources;
      const source = sources.find(({ id: value }) => value === input.source);
      if (!source) throw new PiSituationError('unavailable', `${input.source} is not connected.`);
      const view = await read(signal);
      const linked = view.state?.refs.find((ref) =>
        ref.source === input.source && (ref.id === input.ref || ref.identity === input.ref));
      const rawRef = linked?.identity ?? linked?.id ?? input.ref;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
      const result = await source.read({ now: now(), signal: deadline, settings });
      if (result.state !== 'ok') {
        throw new PiSituationError('unavailable', `${input.source} could not be read${result.reason ? `: ${result.reason}` : ''}.`);
      }
      const fact = result.facts.find(({ ref, identity }) =>
        ref === rawRef || identity === rawRef || ref === input.ref || identity === input.ref);
      if (!fact) throw new PiSituationError('invalid', 'That raw source reference is no longer available.');
      const verifiedAt = now().toISOString();
      const status = policy.statuses.find(({ id: value }) => value === input.source);
      if (status?.invalidatedAt && Date.parse(verifiedAt) <= Date.parse(status.invalidatedAt)) {
        throw new PiSituationError(
          'invalid',
          'The live provider observation is not newer than the persisted source-disable epoch.',
        );
      }
      const authorityRef = sourceRef(input.source, fact, verifiedAt, true);
      const verifiedRef = stateRef(authorityRef);
      const value = {
        source: input.source, ref: fact.ref, identity: fact.identity ?? null, label: fact.label,
        text: fact.text, observedAt: fact.observedAt, dueAt: fact.dueAt ?? null,
        startsAt: fact.startsAt ?? null, endsAt: fact.endsAt ?? null,
        verifiedRef,
      };
      if (hasCredentialMarkerDeep(value)) {
        throw new PiSituationError('redacted', 'That source record contains a credential and is not returned here.');
      }
      if (lookupOptions?.recordAuthority !== false) {
        await options.store.recordLookupAuthority(
          options.owner,
          authorityRef,
          policy.revision,
          signal,
        );
      }
      return boundedResult(value);
    },
  };
}

export function createMemoryPiSituationStore(
  seededAuthority: readonly PiSituationAuthorityRef[] = [],
): PiSituationStore & {
  readonly records: Map<string, PiSituationRecord>;
  readonly authorities: Map<string, PiSituationAuthorityRef[]>;
} {
  const records = new Map<string, PiSituationRecord>();
  const authorities = new Map<string, PiSituationAuthorityRef[]>();
  const authority = (owner: string, extra: readonly PiSituationAuthorityRef[] = []) => {
    const combined = [
      ...seededAuthority.map((ref) => structuredClone(ref)),
      ...(authorities.get(owner) ?? []).map((ref) => structuredClone(ref)),
    ];
    for (const ref of extra) {
      for (let index = combined.length - 1; index >= 0; index -= 1) {
        const existing = combined[index]!;
        if (existing.invalidatedAt === null &&
            existing.source === ref.source &&
            existing.id === ref.id) {
          combined.splice(index, 1);
        }
      }
      combined.push(structuredClone(ref));
    }
    const byKey = new Map(combined.map((ref) => [authorityKey(ref), ref]));
    return [...byKey.values()];
  };
  return {
    atomicObservations: false,
    records,
    authorities,
    async read(owner) {
      const record = records.get(owner);
      return record ? structuredClone(record) : null;
    },
    async initialize(owner, state, at) {
      const existing = records.get(owner);
      if (existing) return structuredClone(existing);
      const known = authority(owner);
      const stateWithAuthority = canonicalizePiSituationState(state, known);
      const record: PiSituationRecord = {
        owner,
        revision: 1,
        state: structuredClone(stateWithAuthority),
        hash: piSituationHash(stateWithAuthority),
        asOf: new Date(stateWithAuthority.asOf),
        updatedAt: at,
        authoritativeRefs: known,
        lastActivation: null,
      };
      authorities.set(owner, known);
      records.set(owner, record);
      return structuredClone(record);
    },
    async commit(input) {
      const current = records.get(input.owner);
      if ((current?.revision ?? 0) !== input.expectedRevision ||
          current !== undefined && current.hash !== input.expectedHash) {
        throw new PiSituationError('conflict', 'Situational state changed. Read the current revision before committing.');
      }
      let known = authority(input.owner, input.authoritativeRefs);
      const state = canonicalizePiSituationState(
        input.state,
        known,
        input.observations.length > 0 || input.preserveInvalidated === true,
      );
      for (const ref of state.refs) {
        const receipt = known.find((entry) =>
          authorityKey(entry) === authorityKey(ref));
        if (!receipt || receipt.activatedAt !== null || receipt.invalidatedAt !== null) continue;
        known = known.map((entry) =>
          entry.activatedAt !== null && entry.invalidatedAt === null &&
          entry.source === ref.source && entry.id === ref.id
            ? {
              ...entry,
              invalidatedAt: ref.verifiedAt!,
              staleReason: 'superseded_by_committed_lookup',
            }
            : authorityKey(entry) === authorityKey(ref)
              ? { ...entry, activatedAt: ref.verifiedAt! }
              : entry);
      }
      for (const observation of input.observations) {
        if (observation.state === 'ok') continue;
        known = known.map(ref => ref.source === observation.source && ref.activatedAt !== null && ref.invalidatedAt === null
          ? { ...ref, invalidatedAt: observation.verifiedAt, staleReason: observation.reason ?? 'source_unavailable' }
          : ref);
      }
      const activation = input.activation;
      const record: PiSituationRecord = {
        owner: input.owner,
        revision: (current?.revision ?? 0) + 1,
        state: structuredClone(state),
        hash: piSituationHash(state),
        asOf: new Date(state.asOf),
        updatedAt: activation?.at ?? new Date(state.asOf),
        authoritativeRefs: known,
        lastActivation: activation ? {
          id: activation.id,
          type: activation.type,
          source: activation.source,
          at: activation.at,
        } : current?.lastActivation ?? null,
      };
      authorities.set(input.owner, known);
      records.set(input.owner, record);
      return structuredClone(record);
    },
    async recordLookupAuthority(owner, ref) {
      const currentAuthority = authority(owner);
      const knownCurrent = currentAuthority.find((entry) =>
        entry.invalidatedAt === null &&
        entry.activatedAt !== null &&
        entry.source === ref.source &&
        entry.id === ref.id);
      if (knownCurrent && Date.parse(knownCurrent.verifiedAt) > Date.parse(ref.verifiedAt)) {
        throw new PiSituationError(
          'conflict',
          'The provider returned an older verification than its active reference receipt.',
        );
      }
      if (knownCurrent &&
          Date.parse(knownCurrent.verifiedAt) === Date.parse(ref.verifiedAt) &&
          knownCurrent.identity === ref.identity &&
          (knownCurrent.materialHash ?? null) === (ref.materialHash ?? null)) return;
      const pending = currentAuthority.find((entry) =>
        entry.activatedAt === null &&
        entry.invalidatedAt === null &&
        entry.source === ref.source &&
        entry.id === ref.id &&
        entry.verifiedAt === ref.verifiedAt &&
        (entry.materialHash ?? null) === (ref.materialHash ?? null));
      const known = pending ? currentAuthority : [
        ...currentAuthority,
        structuredClone(ref),
      ];
      authorities.set(owner, known);
      const current = records.get(owner);
      if (current) records.set(owner, { ...current, authoritativeRefs: known });
    },
    async recordActivation(owner, activation) {
      const current = records.get(owner);
      if (!current) return;
      records.set(owner, {
        ...current,
        updatedAt: activation.at,
        lastActivation: {
          id: activation.id, type: activation.type, source: activation.source, at: activation.at,
        },
      });
    },
  };
}
