import { recoveryCopy } from '@jarvis/contracts';
import { hasCredentialMarker } from '../core/memory-policy.js';
import { isRecord, receiptName } from '../core/tool-receipt.js';
import { withoutRouteNotes } from '../core/native-results.js';
import { isStockConfirmation } from '../core/tool-calls.js';
import type { PiTurnGrant } from './turns.js';
import type { ActionLabel } from './action-labels.js';

type Language = 'da' | 'en';
type Receipt = PiTurnGrant['receipts'][number];

export type BookingResult = 'partial_change' | 'mixed_change' | 'failed_booking' | 'unverified_booking';
export type RetainedResult = 'confirmed_change' | BookingResult | 'partial_readout';

export interface CallFacts {
  readonly tool: string;
  readonly calendarBatch?: { readonly replayed?: boolean; readonly items: unknown; readonly events: unknown };
  readonly readOnly: boolean;
  readonly outcome: 'ok' | 'refused' | 'error';
  /** The tool answered at the transport level and reported in its own `status` that it did not do the work. */
  readonly notDone: boolean;
  /** The dispatcher's sentence for this call. It can be a stock phrase that says only that the call returned. */
  readonly confirmation: string;
  /** What the tool's own `readout` made of a successful read (see `JarvisTool.readout`). */
  readonly readout?: string | undefined;
  /** The readout lists what a search matched, not what a match says (see `JarvisTool.searchEvidence`). */
  readonly searchEvidence?: boolean | undefined;
  /** What the door observed of a write: a positive sign of a change, or a result that cannot say whether it changed anything. */
  readonly changed: boolean;
  readonly outcomeUnknown: boolean;
  /** The tool's declared "I tried to …" phrase for this call, when it declares one. */
  readonly intent?: string | undefined;
  readonly language: Language;
}

// The producer returns one status in request order. Its summaries include attendees, times and internal instructions.
// Only the requested subjects identify events here. A missing or sensitive subject uses its position instead.
function bookingReceipt(batch: NonNullable<CallFacts['calendarBatch']>, language: Language, unknown: boolean) {
  const { items, events } = batch;
  if (!Array.isArray(items) || !Array.isArray(events) || items.length !== events.length || items.length < 2 || items.length > 10) return;
  const groups = { completed: [] as string[], failed: [] as string[], unverified: [] as string[], not_attempted: [] as string[] };
  for (const [index, item] of items.entries()) {
    const event: unknown = events[index];
    if (!isRecord(item) || !isRecord(event)) return;
    const { status } = item;
    if (status !== 'completed' && status !== 'failed' && status !== 'unverified' && status !== 'not_attempted') return;
    const title = typeof event.subject === 'string' && !hasCredentialMarker(event.subject) ? receiptName(event.subject, 60) : undefined;
    groups[status].push(title ?? `#${index + 1}`);
  }
  const { completed, failed, unverified, not_attempted: skipped } = groups;
  if (completed.length === items.length || unknown !== (unverified.length > 0)) return;
  // The producer stops on its first failed or uncertain insert. An all-skipped replay supplies no new evidence.
  if (!completed.length && (skipped.length !== items.length - 1 || items[0].status === 'not_attempted')) return;
  const da = language === 'da';
  const line = (names: string[], label: string) => names.length ? `${names.length} ${label} (${names.join(', ')}).` : '';
  const count = da ? `af ${items.length} aftaler er bekræftet` : `of ${items.length} events confirmed`;
  const answer = [
    completed.length ? line(completed, count) : `0 ${count}.`,
    line(failed, da ? 'mislykkedes' : 'failed'),
    line(unverified, da ? 'er uafklaret' : 'unverified'),
    line(skipped, da ? 'blev ikke forsøgt' : 'not attempted'),
  ].filter(Boolean).join(' ');
  return { answer, confirmed: completed.length > 0 };
}

/**
 * What one finished call can say for itself, decided from its recorded outcome and result alone, so a tool registered tomorrow is
 * covered without a line of its own. Failed Calendar batches carry their recorded item statuses. Other failures carry no words.
 * A read tells its own `readout`, else the dispatcher's
 * sentence when that is specific (a partial answer). A write tells its confirmed receipt, "Done." when the door saw a change and the
 * dispatcher had nothing more specific, and is unresolved when the door could not say whether it changed anything (including a call
 * that failed after it could have started). `changed` is set only when the door saw that positive sign, so a specific sentence from a
 * write the door could not prove never counts as a change. A stock sentence ("Looked it up.", "<tool> answered.") is never told, so no
 * tool name or placeholder reaches the owner.
 */
export function toldBy(facts: CallFacts): Pick<Receipt,
  'failed' | 'answer' | 'partial' | 'unresolved' | 'changed' | 'partialChange' | 'bookingFailure' | 'bookingTargets' | 'bookingReplay'> {
  if (facts.outcome === 'error' && !facts.readOnly && facts.calendarBatch) {
    const booking = bookingReceipt(facts.calendarBatch, facts.language, facts.outcomeUnknown);
    const { events, replayed } = facts.calendarBatch;
    // The calendar ledger identifies each requested slot by its start, independent of subject or formatting.
    const slots = Array.isArray(events) ? events.map((event: unknown) => {
      if (!isRecord(event)) return;
      if (typeof event.startDate === 'string') return event.startDate;
      if (typeof event.startDateTime === 'string' && Number.isFinite(Date.parse(event.startDateTime))) return Date.parse(event.startDateTime);
    }) : [];
    const targets = slots.length >= 2 && slots.every(slot => slot !== undefined) ? { bookingTargets: JSON.stringify(slots) } : {};
    const identity = { ...targets, ...(replayed ? { bookingReplay: true as const } : {}) };
    if (booking) return { ...identity, failed: true, ...(booking.confirmed ? { partialChange: true as const } : { bookingFailure: true as const }),
      answer: booking.answer, ...(facts.outcomeUnknown ? { unresolved: {} } : {}) };
    if (replayed) return { ...identity, failed: true, ...(facts.outcomeUnknown ? { unresolved: facts.intent ? { intent: facts.intent } : {} } : {}) };
  }
  if (facts.outcome === 'error' && facts.outcomeUnknown && !facts.readOnly) {
    return { failed: true, unresolved: facts.intent === undefined ? {} : { intent: facts.intent } };
  }
  if (facts.outcome !== 'ok' || facts.notDone) return { failed: true };
  const said = withoutRouteNotes(facts.confirmation).trim();
  const specific = !isStockConfirmation(facts.tool, said) && said !== '';
  if (facts.readOnly) {
    // A list of matches is told, but a list does not show that any match was read, so it is never the complete answer.
    if (facts.readout !== undefined) return facts.searchEvidence === true ? { partial: facts.readout } : { answer: facts.readout };
    return specific ? { partial: said } : {};
  }
  if (facts.outcomeUnknown) return { unresolved: facts.intent === undefined ? {} : { intent: facts.intent } };
  if (specific) return { answer: said, ...(facts.changed ? { changed: true } : {}) };
  return facts.changed ? { answer: recoveryCopy.done[facts.language], changed: true } : {};
}

/** The receipt of a call that may have changed something and left no answer at all, such as a route that gave up. */
export function unresolvedReceipt(confirmation: string, intent?: string, label?: ActionLabel): Receipt {
  return { confirmation, action: true, failed: true, unresolved: intent === undefined ? {} : { intent }, ...(label ? { label } : {}) };
}

/** A write of this turn, including a screen command whose effect the tool does not class as an action. */
const isWrite = (receipt: Receipt): boolean => receipt.action || receipt.label !== undefined;

/** `I tried to <intent>` is English only. It names one action by itself; anything else needs the action's name. */
function unresolvedSentence(receipt: Receipt, language: Language, name: string | undefined, several: boolean): string {
  if (receipt.partialChange || receipt.bookingFailure) return language === 'da' ? 'Tjek kalenderen, før du prøver igen.' : 'Check the calendar before retrying.';
  const intent = receipt.unresolved?.intent?.trim();
  if (language === 'en' && intent && !(name && several)) return `I tried to ${intent}, but I couldn't confirm it went through.`;
  return name ? `${name}: ${recoveryCopy.unsure[language]}` : recoveryCopy.unsure[language];
}

/** What a failed read, or a step no receipt names, is called beside named actions, so its sentence is not taken for theirs. */
const unnamed = {
  lookup: { en: 'Lookup', da: 'Opslag' },
  other: { en: 'Other steps', da: 'Øvrige trin' },
} as const;

export interface RecoveryEvidence {
  readonly receipts: PiTurnGrant['receipts'];
  readonly language: Language;
  /** A step of the turn is unconfirmed: an action running or of unknown outcome, or a stream item that may have changed something. */
  readonly unverified: boolean;
  /** Anything the turn did could have changed something, from the server's own ledger. */
  readonly effects: boolean;
  /** A completed reply is being grounded in the booking results, not recovered after a stream failure. */
  readonly completedBooking?: boolean;
}

export interface Recovery {
  /** The whole message for Chat, in the owner's language, with the links that make a result actionable. */
  readonly words: string;
  /** The same message without any link, for a voice that would read it aloud. It equals `words` when no result has a link. */
  readonly spoken: string;
  /** Verified results are in the message, so it can stand as the stored or spoken reply. */
  readonly told: boolean;
  /** The message is the complete answer to a read: every call is in words and nothing failed or is unconfirmed. */
  readonly answered: boolean;
  /** Facts worth retaining in History even when the model did not finish. A mixed change includes an explicit warning. */
  readonly retainedResult?: RetainedResult;
  readonly itemizedBooking?: true;
  /** At least one read finished successfully, so a turn with no model answer is a reply that was not written, not a failed lookup. */
  readonly readSucceeded: boolean;
}

const unique = (items: string[]): string[] => items.filter((item, at) => items.indexOf(item) === at);

export const hasItemizedBooking = (receipts: RecoveryEvidence['receipts']): boolean =>
  receipts.some(receipt => receipt.action && (receipt.partialChange || receipt.bookingFailure) && receipt.answer);

interface Telling { readonly text: string; readonly link?: string | undefined }

/**
 * What Dan reads or hears when a turn ends without the model's own answer. It is built from the receipts the server recorded for each
 * call, one rule for every tool: verified results first, then what failed, then only what is concretely unresolved. Without anything
 * to tell, an ordinary failure is one short sentence, and uncertainty is said only when something may have changed.
 *
 * Confirmed writes lead, in the order they ran, so a long lookup never buries a change; then any other action's own words; then the
 * reads. A read is never dropped for coming earlier: it is told plain when every confirmed write after it is in a different module, and
 * marked as from before the change when one may have touched what it read (the same or an unknown module), so superseded data is never
 * said as current. A write the door could not prove, or that is unresolved, is not a change: it supersedes nothing and its uncertainty
 * is said as before. A list of matches is search evidence: told beside a write, never beside the full answer of a read. Dan is still
 * told that the reply was not finished, because a successful write is never the whole answer.
 */
export function recoveryWords(evidence: RecoveryEvidence): Recovery {
  const { language } = evidence;
  // A rephrased replay can return only skipped slots. Keep the original itemization, including its uncertainty.
  const receipts = evidence.receipts.filter((receipt, index, all) => !receipt.superseded &&
    (!receipt.bookingReplay || !receipt.bookingTargets || !all.slice(0, index).some(earlier =>
      (earlier.partialChange || earlier.bookingFailure) && earlier.bookingTargets === receipt.bookingTargets && (!receipt.unresolved || earlier.unresolved))));
  const confirmed = (receipt: Receipt) => isWrite(receipt) && receipt.changed === true && !receipt.presentationOnly && !receipt.failed && !receipt.unresolved;
  const hasChange = (receipt: Receipt) => confirmed(receipt) || (receipt.action && !!receipt.partialChange);
  const changeAfter = receipts.map((_, at) => receipts.slice(at + 1).filter(hasChange));
  // Only a module known on both sides proves a later change did not touch what the read described.
  const mayBeSuperseded = (receipt: Receipt, at: number) =>
    changeAfter[at]!.some(change => receipt.area === undefined || change.area === undefined || change.area === receipt.area);
  // A write is named, so one outcome is never read as another's. A booking already lists what happened to each event.
  const nameable = receipts.filter(receipt => receipt.label && !receipt.partialChange && !receipt.bookingFailure &&
    (receipt.answer || receipt.unresolved || receipt.failed));
  const several = receipts.filter(receipt => isWrite(receipt) && (receipt.answer || receipt.unresolved || receipt.failed)).length > 1;
  const nameOf = (receipt: Receipt): string | undefined => {
    if (!nameable.includes(receipt)) return undefined;
    const name = receipt.label![language];
    // Two writes with one name are numbered in the order their receipts were recorded.
    const same = nameable.filter(other => other.label![language] === name);
    return same.length > 1 ? `${name} ${same.indexOf(receipt) + 1}` : name;
  };
  const done: readonly string[] = [recoveryCopy.done.en, recoveryCopy.done.da];
  const answerOf = (receipt: Receipt): string | undefined => {
    const name = receipt.answer === undefined ? undefined : nameOf(receipt);
    // A specific sentence stands alone for a single write; a bare "Done." never does.
    return name && (several || done.includes(receipt.answer!)) ? `${name}: ${receipt.answer}` : receipt.answer;
  };
  // Beside named writes, a failure or doubt with no name of its own must not be read as theirs.
  const besides = (receipt: Receipt): string | undefined =>
    nameable.length ? (isWrite(receipt) ? unnamed.other : unnamed.lookup)[language] : undefined;
  // A read whose result is on Dan's screen is not repeated in words; an action is always told.
  const named = new Set(receipts.flatMap(receipt => receipt.visual && !receipt.gap ? receipt.shows ?? [] : []));
  const entries = receipts.map((receipt, at) => ({ receipt, earlier: !isWrite(receipt) && mayBeSuperseded(receipt, at) }))
    .filter(({ receipt }) => isWrite(receipt) || !(receipt.visual || receipt.partialVisual || (receipt.ref && named.has(receipt.ref))));
  const group = ({ receipt, earlier }: { receipt: Receipt; earlier: boolean }) =>
    hasChange(receipt) ? 0 : isWrite(receipt) ? 1 : earlier ? 3 : 2;
  const ordered = [0, 1, 2, 3].flatMap(rank => entries.filter(entry => group(entry) === rank));
  const tellings = (words: (receipt: Receipt) => string | undefined): (Telling & { earlier: boolean })[] =>
    ordered.reduce<(Telling & { earlier: boolean })[]>((all, { receipt, earlier }) => {
      const text = words(receipt)?.trim();
      if (!text) return all;
      // The same sentence from two calls is said once, and is current if any of them is.
      const seen = all.find(item => item.text === text);
      if (seen) return all.map(item => (item === seen ? { ...item, earlier: item.earlier && earlier } : item));
      return [...all, { text, link: receipt.link, earlier }];
    }, []);
  const answers = tellings(answerOf);
  // A list of matches is only search evidence, so it is told beside a write, but never beside the answer of a read it could stand in for.
  const readAnswered = entries.some(({ receipt }) => !isWrite(receipt) && !receipt.partialReadout && receipt.answer?.trim());
  const told = readAnswered ? answers : tellings(receipt => answerOf(receipt) ?? receipt.partial);
  const firstEarlier = told.findIndex(item => item.earlier);
  const lines = firstEarlier < 0 ? told : [...told.slice(0, firstEarlier), { text: recoveryCopy.earlier[language], earlier: false }, ...told.slice(firstEarlier)];

  const unresolved = unique(receipts.filter(receipt => receipt.unresolved).map(receipt => unresolvedSentence(receipt, language,
    nameOf(receipt) ?? (language === 'en' && receipt.unresolved!.intent ? undefined : besides(receipt)), several)));
  const failed = receipts.some(receipt => receipt.failed && !receipt.unresolved);
  const succeeded = receipts.filter(receipt => !receipt.failed);
  // A write's receipt is never the whole answer: the model's closing words could add what the receipt does not say.
  const complete = answers.length > 0 && succeeded.every(receipt => receipt.visual === true || (!isWrite(receipt) && !receipt.partialReadout && receipt.answer !== undefined));
  // A read that finished and left nothing to tell is a reply that was not written, never the sentence for a failed lookup.
  const readSucceeded = succeeded.some(receipt => !receipt.action);
  const uncertain = unresolved.length > 0 || evidence.unverified;
  // The write ledger takes precedence in either order. A scoped readout alone is eligible only on a verified read-only turn.
  let retainedResult: RetainedResult | undefined;
  if (receipts.some(receipt => hasChange(receipt) && receipt.answer?.trim())) {
    const incomplete = receipts.some(receipt => receipt.action && (receipt.partialChange || receipt.failed));
    retainedResult = uncertain ? 'mixed_change' : incomplete ? 'partial_change' : 'confirmed_change';
  } else if (receipts.some(receipt => receipt.action && receipt.bookingFailure && receipt.answer)) {
    retainedResult = uncertain ? 'unverified_booking' : 'failed_booking';
  } else if (!uncertain && !failed && !evidence.effects && receipts.some(receipt => receipt.partialReadout) &&
    receipts.every(receipt => !isWrite(receipt) && !receipt.visual && receipt.answer?.trim())) {
    retainedResult = 'partial_readout';
  }
  // A screen command is not classed as an action, and its failure still leaves the request incomplete.
  if (retainedResult === 'confirmed_change' && receipts.some(receipt => isWrite(receipt) && receipt.failed)) retainedResult = 'partial_change';
  const rest: string[] = [];
  // Beside a visual that was to need no words, what it or its source left out is said.
  if (receipts.some(receipt => receipt.visual || receipt.partialVisual)) {
    rest.push(...receipts.flatMap(receipt => receipt.gap && !told.some(item => item.text.includes(receipt.gap!)) ? [receipt.gap] : []));
  }
  if (!evidence.completedBooking && !complete && (told.length > 0 || (readSucceeded && !uncertain))) rest.push(recoveryCopy.replyNotWritten[language]);
  for (const receipt of receipts) {
    if (!receipt.failed || receipt.unresolved || receipt.partialChange || receipt.bookingFailure) continue;
    const name = nameOf(receipt) ?? besides(receipt);
    rest.push(name ? `${name}: ${recoveryCopy.generic[language]}` : recoveryCopy.generic[language]);
  }
  rest.push(...unresolved);
  if (unresolved.length === 0 && evidence.unverified) {
    rest.push(nameable.length ? `${unnamed.other[language]}: ${recoveryCopy.unsure[language]}` : recoveryCopy.unsure[language]);
  }
  if (told.length === 0 && rest.length === 0) rest.push(evidence.effects ? recoveryCopy.unsure[language] : recoveryCopy.generic[language]);
  return {
    words: unique([...lines.map(item => item.link ? `${item.text} ${item.link}` : item.text), ...rest]).join(' '),
    spoken: unique([...lines.map(item => item.text), ...rest]).join(' '),
    told: told.length > 0,
    answered: complete && !failed && unresolved.length === 0 && !evidence.unverified,
    ...(retainedResult ? { retainedResult } : {}),
    ...(hasItemizedBooking(receipts) ? { itemizedBooking: true } : {}),
    readSucceeded,
  };
}

/** The message for an ordinary failure that has no recorded results to tell, in the owner's language. */
export function failureWords(language: Language, effects: boolean | undefined): string {
  return effects === false ? recoveryCopy.generic[language] : recoveryCopy.unsure[language];
}
