/**
 * Flags a reply or wake message that claims Jarvis completed an action when no confirmed action receipt backs it (#2427).
 *
 * Intentionally narrow so ordinary reads, questions, offers, negations, passive descriptions of external changes, and honest
 * attempt/failure sentences ("I tried to...", "it did not work") do not trigger false positives.
 */
export const UNCONFIRMED_ACTION_NOTE =
  'Note: no confirmed action receipt backs the change claimed above. Please check before assuming it went through.';

const englishActionVerbs =
  '(?:created|added|updated|edited|changed|modified|moved|rescheduled|deleted|removed|cancelled|canceled|sent|replied|archived|saved|logged|recorded|booked|scheduled|merged|closed|opened|started|paused|resumed|retried|stopped|completed|marked|set|turned|enabled|disabled|cleared|dismissed|approved|rejected|filed|posted|published|committed|pushed|deployed)';

const danishActionVerbs =
  '(?:oprettet|oprettede|tilføjet|tilføjede|opdateret|opdaterede|ændret|ændrede|flyttet|flyttede|ombooket|ombookede|slettet|slettede|fjernet|fjernede|annulleret|annullerede|aflyst|aflyste|sendt|sendte|svaret|svarede|arkiveret|arkiverede|gemt|gemte|logget|loggede|registreret|registrerede|booket|bookede|planlagt|planlagde|merget|lukket|lukkede|åbnet|åbnede|startet|startede|sat|slået|stoppet|stoppede|færdiggjort|markeret|markerede|ryddet|ryddede|afvist|afviste|godkendt|godkendte)';

const englishClaim = new RegExp(
  `\\b(?:i(?:'ve| have)?(?:\\s+(?:just|now|already|successfully|also))?\\s+${englishActionVerbs})\\b`,
  'iu',
);

const danishClaim = new RegExp(
  `\\b(?:jeg\\s+(?:har\\s+(?:lige\\s+|nu\\s+|allerede\\s+|også\\s+)?)?${danishActionVerbs})\\b`,
  'iu',
);

const negation = /\b(?:not|never|haven't|have not|didn't|did not|couldn't|could not|can't|cannot|won't|will not|unable to|failed to|tried to|attempt(?:ed)? to|ikke|aldrig|kunne ikke|forsøgte at|prøvede at)\b/iu;
const conditionalOrFuture = /\b(?:if|whether|when|before|after|unless|should|would|could|will|can|may|might|want me to|like me to|shall|hvis|om|når|før|skal|vil|kan|kunne|ville|må)\b/iu;
const alreadyUncertain = /(?:no confirmed action receipt|could not confirm|may or may not|did not work|nothing was done|not confirmed|kunne ikke bekræfte|intet blev)/iu;

/**
 * Returns true when `text` contains a sentence where Jarvis claims in the first person to have completed a write/mutation,
 * without negation, uncertainty, or conditional framing.
 */
export function claimsUnbackedAction(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || alreadyUncertain.test(trimmed)) return false;
  const clauses = trimmed.split(/(?<=[.!?\n])|(?:\s+[—–-]\s+)|(?:\s*;\s*)/u);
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
  return false;
}
