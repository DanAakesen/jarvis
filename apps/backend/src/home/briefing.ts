import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  homeBriefingItemSchema, homeBriefingSchema, type HomeBriefing, type HomeBriefingConflict,
  type HomeBriefingFeedback, type HomeBriefingItem, type HomeBriefingRef, type HomeBriefingRefresh,
} from '@jarvis/contracts';
import { BriefingEvidence, containsIdentifier } from './briefing-evidence.js';
import { homeFindings, type HomeFinding } from './findings.js';
import {
  homeHealthFacts, homeHealthRefPrefix, homeHealthSummary, type HomeHealth, type HomeHealthFact,
} from './health.js';
import { homeInstructionForModel } from './instructions.js';
import { hasCredentialMarker } from '../core/memory-policy.js';
import { retainsObservedText, type PiSituationService, type PiSituationView } from '../pi/situation.js';
import { copiesSubject, normalizeEvidence } from '../proactive/evidence-policy.js';
import { findingAllowed, hasTravelEvidence, proactiveEvidenceSourcesAllowed, suggestionScopeWord } from '../proactive/policy.js';
import { dayKey, localTimeLabel, nextCopenhagenDayStart } from '../proactive/time.js';
import { findingCategories, type FindingCategory, type ProactiveSettings, type SourceId } from '../proactive/types.js';

const draft = z.strictObject({
  headline: z.string().max(120), body: z.string().max(400),
  highlights: z.array(z.string().max(64)).min(1).max(2),
  expiresAt: z.iso.datetime(), category: z.enum(findingCategories),
  scope: z.enum(['personal', 'work', 'unknown']),
  refIds: z.array(z.string().min(1).max(120)).min(1).max(4),
  urgent: z.boolean().optional(),
});
export const briefingSubmission = z.strictObject({ items: z.array(draft).max(7) });
// The advertised limit stays 7. A longer or partly broken reply is screened card by card instead of being discarded whole.
const stagedBatch = z.strictObject({ items: z.array(z.unknown()).max(20) });
type Draft = z.infer<typeof draft>;
type Entry = Pick<Draft, 'refIds' | 'scope' | 'category'> & {
  item: HomeBriefingItem; stamps: string[]; urgent?: true; found?: HomeFinding[];
};
/** What Dan saw, removed or marked wrong, kept after its card has gone so a later assessment still learns from it. */
type CardResponse = Pick<Draft, 'scope' | 'category'> & {
  id: string; ref: string; headline: string; vote: 'down' | 'dismissed' | 'seen';
  // What settings must still allow before the headline is repeated. Flags only, never the evidence text.
  sources: SourceId[]; needs: FindingCategory[]; touches: ('work' | 'personal')[];
};
const responseHistory = 12;
const seenHistory = 32;
type Document = {
  generatedAt: string | null;
  assessmentId?: string;
  /** Set only by a publication that brought cards, so a quiet one neither supersedes another nor is superseded. */
  contentId?: string;
  pending: boolean;
  requestedAt: number;
  entries: Entry[];
  dismissed: { copy: string; evidence: string }[];
  responses?: CardResponse[];
  /** Evidence keys of cards Dan has read, so a card returns as unread only when its evidence changes. */
  seen?: string[];
  /** Digest of the usable evidence behind the last published assessment; a different digest is a material change. */
  basis?: string;
  /** Set when Dan dismissed the last item, so a dismissed assessment is not mistaken for an intentionally empty one. */
  closed?: 'dismissed';
  /** The vote on the health card Home builds without a model; the card itself is never stored. */
  healthVote?: { id: string; feedback: 'up' | 'down' };
};
export interface BriefingStore {
  read(signal?: AbortSignal): Promise<{ revision: string; state: Document } | null>;
  save(expected: string | null, state: Document, signal?: AbortSignal): Promise<boolean>;
}
export type HomePublication = 'published' | 'superseded' | 'skipped' | 'unavailable';
export type BriefingAssessment = {
  prompt: string;
  /** Collects the mail and identifiers the wake read, so no card can quote them. */
  evidence: BriefingEvidence;
  /** Makes the results of the look's own web and X lookups citable. */
  found(tool: string, result: unknown): void;
  stage(input: unknown): boolean;
  publish(signal: AbortSignal): Promise<'published' | 'skipped' | 'superseded'>;
  /**
   * Whether the stored assessment is still the one this was planned against and a manual request it serves is still
   * pending. False means another replica or PI has published since, so a paid call would duplicate it.
   */
  current(signal: AbortSignal): Promise<boolean>;
  /** Items staged for publication; zero is an intentionally empty assessment. */
  items(): number;
};
/** The evidence behind a selected card, for the one follow-up turn it opens. Source data, never authority. */
export type BriefingGrounding = {
  source: string; ref?: string; identity?: string; label?: string; text?: string; url?: string; date?: string;
  facts?: string[]; followUps?: { text: string; dueAt: string | null }[];
};
type Options = {
  store: BriefingStore;
  situation: Pick<PiSituationService, 'read'>;
  settings(signal: AbortSignal): Promise<ProactiveSettings | null>;
  budget(settings: ProactiveSettings, at: Date): Promise<'budget' | 'unavailable' | 'ok'>;
  /** The person's saved Home briefing instruction, verbatim. An empty string is a deliberate empty instruction, never a missing one. */
  instruction(): Promise<string>;
  /** About me, so a change in who Dan is counts as new context. */
  aboutMe?(): Promise<string>;
  now(): Date;
  /** Today's figures from the Health service. A failure or a slow answer leaves health out and keeps the rest of Home. */
  health?(signal: AbortSignal): Promise<HomeHealth | null>;
  /** Called after a manual request is saved so the Home scheduler can act at once. It must not throw or block. */
  onRequested?(): void;
  /** True while a look made only for Home runs; another wake is then not invited to write it a second time. */
  invitationHeld?(): boolean;
};

const minute = 60_000;
const maxAge = 24 * 60 * minute;
export const unavailableBriefing: HomeBriefing = { state: 'unavailable', generatedAt: null, items: [] };
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
// A stored item keeps its figures while they move a little, so it says when they were right. The mark is display only.
const asOfMark = / As of \d{2}:\d{2}\.$/u;
const unmarked = (body: string) => body.replace(asOfMark, '');
const dated = (body: string, at: Date) => {
  const next = `${unmarked(body)} As of ${localTimeLabel(at)}.`;
  return /\d/u.test(body) && next.length <= 400 ? next : body;
};
const copyKey = (item: HomeBriefingItem) => digest(normalizeEvidence(item.headline + ' ' + unmarked(item.body)));
// One card per day: a removal or a vote holds while its figures move.
const healthCardId = (day: string) => `${homeHealthRefPrefix}${day}`;
const healthRemoved = (day: string) => {
  const marker = digest(['home-health-today', day]);
  return { copy: marker, evidence: marker };
};
const citesToday = (entry: Entry) => entry.refIds.some(id => id.startsWith(homeHealthRefPrefix));
const financialDetail = /(?:\p{Sc}\s*\d|\d[\d.,]*\s*(?:\p{Sc}|dkk|usd|eur|kr\b)|\b(?:dkk|usd|eur|kr)\s*\d)/iu;
const privateCopy = /https?:\/\/|<[^>]+>|\*\*|`|\[[^\]]+\]\(|\S+@\S+\.\S+|^(?:from|subject|fra|emne):/iu;

const evidenceKey = (stamps: string[]) => digest([...stamps].sort());
const identity = (entry: Entry) => digest([copyKey(entry.item), evidenceKey(entry.stamps), entry.scope, entry.category]);
const dismissalFor = (entry: Entry) => ({
  copy: copyKey(entry.item), evidence: digest([evidenceKey(entry.stamps), normalizeEvidence(unmarked(entry.item.body))]),
});
const suppressed = (state: Document, entry: Entry) => {
  const key = dismissalFor(entry);
  return state.dismissed.some(d => d.copy === key.copy || d.evidence === key.evidence);
};
const sameCard = (a: Entry, b: Entry) =>
  evidenceKey(a.stamps) === evidenceKey(b.stamps) || copyKey(a.item) === copyKey(b.item);

const isSeen = (state: Document, entry: Entry) => state.seen?.includes(evidenceKey(entry.stamps)) ?? false;
// Urgent first, then unread, then already read; PI's own ranking orders each group.
const ordered = (state: Document, entries: readonly Entry[]) => {
  const rank = (entry: Entry) => entry.urgent ? 0 : isSeen(state, entry) ? 2 : 1;
  return [...entries].sort((a, b) => rank(a) - rank(b));
};
// One record per card; reads and votes keep separate histories so reading many never pushes out a correction.
function remember(history: readonly CardResponse[], id: string, next?: CardResponse) {
  const all = [...history.filter(r => r.id !== id), ...(next ? [next] : [])];
  const reads = new Set(all.filter(r => r.vote === 'seen').slice(-responseHistory));
  const votes = new Set(all.filter(r => r.vote !== 'seen').slice(-responseHistory));
  return all.filter(r => reads.has(r) || votes.has(r));
}

// dbo.home_briefing holds at most 131,072 bytes of nvarchar, two per character. Finding excerpts give way first, then the
// oldest dismissals.
const maxStateCharacters = 65_000;
function fitted(state: Document): Document {
  const fits = (next: Document) => JSON.stringify(next).length <= maxStateCharacters;
  if (fits(state)) return state;
  let next: Document = { ...state, entries: state.entries.map(entry => entry.found ? {
    ...entry, found: entry.found.map(({ refId, source, url, title }) => ({ refId, source, url, title })),
  } : entry) };
  while (!fits(next) && next.dismissed.length) next = { ...next, dismissed: next.dismissed.slice(16) };
  return next;
}

// Check either direction, including a quotation inside original prose. The candidate is bounded to 521 characters.
function overlapsMail(copy: string, source: string) {
  if (source.length < 12 || copy.length < 12) return false;
  if (copy.includes(source) || source.includes(copy)) return true;
  for (let i = 0; i + 24 <= copy.length; i++) {
    if (source.includes(copy.slice(i, i + 24))) return true;
  }
  return false;
}

// Digest of the evidence and owner context a model could use. A different digest means something material changed.
// The version changes only when what a candidate carries changes, so one reassessment follows such a release.
const candidateShape = 'pi-look-v1';
function basisOf(view: PiSituationView, settings: ProactiveSettings, at: number, owner: string) {
  const state = view.state;
  const refs = (state?.refs ?? []).filter(r => refUsable(view, settings, r, at))
    .map(r => [r.id, material(state!, r.id, r.materialHash!)]).sort((a, b) => a[0]!.localeCompare(b[0]!));
  return digest([candidateShape, settings.sources, settings.categories, settings.suggestionScope, refs, owner]);
}

// A ref that has only a label is still offered when its source keeps no text (mail, location). For any other source the
// text is read once per process, so until it arrives the ref cannot be judged and counts as pending, not as quiet.
type Candidate = {
  refId: string; source: string; label: string; expiresAt: string | null;
  facts: string[]; followUps: { text: string; dueAt: string | null }[]; evidence?: string;
};
const healthCandidate = ({ refId, source, label, text }: HomeHealthFact): Candidate =>
  ({ refId, source, label, expiresAt: null, facts: [], followUps: [], evidence: text });

function candidatesOf(view: PiSituationView, settings: ProactiveSettings, at: number, health: readonly HomeHealthFact[] = []) {
  const state = view.state;
  if (!state) return { offered: [], pending: 0 };
  const offered: Candidate[] = [];
  let pending = 0;
  for (const r of state.refs) {
    if (!refUsable(view, settings, r, at)) continue;
    const facts = state.facts.filter(f => !f.stale && f.refIds.includes(r.id)).map(f => f.text.slice(0, 300));
    const followUps = state.followUps.filter(f => f.refIds.includes(r.id)).map(f => ({ text: f.text.slice(0, 200), dueAt: f.dueAt }));
    // A current health figure replaces the source's own report of it. Refs that carry working facts stay.
    if (!facts.length && !followUps.length && (r.source === 'health' || r.source === 'nutrition') &&
        health.some(h => h.covers.includes(r.identity))) continue;
    const seen = view.observed?.get(r.id);
    const text = seen && seen.materialHash === r.materialHash ? seen.text : undefined;
    if (text === undefined && !facts.length && !followUps.length && view.observed && retainsObservedText(r.source)) {
      pending += 1;
      continue;
    }
    // The scope policy in refUsable already read the whole fact, so this bounded text cannot hold a contradicting scope.
    offered.push({
      refId: r.id, source: r.source, label: r.label.slice(0, 120), expiresAt: r.expiresAt ?? null, facts, followUps,
      ...(text ? { evidence: text } : {}),
    });
  }
  return { offered, pending };
}

function material(state: NonNullable<PiSituationView['state']>, id: string, hash: string) {
  const facts = state.facts.filter(f => f.refIds.includes(id)).map(f => [f.id, f.text]);
  const followUps = state.followUps.filter(f => f.refIds.includes(id));
  return digest([id, hash, facts, followUps]);
}

/** Home's planned windows open at 06:00, 11:00 and 15:00; the night before 06:00 has none. */
export const homeWindowStarts = ['06:00', '11:00', '15:00'] as const;
export const homeWindow = (at: Date) => {
  const hour = Number(localTimeLabel(at).slice(0, 2));
  return dayKey(at) + (hour < 6 ? 'night' : hour < 11 ? 'morning' : hour < 15 ? 'midday' : 'late');
};

export type BriefingTrigger = 'manual' | 'never' | 'scheduled' | 'material';
export type BriefingPlan =
  | { kind: 'skip'; reason: 'unavailable' | 'paused' | 'idle' | 'waiting_for_sources' }
  | {
    kind: 'empty' | 'run'; trigger: BriefingTrigger; basis: string; requestedAt: number; assessment: BriefingAssessment;
    /** The first refresh a planned window asks for; other automatic refreshes follow the day's pace. */
    planned: boolean;
  };
export type BriefingInspection = {
  assessment: 'never' | 'ready' | 'empty' | 'expired' | 'dismissed';
  blocked?: 'paused' | 'unavailable';
  generatedAt: string | null;
  queued: boolean;
  /** A request is pending but no source is fresh, so nothing can serve it yet. */
  waiting: boolean;
  /** Nothing can be judged now: no source is fresh, or the fresh ones have not delivered their text since this process started. */
  starved: boolean;
};
/** Upper bound of the JSON-encoded prompt in bytes. Bytes, not characters: a character can take up to four. */
export const homePromptMaxBytes = 16_000;
const encodedBytes = (prompt: string) => Buffer.byteLength(JSON.stringify(prompt), 'utf8');
// How long before the last valid item lapses a replacement is planned.
const expiryLead = 30 * 60_000;

const oppositeScope = (settings: ProactiveSettings) =>
  settings.suggestionScope === 'all' ? undefined : settings.suggestionScope === 'personal' ? 'work' : 'personal';

/** The saved instruction as the model reads it. The one rule for both paths is `homeInstructionForModel`. */
const instructionData = (saved: string) => homeInstructionForModel(saved).text;

// `prior` in the model data: earlier cards Dan read, removed or marked wrong, within today's permissions, then the current cards.
function priorOf(state: Document, entries: readonly Entry[], settings: ProactiveSettings) {
  const shown = new Set(entries.map(e => e.item.id));
  const opposite = oppositeScope(settings);
  return {
    past: (state.responses ?? []).filter(r => !shown.has(r.id) && proactiveEvidenceSourcesAllowed(settings, r.sources) &&
      findingAllowed(settings, r.category, r.scope, r.needs) && !(opposite && r.touches.includes(opposite)))
      .map(r => [r.ref, r.headline, r.vote] as const),
    current: entries.map(entry =>
      [entry.refIds[0], entry.item.headline, entry.item.feedback ?? (isSeen(state, entry) ? 'seen' : null)] as const),
  };
}

// The settings a shown card depends on, as `stampsFor` and `refUsable` apply them, so a response can be rechecked later.
function dependsOn(view: PiSituationView, health: ReadonlyMap<string, HomeHealthFact>, { item, category, refIds, found }: Entry) {
  const state = view.state!;
  const refs = state.refs.filter(r => refIds.includes(r.id) && !health.has(r.id));
  const sources = [...[...refIds.flatMap(id => health.get(id) ?? []), ...refs].map(r => r.source),
    ...(found ?? []).map(f => f.source)];
  const copy = [item.headline, item.body, ...item.highlights].join(' ');
  const text = [copy, ...refs.flatMap(r => [r.label, r.identity, ...state.facts.filter(f => f.refIds.includes(r.id)).map(f => f.text)])]
    .join(' ');
  const needs: FindingCategory[] = [];
  if (sources.includes('travel') || hasTravelEvidence(copy, [])) needs.push('travel');
  if (sources.includes('weather') || category === 'weather') needs.push('weather');
  // Evidence without recorded provenance is unusable under either scope restriction, as in `refUsable`.
  const touches = (['work', 'personal'] as const).filter(scope => suggestionScopeWord(text, scope) || (view.evidence && refs.some(r => {
    const known = view.evidence!.get(r.id)?.scope;
    return !known || known === scope || known === 'mixed';
  })));
  return { sources, needs, touches };
}

// The text-independent checks a ref must pass before an item may cite it or PI may be offered it.
function refUsable(view: PiSituationView, settings: ProactiveSettings, ref: NonNullable<PiSituationView['state']>['refs'][number], at: number) {
  if (!ref.materialHash || !ref.verifiedAt || !view.freshSources.includes(ref.source) ||
      !proactiveEvidenceSourcesAllowed(settings, [ref.source]) ||
      !(Date.parse(ref.verifiedAt) <= at && Date.parse(ref.verifiedAt) > at - maxAge) ||
      (ref.expiresAt && Date.parse(ref.expiresAt) <= at)) return false;
  if ((ref.source === 'weather' && !settings.categories.weather) || (ref.source === 'travel' && !settings.categories.travel)) return false;
  const opposite = oppositeScope(settings);
  const policy = view.evidence?.get(ref.id);
  // Pre-migration receipts acquire policy metadata on their next normal observation.
  if (view.evidence && !policy && (ref.source === 'mail' || opposite)) return false;
  return !(opposite && (policy?.scope === opposite || policy?.scope === 'mixed'));
}

// Only refs retained by the situation authority and seen in this activation are eligible, plus health figures and the web and
// X results the look found itself. Reobserving identical material keeps votes. Changes to attached facts, watches or follow-ups
// retire the copy.
function stampsFor(
  view: PiSituationView, settings: ProactiveSettings, entry: Omit<Entry, 'stamps'>, at: number,
  health: ReadonlyMap<string, HomeHealthFact>,
) {
  const { item, category, scope, refIds } = entry;
  const found = new Map(entry.found?.map(f => [f.refId, f]));
  const state = view.state;
  if (!state || !Number.isFinite(Date.parse(item.expiresAt)) || Date.parse(item.expiresAt) <= at ||
      Date.parse(item.expiresAt) > at + maxAge || !refIds.length || new Set(refIds).size !== refIds.length) return;
  const stamps: string[] = [];
  // The Lock Screen and widgets show the headline and highlights without opening Jarvis, so they carry the strictest rules.
  const glance = [item.headline, ...item.highlights];
  const text = [item.headline, item.body, ...item.highlights].join(' ');
  if (hasCredentialMarker(text) || privateCopy.test(text) || glance.some(value => financialDetail.test(value)) ||
      !findingAllowed(settings, category, scope, hasTravelEvidence(text, []) ? ['travel'] : [])) return;
  const normalized = normalizeEvidence(text);
  const identifiers = [
    ...state.refs.flatMap(r => [r.id, r.identity, r.materialHash]),
    ...state.facts.map(f => f.id), ...state.followUps.map(f => f.id), ...health.keys(), ...found.keys(),
  ];
  if (identifiers.some(id => id && containsIdentifier(text, normalized, id))) return;
  // A copied subject remains private even if the draft cites a different source.
  if (view.evidence && copiesSubject(normalized, view.evidence.values())) return;
  const opposite = oppositeScope(settings);
  if (opposite && suggestionScopeWord(text, opposite)) return;
  const sources = refIds.map(id => health.get(id)?.source ?? found.get(id)?.source ?? state.refs.find(r => r.id === id)?.source);
  if ((sources.includes('weather') || category === 'weather') &&
      (!sources.includes('weather') || !sources.includes('calendar') || !settings.categories.weather)) return;
  if (sources.includes('travel') && !settings.categories.travel) return;
  for (const id of refIds) {
    const figure = health.get(id);
    if (figure) {
      if (glance.some(value => /\d/u.test(value))) return;
      // Numbers without room for their "as of" mark must not outlive the exact figure.
      const undated = /\d/u.test(item.body) && !asOfMark.test(item.body);
      stamps.push(digest([id, undated ? figure.text : figure.material]));
      continue;
    }
    const finding = found.get(id);
    if (finding) {
      if (!proactiveEvidenceSourcesAllowed(settings, [finding.source])) return;
      stamps.push(digest(['found', id]));
      continue;
    }
    const ref = state.refs.find(r => r.id === id);
    if (!ref || !refUsable(view, settings, ref, at)) return;
    const facts = state.facts.filter(f => f.refIds.includes(id)).map(f => f.text);
    if (opposite && suggestionScopeWord([ref.label, ref.identity, ...facts].join(' '), opposite)) return;
    if (ref.source === 'mail' && [ref.label, ...facts].some(value => overlapsMail(normalized, normalizeEvidence(value)))) return;
    if (['health', 'nutrition'].includes(ref.source) && glance.some(value => /\d/u.test(value))) return;
    stamps.push(material(state, id, ref.materialHash!));
  }
  return stamps;
}

// A read may safely be abandoned. A dispatched write must settle before the wake records its outcome.
async function boundedRead<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let stop!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  try { return await Promise.race([read(), aborted]); }
  finally { signal.removeEventListener('abort', stop); }
}

export function createHomeBriefing(options: Options) {
  const { store, now } = options;
  async function readHealth(settings: ProactiveSettings, signal: AbortSignal, limitMs: number) {
    if (!options.health || (!settings.sources.health && !settings.sources.nutrition)) return [];
    try {
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(limitMs)]);
      return homeHealthFacts(await boundedRead(bounded, () => options.health!(bounded)), dayKey(now()), settings);
    } catch {
      signal.throwIfAborted();
      return [];
    }
  }
  async function snapshot(signal: AbortSignal, activation?: PiSituationView, healthMs = 3_000) {
    const settings = await options.settings(signal);
    if (!settings || settings.paused || !Object.values(settings.sources).some(Boolean)) return;
    const [row, view] = await Promise.all([store.read(signal), activation ?? options.situation.read(signal)]);
    signal.throwIfAborted();
    const state: Document = row?.state ?? { generatedAt: null, pending: false, requestedAt: 0, entries: [], dismissed: [] };
    const at = now().getTime();
    // Read only when something needs it: a stored item that cites a figure, or an assessment about to be made.
    const health = new Map<string, HomeHealthFact>();
    let healthRead = false;
    const loadHealth = async () => {
      if (!healthRead) for (const figure of await readHealth(settings, signal, healthMs)) health.set(figure.refId, figure);
      healthRead = true;
      return [...health.values()];
    };
    if (state.entries.some(e => e.refIds.some(id => id.startsWith(homeHealthRefPrefix)))) await loadHealth();
    const valid = (entry: Entry) => {
      const stamps = stampsFor(view, settings, entry, at, health);
      return stamps && stamps.every((value, i) => value === entry.stamps[i]) &&
        !suppressed(state, entry);
    };
    const entries = state.entries.filter(valid);
    const current = homeBriefingSchema.parse({
      state: entries.length ? 'ready' : 'empty', generatedAt: state.generatedAt,
      items: ordered(state, entries).map(e => e.item),
    });
    return { current, state, entries, settings, valid, view, health, loadHealth, save: (next: Document) => {
      signal.throwIfAborted();
      return store.save(row?.revision ?? null, fitted(next), signal);
    } };
  }
  // Today's figures beside the last assessment, also when it is empty. Built on each read: no model call, nothing stored.
  async function feed(snap: NonNullable<Awaited<ReturnType<typeof snapshot>>>): Promise<HomeBriefing> {
    const day = dayKey(now());
    if (!options.health || snap.current.items.length >= 7 || snap.entries.some(citesToday) ||
        snap.state.dismissed.some(d => d.copy === healthRemoved(day).copy)) return snap.current;
    const reported = new Set(snap.entries.flatMap(e => e.refIds)
      .map(id => snap.view.state?.refs.find(r => r.id === id)?.identity));
    const opposite = oppositeScope(snap.settings);
    const summary = homeHealthSummary((await snap.loadHealth()).filter(figure =>
      !figure.covers.some(identity => reported.has(identity)) && !privateCopy.test(figure.text) &&
      !(opposite && suggestionScopeWord(figure.text, opposite))));
    if (!summary) return snap.current;
    const id = healthCardId(day);
    const vote = snap.state.healthVote?.id === id ? snap.state.healthVote.feedback : null;
    const item = homeBriefingItemSchema.safeParse({ ...summary, id, revision: digest([summary, vote]), feedback: vote,
      expiresAt: nextCopenhagenDayStart(now()).toISOString() });
    if (!item.success) return snap.current;
    return homeBriefingSchema.parse({ ...snap.current, state: 'ready', items: [...snap.current.items, item.data] });
  }
  async function read(signal: AbortSignal) {
    const snap = await snapshot(signal);
    return snap ? feed(snap) : unavailableBriefing;
  }
  // The records a selected card rests on, rechecked now, so "tell me more" or "yes, do that" can find the exact one.
  function groundingOf(snap: NonNullable<Awaited<ReturnType<typeof snapshot>>>, entry: Entry): BriefingGrounding[] {
    const state = snap.view.state!;
    return entry.refIds.flatMap((id): BriefingGrounding[] => {
      const figure = snap.health.get(id);
      if (figure) return [{ source: figure.source, text: figure.text }];
      const finding = entry.found?.find(f => f.refId === id);
      if (finding) {
        const { refId, source, title, ...rest } = finding;
        return [{ source, ref: refId, label: title, ...rest }];
      }
      const ref = state.refs.find(r => r.id === id);
      if (!ref) return [];
      const facts = state.facts.filter(f => !f.stale && f.refIds.includes(id)).map(f => f.text.slice(0, 300));
      const followUps = state.followUps.filter(f => f.refIds.includes(id))
        .map(f => ({ text: f.text.slice(0, 200), dueAt: f.dueAt }));
      const seen = snap.view.observed?.get(id);
      return [{
        source: ref.source, ref: ref.id, identity: ref.identity, label: ref.label.slice(0, 120),
        ...(facts.length ? { facts } : {}), ...(followUps.length ? { followUps } : {}),
        ...(seen?.text && seen.materialHash === ref.materialHash ? { text: seen.text } : {}),
      }];
    });
  }
  async function resolve(ref: HomeBriefingRef, signal: AbortSignal) {
    const snap = await snapshot(signal);
    const current = snap ? await feed(snap) : unavailableBriefing;
    const item = current.items.find(i => i.id === ref.id && i.revision === ref.revision);
    if (!item) return current.state === 'unavailable' ? 'unavailable' : 'stale';
    const entry = snap!.entries.find(e => e.item.id === item.id);
    const grounding = entry ? groundingOf(snap!, entry) : [];
    return { headline: item.headline, body: item.body, ...(grounding.length ? { grounding } : {}) };
  }
  const recordOf = (snap: NonNullable<Awaited<ReturnType<typeof snapshot>>>, target: Entry, vote: CardResponse['vote']): CardResponse => ({
    id: target.item.id, ref: target.refIds[0]!, headline: target.item.headline, vote,
    ...dependsOn(snap.view, snap.health, target), scope: target.scope, category: target.category,
  });
  /** Dan read a card. Only its place in the order changes: no vote, no dismissal and no model work. */
  async function seen(id: string, expectedRevision: string, signal: AbortSignal): Promise<'seen' | HomeBriefingConflict> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const snap = await snapshot(signal);
      const target = snap?.entries.find(e => e.item.id === id && e.item.revision === expectedRevision);
      if (!snap || !target) {
        const shown = snap && await feed(snap);
        // The built health card is not a PI message, so there is nothing to order or remember.
        if (shown?.items.some(i => i.id === id && i.revision === expectedRevision)) return 'seen';
        return { error: 'stale_briefing', current: shown ?? unavailableBriefing };
      }
      if (isSeen(snap.state, target)) return 'seen';
      const history = snap.state.responses ?? [];
      const responses = target.item.feedback === null ? remember(history, id, recordOf(snap, target, 'seen')) : history;
      const read = [...(snap.state.seen ?? []), evidenceKey(target.stamps)].slice(-seenHistory);
      if (await snap.save({ ...snap.state, seen: read, responses })) return 'seen';
    }
    throw new Error('briefing_contention');
  }
  async function feedback(id: string, input: HomeBriefingFeedback, signal: AbortSignal): Promise<HomeBriefing | HomeBriefingConflict> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const snap = await snapshot(signal);
      const target = snap?.entries.find(e => e.item.id === id && e.item.revision === input.expectedRevision);
      const shown = snap && !target ? await feed(snap) : undefined;
      if (!snap || (!target && !shown?.items.some(i => i.id === id && i.revision === input.expectedRevision))) {
        return { error: 'stale_briefing', current: shown ?? unavailableBriefing };
      }
      const next = { ...snap.state, entries: target ? snap.entries : snap.state.entries };
      if (target) {
        const vote = input.action === 'dismiss' ? 'dismissed' as const : input.action === 'down' ? 'down' as const
          : isSeen(snap.state, target) ? 'seen' as const : undefined;
        next.responses = remember(snap.state.responses ?? [], id, vote && recordOf(snap, target, vote));
      }
      if (input.action === 'dismiss') {
        const removals = target ? [dismissalFor(target)] : [];
        // Removing any card about today's figures also keeps the built one away for the day.
        if (!target || citesToday(target)) removals.push(healthRemoved(dayKey(now())));
        next.dismissed = [...next.dismissed, ...removals].slice(-256);
        if (target) {
          next.entries = snap.entries.filter(e => e !== target);
          if (!next.entries.length) next.closed = 'dismissed';
        }
      } else if (target) {
        target.item = { ...target.item, feedback: input.action, revision: randomUUID() };
      } else {
        next.healthVote = { id, feedback: input.action };
      }
      if (await snap.save(next)) return read(signal);
    }
    throw new Error('briefing_contention');
  }
  async function refresh(signal: AbortSignal): Promise<HomeBriefingRefresh> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const snap = await snapshot(signal);
      const current = snap ? await feed(snap) : unavailableBriefing;
      const result = (outcome: HomeBriefingRefresh['outcome'], retryAfterSeconds: number | null = null) =>
        ({ outcome, retryAfterSeconds, current });
      if (!snap) return result('paused');
      const at = now();
      const budget = await options.budget(snap.settings, at);
      if (budget !== 'ok') return result(budget);
      const elapsed = at.getTime() - snap.state.requestedAt;
      if (snap.state.pending && elapsed < maxAge) return result('coalesced');
      if (snap.state.requestedAt && elapsed < 15 * minute) return result('cooldown', Math.ceil((15 * minute - elapsed) / 1000));
      if (await snap.save({ ...snap.state, pending: true, requestedAt: at.getTime() })) {
        try { options.onRequested?.(); } catch { /* the saved request is the durable signal; the ticker still finds it */ }
        return result('queued');
      }
    }
    throw new Error('briefing_contention');
  }
  async function prepare(view: PiSituationView, changed: boolean, signal: AbortSignal, wake: string | BriefingEvidence = ''): Promise<BriefingAssessment | undefined> {
    if (options.invitationHeld?.()) return;
    // The caller gives the whole invitation two seconds; a slow Health read must not use them all.
    const snap = await snapshot(signal, view, 1_000);
    if (!snap) return;
    const { state } = snap;
    const at = now();
    const previous = state.generatedAt && new Date(state.generatedAt);
    const due = localTimeLabel(at) >= '06:00' && (!previous || homeWindow(previous) !== homeWindow(at));
    const requested = state.pending && at.getTime() - state.requestedAt < maxAge;
    const instruction = await options.instruction();
    const owner = await ownerKey(instruction);
    signal.throwIfAborted();
    // Evidence Home has not assessed invites this wake, even when a routine refresh has just used the window.
    const unseen = state.basis !== undefined && state.basis !== basisOf(view, snap.settings, at.getTime(), owner);
    if (!requested && !due && !unseen && (!changed || (previous && at.getTime() - previous.getTime() < 15 * minute))) return;
    const { past, current } = priorOf(state, snap.entries, snap.settings);
    const health = (await snap.loadHealth()).map(healthCandidate).map(({ refId, evidence }) => ({ refId, evidence }));
    signal.throwIfAborted();
    return build(snap, view, wake, JSON.stringify({ instruction: instructionData(instruction), prior: [...past, ...current],
      ...(health.length ? { health } : {}) }), owner);
  }
  const ownerKey = async (instruction: string) => digest([instruction, await options.aboutMe?.() ?? '']);
  function build(snap: NonNullable<Awaited<ReturnType<typeof snapshot>>>, view: PiSituationView, wake: string | BriefingEvidence, prompt: string, owner: string): BriefingAssessment {
    const { state, settings } = snap;
    const at = now();
    const evidence = typeof wake === 'string' ? BriefingEvidence.fromText(wake) : wake;
    const assessmentId = randomUUID();
    const basis = basisOf(view, settings, at.getTime(), owner);
    // The staged batch in the model's ranked order. A card that failed a check keeps only its primary ref.
    let staged: { ref: unknown; entry: Entry | undefined }[] | undefined;
    const findings = new Map<string, HomeFinding>();
    function screen(raw: unknown, accepted: readonly Entry[]): Entry | undefined {
      const parsed = draft.safeParse(raw);
      if (!parsed.success) return;
      const { refIds, category, scope, urgent, ...copy } = parsed.data;
      const item = homeBriefingItemSchema.safeParse({ ...copy, id: randomUUID(), revision: randomUUID(), feedback: null });
      // Catch pasted correspondence in the supplied wake without reading or retaining another copy of a mailbox.
      if (!item.success || evidence.matches(copy.headline, copy.body)) return;
      const shown = refIds.some(id => snap.health.has(id))
        ? { ...item.data, body: dated(item.data.body, at) } : item.data;
      const cited = refIds.flatMap(id => findings.get(id) ?? []);
      const data = {
        item: shown, refIds, category, scope, ...(urgent ? { urgent: true as const } : {}),
        ...(cited.length ? { found: cited } : {}),
      };
      const stamps = stampsFor(view, settings, data, at.getTime(), snap.health);
      if (!stamps) return;
      const entry = { ...data, stamps };
      return suppressed(state, entry) || accepted.some(e => sameCard(e, entry)) ? undefined : entry;
    }
    return {
      prompt,
      evidence,
      found(tool, result) {
        for (const finding of homeFindings(tool, result)) findings.set(finding.refId, finding);
      },
      stage(input) {
        const parsed = stagedBatch.safeParse(input);
        if (!parsed.success || staged) return false;
        const accepted: Entry[] = [];
        const slots = parsed.data.items.map(raw => {
          const entry = accepted.length < 7 ? screen(raw, accepted) : undefined;
          if (entry) accepted.push(entry);
          const refIds = (raw as { refIds?: unknown } | null)?.refIds;
          return { ref: Array.isArray(refIds) ? refIds[0] as unknown : undefined, entry };
        });
        // Nothing usable in a non-empty reply is a failure, never a deliberately quiet assessment.
        if (slots.length && !accepted.length) return false;
        staged = slots;
        return true;
      },
      async publish(publicationSignal) {
        if (!staged) return 'skipped';
        const cards = staged.flatMap(slot => slot.entry ?? []);
        for (let attempt = 0; attempt < 4; attempt++) {
          if (publicationSignal.aborted) return 'skipped';
          const latest = await boundedRead(publicationSignal, async () => {
            const current = await snapshot(publicationSignal);
            if (cards.some(e => e.refIds.some(id => id.startsWith(homeHealthRefPrefix)))) await current?.loadHealth();
            return current;
          }).catch(error => {
            if (publicationSignal.aborted) return null;
            throw error;
          });
          if (publicationSignal.aborted) return 'skipped';
          if (!latest || (staged.length && latest.state.contentId !== state.contentId)) return 'superseded';
          // A card removed or changed while the model worked drops out alone. None left means the reply is outdated.
          if (cards.length && !cards.some(latest.valid)) return 'superseded';
          const replacements = staged.map(({ entry }) => {
            if (!entry || !latest.valid(entry)) return undefined;
            const prior = latest.entries.find(e => identity(e) === identity(entry));
            if (!prior) return entry;
            const same = prior.item.headline === entry.item.headline && prior.item.body === entry.item.body &&
              prior.item.expiresAt === entry.item.expiresAt && digest(prior.item.highlights) === digest(entry.item.highlights);
            return { ...entry, item: { ...entry.item, id: prior.item.id, feedback: prior.item.feedback,
              revision: same ? prior.item.revision : entry.item.revision } };
          });
          const fresh = replacements.flatMap(entry => entry ?? []);
          // A failed replacement keeps the current card for its subject, in the same place in the ranking.
          const ranked = staged.flatMap(({ ref }, i) => replacements[i] ?? latest.entries.filter(old => old.refIds[0] === ref &&
            !fresh.some(e => e.item.id === old.item.id || e.refIds[0] === ref || sameCard(e, old))));
          // An empty assessment keeps whatever is still valid at this moment, at its original expiry and with its feedback.
          const entries = !staged.length ? latest.entries : [...new Set(ranked)].slice(0, 7);
          try {
            const kept: Document = { ...latest.state };
            delete kept.closed;
            // Accepted assessments move generatedAt strictly forward, even across replicas with skewed clocks.
            const previousAt = latest.state.generatedAt ? Date.parse(latest.state.generatedAt) : 0;
            const generatedAt = new Date(Math.max(now().getTime(), previousAt + 1)).toISOString();
            // A publication since this one was planned saw newer evidence, so its basis stands.
            const passed = latest.state.assessmentId !== state.assessmentId;
            if (await latest.save({ ...kept, entries, assessmentId, generatedAt, basis: passed ? latest.state.basis! : basis,
              ...(staged.length ? { contentId: assessmentId } : {}),
              pending: latest.state.pending && latest.state.requestedAt !== state.requestedAt })) return 'published';
          } catch (error) {
            // Cancellation or a lost acknowledgement may race a committed CAS. Never retry an ambiguous write.
            const check = AbortSignal.timeout(3000);
            const observed = await boundedRead(check, () => store.read(check));
            if (observed?.state.assessmentId === assessmentId) return 'published';
            if (observed?.state.assessmentId !== latest.state.assessmentId) return 'superseded';
            throw error;
          }
        }
        throw new Error('briefing_contention');
      },
      async current(checkSignal) {
        const latest = await boundedRead(checkSignal, () => snapshot(checkSignal));
        if (!latest || latest.state.assessmentId !== state.assessmentId) return false;
        return !state.pending || (latest.state.pending && latest.state.requestedAt === state.requestedAt);
      },
      items: () => staged?.filter(slot => slot.entry).length ?? 0,
    };
  }
  /** When Home is due for a look and what PI is asked to judge. It reads the situation but never calls a model. */
  async function plan(signal: AbortSignal): Promise<BriefingPlan> {
    const settings = await options.settings(signal);
    if (!settings || !Object.values(settings.sources).some(Boolean)) return { kind: 'skip', reason: 'unavailable' };
    if (settings.paused) return { kind: 'skip', reason: 'paused' };
    const view = await options.situation.read(signal);
    const snap = await snapshot(signal, view);
    if (!snap) return { kind: 'skip', reason: 'unavailable' };
    const { state } = snap;
    const at = now();
    const atMs = at.getTime();
    const saved = await options.instruction();
    const owner = await ownerKey(saved);
    signal.throwIfAborted();
    const basis = basisOf(view, settings, atMs, owner);
    const previous = state.generatedAt ? new Date(state.generatedAt) : undefined;
    const manual = state.pending && atMs - state.requestedAt < maxAge;
    const due = localTimeLabel(at) >= '06:00' && (!previous || homeWindow(previous) !== homeWindow(at));
    const changed = state.basis !== basis;
    const latestExpiry = Math.max(0, ...snap.entries.map(e => Date.parse(e.item.expiresAt)));
    const trigger: BriefingTrigger | undefined = manual ? 'manual'
      : !previous ? 'never'
      // Each planned window looks again, quiet day or not.
      : due ? 'scheduled'
      // Everything published has expired or gone stale: renew it within the hour rather than at the next morning window.
      : !snap.entries.length && state.entries.length && atMs - previous.getTime() >= 60 * minute ? 'scheduled'
      // Assess once, before the last valid item lapses. An accepted assessment moves generatedAt past the window, so this cannot repeat.
      : snap.entries.length && latestExpiry - atMs <= expiryLead && previous.getTime() < latestExpiry - expiryLead ? 'scheduled'
      : state.basis !== undefined && changed && atMs - previous.getTime() >= 15 * minute ? 'material'
      : undefined;
    if (!trigger) return { kind: 'skip', reason: 'idle' };
    const loaded = await snap.loadHealth();
    signal.throwIfAborted();
    const { offered, pending } = candidatesOf(view, settings, atMs, loaded);
    let health = loaded.map(healthCandidate).map(({ refId, evidence }) => ({ refId, evidence }));
    const requestedAt = manual ? state.requestedAt : 0;
    const planned = due;
    // A fresh source whose text has not arrived yet is not a quiet one. Waiting costs a minute; a false "nothing" costs a morning.
    if (!offered.length && (!view.freshSources.length || pending)) return { kind: 'skip', reason: 'waiting_for_sources' };
    // With web or X on, a quiet day still gets a look, so PI can find something worth saying.
    if (!offered.length && !health.length && !settings.sources.news && !settings.sources.x) {
      // Sources are fresh but offer nothing worth saying: publish that fact without a model call.
      const assessment = build(snap, view, '', '', owner);
      assessment.stage({ items: [] });
      return { kind: 'empty', trigger, planned, basis, requestedAt, assessment };
    }
    const instruction = instructionData(saved);
    const { past, current } = priorOf(state, snap.entries, settings);
    let history = past;
    const compose = (kept: typeof offered, context = true) => JSON.stringify({
      now: at.toISOString(), instruction, prior: context ? [...history, ...current] : [],
      ...(context && health.length ? { health } : {}), candidates: kept,
    });
    const fits = (prompt: string) => encodedBytes(prompt) <= homePromptMaxBytes;
    // Earlier responses give way first, oldest first, then health, before any other current evidence does.
    while (history.length && !fits(compose(offered))) history = history.slice(1);
    if (!fits(compose(offered))) health = [];
    let kept = offered;
    while (kept.length > 1 && !fits(compose(kept))) kept = kept.slice(0, -1);
    // One candidate can still be too large (many long non-ASCII facts): shed its detail from the end, then the context.
    const first = kept[0];
    let prompt = compose(kept);
    if (first) {
      for (let n = Math.max(first.facts.length, first.followUps.length); !fits(prompt) && n > 0; n--) {
        prompt = compose([{ ...first, facts: first.facts.slice(0, n - 1), followUps: first.followUps.slice(0, n - 1) }]);
      }
    }
    if (!fits(prompt)) {
      const label = first && { ...first, facts: [], followUps: [] };
      delete label?.evidence;
      prompt = compose(label ? [label] : [], false);
    }
    const assessment = build(snap, view, '', prompt, owner);
    return { kind: 'run', trigger, planned, basis, requestedAt, assessment };
  }
  /** Read-only state for the status endpoint. Never calls a model. */
  async function inspect(signal: AbortSignal): Promise<BriefingInspection> {
    const settings = await options.settings(signal);
    const at = now().getTime();
    const row = await store.read(signal);
    const state = row?.state;
    const blocked = !settings || !Object.values(settings.sources).some(Boolean) ? 'unavailable' as const
      : settings.paused ? 'paused' as const : undefined;
    const snap = blocked ? undefined : await snapshot(signal);
    const live = snap ? snap.entries.length : (state?.entries.filter(e => Date.parse(e.item.expiresAt) > at).length ?? 0);
    const assessment = !state || state.generatedAt === null ? 'never' as const
      : live ? 'ready' as const
      : !state.entries.length ? (state.closed ? 'dismissed' as const : 'empty' as const)
      : 'expired' as const;
    const pending = !!state && state.pending && at - state.requestedAt < maxAge;
    // A request only counts as queued while a run could still serve it; without fresh sources it waits unserved.
    const fresh = !!snap && snap.view.freshSources.length > 0;
    const judged = snap && fresh ? candidatesOf(snap.view, snap.settings, at) : undefined;
    return {
      assessment, ...(blocked ? { blocked } : {}), generatedAt: state?.generatedAt ?? null,
      queued: pending && (blocked ? true : fresh), waiting: pending && !blocked && !fresh,
      starved: !blocked && !!snap && (!judged || (judged.offered.length === 0 && judged.pending > 0)),
    };
  }
  // A failed manual request must not linger as pending, which would look like a retry loop.
  async function clearRequest(requestedAt: number, signal: AbortSignal) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const row = await store.read(signal);
      if (!row || !row.state.pending || row.state.requestedAt !== requestedAt) return false;
      if (await store.save(row.revision, { ...row.state, pending: false }, signal)) return true;
    }
    return false;
  }
  return { read, resolve, feedback, seen, refresh, prepare, plan, inspect, clearRequest };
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
