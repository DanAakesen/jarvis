import { ZodError } from 'zod';
import { GoogleApiError } from './api-client.js';
import { envelope, header, verified, type RawMessage } from './mail-mime.js';
import { incomplete, readableMessage, type ReadableMail } from './mail-readable.js';
import { MailFault, type Mailbox } from './mail-session.js';

// Needs reply is a quiet, model-free list. A thread qualifies only with positive evidence that the latest
// incoming message was written to the owner and asks the owner for an answer, a decision or an action.
// Anything unclear stays out: an empty list is better than noise.

const blockedLabels = ['TRASH','SPAM','CATEGORY_PROMOTIONS','CATEGORY_SOCIAL','CATEGORY_FORUMS','CATEGORY_UPDATES'];
const automatedHeaders = ['list-unsubscribe','list-id','feedback-id','x-campaign','x-campaignid','x-mailgun-sid','x-sg-eid','x-mc-user'];
const automatedSender = /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|mailer-daemon|postmaster|bounces?|notifications?|notify|alerts?|newsletter|news|marketing|updates?|auto|automated|system|robot|digest)(?=$|[-_.+\d])/iu;
const transactionalSender = /^(billing|invoices?|receipts?|orders?|ordre|faktura|fakturaer|shipping|payments?|subscriptions?|abonnement)(?=$|[-_.+\d])/iu;
// A direct message to a handful of people. Larger To lists are announcements.
const maxRecipients = 5;

/** The latest incoming message of the thread when it could be a personal request to the owner, from headers and labels only. */
export function replyCandidate(box: Mailbox, entries: RawMessage[], own: ReadonlySet<string> = new Set()): RawMessage | undefined {
  const last = entries.filter(m => !m.labelIds.includes('DRAFT')).at(-1);
  if (!last || !last.labelIds.includes('INBOX') || last.labelIds.includes('SENT') ||
    last.labelIds.some(l => blockedLabels.includes(l))) return undefined;
  const mine = new Set([box.email, ...own, ...entries.filter(m => m.labelIds.includes('SENT')).flatMap(m => {
    const { from } = envelope(m, box);
    return verified(from) ? [from.email.toLowerCase()] : [];
  })]);
  const mail = envelope(last, box);
  // A sender without a verified address cannot be answered, so it is never a reply candidate.
  if (!verified(mail.from)) return undefined;
  const sender = mail.from.email.toLowerCase();
  if (mine.has(sender) || mail.to.length > maxRecipients || !mail.to.some(a => mine.has(a.email.toLowerCase()))) return undefined;
  if (automatedSender.test(sender.split('@')[0]!) || automatedHeaders.some(name => header(last.payload, name))) return undefined;
  if (/bulk|list|junk|auto[-_]?reply/iu.test(header(last.payload, 'precedence'))) return undefined;
  if (!['', 'no'].includes(header(last.payload, 'auto-submitted').toLowerCase())) return undefined;
  return last;
}

const quoteStart = [
  /(^|\n)[ \t]*on [^\n]{0,200}(\n[^\n]{0,120})?\bwrote\s*:/iu,
  // A Danish quote header has a date and ends in a colon. An ordinary sentence that starts with "Den" and says "skrev" is not one.
  /(^|\n)[ \t]*den [^\n]{0,120}\d[^\n]{0,120}\bskrev\b[^\n]{0,160}(\n[^\n]{0,120})?:[ \t]*(?=\n|$)/iu,
  /(^|\n)[ \t]*-{2,}[ \t]*(original message|forwarded message|oprindelig(?:e)? besked|videresendt besked)/iu,
  /(^|\n)[ \t]*(from|fra|von|de)[ \t]*:[^\n]*\n[ \t]*(sent|sendt|date|dato|to|til|subject|emne)[ \t]*:/iu,
  /(^|\n)-- ?\n/u,
  /(^|\n)_{8,}/u,
  /(^|\n)[ \t]*(sent from my|sendt fra min)\b/iu,
];
const entity: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };

function htmlText(html: string) {
  let value = html;
  for (let previous = ''; previous !== value;) {
    previous = value;
    value = value.replace(/<blockquote>(?:(?!<blockquote>)[\s\S])*?<\/blockquote>/giu, '\n');
  }
  return value.replace(/<\/?(?:p|div|li|tr|h[1-6]|pre|br|hr)>/giu, '\n').replace(/<[^>]*>/gu, '')
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/gu, e => entity[e]!);
}

/** What the sender wrote in this message: earlier quoted messages, forwarded headers and signatures removed. */
export function ownText(text: string) {
  let value = text.replaceAll('\r\n', '\n').slice(0, 20_000);
  const cut = Math.min(value.length, ...quoteStart.map(pattern => pattern.exec(value)?.index ?? value.length));
  value = value.slice(0, cut);
  return value.split('\n').filter(line => !/^\s*>/u.test(line)).join('\n').trim().slice(0, 6_000);
}

const marketing = /unsubscribe|afmeld|(view|read) (this |the )?(e-?mail |message )?in (a |your )?browser|vis (denne )?(e-?)?mail i (din )?browser|manage (your )?(e-?mail |notification )?preferences|opt[- ]out|\d+\s?% (off|rabat)|limited[- ]time|special offer|free shipping|gratis fragt|nyhedsbrev|newsletter/iu;
const transactional = /order (number|no\b|confirmation)|ordre(nummer|bekræftelse| ?nr)|your (order|package|parcel|shipment|delivery)|din (ordre|pakke|forsendelse|levering)|tracking|receipt|kvittering|invoice|faktura|payment (received|confirmation|due|reminder)|betalings?(bekræftelse|påmindelse)|terms (and|&) conditions|terms of (service|use)|vilkår|betingelser|privacy policy|privatlivspolitik|persondata|subscription|abonnement|survey|spørgeskema|undersøgelse|rate (your|us)|bedøm (din|os)|how (did we do|was your)|password|adgangskode|verification code|bekræftelseskode|security alert|sikkerhedsadvarsel/iu;
const groupGreeting = /^\W*(hi|hello|hey|dear|hej|kære|goddag)\s+(all|everyone|everybody|team|folks|colleagues|alle|kolleger|teamet)\b/iu;
const boilerplate = /if you (have|need|want|would like|require|'d like) (any|more|further|anything)|if there'?s anything|any questions|feel free to|hesitate to|do not reply|reply to this (e-?mail|message)|rate (us|your|this)|hvis du har (spørgsmål|brug|yderligere)|tøv ikke|du er velkommen til|svar ikke på|bedøm (os|din)/iu;

// A direct ask of the reader: second person, English or Danish. Soft forms are polite requests or open-ended asks.
const strong = [
  /\b(?:can|could|would|will) you (?:please |kindly |possibly )?(?!believe|imagine|afford|ever|really|like|rather|want)\w+/iu,
  /\bwhat do you (?:think|say)\b|\bwhat are your thoughts\b|\bwhat'?s your (?:take|view|opinion|preference|availability)\b|\bwhich (?:one )?do you prefer\b/iu,
  /\bi (?:need|would like|'d like|want) you to\b|\bi need your (?:approval|input|decision|sign[- ]?off|feedback|confirmation|help|answer|reply|response)\b/iu,
  /\b(?:still )?(?:waiting|awaiting) (?:for|on) your\b|\bneed to hear from you\b/iu,
  /\bwhen (?:can|could|will|are) you\b/iu,
  /\bkan du\b(?! lide| forestille)|\bkunne du\b|\bvil du\b|\bhvad (?:synes|mener|tænker|siger) du\b|\bmå jeg bede (?:dig|om)\b|\bhar du mulighed for\b|\bpasser det dig\b|\bhvornår (?:kan|kunne|har|passer) (?:du|det)\b/iu,
  /\b[Kk](?:an|unne) I\b/u,
  /\bjeg har brug for (?:din|dit|dine|at du)\b|\bjeg (?:skal|vil) bede dig\b/iu,
];
const question = [
  /\bare you (?:able|available|free|coming|joining|going|up for)\b|\bdo you (?:have|know|think|prefer|mind|agree|remember|still)\b|\bdo you (?:want|need) (?:me|us) to\b|\bis it possible\b|\bany chance\b/iu,
  /\b(?:[Hh]ar|[Ee]r|[Vv]ed|[Ss]kal) (?:[Dd]u|I)\b|\b[Ss]kal vi\b/u,
];
// "We ask you to", "we need you to", "du skal": a company or a person who needs something done by the reader. These are
// standard notices when they are about money, so they are checked with the notice rules and never for payments.
const directive = [
  /\bwe (?:(?:kindly|politely|respectfully|hereby) )?(?:ask|request|require|need|expect|would like|'d like) (?:that )?you (?:to |please )?\w+/iu,
  /\byou (?:are (?:required|requested|asked) to|must|need to|have to) (?:please )?(?:confirm|submit|send|provide|upload|sign|approve|reply|respond|review|complete|decide|choose|call|contact|answer|return|supply|fill|attend|book|schedule|check|let)\b/iu,
  /\bvi (?:beder|anmoder|opfordrer|har brug for at) (?:dig|jer|du)\b|\bvi (?:skal|må) bede (?:dig|jer)\b/iu,
  /\bdu (?:skal|må|bedes|er nødt til at) (?:venligst |lige )?(?:bekræfte|indsende|svare|sende|godkende|underskrive|vælge|ringe|uploade|oplyse|returnere|aflevere|udfylde|give|træffe|beslutte|kontakte|gennemgå|tjekke|booke|melde)\b/iu,
];
const payment = /\b(?:pay(?:ment|ing)?|settle|remit\w*|overdue|due date|bank transfer|betal\w*|forfald\w*|bankoverførsel|kontooverførsel)\b/iu;
// Asking for a rating or pitching something is never a request for the owner's answer.
const pitch = /\b(?:bedøm\w*|anmeld\w*|rate (?:us|your|this)|review (?:us|your (?:purchase|order|experience))|leave (?:a )?(?:review|feedback)|give us (?:your )?feedback|giv (?:os )?feedback|tell us what you think|fortæl os|tak for at du handlede)\b/iu;
const promo = /\b(?:our|vores) (?:new|latest|newest|best|app|offers?|deals?|tilbud|nye|seneste|nyhed(?:er)?|service|products?|produkter?|webshop|shop|kampagne|campaign|platform|medlemskab|membership)\b|\b(?:save|spar|sparer?)\b|\b(?:heard|hørt|tried|prøvet) (?:about|of|om)\b/iu;
const soft = [
  /\b(?:please|kindly) (?:send|share|confirm|reply|respond|review|sign|approve|check|call|advise|provide|forward|update|let (?:me|us)|get back|join|give|tell|take a look|look at|come|schedule|book|attend|help|remind|revert|add|fill|complete|return|submit|arrange|decide|answer|read|bring)\b/iu,
  /\blet (?:me|us) know\b|\bget back to (?:me|us)\b|\bwould appreciate (?:your|it if you)\b/iu,
  /\bvenligst\b|\bgiv (?:mig|os) (?:lige )?(?:besked|svar|et svar|et praj|en tilbagemelding)\b|\bgiv besked\b|\bhør fra dig\b|\bvend tilbage\b|\bsvar (?:mig|os|gerne|venligst)\b|\bbekræft\b|\bsend (?:mig|os)\b|\bdu bedes\b|\blad (?:mig|os) (?:lige )?vide\b/iu,
];

/** True when the text the sender wrote contains a request to its reader that is not boilerplate, marketing or a standard notice. */
export function asksReader(subject: string, text: string, formalSender = false): boolean {
  const own = ownText(text);
  if (!own || groupGreeting.test(own) || marketing.test(subject + '\n' + own)) return false;
  // Standard notices only count when they ask the reader directly, never with a polite "please".
  const notice = formalSender || transactional.test(subject + '\n' + own.slice(0, 1_500));
  return own.split(/(?<=[.!?？;:])\s+|\n+/u).slice(0, 80).some(sentence => {
    const line = sentence.trim().slice(0, 400);
    if (!line || boilerplate.test(line) || pitch.test(line)) return false;
    const asks = /[?？]$/u.test(line);
    return strong.some(p => p.test(line)) || (asks && !promo.test(line) && question.some(p => p.test(line))) ||
      (!notice && (soft.some(p => p.test(line)) || (!payment.test(line) && directive.some(p => p.test(line)))));
  });
}

/** Text of a message without earlier quoted messages, for an HTML-only message too. */
function sentText({ mail, plain }: ReadableMail) {
  return plain || !mail.html ? mail.text : htmlText(mail.html);
}

export interface NeedsReplyOptions {
  /** Shared reader; defaults to an uncached tolerant read of the message. */
  read?: (box: Mailbox, raw: RawMessage) => Promise<ReadableMail>;
  /** Called when the candidate could not be judged because its content is unreadable. */
  onUnreadable?: () => void;
}

/** A failure that repeating the read cannot fix (oversize or a malformed payload), as opposed to throttling, permission or a transient failure. */
const damaged = (error: unknown) => error instanceof ZodError ||
  (error instanceof GoogleApiError && (error.reason === 'too-large' || error.statusCode === 413));

/**
 * A bounded, deterministic check on the latest incoming message. `load` reads that one message in full.
 * Readable text decides even when another part is damaged; a message with no readable evidence is never a candidate,
 * and one damaged message never fails the thread page.
 */
export async function needsReply(box: Mailbox, entries: RawMessage[], own: ReadonlySet<string>,
  load: (id: string) => Promise<RawMessage>, options: NeedsReplyOptions = {}): Promise<boolean> {
  const last = replyCandidate(box, entries, own);
  if (!last) return false;
  let raw: RawMessage;
  try { raw = await load(last.id); }
  catch (error) {
    if (!damaged(error)) throw error;
    options.onUnreadable?.();
    return false;
  }
  try {
    const read = await (options.read ?? readableMessage)(box, raw);
    // Part of the message is missing, so the question may be in the part nobody could read: never a candidate.
    if (incomplete(read.mail)) {
      options.onUnreadable?.();
      return false;
    }
    // An unknown sender is never a reply candidate.
    if (!verified(read.mail.from)) return false;
    return asksReader(read.mail.subject, sentText(read), transactionalSender.test(read.mail.from.email.split('@')[0]!));
  } catch (error) {
    // Content that cannot be read as text is never evidence.
    if (!damaged(error) && !(error instanceof MailFault)) throw error;
    options.onUnreadable?.();
    return false;
  }
}
