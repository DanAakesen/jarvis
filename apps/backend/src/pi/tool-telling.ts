import { recoveryCopy } from '@jarvis/contracts';
import { withoutRouteNotes } from '../core/native-results.js';
import { isStockConfirmation } from '../core/tool-calls.js';
import type { PiTurnGrant } from './turns.js';

type Language = 'da' | 'en';
type Receipt = PiTurnGrant['receipts'][number];

export interface CallFacts {
  readonly tool: string;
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

/**
 * What one finished call can say for itself, decided from its recorded outcome and result alone, so a tool registered tomorrow is
 * covered without a line of its own. A failure is marked and carries no words. A read tells its own `readout`, else the dispatcher's
 * sentence when that is specific (a partial answer). A write tells its confirmed receipt, "Done." when the door saw a change and the
 * dispatcher had nothing more specific, and is unresolved when the door could not say whether it changed anything (including a call
 * that failed after it could have started). `changed` is set only when the door saw that positive sign, so a specific sentence from a
 * write the door could not prove never counts as a change. A stock sentence ("Looked it up.", "<tool> answered.") is never told, so no
 * tool name or placeholder reaches the owner.
 */
export function toldBy(facts: CallFacts): Pick<Receipt, 'failed' | 'answer' | 'partial' | 'unresolved' | 'changed'> {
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
export function unresolvedReceipt(confirmation: string, intent?: string): Receipt {
  return { confirmation, action: true, failed: true, unresolved: intent === undefined ? {} : { intent } };
}

/** `I tried to <intent>` is English only, so any other language says the fixed line. */
function unresolvedSentence(receipt: Receipt, language: Language): string {
  const intent = receipt.unresolved?.intent?.trim();
  return language === 'en' && intent ? `I tried to ${intent}, but I couldn't confirm it went through.` : recoveryCopy.unsure[language];
}

export interface RecoveryEvidence {
  readonly receipts: PiTurnGrant['receipts'];
  readonly language: Language;
  /** A step of the turn is unconfirmed: an action running or of unknown outcome, or a stream item that may have changed something. */
  readonly unverified: boolean;
  /** Anything the turn did could have changed something, from the server's own ledger. */
  readonly effects: boolean;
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
  /** At least one read finished successfully, so a turn with no model answer is a reply that was not written, not a failed lookup. */
  readonly readSucceeded: boolean;
}

const unique = (items: string[]): string[] => items.filter((item, at) => items.indexOf(item) === at);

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
  const { receipts, language } = evidence;
  const confirmed = (receipt: Receipt) => receipt.action && receipt.changed === true && !receipt.presentationOnly && !receipt.failed && !receipt.unresolved;
  const changeAfter = receipts.map((_, at) => receipts.slice(at + 1).filter(confirmed));
  // Only a module known on both sides proves a later change did not touch what the read described.
  const mayBeSuperseded = (receipt: Receipt, at: number) =>
    changeAfter[at]!.some(change => receipt.area === undefined || change.area === undefined || change.area === receipt.area);
  // A read whose result is on Dan's screen is not repeated in words; an action is always told.
  const entries = receipts.map((receipt, at) => ({ receipt, earlier: !receipt.action && mayBeSuperseded(receipt, at) }))
    .filter(({ receipt }) => receipt.action || !receipt.visual);
  const group = ({ receipt, earlier }: { receipt: Receipt; earlier: boolean }) =>
    confirmed(receipt) ? 0 : receipt.action ? 1 : earlier ? 3 : 2;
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
  const answers = tellings(receipt => receipt.answer);
  // A list of matches is only search evidence, so it is told beside a write, but never beside the answer of a read it could stand in for.
  const readAnswered = receipts.some(receipt => !receipt.action && !receipt.visual && !receipt.partialReadout && receipt.answer?.trim());
  const told = readAnswered ? answers : tellings(receipt => receipt.answer ?? receipt.partial);
  const firstEarlier = told.findIndex(item => item.earlier);
  const lines = firstEarlier < 0 ? told : [...told.slice(0, firstEarlier), { text: recoveryCopy.earlier[language], earlier: false }, ...told.slice(firstEarlier)];

  const unresolved = unique(receipts.filter(receipt => receipt.unresolved).map(receipt => unresolvedSentence(receipt, language)));
  const failed = receipts.some(receipt => receipt.failed && !receipt.unresolved);
  const succeeded = receipts.filter(receipt => !receipt.failed);
  // A write's receipt is never the whole answer: the model's closing words could add what the receipt does not say.
  const complete = answers.length > 0 && succeeded.every(receipt => receipt.visual === true || (!receipt.action && !receipt.partialReadout && receipt.answer !== undefined));
  // A read that finished and left nothing to tell is a reply that was not written, never the sentence for a failed lookup.
  const readSucceeded = succeeded.some(receipt => !receipt.action);
  const uncertain = unresolved.length > 0 || evidence.unverified;
  const rest: string[] = [];
  if (!complete && (told.length > 0 || (readSucceeded && !uncertain))) rest.push(recoveryCopy.replyNotWritten[language]);
  if (failed) rest.push(recoveryCopy.generic[language]);
  rest.push(...unresolved);
  if (unresolved.length === 0 && evidence.unverified) rest.push(recoveryCopy.unsure[language]);
  if (told.length === 0 && rest.length === 0) rest.push(evidence.effects ? recoveryCopy.unsure[language] : recoveryCopy.generic[language]);
  return {
    words: unique([...lines.map(item => item.link ? `${item.text} ${item.link}` : item.text), ...rest]).join(' '),
    spoken: unique([...lines.map(item => item.text), ...rest]).join(' '),
    told: told.length > 0,
    answered: complete && !failed && unresolved.length === 0 && !evidence.unverified,
    readSucceeded,
  };
}

/** The message for an ordinary failure that has no recorded results to tell, in the owner's language. */
export function failureWords(language: Language, effects: boolean | undefined): string {
  return effects === false ? recoveryCopy.generic[language] : recoveryCopy.unsure[language];
}
