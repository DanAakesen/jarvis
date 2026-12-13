import type { MemorySettings } from '@jarvis/contracts';
import type { MemoryRecord } from '../database/memory-store.js';

export type PersonalMemoryCaptureSettings = Pick<MemorySettings, 'automaticCapture' | 'captureHealthAndFinance'>;

const credentialTerms = String.raw`(?:password|passphrase|passcode|secret|(?:api|auth|authorization|private)[ -]?key|(?:(?:api|access|auth|authentication|authorization|bearer|refresh|session|client|id|oauth|private|public|personal|service|account|device|csrf|xsrf|jwt)[ -]?token)|credential|seed[ -]?phrase|recovery[ -]?phrase|otp|one[ -]?time[ -]?(?:password|passcode|code)|verification[ -]?(?:code|pin)|security[ -]?(?:code|pin)|authentication[ -]?code|two[ -]?factor[ -]?code|2fa[ -]?code|mfa[ -]?code|cvv2?|cvc2?|card[ -]?(?:security[ -]?code|verification[ -]?(?:value|code))|engangskode|bekraeftelseskode|verifikationskode|sikkerhedskode)`;
const credentialPattern = new RegExp(String.raw`\b${credentialTerms}\b`, 'iu');
const tokenFamilyPattern = /(?:api|access|auth|authentication|authorization|bearer|refresh|session|client|id|oauth|private|public|personal|service|account|device|csrf|xsrf|jwt)[ -]?token/iu;
const sensitivePattern = new RegExp(
  String.raw`\b(?:${credentialTerms}|bank(?:ing)?|bank[ -]?accounts?|accounts?|account[ -]?(?:numbers?|balance|details|statement|holder)|credit[ -]?cards?|debit[ -]?cards?|payment[ -]?cards?|card[ -]?(?:numbers?|no)|iban|routing[ -]?number|swift[ -]?code|balance|salary|income|tax[ -]?(?:id|number|return)|passport(?:[ -]?numbers?)?|national[ -]?id|government[ -]?id|driver(?:'s)?[ -]?(?:licen[cs]e)(?:[ -]?numbers?)?|date[ -]?of[ -]?birth|birth[ -]?date|dob|personal[ -]?(?:id|numbers?)|social[ -]?security(?:[ -]?numbers?)?|ssn|cpr(?:[ -]?numbers?)?|personnummer|health(?:care)?|medical|medicine|medications?|diagnos(?:is|es)|symptoms?|patients?|clinics?|therap(?:y|ies)|prescriptions?|sundhed|medicin|diagnose|sygehus|bankkonto|kontonummer|kreditkort|kortnummer|saldo|foedselsdato|fødselsdato)\b`,
  'iu',
);
const secretValuePattern = new RegExp(
  String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{20,})\b|(?:password|client[_ -]?secret|${credentialTerms})\s*[:=]\s*["']?[^\s"']{8,}`,
  'iu',
);

// Owner Notes only (#2546). A reminder to set up an app password, such as "Create an app password for Mail" or
// "Opret en app-adgangskode til iCloud", is the one mention exempted from the credential check. The exemption covers
// only the verb and the term, and only when the rest of the line is plain words: a colon, equals sign, quote, digit or
// any other credential word after it keeps the line refused. Everything else in the note still goes through
// `hasCredentialMarker` plus the Danish password words below.
const setupVerbs = String.raw`(?:create|generate|make|set\s+up|setup|get|add|use|need|needs|requires?|revoke|delete|remove|regenerate|renew|opret|oprette|lav|lave|generer|generere|tilføj|tilføje|brug|bruge|slet|slette|kræver|skal\s+bruge)`;
const setupDeterminers = String.raw`(?:a|an|the|new|another|separate|my|your|one|en|et|ny|nyt|min|mit|din|dit)`;
const appPasswordTerm = String.raw`(?:app[\s-]?specific[\s-]+password|app[\s-]?password|app[\s-]?adgangskode|app[\s-]?kodeord)`;
const harmlessAppPasswordSetup = new RegExp(
  String.raw`\b${setupVerbs}\s+(?:${setupDeterminers}\s+){0,2}${appPasswordTerm}\b(?=[\p{L}\p{M} \t.,;!?()&/'’-]*$)`,
  'gimu',
);
/**
 * Words the shared marker does not name, refused in owner Notes too: Danish words for a password or PIN code, and a
 * PIN stated with a value ("PIN: 4821", "the PIN is 4821", "PIN-koden er 4821").
 */
const noteOnlyCredentialPattern = /(?:^|[^\p{L}])(?:adgangskode(?:n|r|rne)?|kodeord(?:et|ene)?|pin[\s-]?kode(?:n|r|rne)?)(?![\p{L}])|(?:^|[^\p{L}])pin(?:[\s-]?(?:code|kode)n?)?(?:\s*[:=]|\s+(?:is|er)\s)\s*\S/iu;

/**
 * Whether owner-written Notes text must be refused as a credential. It is `hasCredentialMarker` on the whole note,
 * except that a harmless app password setup reminder (see above) is taken out first. A harmless phrase never hides
 * anything else in the note: each other mention, value, token format or Danish password word is still refused.
 */
export function ownerNoteHasCredential(value: string): boolean {
  const rest = value.normalize('NFKC').replace(harmlessAppPasswordSetup, ' ');
  return hasCredentialMarker(rest) || noteOnlyCredentialPattern.test(rest) || secretValuePattern.test(value);
}

export function normalizeMemoryCategory(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 80) return undefined;
  return value.trim().normalize('NFC') || undefined;
}

export function normalizeMemoryKey(value: string): string | undefined {
  const key = value.trim().toLowerCase().normalize('NFC');
  return key.length <= 100 && /^[\p{L}\p{N}][\p{L}\p{M}\p{N}._-]*$/u.test(key) ? key : undefined;
}

export function normalizeMemoryPolicyText(value: string): string {
  return value.normalize('NFKC')
    .replace(/([\p{Ll}\p{Nd}])(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, '$1 $2')
    .replace(/[._-]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function hasCredentialMarker(value: string): boolean {
  const normalized = normalizeMemoryPolicyText(value);
  return credentialPattern.test(normalized) ||
    tokenFamilyPattern.test(normalized) ||
    secretValuePattern.test(value) ||
    secretValuePattern.test(normalized);
}

export function hasSensitiveMarker(value: string): boolean {
  return sensitivePattern.test(normalizeMemoryPolicyText(value));
}

// Owner-stated health/finance facts can be opted into. That does not grant automatic capture of private identifiers.
const privateIdentifierPattern = /\b(?:iban|routing number|(?:account|card|passport|tax|licen[cs]e) (?:id|no|number)s?|passport|national id|government id|driver(?:'s)? licen[cs]e|(?:date of birth|birth date|dob)|personal (?:id|number)|social security|ssn|cpr|personnummer|kontonummer|kortnummer|foedselsdato|fødselsdato)\b/iu;

export function blocksAutomaticMemory(value: string, captureHealthAndFinance: boolean): boolean {
  return captureHealthAndFinance
    ? privateIdentifierPattern.test(normalizeMemoryPolicyText(value))
    : hasSensitiveMarker(value);
}

export function containsSensitiveOwnerData(value: string): boolean {
  return hasSensitiveMarker(value);
}

export function hasCredentialMarkerDeep(value: unknown): boolean {
  if (typeof value === 'string') return hasCredentialMarker(value);
  if (Array.isArray(value)) return value.some(hasCredentialMarkerDeep);
  if (value !== null && typeof value === 'object') {
    return Object.values(value).some(hasCredentialMarkerDeep);
  }
  return false;
}

export function memoryContainsCredential(
  record: Pick<MemoryRecord, 'category' | 'key' | 'content' | 'sourceText'>,
): boolean {
  return hasCredentialMarker(
    `${record.category}\n${record.key}\n${record.content}\n${record.sourceText}`,
  );
}
