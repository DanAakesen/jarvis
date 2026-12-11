/**
 * Flags a wake message that claims Jarvis completed an action when no confirmed action receipt backs it (#2427).
 *
 * Intentionally narrow so ordinary reads, questions, offers, negations, quoted text, past-time references, passive
 * descriptions of external changes, and honest attempt/failure sentences do not trigger false positives.
 */
export const UNCONFIRMED_ACTION_NOTE =
  'Note: no confirmed action receipt backs the change claimed above. Please check before assuming it went through.';

export const UNCONFIRMED_ACTION_NOTE_DA =
  'Bemærk: ingen bekræftet kvittering understøtter den ændring, der nævnes ovenfor. Tjek gerne, før du regner med, at det er udført.';

const englishActionVerbs =
  '(?:created|added|updated|edited|changed|modified|moved|rescheduled|deleted|removed|cancelled|canceled|sent|replied|archived|saved|recorded|booked|scheduled|merged|closed|paused|resumed|retried|stopped|completed|marked|turned|enabled|disabled|cleared|dismissed|approved|rejected|filed|posted|published|committed|pushed|deployed)';

const danishActionVerbs =
  '(?:oprettet|oprettede|tilføjet|tilføjede|opdateret|opdaterede|ændret|ændrede|flyttet|flyttede|ombooket|ombookede|slettet|slettede|fjernet|fjernede|annulleret|annullerede|aflyst|aflyste|sendt|sendte|svaret|svarede|arkiveret|arkiverede|gemt|gemte|registreret|registrerede|booket|bookede|planlagt|planlagde|merget|lukket|lukkede|slået|stoppet|stoppede|færdiggjort|markeret|markerede|ryddet|ryddede|afvist|afviste|godkendt|godkendte)';

const englishClaim = new RegExp(
  `\\b(?:i(?:['’]ve| have)?(?:\\s+(?:just|now|already|successfully|also))?\\s+${englishActionVerbs})\\b`,
  'iu',
);

const danishClaim = new RegExp(
  `\\b(?:jeg\\s+(?:har\\s+(?:lige\\s+|nu\\s+|allerede\\s+|også\\s+)?)?${danishActionVerbs})\\b`,
  'iu',
);

const negation = /\b(?:not|never|nothing|none|no\s+(?:new|changes?|updates?|items?|tasks?|events?|reminders?|notes?|messages?|emails?|mails?)|haven['’]t|have not|didn['’]t|did not|couldn['’]t|could not|can['’]t|cannot|won['’]t|will not|unable to|failed to|tried to|attempt(?:ed)? to|ikke|aldrig|intet|ingenting|ingen\s+(?:nye|ændringer|opdateringer|opgaver|aftaler|påmindelser|noter|beskeder|mails?)|kunne ikke|forsøgte at|prøvede at)\b/iu;
const conditionalOrFuture = /\b(?:if|whether|when|before|after|unless|should|would|could|will|can|may|might|want me to|like me to|shall|hvis|om|når|før|skal|vil|kan|kunne|ville|må)\b/iu;
const pastTime = /\b(?:yesterday|earlier|previously|the other day|last\s+(?:week|month|year|night|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|ago|i\s+går|igår|i\s+forgårs|tidligere|forleden|sidste\s+(?:uge|måned|år|nat|mandag|tirsdag|onsdag|torsdag|fredag|lørdag|søndag)|for\s+\S+(?:\s+\S+)?\s+siden)\b/iu;
const alreadyUncertain = /(?:no confirmed action receipt|ingen bekræftet kvittering|could not confirm|may or may not|did not work|reported an error|nothing was done|not confirmed|kunne ikke bekræfte|intet blev)/iu;

const danishWords = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:jeg|har|ikke|dig|din|dit|dine|på|fra|med|som|det|der|og|er|blev|bliver|vil|skal|kunne|også|lige|allerede|bemærk|ingen|intet|ingenting|godmorgen|hej|besked(?:en)?|aftale(?:n)?|påmindelse(?:n)?|opgave(?:n)?|mailen|kalenderen|mødet|${danishActionVerbs})(?![\\p{L}\\p{N}_])`,
  'giu',
);

function stripQuoted(text: string): string {
  return text
    .replace(/^\s*>.*$/gmu, '')
    .replace(/"[^"\n]*"/gu, ' ')
    .replace(/“[^”\n]*”/gu, ' ')
    .replace(/«[^»\n]*»/gu, ' ')
    .replace(/„[^“”\n]*[“”]/gu, ' ')
    .replace(/`[^`\n]*`/gu, ' ');
}

/** Pick the unconfirmed-action note in Danish when the message contains at least two Danish words, and English otherwise. */
export function unconfirmedActionNote(text: string): string {
  const matches = text.match(danishWords);
  return matches && matches.length >= 2 ? UNCONFIRMED_ACTION_NOTE_DA : UNCONFIRMED_ACTION_NOTE;
}

/**
 * Returns true when `text` contains a sentence where Jarvis claims in the first person to have completed a write/mutation,
 * without negation, uncertainty, past-time framing, quotes, or conditional framing.
 */
export function claimsUnbackedAction(text: string): boolean {
  const cleaned = stripQuoted(text).trim();
  if (!cleaned || alreadyUncertain.test(cleaned)) return false;
  const sentences = cleaned.split(/\n+|(?<=[.!?])\s+/u);
  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence || sentence.endsWith('?') || pastTime.test(sentence)) continue;
    const clauses = sentence.split(/(?:\s+[—–-]\s+)|(?:\s*;\s*)/u);
    for (const rawClause of clauses) {
      const clause = rawClause.trim();
      if (!clause || clause.endsWith('?')) continue;
      if (alreadyUncertain.test(clause) || negation.test(clause)) continue;
      const match = englishClaim.exec(clause) ?? danishClaim.exec(clause);
      if (!match) continue;
      const prefix = clause.slice(0, match.index);
      if (conditionalOrFuture.test(prefix)) continue;
      return true;
    }
  }
  return false;
}
