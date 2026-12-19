import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  homeBriefingItemSchema, homeBriefingSchema, type HomeBriefing, type HomeBriefingConflict,
  type HomeBriefingFeedback, type HomeBriefingItem, type HomeBriefingRef, type HomeBriefingRefresh,
} from '@jarvis/contracts';
import { hasCredentialMarker } from '../core/memory-policy.js';
import type { PiSituationService, PiSituationView } from '../pi/situation.js';
import { findingAllowed, hasTravelEvidence, proactiveEvidenceSourcesAllowed } from '../proactive/policy.js';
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
  dismissed: { primary: string; evidence: string }[];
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
const copyKey = (item: HomeBriefingItem) => digest([item.headline.toLowerCase(), item.body.toLowerCase()]);
const financialDetail = /(?:\p{Sc}\s*\d|\d[\d.,]*\s*(?:\p{Sc}|dkk|usd|eur|kr\b)|\b(?:dkk|usd|eur|kr)\s*\d)/iu;
const privateCopy = /https?:\/\/|<[^>]+>|\*\*|`|\[[^\]]+\]\(|\S+@\S+\.\S+|^(?:from|subject|fra|emne):/iu;

const evidenceKey = (stamps: string[]) => digest([...stamps].sort());
const suppressed = (state: Document, stamps: string[]) => {
  const key = evidenceKey(stamps);
  return state.dismissed.some(d => d.primary === stamps[0] || d.evidence === key);
};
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
    if (ref.source === 'mail' && ref.label.length >= 12 && text.toLowerCase().includes(ref.label.toLowerCase())) return;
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
        !suppressed(state, entry.stamps);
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
        const dismissal = { primary: target.stamps[0]!, evidence: evidenceKey(target.stamps) };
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
    const source = view.state;
    const dismissed = source?.refs.flatMap(ref => {
      if (!ref.materialHash || !settings.sources[ref.source]) return [];
      const key = material(source, ref.id, ref.materialHash);
      return state.dismissed.some(d => d.primary === key) ? [ref.id] : [];
    }).slice(0, 7);
    let staged: Entry[] | undefined;
    return {
      prompt: JSON.stringify({ style: hasCredentialMarker(preference) ? '' : preference.slice(0, 300), prior, dismissed }),
      stage(input) {
        const parsed = briefingSubmission.safeParse(input);
        if (!parsed.success || staged) return false;
        const entries: Entry[] = [];
        for (const { refIds, category, scope, ...copy } of parsed.data.items) {
          const item = homeBriefingItemSchema.safeParse({ ...copy, id: randomUUID(), revision: randomUUID(), feedback: null });
          if (!item.success) return false;
          // Catch pasted correspondence in the supplied wake without reading or retaining another copy of a mailbox.
          if (refIds.some(id => view.state?.refs.some(r => r.id === id && r.source === 'mail')) &&
              [copy.headline, copy.body].some(line => line.length >= 24 && wakeText.includes(line))) return false;
          const data = { item: item.data, refIds, category, scope };
          const stamps = stampsFor(view, settings, data, at.getTime());
          if (!stamps || suppressed(state, stamps) ||
              entries.some(e => e.stamps[0] === stamps[0] || evidenceKey(e.stamps) === evidenceKey(stamps) ||
                copyKey(e.item) === copyKey(data.item))) return false;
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
            const prior = latest.entries.find(e => e.stamps[0] === entry.stamps[0]);
            if (!prior) return entry;
            const same = prior.item.headline === entry.item.headline && prior.item.body === entry.item.body &&
              prior.item.expiresAt === entry.item.expiresAt && digest(prior.item.highlights) === digest(entry.item.highlights) &&
              digest(prior.stamps) === digest(entry.stamps);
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
