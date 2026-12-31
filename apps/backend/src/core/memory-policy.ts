import type { MemorySettings } from '@jarvis/contracts';
import type { MemoryRecord } from '../database/memory-store.js';

export type PersonalMemoryCaptureSettings = Pick<MemorySettings, 'automaticCapture' | 'captureHealthAndFinance'>;

const credentialTerms = String.raw`(?:password|passphrase|passcode|secret|(?:api|auth|authorization|private)[ -]?key|(?:(?:api|access|auth|authentication|authorization|bearer|refresh|session|client|id|oauth|private|public|personal|service|account|device|csrf|xsrf|jwt)[ -]?token)|credential|seed[ -]?phrase|recovery[ -]?phrase|otp|one[ -]?time[ -]?(?:password|passcode|code)|verification[ -]?(?:code|pin)|security[ -]?(?:code|pin)|authentication[ -]?code|two[ -]?factor[ -]?code|2fa[ -]?code|mfa[ -]?code|cvv2?|cvc2?|card[ -]?(?:security[ -]?code|verification[ -]?(?:value|code))|engangskode|bekraeftelseskode|bekræftelseskode|verifikationskode|sikkerhedskode|adgangskode(?:n|r|rne)?|kodeord(?:et|ene)?|pin[ -]?kode(?:n|r|rne)?|pinkode(?:n|r|rne)?)`;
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

// Owner Notes only (#2546). One kind of line is exempt from the credential check: a reminder to set up an app
// password, such as "Create an app password for Mail." or "Opret en app-adgangskode til iCloud.". The whole line must
// be: an optional list marker or "Remember to"/"Husk at", a setup verb, the term, and then either nothing (an optional
// full stop or exclamation mark) or one purpose preposition followed by at most six plain words of at most 11 letters.
// No colon, equals sign, quote, bracket, digit, hyphenated or dotted token, or long run of letters can follow. The
// exemption is withdrawn when the line or the next non-empty line holds four groups of four characters, when that next
// line is one bare token, or when the note holds four such groups joined by hyphens, dots or underscores anywhere.
const setupLinePrefix = String.raw`(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d{1,3}[.)]\s+)?(?:(?:remember\s+to|reminder:?|todo:?|husk\s+at|husk:?)\s+)?`;
const setupVerbs = String.raw`(?:create|generate|make|set\s+up|add|use|get|revoke|delete|remove|regenerate|renew|opret|oprette|lav|lave|generer|generere|tilføj|tilføje|brug|bruge|slet|slette|forny|fornye)`;
const setupDeterminers = String.raw`(?:a|an|the|new|another|separate|my|your|one|en|et|ny|nyt|min|mit|din|dit)`;
const appPasswordTerm = String.raw`(?:app[\s-]?specific[\s-]+password|app[\s-]?password|app[\s-]?adgangskode|app[\s-]?kodeord)`;
const purposeWord = String.raw`[\p{L}\p{M}'’]{1,11}`;
const purposeTail = String.raw`(?:\s+(?:for|to|on|in|at|with|from|til|på|i|med|fra)\s+${purposeWord}(?:,?\s+${purposeWord}){0,5})?`;
const harmlessAppPasswordSetupLine = new RegExp(
  String.raw`^\s*${setupLinePrefix}${setupVerbs}\s+(?:${setupDeterminers}\s+){0,2}${appPasswordTerm}${purposeTail}\s*[.!]?\s*$`,
  'iu',
);
// The second exempt form is a labelled list line that names the app password as one item among instructions, such as
// "**4.** Setup: app password, `scripts\setup.ps1`, then connect". Every item must be plain words or a backtick path
// or file name; exactly one item is the term; the item after it is either at least two words or one backtick path or
// file name, never one bare word. Only the term is left out of the check, so the rest of the line is still checked.
const listLineStart = new RegExp(
  String.raw`^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d{1,4}[.)]\s+|\*\*\d{1,4}[.)]\*\*\s+)?(?:\*\*)?[\p{L}\p{M}][\p{L}\p{M} ]{0,24}:(?:\*\*)?\s+`,
  'u',
);
const termItem = new RegExp(String.raw`^(?:${setupDeterminers}\s+){0,2}${appPasswordTerm}$`, 'iu');
const termAnywhere = new RegExp(appPasswordTerm, 'giu');
const plainListWord = /^[\p{L}\p{M}'’-]{1,14}$/u;
/** A backtick span without spaces that is a path or a file name, such as `scripts\setup.ps1`. */
const pathSpan = /^`[^`\s]*(?:[\\/][^`\s]*|\.[A-Za-z0-9]{1,5})`$/u;

function isHarmlessAppPasswordListLine(line: string): boolean {
  const start = listLineStart.exec(line);
  if (!start) return false;
  const items = line.slice(start[0].length).trim().replace(/\s*[.!]$/u, '').split(/\s*[,;]\s*/u);
  const terms = items.flatMap((item, index) => termItem.test(item) ? [index] : []);
  if (terms.length !== 1) return false;
  const at = terms[0]!;
  return items.every((item, index) => {
    if (index === at) return true;
    const words = item.split(/\s+/u).filter(Boolean);
    if (!words.length || !words.every(word => plainListWord.test(word) || pathSpan.test(word))) return false;
    // Right after the term, one bare word could be the value itself; one path or file name cannot.
    return index !== at + 1 || words.length >= 2 || pathSpan.test(words[0]!);
  });
}

/** Four groups of four letters or digits, the shape Apple and Google give app passwords. */
const spacedGroups = /(?<![\p{L}\p{N}])[\p{L}\p{N}]{4}(?:[ \t]+[\p{L}\p{N}]{4}){3}(?![\p{L}\p{N}])/u;
const joinedGroups = /(?<![\p{L}\p{N}])[\p{L}\p{N}]{4}(?:[ \t]*[.\-_·][ \t]*[\p{L}\p{N}]{4}){3}(?![\p{L}\p{N}])/u;
/**
 * A line that is only four space-separated groups of four characters, after an optional list or task marker, number
 * or short label and colon: a stand-alone app password anywhere in a note with an exempt line. It is tested on the
 * line with its structural Markdown (see `withoutMarkdownStructure`) taken out.
 */
const standaloneSpacedGroups = new RegExp(
  String.raw`^[ \t]*(?:[-*+][ \t]+(?:\[[ xX]\][ \t]+)?|\d{1,4}[.)][ \t]+)?(?:[\p{L}\p{M}\p{N} ]{1,24}:[ \t]*)?[\p{L}\p{N}]{4}(?:[ \t]+[\p{L}\p{N}]{4}){3}[ \t]*[.!]?[ \t]*$`,
  'u',
);
/**
 * One line without the Markdown that only shapes it: block quote and heading markers at the start, and emphasis,
 * strike and code marks anywhere, so "**84.** abcd efgh…", "**Mail:** …" or "> `…`" read as their words.
 */
function withoutMarkdownStructure(line: string): string {
  return line.replace(/^[ \t]*(?:>[ \t]*)+/u, '').replace(/^[ \t]*#{1,6}[ \t]+/u, '').replace(/[*_`~]+/gu, ' ');
}
function standaloneGroupsLine(line: string): boolean {
  const plain = withoutMarkdownStructure(line);
  return spacedGroups.test(plain) && standaloneSpacedGroups.test(plain);
}
/** A line that is only an Obsidian or Markdown embed. */
const embedLine = /^\s*(?:!\[\[[^\]\n]*\]\]|!\[[^\]\n]*\]\([^)\n]*\))\s*$/u;
/** A line that is one token and not a Markdown embed, link or heading: possibly a bare value. */
const bareTokenLine = (line: string) => /^\s*\S+\s*$/u.test(line) && !/^\s*(?:!?\[\[|!?\[|#)/u.test(line);
/**
 * Words the shared marker does not name, refused in owner Notes too: Danish words for a password or PIN code, and a
 * PIN stated with a value ("PIN: 4821", "the PIN is 4821", "PIN-koden er 4821").
 */
const noteOnlyCredentialPattern = /(?:^|[^\p{L}])(?:adgangskode(?:n|r|rne)?|kodeord(?:et|ene)?|pin[\s-]?kode(?:n|r|rne)?)(?![\p{L}])|(?:^|[^\p{L}])pin(?:[\s-]?(?:code|kode)n?)?(?:\s*[:=]|\s+(?:is|er)\s)\s*\S/iu;

/**
 * Whether owner-written Notes text must be refused as a credential. It is `hasCredentialMarker` on the whole note,
 * except that harmless app password setup lines (see above) are left out. Every other line, and any value near an
 * exempt line, is checked as before; the Danish password words and a stated PIN are refused too.
 */
export function ownerNoteHasCredential(value: string): boolean {
  if (secretValuePattern.test(value)) return true;
  const lines = value.normalize('NFKC').split(/\r?\n/u);
  const checked: string[] = [];
  let exemptions = 0;
  for (const [index, line] of lines.entries()) {
    const reminder = harmlessAppPasswordSetupLine.test(line);
    if ((!reminder && !isHarmlessAppPasswordListLine(line)) || spacedGroups.test(line)) {
      checked.push(line);
      continue;
    }
    // The next line with words in it: blank lines and photo or file embeds are skipped.
    let next = '';
    for (let at = index + 1; at < lines.length; at += 1) {
      const candidate = lines[at]!;
      if (candidate.trim() !== '' && !embedLine.test(candidate)) {
        next = candidate;
        break;
      }
    }
    const plainNext = withoutMarkdownStructure(next);
    if (spacedGroups.test(plainNext) || joinedGroups.test(next) || bareTokenLine(next) ||
        (!/^\s*#/u.test(next) && bareTokenLine(plainNext))) {
      checked.push(line);
      continue;
    }
    exemptions += 1;
    // A reminder line is left out whole; a list line keeps every item but the term.
    if (!reminder) checked.push(line.replace(termAnywhere, ' '));
  }
  if (exemptions > 0 && lines.some(line =>
    joinedGroups.test(line) || standaloneGroupsLine(line))) return true;
  const rest = checked.join('\n');
  return hasCredentialMarker(rest) || noteOnlyCredentialPattern.test(rest);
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

// Digit runs long enough to be a one-time code, PIN or account number, also written "123 456", "12 34 56" or "1-2-3-4".
const codeNumber = /(?<!\p{Nd})(?:\p{Nd}{3}[ -]\p{Nd}{3}|\p{Nd}{2}(?:[ -]\p{Nd}{2}){2,}|\p{Nd}(?:[ -]\p{Nd}){3,}|\p{Nd}{4,})(?!\p{Nd})/gu;
const codeWord = /(?<!\p{L})(?:code|kode|otp|pin)(?!\p{L})/iu;
const tokenWithDigit = /[\p{L}\p{N}-]*\p{N}[\p{L}\p{N}-]*/gu;
const webLink = /(?<![\p{L}\p{N}])(?:https?:\/\/|www\.)[^\s"'<>]+/giu;

/**
 * Stored owner text or source words that a later model call may repeat: undefined when it names a credential, with links and
 * any number that could be a one-time code or private identifier masked. Beside the word "code" or "PIN" anywhere in
 * `context` (the whole of the same message), every token with a digit is.
 */
export function replayableText(value: string, context = value): string | undefined {
  if (hasCredentialMarker(value) || ownerNoteHasCredential(value)) return undefined;
  const masked = value.normalize('NFKC').replace(webLink, '[link]').replace(codeNumber, '[number]');
  return codeWord.test(context.normalize('NFKC')) ? masked.replace(tokenWithDigit, '[number]') : masked;
}

// Wording of a message that carries or asks for a one-time code or sign-in link, in English and Danish. An ordinary sign-in
// notice ("New sign-in on your account … change your password") is not one.
const verificationWording = [
  /(?<!\p{L})(?:verification|security|sign[- ]?(?:in|on)|log[- ]?(?:in|on)|authentication|authorization|confirmation|access|one[- ]time|single[- ]use|temporary|recovery|backup|reset|activation|launch|magic|2fa|mfa|two[- ](?:factor|step))[- ]?(?:codes?|pin|password|passcode|links?)(?!\p{L})/iu,
  /(?<!\p{L})(?:otp|passcode)(?!\p{L})/iu,
  /(?<!\p{L})(?:your|this) (?:[\p{L}\p{N}-]+ )?(?:code|pin)(?!\p{L}| (?:review|base|changes?|path|of)(?!\p{L}))/iu,
  /(?<!\p{L})code(?:\s*[:=]\s*[\p{L}\p{N}-]{4,}| (?:expires|will expire|is valid|you requested|below))/iu,
  /(?<!\p{L})(?:enter|use|type|input|copy)(?!\p{L})[^.!?\n]{0,60}(?<!\p{L})to (?:sign[- ]?(?:in|on)|log[- ]?(?:in|on)|authenticate|verify|finish signing|confirm (?:your )?(?:identity|e-?mail|account|sign|log))/iu,
  /(?<!\p{L})(?:engangs|bekræftelses|verifikations|sikkerheds|log[- ]?ind|login|godkendelses|adgangs|aktiverings)[- ]?(?:kode|link)/iu,
  /(?<!\p{L})(?:din|denne) (?:[\p{L}-]+ )?(?:kode|koden|pin)(?!\p{L})/iu,
  /(?<!\p{L})(?:koden? (?:er|udløber)(?!\p{L})|kode\s*[:=]\s*[\p{L}\p{N}-]{4,})/iu,
  /(?<!\p{L})(?:indtast|brug|skriv|kopiér|kopier)(?!\p{L})[^.!?\n]{0,60}(?<!\p{L})(?:for|til) at (?:logge (?:ind|på)|bekræfte|verificere|godkende)/iu,
];
const signInWording = /(?<!\p{L})(?:sign(?:ed|ing)?[- ]?(?:in|on)|log(?:ged|ging)?[- ]?(?:in|on)|logge[rt]? (?:ind|på)|log[- ]?ind|magic link)/iu;

/**
 * Whether one message carries or asks for a code, sign-in link or secret value. A code can take any shape and sit in another
 * field than the words that mark it, so a later model call then gets none of the message's text.
 */
export function securityMessage(parts: readonly (string | null | undefined)[]): 'sign-in' | 'other' | undefined {
  const text = parts.filter(Boolean).join('\n').normalize('NFKC');
  if (!secretValuePattern.test(text) && !verificationWording.some(pattern => pattern.test(text))) return undefined;
  return signInWording.test(text) ? 'sign-in' : 'other';
}

/** An owner note about a security message is repeated only when it can hold no code: no digit, capitals run or stated value. */
export function noteWithoutCode(note: string): string | undefined {
  const value = note.normalize('NFKC');
  if (/\p{N}|\p{Lu}{4}/u.test(value) || /(?<!\p{L})(?:code|kode|pin|password)\s*(?:[:=]|(?:is|was|er|var)(?!\p{L}))\s*\S/iu.test(value)) {
    return undefined;
  }
  return replayableText(value);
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
