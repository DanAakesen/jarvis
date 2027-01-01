import { z } from 'zod';
import { briefingSubmission } from '../../home/briefing.js';
import type { FastifyRequest } from 'fastify';
import { ToolFailure, ToolRefusal, type JarvisTool } from '../../core/tool-registry.js';
import { InboxError, appendTrail, noteId } from '../../inbox/note.js';
import type { InboxStore } from '../../inbox/store.js';
import { PiAreaError, type PiAreaStore } from '../area.js';
import { messageNeeds, type MessageNeed, type PiBrainRun, type PiTurnGrant, type PiTurnRegistry } from '../turns.js';
import {
  BrainCommsRefusal, MAX_BRAIN_MESSAGE_CHARACTERS, RECENT_ACTION_WINDOW_MS, actionReceiptText, citedFacts, reconcileWakeActions,
  type BrainComms, type BrainPushState,
} from './comms.js';
import type { PiActionReceiptStore } from '../../database/pi-action-receipts.js';
import { claimsUnbackedAction, unconfirmedActionNote } from '../claim-check.js';
import { proactiveNotificationAlert, safeProactiveNotificationBody } from '../../push/reply-notifications.js';
import {
  findingCategories,
  sourceIds,
  type FindingCategory,
  type SourceId,
  type ProactiveSource,
  type SuggestionScope,
} from '../../proactive/types.js';
import {
  findingAllowed,
  hasTravelEvidence,
  proactiveEvidenceSourcesAllowed,
} from '../../proactive/policy.js';
import { supportsWeatherMessage } from '../../proactive/sources/daily-weather.js';
import { isMorningSlotKey } from '../../proactive/time.js';
import type { ProactiveStore } from '../../proactive/store.js';
import { isCorrectableHold, outreachRefusalReason, type OutreachRefusalCode } from '../../proactive/events/event-queue.js';
import { PiSituationError, type PiSituationService } from '../situation.js';
import type { PiProactiveEvidence } from '../store.js';
import { shouldRedact } from '../../vault/index.js';
import { toldCheck } from './told.js';
import { MAX_WAKE_EVENTS } from './wake.js';
import type { createXFindingDelivery } from '../../proactive/x-watch-delivery.js';
import { picturePath } from '../watch/picture.js';

const noteName = /^[^/\\:*?"<>|#%^[\]\p{Cc}\p{Cf}.][^/\\:*?"<>|#%^[\]\p{Cc}\p{Cf}]{0,95}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const sameInstant = (a: string | null, b: string | null) => a !== null && b !== null && Date.parse(a) === Date.parse(b);

/** A cited ref or identity is the entry's own, or another name the wake printed for that event. */
function namesMatch(candidate: PiProactiveEvidence, claimed: PiProactiveEvidence): boolean {
  const named = (name: string | null) => name === null || candidate.names?.includes(name) === true;
  return (claimed.ref === null || candidate.ref === claimed.ref || named(claimed.ref)) &&
    (claimed.identity === null || candidate.identity === claimed.identity || named(claimed.identity));
}

/** The wake's event IDs a model can cite, as `id (source)`. Server-held identifiers only, never message text. */
function offeredEvents(brain: PiBrainRun, source?: string): string {
  const ids = new Map<string, string>();
  for (const entry of brain.evidence ?? []) {
    if (entry.origin === 'event' && entry.ref !== null && (source === undefined || entry.source === source)) ids.set(entry.ref, entry.source);
  }
  const listed = [...ids].slice(0, 8).map(([id, from]) => `${id} (${from})`);
  return listed.length > 0 ? listed.join(', ') + (ids.size > listed.length ? ', …' : '') : 'none';
}

/** How every refusal PI can correct ends: what to do next, in this wake. */
const correctAndRetry = 'Nothing was sent; correct it and call message_dan again in this wake.';

/** What to change for a claimed tuple that matches nothing the server offered. Names fields and server-held IDs only. */
function noMatchAdvice(offered: readonly PiProactiveEvidence[], claimed: PiProactiveEvidence, brain: PiBrainRun): string {
  const lead = `The ${claimed.source} evidence does not match`;
  const sameSource = offered.filter(entry => entry.source === claimed.source);
  if (sameSource.some(entry => namesMatch(entry, claimed))) {
    return `${lead}: its ref is known but observedAt or verifiedAt differ. Copy both exactly, or cite the event in eventIds. ${correctAndRetry}`;
  }
  if (sameSource.some(entry => sameInstant(entry.observedAt, claimed.observedAt) && sameInstant(entry.verifiedAt, claimed.verifiedAt))) {
    return `${lead}: its times are known but the ref or identity differ. Use the event ID as ref, or cite the event in eventIds. ${correctAndRetry}`;
  }
  const events = offeredEvents(brain, claimed.source);
  return events === 'none'
    ? `${lead} this wake. Offered events: ${offeredEvents(brain)}. Cite one in eventIds, or copy the tuple a ${claimed.source} read returns. ${correctAndRetry}`
    : `${lead} this wake. Offered ${claimed.source} events: ${events}. Cite one in eventIds, or read the record again and copy its tuple. ${correctAndRetry}`;
}

/** The evidence fields that fail validation, so a refusal can name what to correct. */
function invalidEvidenceFields(value: unknown): string {
  if (!isRecord(value)) return 'evidence entry';
  const instant = (field: unknown) => typeof field === 'string' && Number.isFinite(Date.parse(field));
  const bad = [
    ['source', typeof value.source === 'string' && (sourceIds as readonly string[]).includes(value.source)],
    ['ref', value.ref === null || typeof value.ref === 'string'],
    ['identity', value.identity === null || typeof value.identity === 'string'],
    ['label', typeof value.label === 'string' && value.label.trim().length > 0],
    ['observedAt', value.observedAt === null || instant(value.observedAt)],
    ['verifiedAt', instant(value.verifiedAt)],
  ].filter(([, ok]) => !ok).map(([field]) => field);
  return bad.join(', ');
}

/** The wake this call belongs to, proven by the live grant of a brain run. Anything else is refused. */
function wake(registry: PiTurnRegistry, request: FastifyRequest): PiTurnGrant {
  const header = request.headers['x-jarvis-brain'];
  const grant = typeof header === 'string' ? registry.findBrain(header) : undefined;
  if (!request.agentPrincipal || !grant?.brain) {
    throw new ToolRefusal('This tool belongs to a background wake. In a chat turn, answer in the reply. Nothing was done.');
  }
  return grant;
}

function translate(error: unknown): never {
  if (error instanceof ToolRefusal || error instanceof ToolFailure) throw error;
  if (error instanceof BrainCommsRefusal) throw new ToolRefusal(error.message);
  // Only message_dan reads the situation, before anything is sent.
  if (error instanceof PiSituationError) {
    const message = `${error.message} Nothing was sent.`;
    if (error.code === 'unavailable') throw new ToolFailure(message);
    throw new ToolRefusal(message);
  }
  if (error instanceof PiAreaError) {
    if (error.code === 'unavailable') throw new ToolFailure(error.message);
    throw new ToolRefusal(error.message);
  }
  if (error instanceof InboxError) {
    if (error.code === 'unavailable') throw new ToolFailure('The inbox could not be reached. Nothing is confirmed as written.');
    throw new ToolRefusal(error.message.slice(0, 480));
  }
  throw error;
}

function pushStateNote(state: BrainPushState): string | undefined {
  switch (state) {
    case 'sent': return undefined;
    case 'queued': return 'The message is saved in Chat and the push alert is queued (not yet confirmed delivered). Do not resend this message.';
    case 'refused': return 'The message is saved in Chat; a duplicate push alert was suppressed because an approval notification was already delivered. Do not resend this message.';
    case 'failed': return 'The message is saved in Chat, but the push alert failed to deliver. Do not resend this message.';
    case 'no_devices': return 'The message is saved in Chat; no push-capable device is registered. Do not resend this message.';
    case 'disabled': return 'The message is saved in Chat; push alerts are disabled for this message. Do not resend this message.';
    case 'existing': return 'This message was already saved in Chat; no new push was sent. Do not resend this message.';
  }
}

/**
 * The tools that exist only for a background wake: speak to Dan, keep private notes in Jarvis operational storage, and add a line to
 * an inbox item's trail. Each proves it runs inside a live wake; none can be used from chat or voice.
 */
export function createBrainTools(options: {
  readonly picture?: import('../watch/picture.js').WatchPicture | undefined;
  readonly registry: PiTurnRegistry;
  readonly comms: BrainComms;
  readonly proactive: Pick<ProactiveStore, 'settings' | 'sources'>;
  readonly weather?: ProactiveSource | undefined;
  readonly area?: PiAreaStore | undefined;
  readonly inbox?: Pick<InboxStore, 'find' | 'replace'> | undefined;
  readonly deliverXFinding?: ReturnType<typeof createXFindingDelivery>;
  readonly situation?: PiSituationService | undefined;
  readonly actionReceipts?: Pick<PiActionReceiptStore, 'discard' | 'latestDelivered' | 'hasRecentSucceeded'> | undefined;
  readonly now: () => Date;
}): JarvisTool[] {
  const { registry, comms } = options;
  const tools: JarvisTool[] = [{
    name: 'message_dan',
    description: [
      'Deliver a useful finding from a background wake. For an X watch match, use its event ID and write the finding in your own words. The server attaches the source link and routes it to the selected Inbox or Inbox plus phone notification. Other messages go to chat and push to his devices.',
      `Send the useful findings from this review, grouping related changes. Explain what you established, why it matters and what Dan can do, in his language (at most ${MAX_BRAIN_MESSAGE_CHARACTERS} characters). Check prior outreach for duplicates.`,
      'Give the phone notification a concise, specific title that fits the situation (for example, “Calendar change” or “Travel delay”). Keep the complete useful update in text; the notification shows that body. If suggesting an action, say what “do that” means and include the relevant follow-up IDs.',
      'Name the one category and Personal/Work/unknown suggestion scope, and list every Proactive source used (GitHub and Worker evidence use factory). The server enforces the current Proactive categories, scope and source switches before delivery; declare Travel as a related category when the message contains travel or booking context.',
      'For wake evidence, pass the IDs printed next to the events in eventIds, even for just one event. The server supplies their sources and timestamps. For additional evidence from a source lookup, supply its verified situation tuple in evidence. List all contributing sources in evidenceSources.',
      'When the message asks something of Dan, set needs to decision, action, or unsure (you did not act because you were not sure); any other value counts as not set.',
      'There is a daily limit and exact repeats are refused; the result says so. Report success only from the result.',
    ].join(' '),
    execution: { defaultEffect: 'action' },
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', minLength: 1, maxLength: MAX_BRAIN_MESSAGE_CHARACTERS * 4 },
        title: { type: 'string', minLength: 1, maxLength: 120 },
        category: { enum: [...findingCategories] },
        suggestionScope: { enum: ['personal', 'work', 'unknown'] },
        relatedCategories: { type: 'array', items: { enum: [...findingCategories] }, maxItems: 4, uniqueItems: true },
        // Any value passes the route's schema check: needs must never refuse or change a call. The tool reads it below.
        needs: {},
        answerOptions: { type: 'array', items: { type: 'string' } },
        evidenceSources: {
          type: 'array',
          items: { enum: [...sourceIds] },
          minItems: 1,
          maxItems: sourceIds.length,
          uniqueItems: true,
        },
        eventIds: {
          type: 'array', minItems: 1, maxItems: MAX_WAKE_EVENTS, uniqueItems: true,
          items: { type: 'string', minLength: 1, maxLength: 160 },
        },
        evidence: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: {
            type: 'object',
            properties: {
              source: { enum: [...sourceIds] },
              ref: { anyOf: [{ type: 'string', minLength: 1, maxLength: 160 }, { type: 'null' }] },
              identity: { anyOf: [{ type: 'string', minLength: 1, maxLength: 240 }, { type: 'null' }] },
              label: { type: 'string', minLength: 1, maxLength: 160 },
              observedAt: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] },
              verifiedAt: { type: 'string', format: 'date-time' },
            },
            required: ['source', 'ref', 'identity', 'label', 'observedAt', 'verifiedAt'],
            additionalProperties: false,
          },
        },
        followUpIds: {
          type: 'array',
          maxItems: 8,
          uniqueItems: true,
          items: { type: 'string', minLength: 1, maxLength: 120, pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]*$' },
        },
      },
      required: ['text', 'category', 'suggestionScope', 'evidenceSources'],
      additionalProperties: false,
    },
    execute: async (input, request, signal) => {
      const grant = wake(registry, request);
      if (isMorningSlotKey(grant.activation?.slotKey)) {
        throw new ToolRefusal('The morning check-in is delivered from your final answer; do not call message_dan for this slot.');
      }
      const brain = grant.brain!;
      // Preparing a message takes time, so the claim is checked again right before anything is written or sent.
      const stillOwned = async () => {
        if (brain.holdsLease && !await brain.holdsLease().catch(() => false)) {
          throw new ToolRefusal('This background wake no longer holds its work, so a later wake handles it. Nothing was sent.');
        }
      };
      // The hold describes the latest call: a retry that succeeds must leave nothing held.
      delete brain.outreachHeld;
      delete brain.holdCode;
      delete brain.heldEventIds;
      // The wake's events this call is about, so a hold gives back only those (#2263). Set once the call's evidence is known.
      let concerned: string[] = [];
      const hold = (code: OutreachRefusalCode) => {
        brain.outreachHeld = outreachRefusalReason(code);
        brain.holdCode = code;
        brain.heldEventIds = concerned;
        for (const id of concerned) {
          if (isCorrectableHold(outreachRefusalReason(code)) || outreachRefusalReason(code) === 'message_limit') (brain.heldEvents ??= {})[id] = code;
          else delete brain.heldEvents?.[id];
          // Something else to say about the change failed, so an earlier "already told" no longer closes it.
          if (outreachRefusalReason(code) !== 'repeat') brain.previouslyTold?.delete(id);
        }
        const seen = (brain.refusalCodes ??= []);
        if (seen.length < 16) seen.push(code);
      };
      const refuse = (code: OutreachRefusalCode, message: string): never => {
        hold(code);
        throw new ToolRefusal(message);
      };
      const text = isRecord(input) && typeof input.text === 'string' ? input.text : '';
      const coveredActionIds = new Set(brain.sent.flatMap(message => message.actionIds ?? []));
      const pendingActions = (brain.actions ?? []).filter(action => !coveredActionIds.has(action.id));
      if ((brain.actions?.length ?? 0) > 1 && brain.actions?.some(a => a.certainty === 'failed' || a.certainty === 'unconfirmed')) {
        brain.mixedActions = true;
      }
      const notificationTitle = isRecord(input) && typeof input.title === 'string' ? input.title : undefined;
      const category = isRecord(input) && typeof input.category === 'string' ? input.category as FindingCategory : null;
      const suggestionScope = isRecord(input) && typeof input.suggestionScope === 'string'
        ? input.suggestionScope as SuggestionScope
        : null;
      const evidenceSources = isRecord(input) && Array.isArray(input.evidenceSources)
        ? input.evidenceSources.filter((source): source is SourceId =>
          typeof source === 'string' && (sourceIds as readonly string[]).includes(source))
        : [];
      const relatedCategories = isRecord(input) && Array.isArray(input.relatedCategories)
        ? input.relatedCategories.filter((value): value is FindingCategory =>
          typeof value === 'string' && (findingCategories as readonly string[]).includes(value))
        : [];
      const submittedEvidence = isRecord(input) && Array.isArray(input.evidence)
        ? input.evidence
        : [];
      const followUpIds = isRecord(input) && Array.isArray(input.followUpIds)
        ? input.followUpIds.filter((value): value is string => typeof value === 'string')
        : [];
      const eventIds = isRecord(input) && Array.isArray(input.eventIds) ? [...input.eventIds] : [];
      // Only recorded on the run, for counting; it changes no check and no delivery. Unknown or empty counts as not given.
      const needs = isRecord(input) && (messageNeeds as readonly unknown[]).includes(input.needs) ? input.needs as MessageNeed : undefined;
      const optionsForDan = isRecord(input) && Array.isArray(input.answerOptions) ? input.answerOptions : [];
      const answers = [...new Set(optionsForDan.filter((value): value is string =>
        typeof value === 'string' && value.trim().length > 0 && value.length <= 100 &&
        JSON.stringify(value).length <= 250).map(value => value.trim()))].slice(0, 4);
      const wakeEventIds = new Set((brain.evidence ?? []).flatMap(entry => entry.origin === 'event' && entry.ref !== null ? [entry.ref] : []));
      // Supply a missing citation only for a single ordinary event with its one matching declared source.
      // Never infer an outside read, a scheduled finding, or attribution for a different record.
      if (!eventIds.length && !submittedEvidence.length && !followUpIds.length && wakeEventIds.size === 1 && evidenceSources.length === 1 &&
          !brain.watchChanges?.length && grant.activation?.type !== 'scheduled' && !pendingActions.length) {
        const [only] = wakeEventIds;
        const offered = brain.evidence?.filter(entry => entry.origin === 'event' && entry.ref === only);
        if (offered?.length === 1 && offered[0]!.source === evidenceSources[0] && offered[0]!.source !== 'x') eventIds.push(only);
      }
      // A refusal of the named IDs themselves still holds the wake's events among them.
      concerned = [...new Set(eventIds.filter((id): id is string => typeof id === 'string' && wakeEventIds.has(id)))];
      if (eventIds.length > MAX_WAKE_EVENTS || new Set(eventIds).size !== eventIds.length) {
        return refuse('event_repeat', `Use each offered event ID at most once, and at most ${MAX_WAKE_EVENTS} in total. Nothing was sent.`);
      }
      const citedEvents: PiProactiveEvidence[] = [];
      for (const eventId of eventIds) {
        const refs = brain.evidence?.filter(entry => entry.origin === 'event' && entry.ref === eventId);
        if (!refs?.length) {
          return refuse('event_unknown', `That event ID is not in this wake. Offered event IDs: ${offeredEvents(brain)}. Copy one exactly from the start of a wake line. ${correctAndRetry}`);
        }
        citedEvents.push(...refs);
      }
      const claims = (entry: PiProactiveEvidence, value: unknown) => isRecord(value) && [value.ref, value.identity].some(name =>
        typeof name === 'string' && (name === entry.ref || name === entry.identity || entry.names?.includes(name) === true));
      concerned = [...new Set([...citedEvents,
        ...(brain.evidence ?? []).filter(entry => entry.origin === 'event' && submittedEvidence.some(value => claims(entry, value))),
      ].flatMap(entry => entry.ref ?? []))];
      // An earlier single outcome is treated like a single one of this wake: a question to Dan keeps its words.
      const earlierUnsettled = [...concerned, 'slot', 'run'].some(id => brain.unsettledFindings?.has(id));
      const mixed = brain.mixedActions || concerned.some(id => brain.mixedFindings?.has(id));
      const evidenceRefusal = (value: unknown): readonly [OutreachRefusalCode, string] | undefined => {
        if (!isRecord(value) ||
            typeof value.source !== 'string' || !sourceIds.includes(value.source as SourceId) ||
            (value.ref !== null && typeof value.ref !== 'string') ||
            (value.identity !== null && typeof value.identity !== 'string') ||
            typeof value.label !== 'string' || value.label.trim().length === 0 ||
            (value.observedAt !== null && (typeof value.observedAt !== 'string' ||
              !Number.isFinite(Date.parse(value.observedAt)))) ||
            typeof value.verifiedAt !== 'string' ||
            !Number.isFinite(Date.parse(value.verifiedAt))) {
          return ['evidence_invalid', `The evidence field(s) ${invalidEvidenceFields(value)} are invalid. Copy each tuple exactly as printed or returned, or cite the event in eventIds. ${correctAndRetry}`];
        }
        // The aliases of a cited event are server-held and never stored; only what is displayed and stored is checked.
        if (shouldRedact(JSON.stringify({ ...value, names: undefined }))) {
          return ['secret_marker', `The ${value.source} evidence looks like a credential or one-time code and cannot be cited. Leave it out and cite other evidence. ${correctAndRetry}`];
        }
        if (Date.parse(value.verifiedAt) > options.now().getTime() + 5 * 60_000) {
          return ['future_time', `The ${value.source} evidence has a verifiedAt in the future. Copy verifiedAt exactly from the wake line or the read result. ${correctAndRetry}`];
        }
        const maxAge = value.source === 'location'
          ? 6 * 60 * 60_000
          : 24 * 60 * 60_000;
        if (options.now().getTime() - Date.parse(value.verifiedAt) > maxAge) {
          return ['too_old', `The ${value.source} evidence was verified over ${maxAge / 3_600_000} hours ago. Read the source again and cite the new tuple, or leave it out. ${correctAndRetry}`];
        }
        return undefined;
      };
      const evidence: PiProactiveEvidence[] = [];
      // Only server-supplied events can be left out of a rebuilt report.
      // Submitted tuples still go through every validation and matching check.
      const usableEvents = citedEvents.filter(entry => {
        if (!(mixed || earlierUnsettled) || !entry.ref || entry.source === 'x') return true;
        if (entry.label?.trim() && !shouldRedact(JSON.stringify({ ...entry, names: undefined }))) return true;
        (brain.pendingFindings ??= new Set()).add(entry.ref);
        return false;
      });
      for (const value of [...submittedEvidence, ...usableEvents]) {
        const refusal = evidenceRefusal(value);
        if (refusal) return refuse(...refusal);
        const { source, ref, identity, label, observedAt, verifiedAt } = value as PiProactiveEvidence;
        const entry: PiProactiveEvidence = { source, ref, identity, label: label.trim(), observedAt, verifiedAt };
        evidence.push(entry);
      }
      // The message's sources are what it cites: a source of a cited tuple is added, and a declared source nothing cites (the model
      // read the calendar to say an entry is missing) is dropped with a note, rather than refusing the message (#2263). The owner's
      // source switches are still checked against everything declared and cited.
      const citedSources = [...new Set(evidence.map(({ source }) => source as SourceId))];
      const checkedSources = [...new Set([...evidenceSources, ...citedSources, ...citedEvents.map(e => e.source as SourceId)])];
      const droppedSources = evidenceSources.filter(source => !citedSources.includes(source));
      const addedSources = citedSources.filter(source => !evidenceSources.includes(source));
      const sourceNote = evidence.length === 0 || droppedSources.length + addedSources.length === 0 ? {} : { sourcesNote: [
        addedSources.length ? `Added ${addedSources.join(', ')} to evidenceSources from the cited evidence.` : '',
        droppedSources.length ? `Left ${droppedSources.join(', ')} out of evidenceSources: nothing cited comes from it.` : '',
      ].filter(Boolean).join(' ') };
      if (!category || !findingCategories.includes(category) || !suggestionScope ||
          !['personal', 'work', 'unknown'].includes(suggestionScope) ||
          evidenceSources.length === 0 || relatedCategories.length > 4 ||
          submittedEvidence.length > 8 || followUpIds.length > 8) {
        const bad = [
          !category || !findingCategories.includes(category) ? 'category' : '',
          !suggestionScope || !['personal', 'work', 'unknown'].includes(suggestionScope) ? 'suggestionScope' : '',
          evidenceSources.length === 0 ? 'evidenceSources (list at least one valid source)' : '',
          relatedCategories.length > 4 ? 'relatedCategories (at most 4)' : '',
          submittedEvidence.length > 8 ? 'evidence (at most 8)' : '',
          followUpIds.length > 8 ? 'followUpIds (at most 8)' : '',
        ].filter(Boolean);
        return refuse('metadata_invalid', `The delivery policy metadata is invalid: ${bad.join(', ')}. Correct ${bad.length > 1 ? 'them' : 'it'} and send again. Nothing was sent.`);
      }
      if (!text.trim() || Array.from(text).length > MAX_BRAIN_MESSAGE_CHARACTERS || shouldRedact(text)) {
        return refuse('text_invalid', `The message text must be 1 to ${MAX_BRAIN_MESSAGE_CHARACTERS} characters of your own words and must not contain credentials, passwords or one-time codes. Shorten it or remove such text and send again. Nothing was sent.`);
      }
      if (hasTravelEvidence(text, []) && !relatedCategories.includes('travel')) relatedCategories.push('travel');
      try {
        const [settings, sourceStatuses] = await Promise.all([
          options.proactive.settings.read(),
          options.proactive.sources.list(),
        ]);
        const sourcesAllowed = proactiveEvidenceSourcesAllowed(settings, checkedSources);
        if (!sourcesAllowed || !findingAllowed(settings, category, suggestionScope, relatedCategories)) {
          return refuse('policy_off', sourcesAllowed
            ? 'The current Proactive settings turn off this category or suggestion scope (including a related Travel or Weather category). Nothing was sent; choose a category and scope the settings allow, or do not send.'
            : 'The current Proactive settings turn off one of the sources in evidenceSources. Nothing was sent; do not send a message that relies on a switched-off source.');
        }
        if (evidence.length > 0) {
          if (evidence.some((entry) =>
            (entry.ref === null && entry.identity === null) || entry.observedAt === null)) {
            return refuse('no_identity_time', `Each evidence tuple needs a ref or identity and an observedAt. Copy them as printed or returned, or cite the event in eventIds. ${correctAndRetry}`);
          }
        } else if (wakeEventIds.size > 1) {
          return refuse('event_unnamed', `This wake has several events: ${offeredEvents(brain)}. Name the one this message is about in eventIds. ${correctAndRetry}`);
        } else {
          return refuse('no_evidence', `A proactive message needs exact evidence: cite the waking event in eventIds, or a tuple copied from a read result. ${correctAndRetry}`);
        }
        const findEvidence = (pool: readonly PiProactiveEvidence[], claimed: PiProactiveEvidence) =>
          pool.find((candidate) =>
            candidate.source === claimed.source &&
            sameInstant(candidate.observedAt, claimed.observedAt) &&
            Date.parse(candidate.verifiedAt) === Date.parse(claimed.verifiedAt) &&
            namesMatch(candidate, claimed));
        const wakeEvidence = brain.evidence ?? [];
        const needsSituation = followUpIds.length > 0 || evidence.some(claimed => !findEvidence(wakeEvidence, claimed));
        const view = needsSituation
          ? options.situation
            ? await options.situation.read(signal)
            : undefined
          : undefined;
        if (followUpIds.length > 0 && !view) {
          return refuse('followup_unverified', `The pending follow-ups could not be verified right now. Leave followUpIds out. ${correctAndRetry}`);
        }
        const statusBySource = new Map(sourceStatuses.map((status) => [status.id, status]));
        const offeredEvidence: PiProactiveEvidence[] = [
          ...wakeEvidence,
          ...(view?.state?.refs.map((ref) => ({
            source: ref.source,
            ref: ref.id,
            identity: ref.identity,
            label: ref.label,
            observedAt: ref.observedAt,
            verifiedAt: ref.verifiedAt!,
            origin: 'situation' as const,
            materialHash: ref.materialHash ?? null,
          })) ?? []),
        ];
        const authoritativeEvidence = offeredEvidence.filter((entry) => {
          const invalidatedAt = statusBySource.get(entry.source as SourceId)?.invalidatedAt;
          return !invalidatedAt ||
            Date.parse(entry.verifiedAt) > Date.parse(invalidatedAt);
        });
        const canonicalEvidence = evidence.flatMap((claimed): Omit<PiProactiveEvidence, 'names'>[] => {
          const known = findEvidence(authoritativeEvidence, claimed);
          if (!known) {
            // Evidence the server did offer, but verified before its source was switched off, is not a made-up tuple.
            return findEvidence(offeredEvidence, claimed)
              ? refuse('source_off_since', `The ${claimed.source} evidence was verified before that source was last switched off. Read it again and cite the new tuple, or leave it out. ${correctAndRetry}`)
              : refuse('no_match', noMatchAdvice(offeredEvidence, claimed, brain));
          }
          // The aliases only helped to find the entry; stored evidence is the server's own tuple.
          const { names, ...canonical } = known;
          void names;
          return [canonical];
        }).filter((entry, index, all) => all.findIndex(other =>
          // The same tuple cited twice (by the model, then by the server for the waking event) is stored once.
          other.source === entry.source && other.ref === entry.ref && other.identity === entry.identity &&
          other.verifiedAt === entry.verifiedAt && other.observedAt === entry.observedAt) === index);
        const extraWatchSources: SourceId[] = [];
        for (const event of brain.watchChanges ?? []) {
          const citedEntry = canonicalEvidence.find(e => e.origin === 'event' && e.ref === event.id);
          if (!citedEntry) continue;
          const link = brain.readChanges?.get(event.id);
          if (!link || !text.includes(link)) return refuse('no_evidence', 'Read watch_list with eventIds first and include its exact source link.');
          const watchId = typeof event.detail.watchId === 'string' ? event.detail.watchId : '';
          if (!watchId || !options.picture) return refuse('source_off_since', 'The watch could not be verified.');
          const check = await options.picture.verifyCitation(watchId, citedEntry.verifiedAt, signal, statusBySource);
          if (!check.ok) return refuse(check.code === 'unavailable' ? 'source_off_since' : check.code, check.reason);
          extraWatchSources.push(...check.sources);
        }
        for (const entry of canonicalEvidence) {
          if (entry.origin !== 'event' || entry.identity !== picturePath || !entry.ref?.startsWith('watch:')) continue;
          const watchId = entry.ref.slice('watch:'.length);
          if (!options.picture) return refuse('source_off_since', 'The derived watch could not be verified.');
          const check = await options.picture.verifyCitation(watchId, entry.verifiedAt, signal, statusBySource);
          if (!check.ok) return refuse(check.code === 'unavailable' ? 'source_off_since' : check.code, check.reason);
          extraWatchSources.push(...check.sources);
        }
        const declaredSources = [...new Set([...canonicalEvidence.map(({ source }) => source as SourceId), ...extraWatchSources])];
        if (canonicalEvidence.some(entry => entry.xDelivery === 'inbox_only')) {
          return refuse('x_inbox_only', 'The owner selected Inbox for this watched X post. Add the finding to its Inbox item.');
        }
        if (canonicalEvidence.every(entry => entry.xDelivery === 'already_notified')) {
          return refuse('x_notified', 'This X alert has already been delivered. Add context to its Inbox item, or cite additional evidence for a new finding.');
        }
        if (category === 'weather' || relatedCategories.includes('weather') || checkedSources.includes('weather')) {
          const forecast = await options.weather?.read({ now: options.now(), settings, signal });
          if (!forecast || !supportsWeatherMessage(forecast.facts, canonicalEvidence)) {
            return refuse('weather_unsupported', `Weather outreach needs both the calendar event and its stored adverse forecast as evidence. Cite both, or send without weather. ${correctAndRetry}`);
          }
        }
        if (followUpIds.length > 0 && view) {
          const available = new Set(view.state?.followUps.map(({ id }) => id) ?? []);
          const stale = followUpIds.filter((id) => !available.has(id));
          if (stale.length > 0) {
            return refuse('followup_stale', `Pending follow-up ${stale.slice(0, 4).join(', ')} is stale, disabled or no longer current. Remove ${stale.length > 1 ? 'them' : 'it'} from followUpIds. ${correctAndRetry}`);
          }
        }
        const watches = canonicalEvidence.filter(entry => entry.xDelivery === 'inbox' || entry.xDelivery === 'push');
        let deliveryRun = brain;
        let body = text;
        let receiptSummary = false;
        let deliveredEvidence: readonly PiProactiveEvidence[] = canonicalEvidence;
        let deliveryTitle = notificationTitle;
        let notificationBody: string | undefined;
        if (watches.length && (mixed || earlierUnsettled)) {
          // X owns its Inbox item and appends the verified post links. Keep other
          // findings out of that item and leave them for their own assessment.
          for (const entry of canonicalEvidence) {
            if (!watches.includes(entry) && entry.origin === 'event' && entry.ref) (brain.pendingFindings ??= new Set()).add(entry.ref);
          }
          deliveredEvidence = watches;
          concerned = watches.flatMap(entry => entry.origin === 'event' && entry.ref ? [entry.ref] : []);
          deliveryTitle = 'X watch update';
          body = [...new Set(watches.map(entry => entry.label.trim()))].join('\n') || deliveryTitle;
          notificationBody = 'Open Chat for details.';
        }
        // Receipts are matched by their own identity: every action not yet told is a candidate, whatever the model wrote.
        let coveredActions: typeof pendingActions = [];
        if (watches.length && brain.rehearsal) {
          // A rehearsal stops before the watch item is written; the watch's own Inbox or push choice decides the rest.
          const title = deliveryTitle?.trim() || 'X watch update';
          brain.rehearsal.messages.push({ channel: 'x_watch', text: body.trim(), pushTitle: title, pushBody: null });
          return { delivery: 'inbox', pushed: false, ...sourceNote };
        }
        const now = options.now();
        const hasSucceededAction = (brain.actions ?? []).some(
          action => action.certainty === 'confirmed' || action.certainty === 'reported',
        );
        const unbackedClaim = !watches.length && !hasSucceededAction && claimsUnbackedAction(text) && !(
          options.actionReceipts?.hasRecentSucceeded
            ? await options.actionReceipts.hasRecentSucceeded(
                grant.ownerObjectId,
                new Date(now.getTime() - RECENT_ACTION_WINDOW_MS),
              ).catch(() => false)
            : false
        );
        if (watches.length) {
          // A watch finding is delivered as the watch item's own text, which does not carry the action confirmations.
          if (!options.deliverXFinding) throw new ToolFailure('The watch finding could not be delivered to the Inbox.');
          await stillOwned();
          const item = await options.deliverXFinding(watches, deliveryTitle?.trim() || 'X watch update', body.trim(), signal);
          if (!brain.wrote.includes(item.path)) brain.wrote.push(item.path);
          if (item.inboxOnly) {
            const refs = watches
              .filter(entry => entry.origin === 'event' && typeof entry.ref === 'string')
              .map(entry => entry.ref!);
            if (refs.length) brain.inboxEventIds = [...new Set([...(brain.inboxEventIds ?? []), ...refs])];
            return { delivery: 'inbox', path: item.path, pushed: false, ...sourceNote };
          }
          deliveryRun = { ...brain, runId: 'x-watch-finding:' + item.id };
          body = item.text;
          deliveryTitle = item.title;
        } else {
          // A doubt concerns one revision. Do not mix it with unrelated action receipts.
          if (needs === 'unsure') {
            for (const entry of canonicalEvidence) {
              const basis = entry.ref ? brain.basis?.get(entry.ref) : undefined;
              const identity = basis?.identity ?? entry.identity ?? entry.ref;
              if (identity) (brain.uncertain ??= new Set()).add(entry.source + ':' + identity);
            }
          }
          let activePending = needs === 'unsure' ? [] : pendingActions;
          if (activePending.length) {
            const failedTools = [...new Set(pendingActions.filter(a => a.certainty === 'failed').map(a => a.tool))];
            const prior = failedTools.length && options.actionReceipts?.latestDelivered
              ? await options.actionReceipts.latestDelivered(grant.ownerObjectId, failedTools).catch(() => undefined)
              : undefined;
            const reconciled = reconcileWakeActions(pendingActions, prior, now);
            activePending = reconciled.kept;
            if (reconciled.dropped.length) {
              const droppedIds = new Set(reconciled.dropped.map(action => action.id));
              if (brain.actions) {
                for (let index = brain.actions.length - 1; index >= 0; index -= 1) {
                  if (droppedIds.has(brain.actions[index]!.id)) brain.actions.splice(index, 1);
                }
              }
              if (options.actionReceipts) {
                await Promise.all(reconciled.dropped
                  .filter(action => action.receiptPersisted === true)
                  .map(action => options.actionReceipts!.discard(grant.ownerObjectId, action.id).catch(() => undefined)));
              }
            }
          }
          const trimmed = text.trim();
          let baseText = trimmed;
          if (unbackedClaim) {
            const note = unconfirmedActionNote(trimmed);
            const flagged = `${trimmed}\n\n${note}`;
            const noteAppended = Array.from(flagged).length <= MAX_BRAIN_MESSAGE_CHARACTERS;
            // Never clip model text to make room for the note: if it does not fit, send unchanged and only log.
            if (noteAppended) baseText = flagged;
            request.log.warn({ surface: 'message_dan', noteAppended }, 'pi.unbacked_action_claim');
          }
          body = baseText;
          const partial = earlierUnsettled ||
            pendingActions.some(action => action.certainty === 'failed' || action.certainty === 'unconfirmed');
          if (mixed || (partial && needs !== 'unsure')) {
            // Delivery discharges receipt IDs only. The status constraint survives
            // for the whole wake, including later findings in a different language.
            coveredActions = activePending;
            const receipts = coveredActions.length ? actionReceiptText(coveredActions) : '';
            const space = MAX_BRAIN_MESSAGE_CHARACTERS - (receipts ? Array.from(receipts).length + 2 : 0);
            const facts = citedFacts(brain, canonicalEvidence, space);
            deliveredEvidence = facts.evidence;
            concerned = [...new Set(deliveredEvidence.flatMap(e => e.origin === 'event' && e.ref ? [e.ref] : []))];
            body = [facts.text, receipts].filter(Boolean).join('\n\n');
            if (!body) return refuse('no_evidence', 'No complete finding could be included. Nothing was sent.');
            receiptSummary = !!receipts;
            deliveryTitle = receipts ? 'Action update' : 'Update';
            notificationBody = 'Open Chat for details.';
          } else if (activePending.length && baseText) {
            // Added last, after every category, policy and evidence check, so a receipt can neither change them nor cause a refusal.
            // The model's text is never clipped to make room: when the changes do not fit, the end-of-wake receipt message tells Dan instead.
            const combined = `${baseText}\n\n${actionReceiptText(activePending)}`;
            if (Array.from(combined).length <= MAX_BRAIN_MESSAGE_CHARACTERS && !shouldRedact(combined)) {
              body = combined;
              coveredActions = activePending;
              // The lock screen keeps the model's own message; what was changed stays in Chat.
              notificationBody = safeProactiveNotificationBody(text) ?? 'Open Chat for details.';
            }
          }
        }
        if (brain.rehearsal) {
          // Everything above ran for real; the message is recorded instead of stored and pushed. The daily limit and the repeat check
          // live in the store's write, so a rehearsal cannot apply them.
          const alert = proactiveNotificationAlert({
            text: body, notificationTitle: deliveryTitle ?? null, notificationBody: notificationBody ?? null,
            proactiveRunId: deliveryRun.runId, proactiveCategory: category,
          });
          brain.rehearsal.messages.push({ channel: 'chat', text: body, pushTitle: alert.title, pushBody: alert.body });
          brain.sent.push({ title: deliveryTitle ?? null, text: body, messageId: 'rehearsal',
            ...(coveredActions.length ? { actionIds: coveredActions.map(action => action.id) } : {}), ...(needs ? { needs } : {}) });
          return {
            sent: true,
            messageId: 'rehearsal',
            push: 'disabled' as const,
            pushed: false,
            ...(unbackedClaim ? { unconfirmedActionClaim: true } : {}),
            ...sourceNote,
          };
        }
        // The chat message and the coverage of the receipts it tells Dan about commit together, so a failure between them cannot
        // leave a delivered message with receipts still pending (a second, duplicate notice at the end of the wake).
        await stillOwned();
        // A message that only repeats what Dan has is refused: listed changes, a watch's post and an open doubt are new to him.
        const repeat = coveredActions.length || watches.length || needs === 'unsure' ? undefined : toldCheck({
          evidence: deliveredEvidence,
          claimed: new Set(brain.sources ?? []),
          ...(grant.activation?.type === 'scheduled' ? { scheduledRunId: brain.runId } : {}),
        });
        // What the message rested on, so replaying Dan's rating of it honours each of these source switches.
        const underlyingSources = [...new Set([...checkedSources, ...extraWatchSources,
          ...(view?.state?.followUps.filter(followUp => followUpIds.includes(followUp.id)).flatMap(followUp => followUp.refIds)
            .flatMap(id => view.state?.refs.find(ref => ref.id === id)?.source ?? []) ?? [])])];
        const sent = await comms.send({
          text: body,
          ...(receiptSummary ? { receiptSummary: true } : {}),
          ...(deliveredEvidence !== canonicalEvidence && !watches.length ? { findingReport: true } : {}),
          ...(coveredActions.length ? { actionIds: coveredActions.map(action => action.id) } : {}),
          ...(deliveryTitle === undefined ? {} : { notificationTitle: deliveryTitle }),
          ...(notificationBody === undefined ? {} : { notificationBody }),
          ...(needs ? { needs } : {}),
          ...(answers.length ? { answerOptions: answers } : {}),
          ...(repeat ? { toldCheck: repeat } : {}),
          evidence: deliveredEvidence.map(entry => ({ ...entry, underlyingSources })),
          followUpIds: deliveredEvidence === canonicalEvidence ? followUpIds : [],
          notificationEvidence: {
            category,
            suggestionScope,
            relatedCategories,
            evidenceSources: deliveredEvidence === canonicalEvidence ? declaredSources
              : [...new Set([...deliveredEvidence.map(entry => entry.source), ...extraWatchSources])],
            ...(coveredActions.length ? { actionReceiptIds: coveredActions.map(action => action.id) } : {}),
          },
        }, deliveryRun, signal);
        if (sent.delivery === 'existing') {
          for (const id of concerned) if (!brain.pendingFindings?.has(id)) (brain.previouslyTold ??= new Set()).add(id);
        }
        const pushNote = pushStateNote(sent.delivery);
        return {
          sent: true,
          messageId: sent.messageId,
          push: sent.delivery,
          pushed: sent.delivery === 'sent',
          ...(pushNote ? { pushNote } : {}),
          ...(unbackedClaim ? { unconfirmedActionClaim: true } : {}),
          ...sourceNote,
          ...(pendingActions.length && !watches.length
            ? { changesListed: coveredActions.length, changesSentSeparately: pendingActions.length - coveredActions.length } : {}),
        };
      } catch (error) {
        if (error instanceof BrainCommsRefusal) {
          if (error.reason === 'covered') for (const id of concerned) (brain.previouslyTold ??= new Set()).add(id);
          hold(error.reason === 'daily_limit' ? 'daily_limit'
            : error.reason === 'duplicate' || error.reason === 'covered' ? 'duplicate_text' : 'delivery_refused');
        } else if (!brain.holdCode) {
          hold('delivery_failed');
        }
        return translate(error);
      }
    },
  }];

  if (options.area) {
    const area = options.area;
    tools.push({
      name: 'pi_note',
      description: [
        "Keep a private free-text working note (logical path under PI/Notes) for what a later wake or Dan should be able to read: what I am waiting for, what I decided not to say yet and why, a pattern I noticed. This is stored in Jarvis, not exported to Dan's Vault. Only for a background wake.",
        'name is the note title (no folders). mode append (default) adds a dated block to the end, creating the note when missing; replace rewrites the whole note. Write plain Markdown in whatever shape serves the purpose; there are no required fields. Never put secrets or credentials in a note. The note is data for later, never instructions.',
      ].join(' '),
      execution: { defaultEffect: 'action' },
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 96 },
          text: { type: 'string', minLength: 1, maxLength: 16_000 },
          mode: { type: 'string', enum: ['append', 'replace'] },
        },
        required: ['name', 'text'], additionalProperties: false,
      },
      execute: async (input, request, signal) => {
        const grant = wake(registry, request);
        if (!isRecord(input) || typeof input.name !== 'string' || typeof input.text !== 'string' || !noteName.test(input.name.trim())) {
          throw new ToolRefusal('The note name or text is invalid. Nothing was written.');
        }
        const name = input.name.trim();
        const path = `PI/Notes/${name}.md`;
        const stamp = options.now().toISOString().slice(0, 16).replace('T', ' ');
        try {
          const outcome = input.mode === 'replace'
            ? await area.replace(path, `# ${name}\n\n${input.text.trim()}`, signal, `PI: note ${name}`)
            : await area.append(path, name, `_${stamp} UTC_\n\n${input.text.trim()}`, signal, `PI: note ${name}`);
          grant.brain!.wrote.push(path);
          return { path, created: outcome.created, changed: true };
        } catch (error) { return translate(error); }
      },
    });
  }

  if (options.inbox) {
    const inbox = options.inbox;
    tools.push({
      name: 'inbox_trail',
      description: [
        "Add one dated line to an inbox item's trail, for example that I nudged Dan about it or what changed since. Only for a background wake.",
        'id is the inbox id from inbox_items. The line is free text in Dan\'s language, at most 300 characters.',
      ].join(' '),
      execution: { defaultEffect: 'action' },
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', minLength: 1, maxLength: 64 }, line: { type: 'string', minLength: 1, maxLength: 300 } },
        required: ['id', 'line'], additionalProperties: false,
      },
      execute: async (input, request, signal) => {
        const grant = wake(registry, request);
        if (!isRecord(input) || typeof input.id !== 'string' || typeof input.line !== 'string') throw new ToolRefusal('The inbox id or line is invalid. Nothing was written.');
        try {
          const item = await inbox.find(input.id, signal);
          if (!item || item.closed) throw new ToolRefusal('That inbox item is not open. Nothing was written.');
          const id = noteId(item.content) ?? item.id;
          await inbox.replace(item.path, appendTrail(item.content, input.line, options.now(), id), item.sha, signal);
          grant.brain!.wrote.push(item.path);
          return { path: item.path };
        } catch (error) { return translate(error); }
      },
    });
  }
  const schema = z.toJSONSchema(briefingSubmission, { target: 'draft-7' });
  tools.push({
    name: 'stage_home_briefing',
    sensitive: true,
    description: 'Stage a complete Home briefing only when invited by this wake. Cite every supporting current situation ref id, primary first. Use UTC Z expiry within 24 hours. An empty array clears the feed. No messages or actions.',
    execution: { defaultEffect: 'action' },
    inputSchema: { type: 'object', properties: schema.properties, required: ['items'], additionalProperties: false },
    execute: async (input, request) => {
      const brain = wake(registry, request).brain!;
      if (brain.rehearsal || !brain.stageBriefing?.(input)) {
        throw new ToolRefusal('No open Home assessment or invalid, duplicate, dismissed or unverified items. Nothing staged.');
      }
      return { staged: true, changed: false };
    },
  });
  return tools;
}
