import { recoveryCopy } from '@jarvis/contracts';
import { withoutRouteNotes } from '../core/native-results.js';
import { isStockConfirmation } from '../core/tool-calls.js';
import { withoutRouteNotes } from '../core/native-results.js';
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
 * that failed after it could have started). A stock sentence ("Looked it up.", "<tool> answered.") is never told, so no tool name or
 * placeholder reaches the owner.
 */
export function toldBy(facts: CallFacts): Pick<Receipt, 'failed' | 'answer' | 'partial' | 'unresolved'> {
  if (facts.outcome === 'error' && facts.outcomeUnknown && !facts.readOnly) {
    return { failed: true, unresolved: facts.intent === undefined ? {} : { intent: facts.intent } };
  }
  if (facts.outcome !== 'ok' || facts.notDone) return { failed: true };
  const said = withoutRouteNotes(facts.confirmation).trim();
  const specific = !isStockConfirmation(facts.tool, said) && said !== '';
  if (facts.readOnly) {
    if (facts.readout !== undefined) return { answer: facts.readout };
    return specific ? { partial: said } : {};
  }
  if (facts.outcomeUnknown) return { unresolved: facts.intent === undefined ? {} : { intent: facts.intent } };
  if (specific) return { answer: said };
  return facts.changed ? { answer: recoveryCopy.done[facts.language] } : {};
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
  /** The whole message, in the owner's language. */
  readonly words: string;
  /** Verified results are in the message, so it can stand as the stored or spoken reply. */
  readonly told: boolean;
  /** The message is the complete answer to a read: every call is in words and nothing failed or is unconfirmed. */
  readonly answered: boolean;
  /** At least one read finished successfully, so a turn with no model answer is a reply that was not written, not a failed lookup. */
  readonly readSucceeded: boolean;
}

const unique = (items: string[]): string[] => items.filter((item, at) => items.indexOf(item) === at);

/**
 * What Dan reads or hears when a turn ends without the model's own answer. It is built from the receipts the server recorded for each
 * call, one rule for every tool: verified results first, then what failed, then only what is concretely unresolved. Without anything
 * to tell, an ordinary failure is one short sentence, and uncertainty is said only when something may have changed.
 */
export function recoveryWords(evidence: RecoveryEvidence): Recovery {
  const { receipts, language } = evidence;
  // A read whose result is on Dan's screen is not repeated in words; a write is always told.
  const spoken = receipts.filter(receipt => receipt.action || !receipt.visual);
  const answers = unique(spoken.flatMap(receipt => receipt.answer?.trim() || []));
  const partials = answers.length > 0 ? [] : unique(spoken.flatMap(receipt => receipt.partial?.trim() || []));
  const told = answers.length > 0 ? answers : partials;
  const sentences = [...told];

  const unresolved = unique(receipts.filter(receipt => receipt.unresolved).map(receipt => unresolvedSentence(receipt, language)));
  const failed = receipts.some(receipt => receipt.failed && !receipt.unresolved);
  const succeeded = receipts.filter(receipt => !receipt.failed);
  // A write's receipt is never the whole answer: the model's closing words could add what the receipt does not say.
  const complete = answers.length > 0 && succeeded.every(receipt => receipt.visual === true || (!receipt.action && receipt.answer !== undefined));
  // A read that finished and left nothing to tell is a reply that was not written, never the sentence for a failed lookup.
  const readSucceeded = succeeded.some(receipt => !receipt.action);
  const uncertain = unresolved.length > 0 || evidence.unverified;
  if (!complete && (told.length > 0 || (readSucceeded && !uncertain))) sentences.push(recoveryCopy.replyNotWritten[language]);
  if (failed) sentences.push(recoveryCopy.generic[language]);
  sentences.push(...unresolved);
  if (unresolved.length === 0 && evidence.unverified) sentences.push(recoveryCopy.unsure[language]);
  if (sentences.length === 0) sentences.push(evidence.effects ? recoveryCopy.unsure[language] : recoveryCopy.generic[language]);
  return {
    words: unique(sentences).join(' '),
    told: told.length > 0,
    answered: complete && !failed && unresolved.length === 0 && !evidence.unverified,
    readSucceeded,
  };
}

/** The message for an ordinary failure that has no recorded results to tell, in the owner's language. */
export function failureWords(language: Language, effects: boolean | undefined): string {
  return effects === false ? recoveryCopy.generic[language] : recoveryCopy.unsure[language];
}
