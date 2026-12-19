import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  homeBriefingItemSchema, homeBriefingSchema, type HomeBriefing, type HomeBriefingConflict,
  type HomeBriefingFeedback, type HomeBriefingItem, type HomeBriefingRef, type HomeBriefingRefresh,
} from '@jarvis/contracts';
import { hasCredentialMarker } from '../core/memory-policy.js';
import type { PiSituationService, PiSituationView } from '../pi/situation.js';
import { copiesSubject, normalizeEvidence } from '../proactive/evidence-policy.js';
import { findingAllowed, hasTravelEvidence, proactiveEvidenceSourcesAllowed, suggestionScopeWord } from '../proactive/policy.js';
import { dayKey, localTimeLabel } from '../proactive/time.js';
import { findingCategories, type ProactiveSettings } from '../proactive/types.js';

const draft = z.strictObject({
  headline: z.string().max(120), body: z.string().max(400),
  highlights: z.array(z.string().max(64)).min(1).max(2),
  expiresAt: z.iso.datetime(), category: z.enum(findingCategories),
  scope: z.enum(['personal', 'work', 'unknown']),
  refIds: z.array(z.string().min(1).max(120)).min(1).max(4),
});
export const briefingSubmission = z.strictObject({ items: z.array(draft).max(7) });
type Draft = z.infer<typeof draft>;
type Entry = Pick<Draft, 'refIds' | 'scope' | 'category'> & {
  item: HomeBriefingItem; stamps: string[];
};
type Document = {
  generatedAt: string | null;
  assessmentId?: string;
  pending: boolean;
  requestedAt: number;
  entries: Entry[];
  dismissed: { copy: string; evidence: string }[];
};
export interface BriefingStore {
  read(): Promise<{ revision: string; state: Document } | null>;
  save(expected: string | null, state: Document): Promise<boolean>;
}
export type BriefingAssessment = {
  prompt: string;
  stage(input: unknown): boolean;
  publish(signal: AbortSignal): Promise<'published' | 'skipped' | 'superseded'>;
};
type Options = {
  store: BriefingStore;
  situation: Pick<PiSituationService, 'read'>;
  settings(signal: AbortSignal): Promise<ProactiveSettings | null>;
  budget(settings: ProactiveSettings, at: Date): Promise<'budget' | 'unavailable' | 'ok'>;
  preference(): Promise<string>;
  now(): Date;
};

const minute = 60_000;
const maxAge = 24 * 60 * minute;
export const unavailableBriefing: HomeBriefing = { state: 'unavailable', generatedAt: null, items: [] };
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const copyKey = (item: HomeBriefingItem) => digest(normalizeEvidence(item.headline + ' ' + item.body));
const financialDetail = /(?:\p{Sc}\s*\d|\d[\d.,]*\s*(?:\p{Sc}|dkk|usd|eur|kr\b)|\b(?:dkk|usd|eur|kr)\s*\d)/iu;
const privateCopy = /https?:\/\/|<[^>]+>|\*\*|`|\[[^\]]+\]\(|\S+@\S+\.\S+|^(?:from|subject|fra|emne):/iu;

const evidenceKey = (stamps: string[]) => digest([...stamps].sort());
const identity = (entry: Entry) => digest([copyKey(entry.item), evidenceKey(entry.stamps), entry.scope, entry.category]);
const dismissalFor = (entry: Entry) => ({
  copy: copyKey(entry.item), evidence: digest([evidenceKey(entry.stamps), normalizeEvidence(entry.item.body)]),
});
const suppressed = (state: Document, entry: Entry) => {
  const key = dismissalFor(entry);
  return state.dismissed.some(d => d.copy === key.copy || d.evidence === key.evidence);
};

// Check either direction, including a quotation inside original prose. The candidate is bounded to 521 characters.
function overlapsMail(copy: string, source: string) {
  if (source.length < 12 || copy.length < 12) return false;
  if (copy.includes(source) || source.includes(copy)) return true;
  for (let i = 0; i + 24 <= copy.length; i++) {
    if (source.includes(copy.slice(i, i + 24))) return true;
  }
  return false;
}

function containsIdentifier(text: string, normalized: string, id: string) {
  const token = normalizeEvidence(id);
  if (!token) return false;
  if ((' ' + normalized + ' ').includes(' ' + token + ' ')) return true;
  // Provider identifiers can be quoted without their namespace, including mixed-case Gmail IDs.
  const opaque = id.slice(id.lastIndexOf(':') + 1);
  return opaque.length >= 8 && (/^gmail-(?:message|thread):/iu.test(id) || /\d/u.test(opaque)) &&
    text.toLowerCase().includes(opaque.toLowerCase());
}

// Scheduled mail and coming-up previews are JSON even when no mail receipt fits the compact situation.
// Match the quoted fields independently of surrounding punctuation, adjacent records and unrelated wake instructions.
function wakeCorrespondence(wake: string) {
  const passages: string[] = [];
  const identifiers: string[] = [];
  for (const line of wake.split('\n')) {
    if (/^(?:Mail:|Subject:|From |Inbox )| \| mail:/iu.test(line)) passages.push(normalizeEvidence(line));
    for (const match of line.matchAll(/"(subject|snippet|messageId|threadId)"\s*:\s*("(?:[^"\\]|\\.)*")/gu)) {
      let value: string;
      try { value = JSON.parse(match[2]!) as string; } catch { continue; }
      if (match[1] === 'subject' || match[1] === 'snippet') passages.push(normalizeEvidence(value));
      else identifiers.push(value);
    }
  }
  return (headline: string, body: string) => {
    const text = headline + ' ' + body;
    const copy = normalizeEvidence(text);
    return identifiers.some(id => containsIdentifier(text, copy, id)) ||
      [normalizeEvidence(headline), normalizeEvidence(body), copy].some(part =>
        passages.some(passage => overlapsMail(part, passage)));
  };
}

function material(state: NonNullable<PiSituationView['state']>, id: string, hash: string) {
  const facts = state.facts.filter(f => f.refIds.includes(id)).map(f => [f.id, f.text]);
  const followUps = state.followUps.filter(f => f.refIds.includes(id));
  return digest([id, hash, facts, followUps]);
}

const windowKey = (at: Date) => {
  const hour = Number(localTimeLabel(at).slice(0, 2));
  return dayKey(at) + (hour < 6 ? 'night' : hour < 11 ? 'morning' : hour < 15 ? 'midday' : 'late');
};

// Only refs retained by the situation authority and seen in this activation are eligible.
// Reobserving identical material keeps votes. Changes to attached facts, watches or follow-ups retire the copy.
function stampsFor(view: PiSituationView, settings: ProactiveSettings, entry: Omit<Entry, 'stamps'>, at: number) {
  const { item, category, scope, refIds } = entry;
  const state = view.state;
  if (!state || !Number.isFinite(Date.parse(item.expiresAt)) || Date.parse(item.expiresAt) <= at ||
      Date.parse(item.expiresAt) > at + maxAge || !refIds.length || new Set(refIds).size !== refIds.length) return;
  const stamps: string[] = [];
  const text = item.headline + ' ' + item.body;
  if (hasCredentialMarker(text) || privateCopy.test(text) || financialDetail.test(item.headline) ||
      !findingAllowed(settings, category, scope, hasTravelEvidence(text, []) ? ['travel'] : [])) return;
  const normalized = normalizeEvidence(text);
  const identifiers = [
    ...state.refs.flatMap(r => [r.id, r.identity, r.materialHash]),
    ...state.facts.map(f => f.id), ...state.followUps.map(f => f.id),
  ];
  if (identifiers.some(id => id && containsIdentifier(text, normalized, id))) return;
  // A copied subject remains private even if the draft cites a different source.
  if (view.evidence && copiesSubject(normalized, view.evidence.values())) return;
  const opposite = settings.suggestionScope === 'all' ? undefined : settings.suggestionScope === 'personal' ? 'work' : 'personal';
  if (opposite && suggestionScopeWord(text, opposite)) return;
  const sources = refIds.map(id => state.refs.find(r => r.id === id)?.source);
  if ((sources.includes('weather') || category === 'weather') &&
      (!sources.includes('weather') || !sources.includes('calendar') || !settings.categories.weather)) return;
  if (sources.includes('travel') && !settings.categories.travel) return;
  for (const id of refIds) {
    const ref = state.refs.find(r => r.id === id);
    if (!ref?.materialHash || !ref.verifiedAt || !view.freshSources.includes(ref.source) ||
        !proactiveEvidenceSourcesAllowed(settings, [ref.source]) ||
        !(Date.parse(ref.verifiedAt) <= at && Date.parse(ref.verifiedAt) > at - maxAge) ||
        (ref.expiresAt && Date.parse(ref.expiresAt) <= at)) return;
    const policy = view.evidence?.get(id);
    // Pre-migration receipts acquire policy metadata on their next normal observation.
    if (view.evidence && !policy && (ref.source === 'mail' || opposite)) return;
    const facts = state.facts.filter(f => f.refIds.includes(id)).map(f => f.text);
    if (opposite && (policy?.scope === opposite || policy?.scope === 'mixed' ||
        suggestionScopeWord([ref.label, ref.identity, ...facts].join(' '), opposite))) return;
    if (ref.source === 'mail' && [ref.label, ...facts].some(value => overlapsMail(normalized, normalizeEvidence(value)))) return;
    if (['health', 'nutrition'].includes(ref.source) && /\d/u.test(item.headline)) return;
    stamps.push(material(state, id, ref.materialHash));
  }
  return stamps;
}

export function createHomeBriefing(options: Options) {
  const { store, now } = options;
  async function snapshot(signal: AbortSignal, activation?: PiSituationView) {
    const settings = await options.settings(signal);
    if (!settings || settings.paused || !Object.values(settings.sources).some(Boolean)) return;
    const [row, view] = await Promise.all([store.read(), activation ?? options.situation.read(signal)]);
    signal.throwIfAborted();
    const state: Document = row?.state ?? { generatedAt: null, pending: false, requestedAt: 0, entries: [], dismissed: [] };
    const at = now().getTime();
    const valid = (entry: Entry) => {
      const stamps = stampsFor(view, settings, entry, at);
      return stamps && stamps.every((value, i) => value === entry.stamps[i]) &&
        !suppressed(state, entry);
    };
    const entries = state.entries.filter(valid);
    const current = homeBriefingSchema.parse({
      state: entries.length ? 'ready' : 'empty', generatedAt: state.generatedAt, items: entries.map(e => e.item),
    });
    return { current, state, entries, settings, valid, save: (next: Document) => {
      signal.throwIfAborted();
      return store.save(row?.revision ?? null, next);
    } };
  }
  async function read(signal: AbortSignal) {
    return (await snapshot(signal))?.current ?? unavailableBriefing;
  }
  async function resolve(ref: HomeBriefingRef, signal: AbortSignal) {
    const current = await read(signal);
    const item = current.items.find(i => i.id === ref.id && i.revision === ref.revision);
    if (!item) return current.state === 'unavailable' ? 'unavailable' : 'stale';
    return { headline: item.headline, body: item.body };
  }
  async function feedback(id: string, input: HomeBriefingFeedback, signal: AbortSignal): Promise<HomeBriefing | HomeBriefingConflict> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const snap = await snapshot(signal);
      const target = snap?.entries.find(e => e.item.id === id && e.item.revision === input.expectedRevision);
      if (!snap || !target) return { error: 'stale_briefing', current: snap?.current ?? unavailableBriefing };
      const next = { ...snap.state, entries: snap.entries };
      if (input.action === 'dismiss') {
        next.entries = snap.entries.filter(e => e !== target);
        const dismissal = dismissalFor(target);
        next.dismissed = [...next.dismissed, dismissal].slice(-256);
      } else {
        target.item = { ...target.item, feedback: input.action, revision: randomUUID() };
      }
      if (await snap.save(next)) return read(signal);
    }
    throw new Error('briefing_contention');
  }
  async function refresh(signal: AbortSignal): Promise<HomeBriefingRefresh> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const snap = await snapshot(signal);
      const result = (outcome: HomeBriefingRefresh['outcome'], retryAfterSeconds: number | null = null) =>
        ({ outcome, retryAfterSeconds, current: snap?.current ?? unavailableBriefing });
      if (!snap) return result('paused');
      const at = now();
      const budget = await options.budget(snap.settings, at);
      if (budget !== 'ok') return result(budget);
      const elapsed = at.getTime() - snap.state.requestedAt;
      if (snap.state.pending && elapsed < maxAge) return result('coalesced');
      if (snap.state.requestedAt && elapsed < 15 * minute) return result('cooldown', Math.ceil((15 * minute - elapsed) / 1000));
      if (await snap.save({ ...snap.state, pending: true, requestedAt: at.getTime() })) return result('queued');
    }
    throw new Error('briefing_contention');
  }
  async function prepare(view: PiSituationView, changed: boolean, signal: AbortSignal, wakeText = ''): Promise<BriefingAssessment | undefined> {
    const snap = await snapshot(signal, view);
    if (!snap) return;
    const { state, settings } = snap;
    const at = now();
    const previous = state.generatedAt && new Date(state.generatedAt);
    const due = localTimeLabel(at) >= '06:00' && (!previous || windowKey(previous) !== windowKey(at));
    const requested = state.pending && at.getTime() - state.requestedAt < maxAge;
    if (!requested && !due && (!changed || (previous && at.getTime() - previous.getTime() < 15 * minute))) return;
    const preference = await options.preference();
    signal.throwIfAborted();
    const prior = snap.entries.map(({ item, refIds }) => [refIds[0], item.headline, item.feedback]);
    const copiesWakeMail = wakeCorrespondence(wakeText);
    let staged: Entry[] | undefined;
    return {
      prompt: JSON.stringify({ style: hasCredentialMarker(preference) ? '' : preference.slice(0, 300), prior }),
      stage(input) {
        const parsed = briefingSubmission.safeParse(input);
        if (!parsed.success || staged) return false;
        const entries: Entry[] = [];
        for (const { refIds, category, scope, ...copy } of parsed.data.items) {
          const item = homeBriefingItemSchema.safeParse({ ...copy, id: randomUUID(), revision: randomUUID(), feedback: null });
          if (!item.success) return false;
          // Catch pasted correspondence in the supplied wake without reading or retaining another copy of a mailbox.
          if (copiesWakeMail(copy.headline, copy.body)) return false;
          const data = { item: item.data, refIds, category, scope };
          const stamps = stampsFor(view, settings, data, at.getTime());
          if (!stamps || suppressed(state, { ...data, stamps }) ||
              entries.some(e => evidenceKey(e.stamps) === evidenceKey(stamps) || copyKey(e.item) === copyKey(data.item))) return false;
          entries.push({ ...data, stamps });
        }
        staged = entries;
        return true;
      },
      async publish(publicationSignal) {
        if (!staged) return 'skipped';
        for (let attempt = 0; attempt < 4; attempt++) {
          const latest = await snapshot(publicationSignal);
          if (!latest || latest.state.assessmentId !== state.assessmentId || !staged.every(latest.valid)) return 'superseded';
          const entries = staged.map(entry => {
            const prior = latest.entries.find(e => identity(e) === identity(entry));
            if (!prior) return entry;
            const same = prior.item.headline === entry.item.headline && prior.item.body === entry.item.body &&
              prior.item.expiresAt === entry.item.expiresAt && digest(prior.item.highlights) === digest(entry.item.highlights);
            return { ...entry, item: { ...entry.item, id: prior.item.id, feedback: prior.item.feedback,
              revision: same ? prior.item.revision : entry.item.revision } };
          });
          if (await latest.save({ ...latest.state, entries, assessmentId: randomUUID(), generatedAt: now().toISOString(),
            pending: latest.state.pending && latest.state.requestedAt !== state.requestedAt })) return 'published';
        }
        throw new Error('briefing_contention');
      },
    };
  }
  return { read, resolve, feedback, refresh, prepare };
}
export type HomeBriefingService = ReturnType<typeof createHomeBriefing>;

export class BriefingTurnError extends Error {
  constructor(readonly status: 'stale' | 'unavailable') {
    super(status === 'stale' ? 'stale_briefing' : 'briefing_unavailable');
  }
}

// Keep the opaque selection in the request closure. Never serialize it into conversation history or tool context.
export function briefingTurn(
  ref: HomeBriefingRef, service: Pick<HomeBriefingService, 'resolve'>, currentOrigin: () => boolean,
  reject?: (status: 'stale' | 'unavailable') => void,
) {
  return {
    async resolve(signal: AbortSignal) {
      const item = await service.resolve(ref, AbortSignal.any([signal, AbortSignal.timeout(5000)])).catch(() => 'unavailable' as const);
      signal.throwIfAborted();
      if (typeof item !== 'string' && currentOrigin()) return item;
      const status = typeof item === 'string' ? item : 'unavailable';
      reject?.(status);
      throw new BriefingTurnError(status);
    },
  };
}
export type BriefingTurn = ReturnType<typeof briefingTurn>;
